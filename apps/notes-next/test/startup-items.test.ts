import assert from "node:assert/strict"
import test from "node:test"
import type { ItemRecord } from "@lib/db-items"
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
