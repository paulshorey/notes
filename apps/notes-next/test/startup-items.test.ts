import assert from "node:assert/strict"
import test from "node:test"
import type { ItemRecord } from "@lib/db-items"
import { NO_FILING } from "../src/lib/itemFiling"
import {
  mergeStartupItems,
  refreshOpenEntries,
  remapOpenEntryAfterRefresh,
} from "../src/lib/startupItems"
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

test("stale cleanup refresh does not roll back a newer saved revision in the list or mounted editor", () => {
  const noteA1 = { ...item(1, 1), description: "first version" }
  const noteB1 = { ...item(2, 1), description: "trashed note" }
  const beforeCleanup = [noteA1, noteB1]

  // Note A autosaves to revision 2 while note B's Trash cleanup bootstrap (holding A at rev 1) is in flight.
  const noteA2 = { ...item(1, 2), description: "saved version" }
  let state = openExistingItem(createEmptyOpenItemsState(), noteA2).state
  const entryBefore = state.openItems[0]!

  const liveAfterSave = [noteA2]
  const staleBootstrapItems = [noteA1]
  const merged = mergeStartupItems(beforeCleanup, liveAfterSave, staleBootstrapItems)
  assert.equal(merged.length, 1)
  assert.equal(merged[0]?.revision, 2)
  assert.equal(merged[0]?.description, "saved version")

  // Even if raw stale items reach remapOpenEntryAfterRefresh directly, revision < baseRevision is ignored.
  const patchFromStale = remapOpenEntryAfterRefresh(entryBefore, staleBootstrapItems, [], [], [])
  assert.deepEqual(patchFromStale, {})

  const patchFromMerged = remapOpenEntryAfterRefresh(entryBefore, merged, [], [], [])
  state = patchEntry(state, entryBefore.key, patchFromMerged)
  const entryAfter = state.openItems[0]!
  assert.equal(entryAfter.baseRevision, 2)
  assert.equal(entryAfter.form.description, "saved version")
  assert.equal(entryAfter.editorSessionId, entryBefore.editorSessionId)
})

test("cleanup refresh preserves in-flight pendingTagLabels on a clean open card until attached on server", () => {
  const noteA = item(1, 1)
  let state = openExistingItem(createEmptyOpenItemsState(), noteA).state
  const key = state.openItems[0]!.key
  state = patchEntry(state, key, { pendingTagLabels: ["Urgent", "Done"] })

  const refreshedServerA: ItemRecord = {
    ...noteA,
    tags: [{ id: 5, label: "done" }],
  }
  const patch = remapOpenEntryAfterRefresh(
    state.openItems[0]!,
    [refreshedServerA],
    [],
    [],
    [{ id: 5, workspaceId: 1, label: "done", itemCount: 1, lastUsedAt: null }],
  )
  state = patchEntry(state, key, patch)
  assert.deepEqual(state.openItems[0]?.pendingTagLabels, ["Urgent"])
  assert.deepEqual(state.openItems[0]?.form.selectedTagIds, [5])
})

test("cleanup refresh preserves a whitespace-only edit and editorSessionId on an equivalent clean card", () => {
  const noteA = { ...item(1, 1), description: "original" }
  let state = openExistingItem(createEmptyOpenItemsState(), noteA).state
  const key = state.openItems[0]!.key
  const sessionBefore = state.openItems[0]!.editorSessionId
  // Whitespace-only difference stays clean (same trimmed signature as saved).
  state = patchEntry(state, key, (entry) => ({
    form: { ...entry.form, description: "original  \n" },
  }))

  const patch = remapOpenEntryAfterRefresh(state.openItems[0]!, [noteA], [], [], [])
  state = patchEntry(state, key, patch)
  assert.equal(state.openItems[0]?.form.description, "original  \n")
  assert.equal(state.openItems[0]?.editorSessionId, sessionBefore)
})
