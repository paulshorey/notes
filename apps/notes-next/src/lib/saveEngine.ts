import type { ItemRecord } from "@lib/db-items"
import { draftHoldsContent } from "@/capabilities/draftParts"
import { RequestError, getErrorMessage, readJson } from "@/lib/api"
import { itemFilingLabel } from "@/lib/itemFiling"
import {
  acknowledgedForm,
  differingItemFields,
  editedItemFields,
  rebaseDraft,
  newItemRequestBody,
  serializeItemDraft,
  snapshotTextCaptureForm,
} from "@/lib/itemDraft"
import {
  collectExitFlushItems,
  collectSessionFlushEntries,
  selectKeepaliveExitItems,
} from "@/lib/openItemsExit"
import { wasItemDeletedByUser, wasItemDeletionConfirmed } from "@/lib/userDeletedItems"
import { itemEntryKey, type OpenItemEntry, type OpenItemKey } from "@/stores/openItems"
import { createSaveAttempts } from "@/lib/saveAttempts"
import { canSaveEntry, entrySaveAction } from "@/views/registry"
import { isEntryDirty, type DetachedSave, type ItemSaveMode } from "@/workspace/shared"

type PatchEntry = (key: OpenItemKey, patch: Partial<OpenItemEntry>) => void

interface SaveDependencies {
  fetch: typeof fetch
  timeoutSignal: (ms: number) => AbortSignal
  getUser: () => { id: number } | null
  getWorkspaceId: () => number | null
  getOpenItems: () => OpenItemEntry[]
  isGroupDialogOpen: () => boolean
  detachedSaves: Map<OpenItemKey, DetachedSave>
  saveInFlight: Map<OpenItemKey, Promise<void>>
  directWrites: Set<Promise<boolean>>
  backgroundWrites?: Set<Promise<boolean>>
  queuedAutosaveKeys: Set<OpenItemKey>
  groupDeferredSaveKeys: Set<OpenItemKey>
  exitKeepaliveKeys: Set<OpenItemKey>
  attempts: ReturnType<typeof createSaveAttempts>
  failedSignatures: Map<OpenItemKey, string>
  hasPendingTaxonomy?: (uid: string) => boolean
  findMissingTagIds?: (tagIds: number[]) => Promise<Set<number> | null>
  patchEntry: PatchEntry
  persistOpenItems: () => void
  finishViewClaim: (key: OpenItemKey) => void
  mergeSavedItem: (userId: number, item: ItemRecord) => void
  forgetDeletedItem: (userId: number, workspaceId: number, itemId: number) => void
  scheduleTaxonomyRefresh: (userId: number) => void
  setErrorMessage: (message: string) => void
  setStatusMessage: (message: string) => void
}

const ITEM_SAVE_TIMEOUT_MS = 30_000

function filingFromSavedItem(item: ItemRecord, form: OpenItemEntry["form"]) {
  if (
    form.selectedCategoryId === (item.category?.id ?? null) &&
    form.selectedSubcategoryId === (item.subcategory?.id ?? null)
  ) {
    return { categoryInputValue: itemFilingLabel(item) }
  }
}

function settledSaveStatus(entry: OpenItemEntry) {
  if (entry.itemId === null && !canSaveEntry(entry)) return "idle"
  return isEntryDirty(entry) ? "unsaved" : "saved"
}

class SaveConflict extends Error {
  constructor(readonly item: ItemRecord) {
    super("The saved item changed since this edit began.")
  }
}

async function readWriteResult<T>(response: Response): Promise<T> {
  if (response.status === 409) {
    const conflict = await response
      .clone()
      .json()
      .catch(() => null)
    if (conflict?.code === "item_changed" && conflict.item) throw new SaveConflict(conflict.item)
  }
  return readJson<T>(response)
}

