import type { ItemRecord } from "@lib/db-items"
import { itemFilingLabel } from "@/lib/itemFiling"
import { acknowledgedForm, serializeItemDraft } from "@/lib/itemDraft"
import { repairOpenEntryTaxonomy, type OpenEntryTaxonomy } from "@/lib/openItemsStorage"
import { closeEntry, type OpenItemsState } from "@/stores/openItems"
import { isEntryDirty } from "@/workspace/shared"

export function mergeStartupItems(before: ItemRecord[], live: ItemRecord[], fresh: ItemRecord[]) {
  const original = new Map(before.map((item) => [item.id, item]))
  const current = new Map(live.map((item) => [item.id, item]))
  const merged = new Map(fresh.map((item) => [item.id, item]))
  for (const item of live) {
    const comparison = merged.get(item.id) ?? original.get(item.id)
    if (!comparison || item.revision > comparison.revision) {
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
  taxonomy: OpenEntryTaxonomy = {},
) {
  let state = live
  const original = new Map(before.openItems.map((entry) => [entry.uid, entry]))
  const records = new Map(items.map((item) => [item.id, item]))
  for (const entry of live.openItems) {
    const start = original.get(entry.uid)
    if (
      !start ||
      start.form !== entry.form ||
      start.baseRevision !== entry.baseRevision ||
      inFlight.has(entry.key)
    )
      continue
    let next = entry
    if (entry.itemId !== null && !isEntryDirty(entry)) {
      const record = records.get(entry.itemId)
      if (!record) {
        state = closeEntry(state, entry.key).state
        continue
      }
      if (entry.baseRevision == null || record.revision > entry.baseRevision) {
        const form = acknowledgedForm(record, entry.form)
        next = {
          ...entry,
          form,
          baseRevision: record.revision,
          baseTimeModified: record.timeModified,
          savedSignature: serializeItemDraft(record.id, form),
          categoryInputValue: itemFilingLabel(record),
          ...(form.description !== entry.form.description
            ? { editorSessionId: entry.editorSessionId + 1 }
            : {}),
        }
      }
    }
    next = repairOpenEntryTaxonomy(next, taxonomy)
    if (next !== entry) {
      state = {
        ...state,
        openItems: state.openItems.map((open) => (open.key === entry.key ? next : open)),
      }
    }
  }
  return state
}
