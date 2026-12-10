import { RequestError } from "@/lib/api"
import { wasItemDeletedByUser } from "@/lib/userDeletedItems"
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

/**
 * Decide how `handleDeleteItem` should treat a caught failure:
 * - `"not_sent"`: failed before `DELETE` was dispatched (e.g. `settlePendingItemWrites`);
 *   safe to unmark and resume detached saves for the item.
 * - `"rejected"`: server returned a definitive 4xx refusal (excluding 404/408), so the
 *   item was not deleted; safe to unmark while preserving the server's error message.
 * - `"ambiguous"`: transport error, timeout, 5xx, or 404 where the delete may have
 *   committed on the server; keep `markItemDeletedByUser` set so no detached PATCH/POST
 *   can recreate the trashed note until the user retries Delete.
 */
export function classifyTrashDeleteFailure(
  deleteRequested: boolean,
  error: unknown,
): "not_sent" | "rejected" | "ambiguous" {
  if (!deleteRequested) return "not_sent"
  if (
    error instanceof RequestError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 404 &&
    error.status !== 408
  ) {
    return "rejected"
  }
  return "ambiguous"
}
