import assert from "node:assert/strict"
import test from "node:test"
import type { ItemRecord } from "@lib/db-items"
import { NO_FILING } from "../src/lib/itemFiling"
import { mergeStartupItems, refreshOpenEntries } from "../src/lib/startupItems"
import {
  closeEntry,
  createEmptyOpenItemsState,
  openExistingItem,
  openNewDraft,
  patchEntry,
} from "../src/stores/openItems"

const item = (id: number, revision: number): ItemRecord => ({
  id,
  uid: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
  revision,
  lastSaveId: null,
  workspaceId: 1,
  description: `revision ${revision}`,
  category: null,
  subcategory: null,
  status: null,
  tags: [],
  timeDue: null,
  timeRemind: null,
  timeStart: null,
  timeEnd: null,
  entryDate: null,
  timeModified: "2026-01-01T00:00:00Z",
  timeCreated: "2026-01-01T00:00:00Z",
})

test("late startup keeps a local save, keystrokes, in-flight write, closed item and new active draft", () => {
  const items = [1, 2, 3, 4, 5].map((id) => item(id, 1))
  let start = createEmptyOpenItemsState()
  for (const record of items) start = openExistingItem(start, record).state
  const key = (id: number) => start.openItems.find((entry) => entry.itemId === id)!.key
  const first = start.openItems.find((entry) => entry.itemId === 1)!
  let live = patchEntry(start, key(1), {
    baseRevision: 2,
    form: { ...first.form, description: "more typing" },
  })
  live = closeEntry(live, key(4)).state
  live = openNewDraft(live, {}).state
  const local = [item(1, 2), items[1]!, items[2]!, { ...items[4]! }, item(6, 1)]
  const merged = mergeStartupItems(items, local, [item(1, 1), item(2, 2), item(3, 2), item(4, 2)])
  assert.equal(merged.find((record) => record.id === 1)?.revision, 2)
  assert.equal(
    merged.some((record) => record.id === 4),
    false,
  )
  assert.equal(
    merged.some((record) => record.id === 6),
    true,
  )
  const ring = refreshOpenEntries(start, live, merged, new Map([[key(3), Promise.resolve()]]))
  const entry = (id: number) => ring.openItems.find((entry) => entry.itemId === id)
  assert.equal(entry(1)?.form.description, "more typing")
  assert.equal(entry(1)?.baseRevision, 2)
  assert.equal(entry(2)?.baseRevision, 2)
  assert.equal(entry(3)?.baseRevision, 1)
  assert.equal(entry(4), undefined)
  assert.equal(entry(5), undefined)
  assert.equal(ring.activeKey, live.activeKey)
})

test("fresh startup repairs stale vocabulary in a draft restored from cache", () => {
  const state = openNewDraft(createEmptyOpenItemsState(), {
    categoryId: 10,
    subcategoryId: 11,
    categoryLabel: "deleted",
    tagIds: [13, 14],
    statusId: 15,
  }).state
  const entry = state.openItems[0]!
  const live = patchEntry(state, entry.key, { form: { ...entry.form, description: "my draft" } })
  const refreshed = refreshOpenEntries(live, live, [], new Map(), {
    existingFiling: () => NO_FILING,
    tagExists: (id) => id === 14,
    statusExists: () => false,
    filingLabel: () => "",
  }).openItems[0]!

  assert.equal(refreshed.form.description, "my draft")
  assert.equal(refreshed.form.selectedCategoryId, null)
  assert.equal(refreshed.form.selectedSubcategoryId, null)
  assert.equal(refreshed.form.selectedStatusId, null)
  assert.deepEqual(refreshed.form.selectedTagIds, [14])
  assert.equal(refreshed.categoryInputValue, "")
})

test("startup refresh bumps editorSessionId when newer server text replaces a mounted background card", () => {
  const noteA = item(1, 1)
  const noteB = item(2, 1)
  let start = openExistingItem(createEmptyOpenItemsState(), noteB).state
  start = openExistingItem(start, noteA).state
  const backgroundBefore = start.openItems.find((entry) => entry.itemId === 2)!
  assert.equal(start.activeKey, start.openItems.find((entry) => entry.itemId === 1)!.key)

  const serverB = { ...item(2, 2), description: "updated on another tab" }
  const refreshed = refreshOpenEntries(start, start, [noteA, serverB], new Map())
  const backgroundAfter = refreshed.openItems.find((entry) => entry.itemId === 2)!

  assert.equal(backgroundAfter.baseRevision, 2)
  assert.equal(backgroundAfter.form.description, "updated on another tab")
  assert.equal(backgroundAfter.uid, backgroundBefore.uid, "entry identity stays stable for date inputs")
  assert.equal(backgroundAfter.editorSessionId, backgroundBefore.editorSessionId + 1)

  // Editing from the remounted session builds on the refreshed text against revision 2.
  const edited = patchEntry(refreshed, backgroundAfter.key, {
    form: { ...backgroundAfter.form, description: `${backgroundAfter.form.description}\nmore` },
  })
  assert.equal(
    edited.openItems.find((entry) => entry.itemId === 2)?.form.description,
    "updated on another tab\nmore",
  )
})
