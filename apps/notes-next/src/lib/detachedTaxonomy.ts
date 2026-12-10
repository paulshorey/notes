import type { TagRecord } from "@lib/db-items"
import { RequestError } from "@/lib/api"
import { collectSessionFlushEntries } from "@/lib/openItemsExit"
import { mergeStartupTags } from "@/lib/startupItems"
import { normalizeLabel } from "@/lib/strings"
import { markItemDeletedByUser, unmarkItemDeletedByUser, wasItemDeletedByUser } from "@/lib/userDeletedItems"
import type { OpenItemEntry, OpenItemKey } from "@/stores/openItems"
import { canSaveEntry } from "@/views/registry"
import { isEntryDirty, type DetachedSave, type ItemSaveMode } from "@/workspace/shared"

export interface TaxonomyTargetDeps {
  getOpenItems: () => OpenItemEntry[]
  detachedSaves: Map<OpenItemKey, DetachedSave>
  pendingTaxonomyByUid: Map<string, number>
  directWrites: Set<Promise<boolean>>
  isSameScope: () => boolean
  patchEntry: (
    key: OpenItemKey,
    patch: Partial<OpenItemEntry> | ((entry: OpenItemEntry) => Partial<OpenItemEntry>),
  ) => void
  persistOpenItems: () => void
  saveEntry: (key: OpenItemKey, mode: ItemSaveMode) => Promise<boolean>
}

export function incrementPendingTaxonomy(
  pendingTaxonomyByUid: Map<string, number>,
  uid: string,
): void {
  pendingTaxonomyByUid.set(uid, (pendingTaxonomyByUid.get(uid) ?? 0) + 1)
}

export function decrementPendingTaxonomy(
  pendingTaxonomyByUid: Map<string, number>,
  uid: string,
): number {
  const next = (pendingTaxonomyByUid.get(uid) ?? 0) - 1
  if (next <= 0) {
    pendingTaxonomyByUid.delete(uid)
    return 0
  }
  pendingTaxonomyByUid.set(uid, next)
  return next
}

function findOpenEntry(
  openItems: OpenItemEntry[],
  targetKey: OpenItemKey,
  targetUid: string,
): OpenItemEntry | undefined {
  return (
    openItems.find((entry) => entry.key === targetKey && entry.uid === targetUid) ??
    openItems.find((entry) => entry.uid === targetUid)
  )
}

function findDetachedEntry(
  detachedSaves: Map<OpenItemKey, DetachedSave>,
  targetKey: OpenItemKey,
  targetUid: string,
): [OpenItemKey, DetachedSave] | null {
  const byKey = detachedSaves.get(targetKey)
  if (byKey && byKey.uid === targetUid) return [targetKey, byKey]
  for (const [key, record] of detachedSaves) {
    if (record.uid === targetUid) return [key, record]
  }
  return null
}

/**
 * Single retention rule for detached records: keep a record while it has a
 * pending taxonomy create, conflict, reconciliation/deferred create lookup,
 * or a saveable dirty write. Release it once none of those paths can act on it
 * (for example a closed blank draft that only gained a tag or category).
 */
export function shouldKeepDetachedSave(
  key: OpenItemKey,
  record: DetachedSave,
  hasPendingTaxonomy: boolean,
): boolean {
  return (
    hasPendingTaxonomy ||
    Boolean(record.pendingTagLabels?.length) ||
    Boolean(record.deferredCreateLookup) ||
    Boolean(record.needsReconcile) ||
    Boolean(record.conflict) ||
    (isEntryDirty({ ...record, key } as OpenItemEntry) && canSaveEntry(record))
  )
}

/**
 * Apply a completed asynchronous toolbar taxonomy creation (tag, category,
 * subcategory, or status) to the current open entry or to the authoritative
 * close-time record in `detachedSaves` matched by UID. Never reconstructs a
 * draft from a stale request-time snapshot.
 */
