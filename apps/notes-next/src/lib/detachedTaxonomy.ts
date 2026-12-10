import type { TagRecord } from "@lib/db-items"
import { RequestError } from "@/lib/api"
import { collectSessionFlushEntries } from "@/lib/openItemsExit"
import { mergeStartupTags } from "@/lib/startupItems"
import {
  markItemDeletedByUser,
  markItemDeletionConfirmed,
  unmarkItemDeletedByUser,
  wasItemDeletedByUser,
} from "@/lib/userDeletedItems"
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
      const deleted = await execute(() => {
        deleteRequested = true
      })
      if (deleted) {
        markItemDeletionConfirmed(itemId)
      } else if (!deleteRequested) {
        unmarkItemDeletedByUser(itemId)
      }
      return deleted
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
 * tag IDs: fetches the authoritative live tag list, merges it with concurrent
 * local creations/renames/deletes before updating shared tag state, and returns
 * the subset of `tagIds` no longer present on the server so the save engine can
 * drop them, retry saving the note's text with the remaining live tags, and
 * notify the user (never resurrecting deleted tags from the client).
 */
export async function findMissingTagIds(
  tagIds: number[],
  deps: {
    isSameScope: () => boolean
    getTags: () => TagRecord[]
    fetchLiveTags: () => Promise<TagRecord[]>
    setTags: (tags: TagRecord[]) => void
  },
): Promise<Set<number> | null> {
  if (tagIds.length === 0) return null
  const beforeTags = deps.getTags()
  const rawLiveTags = await deps.fetchLiveTags()
  if (!deps.isSameScope()) return null
  const mergedTags = mergeStartupTags(beforeTags, deps.getTags(), rawLiveTags)
  deps.setTags(mergedTags)

  const serverIds = new Set(rawLiveTags.map((tag) => tag.id))
  const missing = new Set<number>()
  for (const id of tagIds) {
    if (!serverIds.has(id)) missing.add(id)
  }
  return missing.size > 0 ? missing : null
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
