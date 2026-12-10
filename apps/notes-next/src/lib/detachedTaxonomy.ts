import type { TagRecord } from "@lib/db-items"
import { RequestError } from "@/lib/api"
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

export interface CreatedTagLabelRecord {
  userId: number
  workspaceId: number
  label: string
}

/**
 * Drop all recovery records for `label` in the given workspace — including both
 * original and previously recovered replacement IDs — so an explicit tag delete
 * cannot be undone by another card's stale tag ID.
 */
export function forgetDeletedTagLabel(
  createdTagLabels: Map<number, CreatedTagLabelRecord>,
  userId: number,
  workspaceId: number,
  label: string,
): void {
  const normalized = normalizeLabel(label)
  for (const [id, record] of createdTagLabels) {
    if (
      record.userId === userId &&
      record.workspaceId === workspaceId &&
      normalizeLabel(record.label) === normalized
    ) {
      createdTagLabels.delete(id)
    }
  }
}

/**
 * Recreate any tags originally created by this client in the current workspace
 * that were pruned by a concurrent workspace cleanup (for example trashing an
 * unrelated note) before an item save could link them.
 */
export async function recoverPrunedTagIds(
  tagIds: number[],
  deps: {
    userId: number
    workspaceId: number
    createdTagLabels: Map<number, CreatedTagLabelRecord>
    deletingTagLabels?: ReadonlySet<string>
    isSameScope: () => boolean
    fetchLiveTags: () => Promise<TagRecord[]>
    setTags: (tags: TagRecord[]) => void
    createTag: (label: string) => Promise<TagRecord | null>
  },
): Promise<Map<number, number> | null> {
  const isRecoverableCandidate = (id: number) => {
    const record = deps.createdTagLabels.get(id)
    if (!record || record.userId !== deps.userId || record.workspaceId !== deps.workspaceId) {
      return null
    }
    if (deps.deletingTagLabels?.has(normalizeLabel(record.label))) return null
    return record
  }

  const candidates: Array<{ id: number; label: string }> = []
  for (const id of tagIds) {
    const record = isRecoverableCandidate(id)
    if (record) candidates.push({ id, label: record.label })
  }
  if (candidates.length === 0) return null

  const liveTags = await deps.fetchLiveTags()
  if (!deps.isSameScope()) return null
  deps.setTags(liveTags)

  const liveById = new Set(liveTags.map((tag) => tag.id))
  const liveByNormalized = new Map(liveTags.map((tag) => [normalizeLabel(tag.label), tag]))
  const replacements = new Map<number, number>()

  for (const candidate of candidates) {
    if (liveById.has(candidate.id)) continue
    // Re-check after awaiting the live tag list so an explicit tag deletion
    // that started or completed while we waited is never undone.
    if (!isRecoverableCandidate(candidate.id)) continue
    const normalized = normalizeLabel(candidate.label)
    const existing = liveByNormalized.get(normalized)
    const recreated = existing ?? (await deps.createTag(candidate.label))
    if (!deps.isSameScope() || !isRecoverableCandidate(candidate.id)) continue
    if (!recreated) continue
    deps.createdTagLabels.set(recreated.id, {
      userId: deps.userId,
      workspaceId: deps.workspaceId,
      label: recreated.label,
    })
    liveByNormalized.set(normalized, recreated)
    replacements.set(candidate.id, recreated.id)
  }

  return replacements.size > 0 ? replacements : null
}