export function applyTaxonomyToOpenOrDetached(
  deps: Pick<
    TaxonomyTargetDeps,
    | "getOpenItems"
    | "detachedSaves"
    | "pendingTaxonomyByUid"
    | "patchEntry"
    | "persistOpenItems"
    | "saveEntry"
  >,
  targetKey: OpenItemKey,
  targetUid: string,
  applyOpen: (entry: OpenItemEntry) => Partial<OpenItemEntry>,
  applyDetached: (record: DetachedSave) => DetachedSave | null,
) {
  const openEntry = findOpenEntry(deps.getOpenItems(), targetKey, targetUid)
  if (openEntry) {
    deps.patchEntry(openEntry.key, applyOpen)
    return
  }

  const found = findDetachedEntry(deps.detachedSaves, targetKey, targetUid)
  if (!found) return
  const [detachedKey, existing] = found

  const next = applyDetached(existing)
  if (!next) return

  const hasPending = (deps.pendingTaxonomyByUid.get(targetUid) ?? 0) > 0
  if (!shouldKeepDetachedSave(detachedKey, next, hasPending)) {
    deps.detachedSaves.delete(detachedKey)
    deps.persistOpenItems()
    return
  }

  deps.detachedSaves.set(detachedKey, next)
  deps.persistOpenItems()
  const isDeleted = next.itemId !== null && wasItemDeletedByUser(next.itemId)
  if (!isDeleted && isEntryDirty({ ...next, key: detachedKey } as OpenItemEntry) && canSaveEntry(next)) {
    void deps.saveEntry(detachedKey, "detached")
  }
}

/**
 * Release a pending taxonomy counter for `targetUid` on both the open entry
 * (if still mounted) and `pendingTaxonomyByUid`, dropping any detached record
 * that no longer has an actionable write.
 */
export function releasePendingTaxonomy(
  deps: Pick<
    TaxonomyTargetDeps,
    "getOpenItems" | "detachedSaves" | "pendingTaxonomyByUid" | "patchEntry" | "persistOpenItems"
  >,
  targetKey: OpenItemKey,
  targetUid: string,
) {
  const remaining = decrementPendingTaxonomy(deps.pendingTaxonomyByUid, targetUid)
  const openEntry = findOpenEntry(deps.getOpenItems(), targetKey, targetUid)
  if (openEntry) {
    deps.patchEntry(openEntry.key, { pendingTaxonomyCount: remaining })
    return
  }
  if (remaining > 0) return
  const found = findDetachedEntry(deps.detachedSaves, targetKey, targetUid)
  if (!found) return
  const [detachedKey, record] = found
  if (shouldKeepDetachedSave(detachedKey, record, false)) return
  deps.detachedSaves.delete(detachedKey)
  deps.persistOpenItems()
}

/**
 * Run an asynchronous toolbar taxonomy creation for `targetKey` / `targetUid`:
 * marks the entry unsettled (preventing reuse/silent discard and keeping the
 * close affordance visible), registers the promise in `directWrites` so session
 * flushes await it cleanly, and releases the counter + clean detached record on
 * settlement.
 */
export function runTrackedTaxonomy(
  deps: TaxonomyTargetDeps,
  targetKey: OpenItemKey,
  targetUid: string,
  work: () => Promise<boolean>,
): Promise<boolean> {
  incrementPendingTaxonomy(deps.pendingTaxonomyByUid, targetUid)
  const nextCount = deps.pendingTaxonomyByUid.get(targetUid) ?? 0
  const openEntry = findOpenEntry(deps.getOpenItems(), targetKey, targetUid)
  if (openEntry) {
    deps.patchEntry(openEntry.key, { pendingTaxonomyCount: nextCount })
  }

  const run = (async () => {
    try {
      return await work()
    } finally {
      if (deps.isSameScope()) {
        releasePendingTaxonomy(deps, targetKey, targetUid)
      } else {
        decrementPendingTaxonomy(deps.pendingTaxonomyByUid, targetUid)
      }
    }
  })()

  deps.directWrites.add(run)
  void run.finally(() => deps.directWrites.delete(run))
  return run
}

