import { toInstant } from "@/lib/dates"
import { itemDraftRequest } from "@/capabilities/draftParts"
import type { ItemRecord } from "@lib/db-items"
import { itemToFormState, type TextCaptureFormState } from "@/types/items"
import type { ItemRef } from "@/stores/openItems"

export const snapshotTextCaptureForm = (form: TextCaptureFormState): TextCaptureFormState => ({
  ...form,
  selectedTagIds: [...form.selectedTagIds],
})

/**
 * Stable string identifying exactly what would be persisted. Comparing this
 * against an entry's `savedSignature` is the dirty check, so it must include
 * the note id: a draft's signature changes when its first save assigns one,
 * and the saved signature has to be recomputed with the new id at that moment
 * or the entry reads as permanently dirty.
 */
export const serializeItemDraft = (itemId: ItemRef | null, form: TextCaptureFormState) =>
  JSON.stringify({ itemId, ...itemDraftRequest(form) })

const wireFields = (form: TextCaptureFormState) => ({
  ...itemDraftRequest(form),
  timeDue: form.dueExpanded ? toInstant(form.timeDue) : null,
  timeRemind: form.remindExpanded ? toInstant(form.timeRemind) : null,
})

export const itemRequestBody = (form: TextCaptureFormState, workspaceId: number) => ({
  workspaceId,
  ...wireFields(form),
})

/**
 * The body of a create. It names the uid the new item takes, which makes the request
 * safe to send again: the server stores one item for one uid.
 */
export const newItemRequestBody = (
  form: TextCaptureFormState,
  workspaceId: number,
  uid: string,
) => ({
  uid,
  ...itemRequestBody(form, workspaceId),
})

// The persisted signature contains the display values the user actually edited.
// Compare those before converting schedule controls to wire instants (they show minutes).
export function editedItemFields(
  form: TextCaptureFormState,
  savedSignature: string | null,
  pendingFields: readonly string[] = [],
) {
  let baseline: Record<string, unknown> = {}
  try {
    baseline = JSON.parse(savedSignature ?? "{}") ?? {}
  } catch {
    // A legacy signature can be compared conservatively to the full draft.
  }
  const display = itemDraftRequest(form)
  const wire: Record<string, unknown> = wireFields(form)
  const fields: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(display)) {
    if (
      !pendingFields.includes(key) &&
      key === "description" &&
      typeof baseline[key] === "string" &&
      String(value).trim() === baseline[key].trim()
    )
      continue
    if (pendingFields.includes(key) || JSON.stringify(value) !== JSON.stringify(baseline[key]))
      fields[key] = wire[key]
  }
  if ("timeStart" in fields || "timeEnd" in fields) {
    fields.timeStart = wire.timeStart
    fields.timeEnd = wire.timeEnd
  }
  if ("categoryId" in fields || "subcategoryId" in fields) {
    fields.categoryId = wire.categoryId
    fields.subcategoryId = wire.subcategoryId
  }
  return fields
}

export function storedItemFields(item: ItemRecord): Record<string, unknown> {
  return {
    ...itemDraftRequest(itemToFormState(item)),
    description: item.description?.trim() || null,
    timeStart: item.timeStart,
    timeEnd: item.timeEnd,
    entryDate: item.entryDate,
    timeDue: item.timeDue,
    timeRemind: item.timeRemind,
  }
}

export function differingItemFields(fields: Record<string, unknown>, item: ItemRecord) {
  const stored = storedItemFields(item)
  return Object.keys(fields).filter((key) => {
    const value = key === "description" ? String(fields[key] ?? "").trim() || null : fields[key]
    return JSON.stringify(value) !== JSON.stringify(stored[key])
  })
}

export function acknowledgedForm(item: ItemRecord, draft: TextCaptureFormState) {
  const form = itemToFormState(item)
  if (form.description === draft.description.trim()) form.description = draft.description
  if (!item.timeStart) form.timeBlockKnown = draft.timeBlockKnown
  return form
}

// Copy the controls the user changed onto the server result, preserving all other fields.
export function rebaseDraft(
  item: ItemRecord,
  draft: TextCaptureFormState,
  changed: Record<string, unknown>,
) {
  const form = acknowledgedForm(item, draft)
  if ("description" in changed) form.description = draft.description
  if ("statusId" in changed) form.selectedStatusId = draft.selectedStatusId
  if ("categoryId" in changed) {
    form.selectedCategoryId = draft.selectedCategoryId
    form.selectedSubcategoryId = draft.selectedSubcategoryId
  }
  if ("tagIds" in changed) form.selectedTagIds = draft.selectedTagIds
  if ("timeDue" in changed)
    Object.assign(form, { timeDue: draft.timeDue, dueExpanded: draft.dueExpanded })
  if ("timeRemind" in changed)
    Object.assign(form, { timeRemind: draft.timeRemind, remindExpanded: draft.remindExpanded })
  if ("timeStart" in changed)
    Object.assign(form, {
      timeStart: draft.timeStart,
      timeEnd: draft.timeEnd,
      timeBlockKnown: draft.timeBlockKnown,
    })
  if ("entryDate" in changed) form.entryDate = draft.entryDate
  return form
}
