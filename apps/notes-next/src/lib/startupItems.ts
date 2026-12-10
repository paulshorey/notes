import type { ItemRecord } from "@lib/db-items"
import { itemToFormState } from "@/types/items"
import { itemFilingLabel } from "@/lib/itemFiling"
import { serializeItemDraft } from "@/lib/itemDraft"
import { closeEntry, type OpenItemsState } from "@/stores/openItems"
import { isEntryDirty } from "@/workspace/shared"

export function mergeStartupItems(before: ItemRecord[], live: ItemRecord[], fresh: ItemRecord[]) {
  const original = new Map(before.map((item) => [item.id, item]))
  const current = new Map(live.map((item) => [item.id, item]))
  const merged = new Map(fresh.map((item) => [item.id, item]))
  for (const item of live) {
    const remote = merged.get(item.id)
    if (remote ? item.revision > remote.revision : original.get(item.id) !== item) {
      merged.set(item.id, item)
    }
  }
  for (const id of original.keys()) if (!current.has(id)) merged.delete(id)
  return [...merged.values()]
}

export function refreshOpenEntries(
  before: OpenItemsState,
  live: OpenItemsState,
  items: ItemRecord[],
  inFlight: ReadonlyMap<string, unknown>,
) {
  let state = live
  const original = new Map(before.openItems.map((entry) => [entry.uid, entry]))
  const records = new Map(items.map((item) => [item.id, item]))
  for (const entry of live.openItems) {
    const start = original.get(entry.uid)
    if (
      !start ||
      entry.itemId === null ||
      start.form !== entry.form ||
      start.baseRevision !== entry.baseRevision ||
      isEntryDirty(entry) ||
      inFlight.has(entry.key)
    )
      continue
    const record = records.get(entry.itemId)
    if (!record) {
      state = closeEntry(state, entry.key).state
    } else if (entry.baseRevision == null || record.revision > entry.baseRevision) {
      const form = itemToFormState(record)
      state = {
        ...state,
        openItems: state.openItems.map((open) =>
          open.key === entry.key
            ? {
                ...open,
                form,
                baseRevision: record.revision,
                baseTimeModified: record.timeModified,
                savedSignature: serializeItemDraft(record.id, form),
                categoryInputValue: itemFilingLabel(record),
              }
            : open,
        ),
      }
    }
  }
  return state
}