export function isDefiniteDeleteRejection(deleteRequested: boolean, error: unknown): boolean {
  if (!deleteRequested) return true
  return (
    error instanceof RequestError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 404 &&
    error.status !== 408
  )
}

/**
 * Track an item deletion in `backgroundWrites` so session flushes wait for its
 * outcome before succeeding. When the delete is definitively rejected before
 * changing the item (or before DELETE was sent), unmarks the item and resumes
 * any dirty detached saves for it.
 */
export function runTrackedDelete(
  itemId: number,
  deps: {
    backgroundWrites: Set<Promise<boolean>>
    pendingDeletes?: Map<number, Promise<boolean>>
    detachedSaves: Map<OpenItemKey, DetachedSave>
    isSameScope: () => boolean
    saveEntry: (key: OpenItemKey, mode: ItemSaveMode) => Promise<boolean>
    onError: (error: unknown) => void
  },
  execute: (markRequested: () => void) => Promise<boolean>,
): Promise<boolean> {
  const existing = deps.pendingDeletes?.get(itemId)
  if (existing) return existing
  markItemDeletedByUser(itemId)
  let deleteRequested = false
  const run = (async () => {
    try {
      return await execute(() => {
        deleteRequested = true
      })
    } catch (error) {
      unmarkItemDeletedByUser(itemId)
      if (isDefiniteDeleteRejection(deleteRequested, error) && deps.isSameScope()) {
        for (const [key, entry] of deps.detachedSaves) {
          if (entry.itemId !== itemId) continue
          if (isEntryDirty({ ...entry, key } as OpenItemEntry) && canSaveEntry(entry)) {
            void deps.saveEntry(key, "detached")
          }
        }
      }
      deps.onError(error)
      return false
    }
  })()
  deps.pendingDeletes?.set(itemId, run)
  deps.backgroundWrites.add(run)
  void run.finally(() => {
    if (deps.pendingDeletes?.get(itemId) === run) {
      deps.pendingDeletes.delete(itemId)
    }
    deps.backgroundWrites.delete(run)
  })
  return run
}

export interface TagRecoveryResult {
  replacements: Map<number, number>
  removedIds: Set<number>
}

interface TagLineage {
  userId: number
  workspaceId: number
  label: string
  currentId: number
  aliasIds: Set<number>
  createdSeq: number
  recoverable: boolean
  ambiguousDelete: boolean
  pendingDeletes: Set<Promise<boolean>>
  deleted: boolean
}

/**
 * Single source of truth for locally created tags, their recovered replacement
 * IDs, renames, pending explicit deletes, and committed explicit deletes. Every
 * alias ID (original + recovered replacements) points to the same lineage so
 * renames, pending deletes, rejected deletes, and confirmed deletes stay
 * consistent across all open and detached cards.
 */
