import type { CategoryRecord, ItemRecord, StatusRecord, TagRecord } from "@lib/db-items"
import { existingFiling, filingLabel, isSameFiling, itemFilingLabel } from "@/lib/itemFiling"
import { acknowledgedForm, serializeItemDraft } from "@/lib/itemDraft"
import { repairOpenEntryTaxonomy, type OpenEntryTaxonomy } from "@/lib/openItemsStorage"
import { normalizeLabel } from "@/lib/strings"
import { closeEntry, type OpenItemEntry, type OpenItemsState } from "@/stores/openItems"
import { isEntryDirty } from "@/workspace/shared"
import { wasItemDeletionConfirmed } from "@/lib/userDeletedItems"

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
  for (const id of merged.keys()) if (wasItemDeletionConfirmed(id)) merged.delete(id)
  return [...merged.values()]
}

/** Preserve additions, removals and completed renames while updating server counts. */
function mergeVocabulary<T extends { id: number; label: string }>(
  before: T[],
  live: T[],
  fresh: T[],
  reconcile?: (original: T | undefined, local: T, server: T) => T,
) {
  const original = new Map(before.map((record) => [record.id, record]))
  const currentIds = new Set(live.map((record) => record.id))
  const merged = new Map(fresh.map((record) => [record.id, record]))
  for (const local of live) {
    const previous = original.get(local.id)
    const server = merged.get(local.id)
    if (!server) {
      if (!previous) merged.set(local.id, local)
      continue
    }
    const next =
      previous && local.label !== previous.label && server.label === previous.label
        ? { ...server, label: local.label }
        : server
    merged.set(local.id, reconcile ? reconcile(previous, local, next) : next)
  }
  for (const id of original.keys()) if (!currentIds.has(id)) merged.delete(id)
  return [...merged.values()].sort((a, b) =>
    a.label.localeCompare(b.label, undefined, { sensitivity: "base" }),
  )
}

export function mergeStartupTags(before: TagRecord[], live: TagRecord[], fresh: TagRecord[]) {
  return mergeVocabulary(before, live, fresh)
}

export function mergeStartupCategories(
  before: CategoryRecord[],
  live: CategoryRecord[],
  fresh: CategoryRecord[],
): CategoryRecord[] {
  // A moved subcategory must disappear from the source and stay in the destination.
  return mergeVocabulary(before, live, fresh, (original, local, server) => ({
    ...server,
    subcategories: mergeVocabulary(
      original?.subcategories ?? [],
      local.subcategories,
      server.subcategories,
    ),
  }))
}

export function mergeStartupStatuses(
  before: StatusRecord[],
  live: StatusRecord[],
  fresh: StatusRecord[],
): StatusRecord[] {
  return mergeVocabulary(before, live, fresh).sort((a, b) => a.position - b.position)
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

/**
 * Reconcile a single open entry against refreshed workspace lists. Never rolls
 * an entry backward to an older server revision, and preserves in-flight
 * `pendingTagLabels` that have not yet landed on the server item.
 */
export function remapOpenEntryAfterRefresh(
  entry: OpenItemEntry,
  itemList: ItemRecord[],
  categoryList: CategoryRecord[],
  statusList: StatusRecord[],
  tagList: TagRecord[],
): Partial<OpenItemEntry> {
  const serverItem =
    entry.itemId === null ? undefined : itemList.find((item) => item.id === entry.itemId)
  if (serverItem && entry.baseRevision != null && serverItem.revision < entry.baseRevision) {
    return {}
  }
  if (serverItem && !isEntryDirty(entry)) {
    const form = acknowledgedForm(serverItem, entry.form)
    const serverTagLabels = new Set(serverItem.tags.map((tag) => normalizeLabel(tag.label)))
    const pendingTagLabels = entry.pendingTagLabels.filter(
      (label) => !serverTagLabels.has(normalizeLabel(label)),
    )
    return {
      form,
      baseRevision: serverItem.revision,
      baseTimeModified: serverItem.timeModified,
      savedSignature: serializeItemDraft(serverItem.id, form),
      categoryInputValue: itemFilingLabel(serverItem),
      pendingTagLabels,
      ...(form.description !== entry.form.description
        ? { editorSessionId: entry.editorSessionId + 1 }
        : {}),
    }
  }

  const current = {
    categoryId: entry.form.selectedCategoryId,
    subcategoryId: entry.form.selectedSubcategoryId,
  }
  const filing = existingFiling(categoryList, current)
  const validStatusId =
    entry.form.selectedStatusId === null ||
    statusList.some((status) => status.id === entry.form.selectedStatusId)
      ? entry.form.selectedStatusId
      : null
  const validTagIds = entry.form.selectedTagIds.filter(
    (id) =>
      tagList.some((tag) => tag.id === id) ||
      (serverItem?.tags.some((tag) => tag.id === id) ?? false),
  )
  if (
    isSameFiling(filing, current) &&
    validStatusId === entry.form.selectedStatusId &&
    validTagIds.length === entry.form.selectedTagIds.length
  ) {
    return {}
  }

  const form = {
    ...entry.form,
    selectedCategoryId: filing.categoryId,
    selectedSubcategoryId: filing.subcategoryId,
    selectedStatusId: validStatusId,
    selectedTagIds: validTagIds,
  }
  return {
    form,
    savedSignature: isEntryDirty(entry)
      ? entry.savedSignature
      : serializeItemDraft(entry.itemId, form),
    categoryInputValue: filingLabel(categoryList, filing),
  }
}
