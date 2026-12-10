import { wasItemDeletedByUser } from "@/lib/userDeletedItems"
import type { OpenItemEntry, OpenItemKey } from "@/stores/openItems"
import { canSaveEntry } from "@/views/registry"
import { isEntryDirty, type DetachedSave, type ItemSaveMode } from "@/workspace/shared"

export interface TaxonomyTargetDeps {
  getOpenItems: () => OpenItemEntry[]
  detachedSaves: Map<OpenItemKey, DetachedSave>
  pendingTaxonomyByUid: Map<string, number>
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
 * Apply a completed asynchronous toolbar taxonomy creation (tag, category,
 * subcategory, or status) to the current open entry or to the authoritative
 * close-time record in `detachedSaves` matched by UID. Never reconstructs a
 * draft from a stale request-time snapshot.
 */
export function applyTaxonomyToOpenOrDetached(
  deps: TaxonomyTargetDeps,
  targetKey: OpenItemKey,
  targetUid: string,
  applyOpen: (entry: OpenItemEntry) => Partial<OpenItemEntry>,
  applyDetached: (record: DetachedSave) => DetachedSave | null,
) {
  const openItems = deps.getOpenItems()
  const openEntry =
    openItems.find((entry) => entry.key === targetKey && entry.uid === targetUid) ??
    openItems.find((entry) => entry.uid === targetUid)
  if (openEntry) {
    deps.patchEntry(openEntry.key, applyOpen)
    return
  }

  const found = findDetachedEntry(deps.detachedSaves, targetKey, targetUid)
  if (!found) return
  const [detachedKey, existing] = found
  if (existing.itemId !== null && wasItemDeletedByUser(existing.itemId)) return

  const next = applyDetached(existing)
  if (!next) return

  const hasPending =
    Boolean(next.pendingTagLabels?.length) || (deps.pendingTaxonomyByUid.get(targetUid) ?? 0) > 0
  const dirty = isEntryDirty({ ...next, key: detachedKey } as OpenItemEntry)
  if (!dirty && !hasPending) {
    deps.detachedSaves.delete(detachedKey)
    deps.persistOpenItems()
    return
  }

  deps.detachedSaves.set(detachedKey, next)
  deps.persistOpenItems()
  if (dirty && canSaveEntry(next)) {
    void deps.saveEntry(detachedKey, "detached")
  }
}

/**
 * Release a pending taxonomy counter for `targetUid` and drop any clean
 * close-time detached placeholder that no longer has pending writes.
 */
export function releasePendingTaxonomy(
  deps: TaxonomyTargetDeps,
  targetKey: OpenItemKey,
  targetUid: string,
) {
  const remaining = decrementPendingTaxonomy(deps.pendingTaxonomyByUid, targetUid)
  if (remaining > 0) return
  const found = findDetachedEntry(deps.detachedSaves, targetKey, targetUid)
  if (!found) return
  const [detachedKey, record] = found
  if (record.pendingTagLabels?.length) return
  if (isEntryDirty({ ...record, key: detachedKey } as OpenItemEntry)) return
  deps.detachedSaves.delete(detachedKey)
  deps.persistOpenItems()
}