export function createTagRecoveryTracker() {
  const byId = new Map<number, TagLineage>()
  let nextSeq = 1
  let ambiguousDeleteVersion = 0

  const getForScope = (id: number, userId: number, workspaceId: number) => {
    const lineage = byId.get(id)
    if (!lineage || lineage.userId !== userId || lineage.workspaceId !== workspaceId) return null
    return lineage
  }

  return {
    recordCreated(userId: number, workspaceId: number, tag: Pick<TagRecord, "id" | "label">) {
      const existing = byId.get(tag.id)
      if (existing && existing.userId === userId && existing.workspaceId === workspaceId) {
        existing.label = tag.label
        existing.currentId = tag.id
        existing.recoverable = true
        return
      }
      const lineage: TagLineage = {
        userId,
        workspaceId,
        label: tag.label,
        currentId: tag.id,
        aliasIds: new Set([tag.id]),
        createdSeq: nextSeq++,
        recoverable: true,
        ambiguousDelete: false,
        pendingDeletes: new Set(),
        deleted: false,
      }
      byId.set(tag.id, lineage)
    },

    recordRecovery(oldId: number, newTag: Pick<TagRecord, "id" | "label">) {
      const lineage = byId.get(oldId)
      if (!lineage) return
      const existing = byId.get(newTag.id)
      if (existing && existing !== lineage) {
        for (const id of existing.aliasIds) {
          lineage.aliasIds.add(id)
          byId.set(id, lineage)
        }
        lineage.createdSeq = Math.max(lineage.createdSeq, existing.createdSeq)
        if (existing.deleted) {
          lineage.deleted = true
          lineage.recoverable = false
        }
        if (existing.ambiguousDelete) {
          lineage.ambiguousDelete = true
          lineage.recoverable = false
        }
        for (const pending of existing.pendingDeletes) {
          lineage.pendingDeletes.add(pending)
        }
      }
      lineage.aliasIds.add(newTag.id)
      lineage.currentId = newTag.id
      lineage.label = newTag.label
      byId.set(newTag.id, lineage)
    },

    recordRenamed(tag: Pick<TagRecord, "id" | "label">) {
      const lineage = byId.get(tag.id)
      if (lineage) lineage.label = tag.label
    },

    /**
     * Track an explicit tag DELETE reversibly: while pending, recovery waits
     * for its outcome; on confirmation, every alias ID in the lineage is marked
     * deleted; on rejection, recovery state remains intact.
     */
    async runDelete(
      userId: number,
      workspaceId: number,
      tag: Pick<TagRecord, "id" | "label">,
      execute: () => Promise<boolean>,
    ): Promise<{ deleted: boolean; aliasIds: Set<number> }> {
      let lineage = getForScope(tag.id, userId, workspaceId)
      if (!lineage) {
        lineage = {
          userId,
          workspaceId,
          label: tag.label,
          currentId: tag.id,
          aliasIds: new Set([tag.id]),
          createdSeq: nextSeq++,
          recoverable: false,
          ambiguousDelete: false,
          pendingDeletes: new Set(),
          deleted: false,
        }
        byId.set(tag.id, lineage)
      }
      const tracked = lineage
      const currentLineage = () => byId.get(tag.id) ?? tracked
      let caughtError: unknown
      let threw = false
      const run = (async () => {
        try {
          const ok = await execute()
          if (ok) {
            const target = currentLineage()
            target.deleted = true
            target.recoverable = false
          }
          return ok
        } catch (error) {
          caughtError = error
          threw = true
          // If the DELETE failed ambiguously (timeout, network drop, 5xx), the
          // server may have committed the deletion. Disable recreation so
          // recovery will never resurrect the tag if it is gone on the server,
          // while still allowing remap to `currentId` if it remains live.
          if (!isDefiniteDeleteRejection(true, error)) {
            const target = currentLineage()
            target.recoverable = false
            target.ambiguousDelete = true
            ambiguousDeleteVersion += 1
          }
          return false
        }
      })()
      tracked.pendingDeletes.add(run)
      const deleted = await run
      const target = currentLineage()
      tracked.pendingDeletes.delete(run)
      target.pendingDeletes.delete(run)
      if (threw) throw caughtError
      return { deleted, aliasIds: new Set(target.aliasIds) }
    },

    getLineage(id: number, userId: number, workspaceId: number) {
      return getForScope(id, userId, workspaceId)
    },

    getAmbiguousDeleteVersion() {
      return ambiguousDeleteVersion
    },

    getRecoverableLabel(id: number, userId: number, workspaceId: number): string | null {
      const lineage = getForScope(id, userId, workspaceId)
      if (!lineage || !lineage.recoverable || lineage.deleted || lineage.pendingDeletes.size > 0) {
        return null
      }
      return lineage.label
    },

    findLineagesByLabel(
      userId: number,
      workspaceId: number,
      label: string,
      minCreatedSeq = 0,
    ): TagLineage[] {
      const normalized = normalizeLabel(label)
      const seen = new Set<TagLineage>()
      for (const lineage of byId.values()) {
        if (
          lineage.userId === userId &&
          lineage.workspaceId === workspaceId &&
          lineage.createdSeq >= minCreatedSeq &&
          normalizeLabel(lineage.label) === normalized
        ) {
          seen.add(lineage)
        }
      }
      return [...seen]
    },

    isHiddenFromPicker(tag: Pick<TagRecord, "id" | "label">, userId: number, workspaceId: number) {
      const lineage = getForScope(tag.id, userId, workspaceId)
      return Boolean(lineage && (lineage.deleted || lineage.pendingDeletes.size > 0))
    },

    recoverableIdsForScope(userId: number, workspaceId: number): Set<number> {
      const ids = new Set<number>()
      for (const [id, lineage] of byId) {
        if (
          lineage.userId === userId &&
          lineage.workspaceId === workspaceId &&
          lineage.recoverable &&
          !lineage.deleted &&
          lineage.pendingDeletes.size === 0
        ) {
          ids.add(id)
        }
      }
      return ids
    },
  }
}

