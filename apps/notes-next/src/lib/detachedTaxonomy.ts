import { snapshotTextCaptureForm } from "@/lib/itemDraft"
import { wasItemDeletedByUser } from "@/lib/userDeletedItems"
import type { OpenItemEntry, OpenItemKey } from "@/stores/openItems"
import { canSaveEntry } from "@/views/registry"
import { isEntryDirty, type DetachedSave, type ItemSaveMode } from "@/workspace/shared"

export interface TaxonomyTargetDeps {
  getOpenItems: () => OpenItemEntry[]
  detachedSaves: Map<OpenItemKey, DetachedSave>
  patchEntry: (
    key: OpenItemKey,
    patch: Partial<OpenItemEntry> | ((entry: OpenItemEntry) => Partial<OpenItemEntry>),
  ) => void
  persistOpenItems: () => void
  saveEntry: (key: OpenItemKey, mode: ItemSaveMode) => Promise<boolean>
}

function snapshotForDetached(entry: OpenItemEntry): DetachedSave {
  return {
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
  }
}

/**
 * Apply a completed asynchronous toolbar taxonomy creation (tag, category,
 * subcategory, or status) to the target open entry, or carry it through a
 * detached save if the user closed that card while the request was in flight.
 */
export function applyTaxonomyToOpenOrDetached(
  deps: TaxonomyTargetDeps,
  targetKey: OpenItemKey,
  capturedEntry: OpenItemEntry | null,
  applyOpen: (entry: OpenItemEntry) => Partial<OpenItemEntry>,
  applyDetached: (record: DetachedSave) => DetachedSave | null,
) {
  const openItems = deps.getOpenItems()
  const openEntry =
    openItems.find((entry) => entry.key === targetKey) ??
    (capturedEntry ? openItems.find((entry) => entry.uid === capturedEntry.uid) : undefined)
  if (openEntry) {
    deps.patchEntry(openEntry.key, applyOpen)
    return
  }

  let detachedKey: OpenItemKey = targetKey
  let existing = deps.detachedSaves.get(targetKey)
  if (!existing && capturedEntry) {
    const byUid = [...deps.detachedSaves].find(([, record]) => record.uid === capturedEntry.uid)
    if (byUid) {
      ;[detachedKey, existing] = byUid
    }
  }

  const base = existing ?? (capturedEntry ? snapshotForDetached(capturedEntry) : null)
  if (!base) return
  if (base.itemId !== null && wasItemDeletedByUser(base.itemId)) return

  const next = applyDetached(base)
  if (!next) return

  const hasPendingTags = Boolean(next.pendingTagLabels?.length)
  const dirty = isEntryDirty({ ...next, key: detachedKey } as OpenItemEntry)
  if (!dirty && !hasPendingTags) {
    if (existing) {
      deps.detachedSaves.delete(detachedKey)
      deps.persistOpenItems()
    }
    return
  }

  deps.detachedSaves.set(detachedKey, next)
  deps.persistOpenItems()
  if (dirty && canSaveEntry(next)) {
    void deps.saveEntry(detachedKey, "detached")
  }
}