export function createSaveEngine({
  fetch,
  timeoutSignal,
  getUser,
  getWorkspaceId,
  getOpenItems,
  isGroupDialogOpen,
  detachedSaves,
  saveInFlight,
  directWrites,
  backgroundWrites = new Set(),
  queuedAutosaveKeys,
  groupDeferredSaveKeys,
  exitKeepaliveKeys,
  attempts,
  failedSignatures,
  hasPendingTaxonomy = () => false,
  findMissingTagIds,
  patchEntry,
  persistOpenItems,
  finishViewClaim,
  mergeSavedItem,
  forgetDeletedItem,
  scheduleTaxonomyRefresh,
  setErrorMessage,
  setStatusMessage,
}: SaveDependencies) {
  const pendingMissingTagNotices = new Map<string, number>()
  const getEntry = (key: OpenItemKey) => getOpenItems().find((entry) => entry.key === key)
  const hasPendingDetachedTaxonomy = (record: Pick<DetachedSave, "uid" | "pendingTagLabels">) =>
    Boolean(record.pendingTagLabels?.length) || hasPendingTaxonomy(record.uid)
  const isDeletedByUser = (record: Pick<DetachedSave, "itemId">) =>
    record.itemId !== null && wasItemDeletedByUser(record.itemId)
  const isDeferredEmptyCreate = (
    record: Pick<DetachedSave, "view" | "form" | "itemId" | "deferredCreateLookup">,
  ) => Boolean(record.deferredCreateLookup) && entrySaveAction(record) === null
  const isDetachedReadyToWrite = (key: OpenItemKey, record: DetachedSave) =>
    !isDeferredEmptyCreate(record) &&
    !isDeletedByUser(record) &&
    (Boolean(record.needsReconcile) ||
      Boolean(record.conflict) ||
      (isEntryDirty({ ...record, key } as OpenItemEntry) && canSaveEntry(record)))
  const canReleaseDetached = (record: DetachedSave) =>
    !isDeferredEmptyCreate(record) &&
    !hasPendingDetachedTaxonomy(record) &&
    (record.savedSignature === serializeItemDraft(record.itemId, record.form) ||
      !canSaveEntry(record))

  function detachRemovedEntries(removed: OpenItemEntry[]) {
    let captured = false
    for (const entry of removed) {
      // An earlier request may still replace what currently looks clean, or create
      // the item after the user has cleared the draft.
      const hasPendingTax = hasPendingDetachedTaxonomy(entry)
      const deferredEmpty = isDeferredEmptyCreate(entry)
      const needsWrite =
        entry.needsReconcile ||
        saveInFlight.has(entry.key) ||
        (isEntryDirty(entry) && canSaveEntry(entry))
      if (!entry.deferredCreateLookup && !entry.conflict && !hasPendingTax && !needsWrite) continue
      captured = true

      detachedSaves.set(entry.key, {
        itemId: entry.itemId,
        form: snapshotTextCaptureForm(entry.form),
        savedSignature: entry.savedSignature,
        baseRevision: entry.baseRevision,
        needsReconcile: entry.needsReconcile,
        deferredCreateLookup: entry.deferredCreateLookup,
        conflict: entry.conflict,
        baseTimeModified: entry.baseTimeModified,
        view: entry.view,
        uid: entry.uid,
        pendingTagLabels: [...entry.pendingTagLabels],
      })
      if (!deferredEmpty && !entry.conflict && needsWrite) {
        void saveEntry(entry.key, "detached")
      }
    }
    if (captured) {
      persistOpenItems()
    }
  }

  /**
   * Forget the record of an entry that left the ring, once the save that captured it
   * has stored its text. Only that save may do it, and only while the record still
   * holds the text it captured: a save of the open entry that started earlier, or a
   * later record for the same key, would otherwise erase words that were never sent.
   */
  function forgetDetachedSave(key: OpenItemKey, captured: DetachedSave) {
    if (detachedSaves.get(key)?.form !== captured.form) return
    detachedSaves.delete(key)
    // Evicted notes live in the snapshot until this lands. Drop them now so a
    // reload does not reopen a note the user already closed.
    persistOpenItems()
  }

  async function saveEntry(key: OpenItemKey, mode: ItemSaveMode): Promise<boolean> {
    if (mode !== "flush" && isGroupDialogOpen()) {
      if (mode === "detached") groupDeferredSaveKeys.add(key)
      return false
    }
    const currentUser = getUser()
    const workspaceId = getWorkspaceId()
    // No session to save into. Not a failure the caller can act on, but not
    // a success either — a sign-in flush must not read this as "all stored".
    if (!currentUser || workspaceId === null) return false

    const pending = saveInFlight.get(key)
    if (pending) {
      if (mode === "autosave") {
        queuedAutosaveKeys.add(key)
        return true
      }
      await pending.catch(() => undefined)
      if (getUser()?.id !== currentUser.id || getWorkspaceId() !== workspaceId) return false
      // Another waiter may already be sending newer text. Read the slot and its
      // address again only when the preceding request has finished.
      return saveEntry(key, mode)
    }

    const detached = detachedSaves.get(key)
    const source = detached ?? getEntry(key)
    if (!source) return true
    if (detached && isDeletedByUser(source)) return true
    if (source.conflict) return false
    const formSnapshot = snapshotTextCaptureForm(source.form)
    const itemId = source.itemId
    const draftSignature = serializeItemDraft(itemId, formSnapshot)
    const action = entrySaveAction({ view: source.view, form: formSnapshot, itemId })
    if (source.deferredCreateLookup && action === null) return true
    if (
      (!source.needsReconcile && draftSignature === source.savedSignature) ||
      (action === null && !source.needsReconcile)
    ) {
      if (detached && !hasPendingDetachedTaxonomy(detached)) forgetDetachedSave(key, detached)
      return draftSignature === source.savedSignature || mode !== "autosave"
    }

    if (
      action === "update" &&
      !source.needsReconcile &&
      source.baseRevision != null &&
      !Object.keys(editedItemFields(formSnapshot, source.savedSignature)).length
    ) {
      if (detached && !hasPendingDetachedTaxonomy(detached)) forgetDetachedSave(key, detached)
      else if (!detached) patchEntry(key, { savedSignature: draftSignature, saveStatus: "saved" })
      persistOpenItems()
      return true
    }
    if (!detached) patchEntry(key, { saveStatus: "saving" })

    const uid = source.uid
    const journalKey = `notes-save:${currentUser.id}:${workspaceId}:${uid}`
    const currentScope = () => getUser()?.id === currentUser.id && getWorkspaceId() === workspaceId
    const currentSource = () =>
      getOpenItems().find((entry) => entry.uid === uid) ??
      detachedSaves.get(key) ??
      [...detachedSaves.values()].find((record) => record.uid === uid)
    function updateSources(patch: Partial<DetachedSave>, openPatch?: Partial<OpenItemEntry>) {
      if (!currentScope()) return
      const live = getOpenItems().find((entry) => entry.uid === uid)
      if (live) patchEntry(live.key, { ...patch, ...openPatch })
      for (const [pendingKey, record] of detachedSaves) {
        if (record.uid === uid) detachedSaves.set(pendingKey, { ...record, ...patch })
      }
    }
    let currentDraftSignature = draftSignature
    const savePromise = (async () => {
      // A successful send acknowledges its captured form. Recovering an older local
      // write acknowledges only the server baseline and leaves subsequent edits live.
      let currentFormSnapshot = formSnapshot
      let accepted = formSnapshot
      let keepLive = false
      let missingTagRetryCount = 0
      const dropTagIds = (ids: number[], missing: ReadonlySet<number>) =>
        ids.filter((id) => !missing.has(id))
      const dropMissingTags = async (error: unknown): Promise<boolean> => {
        if (
          missingTagRetryCount >= 2 ||
          !findMissingTagIds ||
          !(error instanceof RequestError) ||
          error.status !== 400 ||
          !/tag ids/i.test(error.message)
        ) {
          return false
        }
        missingTagRetryCount += 1
        const missing = await findMissingTagIds(currentFormSnapshot.selectedTagIds)
        if (!currentScope() || !missing || missing.size === 0) return false
        pendingMissingTagNotices.set(
          journalKey,
          (pendingMissingTagNotices.get(journalKey) ?? 0) + missing.size,
        )
        currentFormSnapshot = {
          ...currentFormSnapshot,
          selectedTagIds: dropTagIds(currentFormSnapshot.selectedTagIds, missing),
        }
        accepted = currentFormSnapshot
        currentDraftSignature = serializeItemDraft(itemId, currentFormSnapshot)
        const live = getOpenItems().find((entry) => entry.uid === uid)
        if (live) {
          patchEntry(live.key, {
            form: {
              ...live.form,
              selectedTagIds: dropTagIds(live.form.selectedTagIds, missing),
            },
          })
        }
        for (const [pendingKey, record] of detachedSaves) {
          if (record.uid === uid) {
            detachedSaves.set(pendingKey, {
              ...record,
              form: {
                ...record.form,
                selectedTagIds: dropTagIds(record.form.selectedTagIds, missing),
              },
            })
          }
        }
        persistOpenItems()
        return true
      }
      const send = (method: "POST" | "PATCH" | "DELETE", body: object) => {
        if (!currentScope()) throw new Error("The active workspace changed during the save.")
        const saveId = method === "DELETE" ? undefined : attempts.begin(journalKey, method, body)
        updateSources({ needsReconcile: true, deferredCreateLookup: false })
        persistOpenItems()
        return fetch("/api/items", {
          method,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ userId: currentUser.id, ...body, saveId }),
          signal: timeoutSignal(ITEM_SAVE_TIMEOUT_MS),
        })
      }
      const readCurrentItems = async () => {
        const response = await fetch(
          `/api/items?userId=${currentUser.id}&workspaceId=${workspaceId}`,
          { cache: "no-store", signal: timeoutSignal(ITEM_SAVE_TIMEOUT_MS) },
        )
        return (await readJson<{ items: ItemRecord[] }>(response)).items
      }
      const deleteExisting = async (id: number, revision: number) => {
        const response = await send("DELETE", { itemId: id, expectedRevision: revision, workspaceId })
        if (response.status !== 404) await readWriteResult(response)
      }
      const writeExisting = async (
        id: number,
        revision: number,
        fields: Record<string, unknown>,
      ) => {
        if (action === "delete") {
          await deleteExisting(id, revision)
          return null
        }
        const response = await send("PATCH", {
          itemId: id,
          expectedRevision: revision,
          item: { workspaceId, ...fields },
        })
        if (response.status === 404) return null
        return (await readWriteResult<{ item: ItemRecord }>(response)).item
      }
      const writeExistingWithTagRecovery = async (
        id: number,
        revision: number,
        getFields: () => Record<string, unknown>,
      ) => {
        for (;;) {
          try {
            return await writeExisting(id, revision, getFields())
          } catch (error) {
            if (await dropMissingTags(error)) continue
            throw error
          }
        }
      }
      const recover = async (stored: ItemRecord) => {
        if (!currentScope()) throw new Error("The active workspace changed during the save.")
        const live = currentSource()
        if (!live || stored.uid !== uid || action === "delete") throw new SaveConflict(stored)
        const owns = attempts.owns(journalKey, stored.lastSaveId)
        const intent = editedItemFields(
          live.form,
          source.savedSignature,
          attempts.fields(journalKey),
        )
        // An undo can look clean while a request with a lost reply has committed.
        const desired =
          !owns && Object.keys(intent).length ? intent : editedItemFields(live.form, null)
        if (!differingItemFields(desired, stored).length) {
          accepted = snapshotTextCaptureForm(live.form)
          return stored
        }
        if (!owns) throw new SaveConflict(stored)
        if (serializeItemDraft(itemId, live.form) !== currentDraftSignature) {
          keepLive = true
          return stored
        }
        const baseline = serializeItemDraft(stored.id, acknowledgedForm(stored, currentFormSnapshot))
        const fields = editedItemFields(currentFormSnapshot, baseline)
        if (!Object.keys(fields).length) return stored
        // Only one guarded follow-up. A writer that intervenes gets a new decision.
        const updated = await writeExistingWithTagRecovery(stored.id, stored.revision, () =>
          editedItemFields(currentFormSnapshot, baseline),
        )
        if (!updated) throw new Error("The item was removed during the save. Try again.")
        return updated
      }

      let stored: ItemRecord | null = null
      let deletedId = itemId
      if (action === null) {
        // The draft was cleared before its first create was acknowledged. Read only:
        // sending another create could make erased text appear for the first time.
        const found = (await readCurrentItems()).find((item) => item.uid === uid)
        const live = currentSource()
        if (!currentScope() || !live) return
        if (!found) {
          const deferredCreateLookup = attempts.hasCreate(journalKey)
          updateSources({ needsReconcile: false, deferredCreateLookup })
          persistOpenItems()
          return
        }
        if (!attempts.owns(journalKey, found.lastSaveId)) throw new SaveConflict(found)
        if (entrySaveAction(live) === null) {
          await deleteExisting(found.id, found.revision)
          deletedId = found.id
        } else {
          stored = found
          keepLive = true
        }
      } else if (itemId !== null) {
        if (source.baseRevision == null) {
          const found = (await readCurrentItems()).find((item) => item.id === itemId)
          if (found) stored = await recover(found)
        } else {
          try {
            // A draft undone during an unconfirmed write can have no changed
            // fields. The guarded PATCH still advances the revision, so the
            // abandoned request cannot land later on the old revision.
            stored = await writeExistingWithTagRecovery(itemId, source.baseRevision, () =>
              editedItemFields(currentFormSnapshot, source.savedSignature),
            )
          } catch (error) {
            if (!(error instanceof SaveConflict)) throw error
            stored = await recover(error.item)
          }
        }
      }
      if (action !== null && action !== "delete" && !stored) {
        if (itemId !== null && wasItemDeletedByUser(itemId)) return
        for (;;) {
          try {
            const response = await send("POST", {
              item: newItemRequestBody(currentFormSnapshot, workspaceId, uid),
            })
            const result = (await readWriteResult<{ item: ItemRecord }>(response)).item
            stored = response.status === 200 ? await recover(result) : result
            break
          } catch (error) {
            if (await dropMissingTags(error)) continue
            throw error
          }
        }
      }

      if (!currentScope()) return
      if (stored) {
        if (wasItemDeletionConfirmed(stored.id)) {
          pendingMissingTagNotices.delete(journalKey)
          attempts.clear(journalKey)
          return
        }
        const live = currentSource()
        if (live?.itemId === stored.id && (live.baseRevision ?? 0) > stored.revision) return
        const baseline = acknowledgedForm(stored, accepted)
        mergeSavedItem(currentUser.id, stored)
        const form =
          live && !keepLive
            ? rebaseDraft(
                stored,
                live.form,
                editedItemFields(live.form, serializeItemDraft(itemId, accepted)),
              )
            : live?.form
        updateSources(
          {
            itemId: stored.id,
            baseRevision: stored.revision,
            baseTimeModified: stored.timeModified,
            savedSignature: serializeItemDraft(stored.id, baseline),
            needsReconcile: false,
            deferredCreateLookup: false,
            ...(form && { form }),
          },
          form && {
            ...filingFromSavedItem(stored, form),
            ...(live &&
            "editorSessionId" in live &&
            typeof live.editorSessionId === "number" &&
            form.description !== live.form.description
              ? { editorSessionId: live.editorSessionId + 1 }
              : {}),
          },
        )
        const droppedMissingTagCount = pendingMissingTagNotices.get(journalKey) ?? 0
        if (droppedMissingTagCount > 0) {
          pendingMissingTagNotices.delete(journalKey)
          setStatusMessage(
            droppedMissingTagCount === 1
              ? "Note saved; a removed tag could not be attached."
              : "Note saved; removed tags could not be attached.",
          )
        }
      } else if (deletedId !== null) {
        pendingMissingTagNotices.delete(journalKey)
        forgetDeletedItem(currentUser.id, workspaceId, deletedId)
        updateSources({
          itemId: null,
          baseTimeModified: null,
          baseRevision: null,
          savedSignature: null,
          needsReconcile: false,
          deferredCreateLookup: false,
        })
        setStatusMessage("The empty note was removed.")
      }
      attempts.clear(journalKey)
      persistOpenItems()
      scheduleTaxonomyRefresh(currentUser.id)
    })()

    saveInFlight.set(key, savePromise)

    let persisted = false

    try {
      await savePromise
      persisted = true
      if (!currentScope()) return false
      failedSignatures.delete(key)
      // A view may be waiting to take this entry until its edits are stored.
      finishViewClaim(key)
      if (getUser()?.id === currentUser.id) {
        const live = getOpenItems().find((entry) => entry.uid === uid)
        if (live) {
          failedSignatures.delete(live.key)
          patchEntry(live.key, {
            saveStatus: settledSaveStatus(live),
          })
        }
      }
    } catch (error) {
      if (getUser()?.id === currentUser.id && getWorkspaceId() === workspaceId) {
        if (error instanceof SaveConflict) {
          if (wasItemDeletionConfirmed(error.item.id)) return false
          mergeSavedItem(currentUser.id, error.item)
          updateSources({ conflict: error.item })
          persistOpenItems()
        } else {
          setErrorMessage(getErrorMessage(error))
        }
        const live = getOpenItems().find((entry) => entry.uid === uid)
        if (live) {
          failedSignatures.set(live.key, currentDraftSignature)
          patchEntry(live.key, {
            saveStatus:
              serializeItemDraft(live.itemId, live.form) === currentDraftSignature ||
              error instanceof SaveConflict
                ? "error"
                : settledSaveStatus(live),
          })
        }
      }
    } finally {
      if (saveInFlight.get(key) === savePromise) {
        saveInFlight.delete(key)
      }
      // Drop the detached record only once its text is actually stored.
      // Keeping it on failure is what lets the exit keepalive and the
      // pre-sign-out flush still find the words that left the ring.
      if (persisted && detached) {
        const remaining = detachedSaves.get(key)
        if (remaining && canReleaseDetached(remaining)) forgetDetachedSave(key, remaining)
        else if (
          remaining &&
          !remaining.conflict &&
          isDetachedReadyToWrite(key, remaining) &&
          remaining.savedSignature !== serializeItemDraft(remaining.itemId, remaining.form)
        )
          void saveEntry(key, "detached")
      }
    }

    if (queuedAutosaveKeys.delete(key)) {
      const latest = getEntry(key)
      if (latest && canSaveEntry(latest) && isEntryDirty(latest)) {
        void saveEntry(key, "autosave")
      }
    }

    return persisted
  }

  /**
   * Persist every dirty entry that has a save to send and wait for all of them. Used
   * only where the session or the workspace is about to change, since ordinary note
   * switching does not block on a save. An entry with nothing to send, such as a
   * Notes draft holding only a tag, is skipped: it must never block the change.
   */
  async function flushAllPendingSaves() {
    const userId = getUser()?.id
    const workspaceId = getWorkspaceId()
    while (getUser()?.id === userId && getWorkspaceId() === workspaceId) {
      const entries = collectSessionFlushEntries(getOpenItems(), isEntryDirty, canSaveEntry)
      const keys = new Set(saveInFlight.keys())
      for (const [key, draft] of detachedSaves) {
        if (isDetachedReadyToWrite(key, draft)) keys.add(key)
      }
      for (const entry of entries) {
        if (entry.itemId === null || !wasItemDeletedByUser(entry.itemId)) keys.add(entry.key)
      }
      if (!keys.size && !directWrites.size && !backgroundWrites.size) return true
      const results = await Promise.allSettled([
        ...Array.from(keys, (key) => saveEntry(key, "flush")),
        ...directWrites,
        ...backgroundWrites,
      ])
      if (results.some((result) => result.status === "rejected" || !result.value)) return false
      // The user could still type or undo while the flush waited for its replies.
    }
    return false
  }

  function resolveConflict(stored: ItemRecord, keepEdits: boolean) {
    if (stored.workspaceId !== getWorkspaceId()) return false
    const entry = getOpenItems().find((item) => item.uid === stored.uid)
    const pending = [...detachedSaves].find(([, record]) => record.uid === stored.uid)
    const source = entry ?? pending?.[1]
    if (!source || source.conflict?.revision !== stored.revision) return false
    const baseline = acknowledgedForm(stored, source.form)
    const journalKey = `notes-save:${getUser()?.id}:${stored.workspaceId}:${stored.uid}`
    const changedFields = editedItemFields(
      source.form,
      source.savedSignature,
      attempts.fields(journalKey),
    )
    const form =
      keepEdits && !draftHoldsContent(source.form)
        ? source.form
        : keepEdits
          ? rebaseDraft(stored, source.form, changedFields)
          : baseline
    const patch = {
      itemId: stored.id,
      baseRevision: stored.revision,
      baseTimeModified: stored.timeModified,
      savedSignature: serializeItemDraft(stored.id, baseline),
      form,
      conflict: null,
      needsReconcile: false,
      deferredCreateLookup: false,
    }
    if (entry) {
      failedSignatures.delete(entry.key)
      patchEntry(entry.key, {
        ...patch,
        ...filingFromSavedItem(stored, form),
        ...(form.description !== entry.form.description
          ? { editorSessionId: entry.editorSessionId + 1 }
          : {}),
        saveStatus: settledSaveStatus({ ...entry, ...patch }),
      })
    }
    if (pending) detachedSaves.set(pending[0], { ...pending[1], ...patch })
    const user = getUser()
    if (user) mergeSavedItem(user.id, stored)
    if (!keepEdits) pendingMissingTagNotices.delete(journalKey)
    attempts.clear(journalKey)
    persistOpenItems()
    return saveEntry(entry?.key ?? pending![0], "flush")
  }

  function syncSaveStatuses(openItems: OpenItemEntry[]) {
    for (const entry of openItems) {
      if (saveInFlight.has(entry.key) || entry.conflict) continue
      // A save of this very draft failed; say so until the draft changes.
      if (
        entry.saveStatus === "error" &&
        failedSignatures.get(entry.key) === serializeItemDraft(entry.itemId, entry.form)
      )
        continue

      const next = settledSaveStatus(entry)

      if (entry.saveStatus !== next) patchEntry(entry.key, { saveStatus: next })
    }
  }

  const flushOnExit = () => {
    const currentUser = getUser()
    const workspaceId = getWorkspaceId()
    if (!currentUser || workspaceId === null) return

    persistOpenItems()
    if (isGroupDialogOpen()) return

    const pending = collectExitFlushItems(getOpenItems(), detachedSaves, isEntryDirty, canSaveEntry)
    const keepalive = selectKeepaliveExitItems(pending, exitKeepaliveKeys)

    for (const item of keepalive) {
      const { key, itemId, uid, form, baseRevision, savedSignature, needsReconcile, conflict } = item
      // A legacy snapshot must reconcile in the foreground before it can write.
      if (
        conflict ||
        (itemId !== null && baseRevision == null) ||
        (itemId === null && !draftHoldsContent(form))
      )
        continue
      // The same three outcomes as a save: a new item, an update, or the deletion of
      // an item whose content was removed.
      const removing = itemId !== null && !draftHoldsContent(form)
      const fields = editedItemFields(form, savedSignature)
      if (itemId !== null && !removing && !needsReconcile && !Object.keys(fields).length) continue
      exitKeepaliveKeys.add(key)
      const requestBody =
        itemId === null
          ? { userId: currentUser.id, item: newItemRequestBody(form, workspaceId, uid) }
          : removing
            ? {
                userId: currentUser.id,
                itemId,
                workspaceId,
                expectedRevision: baseRevision,
              }
            : {
                userId: currentUser.id,
                itemId,
                item: { workspaceId, ...fields },
                expectedRevision: baseRevision,
              }

      const method = itemId === null ? "POST" : removing ? "DELETE" : "PATCH"
      const { userId, ...body } = requestBody
      const saveId = removing
        ? undefined
        : attempts.begin(`notes-save:${userId}:${workspaceId}:${uid}`, method, body)
      const live = getEntry(key)
      if (live) patchEntry(key, { needsReconcile: true, deferredCreateLookup: false })
      const record = detachedSaves.get(key)
      if (record)
        detachedSaves.set(key, { ...record, needsReconcile: true, deferredCreateLookup: false })
      persistOpenItems()
      try {
        void fetch("/api/items", {
          method,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...requestBody, saveId }),
          keepalive: true,
        }).catch(() => undefined)
      } catch {
        // Ignore — this is a best-effort save during teardown.
      }
    }
  }

  function resumeDeferredCreateLookups() {
    const flags = { needsReconcile: true, deferredCreateLookup: false }
    for (const entry of getOpenItems()) {
      if (entry.deferredCreateLookup) patchEntry(entry.key, flags)
    }
    for (const [key, entry] of detachedSaves) {
      if (!entry.deferredCreateLookup) continue
      detachedSaves.set(key, { ...entry, ...flags })
      void saveEntry(key, "detached")
    }
  }

  return {
    saveEntry,
    detachRemovedEntries,
    flushAllPendingSaves,
    keepEntryOverStoredItem: (stored: ItemRecord) => resolveConflict(stored, true),
    acceptStoredItem: (stored: ItemRecord) => resolveConflict(stored, false),
    syncSaveStatuses,
    flushOnExit,
    resumeDeferredCreateLookups,
  }
}