export type TagRecoveryTracker = ReturnType<typeof createTagRecoveryTracker>

/**
 * Remove explicitly deleted tag IDs from detached save records so closed cards
 * never stay stuck sending a deleted tag ID, releasing any record that no
 * longer has actionable work left.
 */
export function pruneDeletedTagsFromDetachedSaves(
  detachedSaves: Map<OpenItemKey, DetachedSave>,
  pendingTaxonomyByUid: ReadonlyMap<string, number>,
  deletedIds: ReadonlySet<number>,
  persistOpenItems: () => void,
): void {
  if (deletedIds.size === 0) return
  let changed = false
  for (const [key, record] of detachedSaves) {
    if (!record.form.selectedTagIds.some((id) => deletedIds.has(id))) continue
    changed = true
    const next: DetachedSave = {
      ...record,
      form: {
        ...record.form,
        selectedTagIds: record.form.selectedTagIds.filter((id) => !deletedIds.has(id)),
      },
    }
    const hasPending = (pendingTaxonomyByUid.get(record.uid) ?? 0) > 0
    if (shouldKeepDetachedSave(key, next, hasPending)) {
      detachedSaves.set(key, next)
    } else {
      detachedSaves.delete(key)
    }
  }
  if (changed) persistOpenItems()
}

/**
 * Reconcile missing tag IDs after an item write receives HTTP 400 for invalid
 * tag IDs:
 * - Waits for any in-flight explicit DELETE on matching tag lineages.
 * - Merges the live tag list with newer client creations before updating state.
 * - Recreates or remaps recoverable locally created tags pruned by cleanup.
 * - Drops explicitly deleted or externally removed tags so the note's text
 *   edits can still save without resurrecting deleted tags.
 */
export async function recoverPrunedTagIds(
  tagIds: number[],
  deps: {
    userId: number
    workspaceId: number
    tracker: TagRecoveryTracker
    isSameScope: () => boolean
    getTags: () => TagRecord[]
    fetchLiveTags: () => Promise<TagRecord[]>
    setTags: (tags: TagRecord[]) => void
    createTag: (label: string) => Promise<TagRecord | null>
  },
): Promise<TagRecoveryResult | null> {
  if (tagIds.length === 0) return null
  const uniqueIds = [...new Set(tagIds)]

  const awaitLineageDeletes = async (lineage: TagLineage | null | undefined) => {
    while (lineage && lineage.pendingDeletes.size > 0) {
      await Promise.allSettled([...lineage.pendingDeletes])
    }
  }

  const awaitPendingDeletes = async () => {
    const pending: Promise<boolean>[] = []
    for (const id of uniqueIds) {
      const lineage = deps.tracker.getLineage(id, deps.userId, deps.workspaceId)
      if (lineage) pending.push(...lineage.pendingDeletes)
    }
    if (pending.length > 0) await Promise.allSettled(pending)
  }

  await awaitPendingDeletes()
  if (!deps.isSameScope()) return null

  const beforeTags = deps.getTags()
  const ambiguousVersionAtLookup = deps.tracker.getAmbiguousDeleteVersion()
  const rawLiveTags = await deps.fetchLiveTags()
  if (!deps.isSameScope()) return null
  await awaitPendingDeletes()
  if (!deps.isSameScope()) return null

  const filteredFreshTags = rawLiveTags.filter(
    (tag) => !deps.tracker.isHiddenFromPicker(tag, deps.userId, deps.workspaceId),
  )
  const mergedTags = mergeStartupTags(beforeTags, deps.getTags(), filteredFreshTags)
  deps.setTags(mergedTags)

  const serverIds = new Set(filteredFreshTags.map((tag) => tag.id))
  const reconciledServerTags = mergedTags.filter((tag) => serverIds.has(tag.id))
  const liveById = new Map(reconciledServerTags.map((tag) => [tag.id, tag]))
  const liveByNormalized = new Map(
    reconciledServerTags.map((tag) => [normalizeLabel(tag.label), tag]),
  )
  const replacements = new Map<number, number>()
  const removedIds = new Set<number>()

  for (const id of uniqueIds) {
    if (liveById.has(id)) continue
    const lineage = deps.tracker.getLineage(id, deps.userId, deps.workspaceId)
    await awaitLineageDeletes(lineage)
    if (!deps.isSameScope()) return null
    if (!lineage || lineage.deleted) {
      removedIds.add(id)
      continue
    }
    const existingByCurrent = liveById.get(lineage.currentId)
    if (existingByCurrent) {
      deps.tracker.recordRecovery(id, existingByCurrent)
      replacements.set(id, existingByCurrent.id)
      continue
    }
    if (!lineage.recoverable) {
      removedIds.add(id)
      continue
    }
    const normalized = normalizeLabel(lineage.label)
    // Only consider same-label lineages created at or after this lineage so an
    // older deleted tag cannot cancel a newer tag deliberately recreated with
    // the same label.
    const sameLabelLineages = deps.tracker.findLineagesByLabel(
      deps.userId,
      deps.workspaceId,
      lineage.label,
      lineage.createdSeq,
    )
    const labelPendingDeletes = sameLabelLineages.flatMap((entry) => [...entry.pendingDeletes])
    if (labelPendingDeletes.length > 0) {
      await Promise.allSettled(labelPendingDeletes)
      if (!deps.isSameScope()) return null
    }
    if (sameLabelLineages.some((entry) => entry.deleted)) {
      removedIds.add(id)
      continue
    }
    const candidateExisting =
      liveByNormalized.get(normalized) ??
      rawLiveTags.find(
        (tag) =>
          normalizeLabel(tag.label) === normalized &&
          !deps.tracker.isHiddenFromPicker(tag, deps.userId, deps.workspaceId),
      )
    // Revalidate against live tag state so a rename that completed while an
    // earlier tag create was awaited cannot match by its stale label.
    const liveCurrentForExisting = candidateExisting
      ? deps.getTags().find((tag) => tag.id === candidateExisting.id)
      : undefined
    const existing =
      candidateExisting &&
      (!liveCurrentForExisting || normalizeLabel(liveCurrentForExisting.label) === normalized)
        ? candidateExisting
        : undefined
    if (!existing && sameLabelLineages.some((entry) => entry.ambiguousDelete)) {
      removedIds.add(id)
      continue
    }
    const recreated = existing ?? (await deps.createTag(lineage.label))
    if (!deps.isSameScope()) return null
    if (!recreated) continue
    deps.tracker.recordRecovery(id, recreated)
    const mergedLineage = deps.tracker.getLineage(id, deps.userId, deps.workspaceId)
    await awaitLineageDeletes(mergedLineage)
    if (!deps.isSameScope()) return null
    if (mergedLineage?.deleted) {
      removedIds.add(id)
      continue
    }
    liveById.set(recreated.id, recreated)
    liveByNormalized.set(normalizeLabel(recreated.label), recreated)
    replacements.set(id, recreated.id)
  }

  // Revalidate every captured tag ID (and any replacement IDs) against
  // explicit deletes that started or completed while creates were awaited.
  let freshServerIds: Set<number> | null = null
  let checkedAmbiguousVersion = ambiguousVersionAtLookup
  for (let pass = 0; pass < 4; pass += 1) {
    await awaitPendingDeletes()
    if (!deps.isSameScope()) return null
    const currentAmbiguousVersion = deps.tracker.getAmbiguousDeleteVersion()
    if (currentAmbiguousVersion <= checkedAmbiguousVersion) break
    checkedAmbiguousVersion = currentAmbiguousVersion
    const latestTags = await deps.fetchLiveTags()
    if (!deps.isSameScope()) return null
    freshServerIds = new Set(latestTags.map((tag) => tag.id))
  }
  for (const id of uniqueIds) {
    if (removedIds.has(id)) continue
    const finalId = replacements.get(id) ?? id
    const lineage =
      deps.tracker.getLineage(finalId, deps.userId, deps.workspaceId) ??
      deps.tracker.getLineage(id, deps.userId, deps.workspaceId)
    await awaitLineageDeletes(lineage)
    if (!deps.isSameScope()) return null
    if (lineage?.deleted || (freshServerIds !== null && !freshServerIds.has(finalId))) {
      replacements.delete(id)
      removedIds.add(id)
    }
  }

  return replacements.size > 0 || removedIds.size > 0 ? { replacements, removedIds } : null
}