type ReopenDependencies = Pick<
  SaveDependencies,
  "detachedSaves" | "saveInFlight" | "queuedAutosaveKeys" | "patchEntry"
> & {
  openExistingItem: (item: ItemRecord) => OpenItemEntry[]
  detachRemovedEntries: (entries: OpenItemEntry[]) => void
  saveEntry: (key: OpenItemKey, mode: ItemSaveMode) => Promise<boolean>
  getPendingTaxonomyCount?: (uid: string) => number
}

export function openItemWithDetachedSave(
  item: ItemRecord,
  {
    detachedSaves,
    saveInFlight,
    queuedAutosaveKeys,
    patchEntry,
    openExistingItem,
    detachRemovedEntries,
    saveEntry,
    getPendingTaxonomyCount = () => 0,
  }: ReopenDependencies,
) {
  const key = itemEntryKey(item.id)
  // The record is kept under the key the entry had when it left the ring. An item
  // created in this session left as a draft, so it is found by its item, not by key.
  const detachedKey =
    [...detachedSaves].find(
      ([, record]) => record.itemId === item.id || record.uid === item.uid,
    )?.[0] ?? key
  const detached = detachedSaves.get(detachedKey)

  detachRemovedEntries(openExistingItem(item))

  if (!detached) {
    const pendingCount = getPendingTaxonomyCount(item.uid)
    if (pendingCount > 0) patchEntry(key, { pendingTaxonomyCount: pendingCount })
    return
  }

  // Ownership returns to the ring: the reopened entry holds the text, so the record
  // is dropped and nothing sends the older copy again.
  detachedSaves.delete(detachedKey)
  const pendingCount = getPendingTaxonomyCount(detached.uid)
  const inFlight = saveInFlight.get(detachedKey)
  patchEntry(key, {
    form: detached.form,
    savedSignature: detached.savedSignature,
    baseRevision: detached.baseRevision,
    conflict: detached.conflict,
    needsReconcile: detached.needsReconcile,
    deferredCreateLookup: detached.deferredCreateLookup,
    baseTimeModified: detached.baseTimeModified,
    ...(pendingCount > 0 ? { pendingTaxonomyCount: pendingCount } : {}),
    ...(detached.conflict ? { saveStatus: "error" } : inFlight ? { saveStatus: "saving" } : {}),
    ...(detached.pendingTagLabels ? { pendingTagLabels: detached.pendingTagLabels } : {}),
  })
  if (detachedKey === key) return
  if (!inFlight) return

  // The record's save is still landing under its old key. This entry's saves wait
  // for it and then go on from the version it stored.
  const settled: Promise<void> = inFlight
    .catch(() => undefined)
    .then(() => {
      if (saveInFlight.get(key) === settled) saveInFlight.delete(key)
      if (queuedAutosaveKeys.delete(key)) void saveEntry(key, "autosave")
    })
  saveInFlight.set(key, settled)
}