/**
 * Resolve picker tag label values back into selected tag IDs and pending new
 * labels for a single card, preserving any recoverable tag ID already selected
 * on that card by its real label without injecting synthetic records into the
 * shared workspace tag store.
 */
export function resolveTagValuesForEntry(
  nextValues: string[],
  liveTags: readonly TagRecord[],
  currentSelectedTagIds: readonly number[],
  resolveRecoverableLabel?: (id: number) => string | null,
): { selectedTagIds: number[]; pendingTagLabels: string[] } {
  const cleanedValues: string[] = []
  const seen = new Set<string>()
  for (const rawValue of nextValues) {
    const value = normalizeLabel(rawValue)
    if (value === "" || seen.has(value)) continue
    seen.add(value)
    cleanedValues.push(value)
  }

  const recoverableByNormalized = new Map<string, number>()
  if (resolveRecoverableLabel) {
    for (const id of currentSelectedTagIds) {
      const label = resolveRecoverableLabel(id)
      if (!label) continue
      const normalized = normalizeLabel(label)
      if (normalized && !recoverableByNormalized.has(normalized)) {
        recoverableByNormalized.set(normalized, id)
      }
    }
  }

  const selectedTagIds: number[] = []
  const pendingTagLabels: string[] = []
  for (const value of cleanedValues) {
    const matchingLive = liveTags.find((tag) => normalizeLabel(tag.label) === value)
    if (matchingLive) {
      if (!selectedTagIds.includes(matchingLive.id)) selectedTagIds.push(matchingLive.id)
      continue
    }
    const matchingRecoverableId = recoverableByNormalized.get(value)
    if (matchingRecoverableId !== undefined) {
      if (!selectedTagIds.includes(matchingRecoverableId)) {
        selectedTagIds.push(matchingRecoverableId)
      }
      continue
    }
    pendingTagLabels.push(value)
  }
  return { selectedTagIds, pendingTagLabels }
}

/**
 * Wait for all registered background writes (pending toolbar taxonomy creates
 * and tracked deletes), including any added while waiting. Aborts promptly if
 * `signal` aborts. Returns `false` if any settled background write failed.
 */
export async function settleBackgroundWrites(
  backgroundWrites: ReadonlySet<Promise<boolean>>,
  signal?: AbortSignal,
): Promise<boolean> {
  let ok = true
  const settled = new Set<Promise<boolean>>()
  for (;;) {
    signal?.throwIfAborted()
    const pending = [...backgroundWrites].filter((promise) => !settled.has(promise))
    if (pending.length === 0) return ok
    for (const promise of pending) settled.add(promise)
    const waitAll = Promise.allSettled(pending)
    const results = signal
      ? await new Promise<PromiseSettledResult<boolean>[]>((resolve, reject) => {
          if (signal.aborted) {
            reject(signal.reason)
            return
          }
          const onAbort = () => reject(signal.reason)
          signal.addEventListener("abort", onAbort, { once: true })
          void waitAll.then(
            (res) => {
              signal.removeEventListener("abort", onAbort)
              resolve(res)
            },
            (err) => {
              signal.removeEventListener("abort", onAbort)
              reject(err)
            },
          )
        })
      : await waitAll
    if (results.some((result) => result.status === "rejected" || result.value === false)) {
      ok = false
    }
  }
}

/**
 * Production preparation boundary for item-group actions (category/workspace
 * moves): settles pending toolbar taxonomy callbacks, waits for in-flight item
 * writes, and flushes all dirty stored open and detached entries before the
 * modal requests a server preview.
 */
export async function prepareGroupActionWrites(
  deps: {
    backgroundWrites: ReadonlySet<Promise<boolean>>
    settlePendingItemWrites: () => Promise<void>
    resumeDeferredCreateLookups?: () => void
    isSameScope: () => boolean
    getOpenItems: () => OpenItemEntry[]
    detachedSaves: ReadonlyMap<OpenItemKey, DetachedSave>
    saveEntry: (key: OpenItemKey, mode: ItemSaveMode) => Promise<boolean>
    persistOpenItems: () => void
  },
  signal?: AbortSignal,
): Promise<void> {
  // Recheck any deferred cleared-draft creates once per preparation attempt so
  // a late POST that committed on the server is reconciled before preview runs.
  deps.resumeDeferredCreateLookups?.()
  // Recheck until settled, matching flushAllPendingSaves, so edits typed and
  // closed while an earlier preparation PATCH is in flight are flushed before
  // preview runs. Untouched new drafts (itemId === null && !needsReconcile)
  // stay local.
  for (let pass = 0; pass < 8; pass += 1) {
    const backgroundOk = await settleBackgroundWrites(deps.backgroundWrites, signal)
    signal?.throwIfAborted()
    if (!backgroundOk) {
      throw new Error("Save the pending note changes before changing this group.")
    }
    await deps.settlePendingItemWrites()
    signal?.throwIfAborted()
    if (!deps.isSameScope()) {
      throw new Error("The active workspace changed. Reopen the group action.")
    }
    const entries = collectSessionFlushEntries(
      deps.getOpenItems(),
      isEntryDirty,
      canSaveEntry,
    ).filter((entry) => entry.itemId !== null || Boolean(entry.needsReconcile))
    const detached = [...deps.detachedSaves].filter(
      ([, entry]) => entry.itemId !== null || Boolean(entry.needsReconcile),
    )
    if (entries.length === 0 && detached.length === 0 && deps.backgroundWrites.size === 0) {
      deps.persistOpenItems()
      return
    }
    const saved = await Promise.all([
      ...entries.map((entry) => deps.saveEntry(entry.key, "flush")),
      ...detached.map(([key]) => deps.saveEntry(key, "flush")),
    ])
    signal?.throwIfAborted()
    if (saved.some((value) => !value)) {
      throw new Error("Save the pending note changes before changing this group.")
    }
  }
  throw new Error("Save the pending note changes before changing this group.")
}
