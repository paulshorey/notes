import assert from "node:assert/strict"
import test from "node:test"
import type { ItemRecord } from "@lib/db-items"
import { createSaveAttempts } from "../src/lib/saveAttempts"
import { createSaveEngine } from "../src/lib/saveEngine"
import { useItemsAppStore } from "../src/stores/itemsAppStore"
import type { OpenItemEntry } from "../src/stores/openItems"
import { canSaveEntry } from "../src/views/registry"
import { isEntryDirty } from "../src/workspace/shared"

const item = (id: number): ItemRecord => ({
  id,
  uid: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
  workspaceId: 1,
  category: null,
  subcategory: null,
  status: null,
  tags: [],
  description: `note ${id}`,
  timeStart: null,
  timeEnd: null,
  entryDate: null,
  timeDue: null,
  timeRemind: null,
  revision: 1,
  lastSaveId: null,
  timeCreated: "2026-01-01T00:00:00.000Z",
  timeModified: "2026-01-01T00:00:00.000Z",
})

const store = () => useItemsAppStore.getState()
const viewOf = (itemId: number) => store().openItems.find((entry) => entry.itemId === itemId)?.view

const reset = () => {
  store().setBeforeViewClaim(null)
  store().setActiveView("note", true)
  store().resetDefaultState()
}

test("an entry belongs to the view it is opened in", () => {
  reset()
  store().openExistingItem(item(1))
  assert.equal(viewOf(1), "note")

  store().setActiveView("task", false)
  assert.equal(viewOf(1), "note", "a view that opens its editor on demand leaves the active entry")

  store().openExistingItem(item(2))
  assert.equal(viewOf(2), "task", "opening an item hands it to the view on screen")
  assert.equal(viewOf(1), "note")

  store().activateEntry("note:1")
  assert.equal(viewOf(1), "task", "activating an entry is opening it here")
})

test("an entry that becomes active by itself is taken only by a view that shows it", () => {
  reset()
  store().openExistingItem(item(1))
  store().setActiveView("task", false)
  store().openExistingItem(item(2))
  store().closeEntry("note:2")
  assert.equal(store().activeKey, "note:1")
  assert.equal(viewOf(1), "note", "closing a neighbor does not hand the entry to Tasks")

  store().openExistingItem(item(3))
  assert.equal(viewOf(3), "task")
  store().setActiveView("note", true)
  assert.equal(viewOf(3), "note", "Notes shows the active entry, so it takes it over")
})

test("the engine is asked about pending edits before another view takes an entry", () => {
  reset()
  const offered: Array<Pick<OpenItemEntry, "key" | "view">> = []
  store().setBeforeViewClaim((entry) => {
    offered.push({ key: entry.key, view: entry.view })
    return {}
  })

  store().openExistingItem(item(1))
  assert.deepEqual(offered, [], "nothing to ask when the view does not change")

  store().setActiveView("task", false)
  assert.deepEqual(offered, [], "a view that leaves the active entry alone takes nothing")

  store().activateEntry("note:1")
  assert.deepEqual(offered, [{ key: "note:1", view: "note" }], "asked with its outgoing view")

  store().activateEntry("note:1")
  assert.equal(offered.length, 1, "an entry already in this view is not asked about again")

  store().resetDefaultState()
  assert.equal(store().activeViewKind, "task", "a session reset keeps the view on screen")
  assert.notEqual(store().beforeViewClaim, null, "and the engine's hook")
  reset()
})

const tick = async () => {
  await Promise.resolve()
  await Promise.resolve()
}

test("an entry changes view only after its pending save succeeds", async () => {
  reset()
  store().openExistingItem(item(1))
  store().setActiveView("task", false)

  let settle: (saved: boolean) => void = () => undefined
  const waiting = () => ({ wait: new Promise<boolean>((resolve) => (settle = resolve)) })
  store().setBeforeViewClaim(waiting)
  store().activateEntry("note:1")
  assert.equal(viewOf(1), "note", "the outgoing rule still applies while the save runs")
  assert.deepEqual(store().pendingViewClaim, { key: "note:1", view: "task" })
  settle(false)
  await tick()
  assert.equal(viewOf(1), "note", "a failed save keeps the entry under the rule it was made by")
  assert.notEqual(store().pendingViewClaim, null, "and the hand-over keeps waiting")

  store().finishViewClaim("note:2")
  assert.equal(viewOf(1), "note", "another entry's save completes nothing")
  store().finishViewClaim("note:1")
  assert.equal(viewOf(1), "task", "a later successful save completes the hand-over")
  assert.equal(store().pendingViewClaim, null)

  // The user moved on before the save landed: the hand-over is no longer wanted.
  store().setBeforeViewClaim(() => ({}))
  store().setActiveView("note", true)
  assert.equal(viewOf(1), "note")
  store().setActiveView("task", false)
  store().setBeforeViewClaim(waiting)
  store().activateEntry("note:1")
  store().setBeforeViewClaim(() => ({}))
  store().setActiveView("note", true)
  settle(true)
  await tick()
  assert.equal(
    viewOf(1),
    "note",
    "a late save does not hand the entry to a view no longer on screen",
  )
  assert.equal(store().pendingViewClaim, null)
  reset()
})

test("every open or activation is an open request, even for the active entry", () => {
  reset()
  const before = store().openRequestCount
  store().openExistingItem(item(1))
  store().activateEntry("note:1")
  store().openExistingItem(item(1))
  store().openNewDraft()
  assert.equal(store().openRequestCount, before + 4)
  store().closeEntry("note:1")
  assert.equal(store().openRequestCount, before + 4, "closing an entry is not opening one")
  reset()
})

test("closing the sole open entry counts as an open request in Notes, but not in Tasks", () => {
  reset()
  store().setActiveView("note", true)
  store().openExistingItem(item(1))
  const beforeNotes = store().openRequestCount

  store().closeEntry("note:1")

  assert.equal(store().openItems.length, 1)
  assert.equal(store().openItems[0]?.itemId, null)
  assert.equal(store().openItems[0]?.autofocus, true)
  assert.equal(store().openRequestCount, beforeNotes + 1)

  // In Tasks (`alwaysShowsEditor: false`), closing the sole blank draft must not bump
  // `openRequestCount`, or the task editor modal would immediately reopen.
  reset()
  store().setActiveView("task", false)
  store().openNewDraft()
  const draftKey = store().activeKey!
  const beforeTasks = store().openRequestCount

  store().closeEntry(draftKey)

  assert.equal(store().openItems.length, 1)
  assert.equal(store().openRequestCount, beforeTasks)
  reset()
})

test("a draft is created by the rule of the view it was opened in", () => {
  reset()
  store().openNewDraft()
  const draft = store().openItems[0]!
  const dated = { ...draft.form, dueExpanded: true, timeDue: "2026-03-04T10:30" }
  assert.equal(draft.view, "note")
  assert.equal(canSaveEntry({ ...draft, form: dated }), false, "Notes starts a note from text")

  store().setActiveView("task", false)
  store().activateEntry(draft.key)
  const taken = store().openItems.find((entry) => entry.key === draft.key)!
  assert.equal(taken.view, "task")
  assert.equal(canSaveEntry({ ...taken, form: dated }), false, "and so does Tasks")
  assert.equal(canSaveEntry({ ...taken, form: { ...dated, description: "x" } }), true)
  reset()
})

test("closing into a previous note leaves the last explicit editor focus request untouched", () => {
  reset()
  store().openExistingItem(item(1))
  const first = store().openItems[0]!
  store().openExistingItem(item(2))
  const second = store().openItems[0]!
  const requestCount = store().openRequestCount
  const secondRequest = { uid: second.uid, activatedAt: second.lastActivatedAt, view: "note" }
  assert.deepEqual(store().pendingEditorFocus, secondRequest)

  store().closeEntry(second.key)
  assert.equal(store().activeKey, first.key)
  assert.equal(store().openRequestCount, requestCount)
  assert.deepEqual(store().pendingEditorFocus, secondRequest)

  store().activateEntry(first.key)
  const reactivated = store().openItems[0]!
  assert.deepEqual(store().pendingEditorFocus, {
    uid: first.uid,
    activatedAt: reactivated.lastActivatedAt,
    view: "note",
  })
  reset()
})

test("a pending editor focus request survives mounting delays, is used once, and stays in its view", () => {
  reset()
  store().setActiveView("task", false)
  store().openNewDraft()
  const entry = store().openItems[0]!

  store().setSearchQuery("changes during a lazy mount")
  assert.equal(store().takeEditorFocusRequest(entry.uid, entry.lastActivatedAt, "note"), false)
  assert.equal(store().takeEditorFocusRequest(entry.uid, entry.lastActivatedAt, "task"), true)
  assert.equal(store().takeEditorFocusRequest(entry.uid, entry.lastActivatedAt, "task"), false)

  store().openNewDraft()
  const reused = store().openItems[0]!
  assert.equal(reused.uid, entry.uid)
  assert.equal(
    store().takeEditorFocusRequest(reused.uid, reused.lastActivatedAt, "task"),
    true,
  )

  store().openNewDraft()
  const pending = store().openItems[0]!
  store().setActiveView("note", true)
  assert.equal(store().takeEditorFocusRequest(pending.uid, pending.lastActivatedAt, "note"), false)
  store().setActiveView("task", false)
  assert.equal(store().takeEditorFocusRequest(pending.uid, pending.lastActivatedAt, "task"), false)
  reset()
})

test("activateEntry commits the ring before beforeViewClaim so in-flight save state survives clearing and Recent switch", async () => {
  reset()
  const replies: (Response | Promise<Response>)[] = []
  const requests: { method: string | undefined; body: Record<string, unknown> }[] = []
  const engine = createSaveEngine({
    fetch: async (_url, init) => {
      requests.push({
        method: init?.method ?? "GET",
        body: JSON.parse(String(init?.body ?? "{}")),
      })
      const reply = replies.shift()
      assert.ok(reply, "unexpected request")
      return reply
    },
    timeoutSignal: () => new AbortController().signal,
    getUser: () => ({ id: 1 }),
    getWorkspaceId: () => 1,
    getOpenItems: () => store().openItems,
    isGroupDialogOpen: () => false,
    detachedSaves: new Map(),
    saveInFlight: new Map(),
    directWrites: new Set(),
    queuedAutosaveKeys: new Set(),
    groupDeferredSaveKeys: new Set(),
    exitKeepaliveKeys: new Set(),
    attempts: createSaveAttempts(),
    failedSignatures: new Map(),
    patchEntry: (key, patch) => store().patchEntry(key, patch),
    persistOpenItems: () => {},
    finishViewClaim: (key) => store().finishViewClaim(key),
    mergeSavedItem: () => {},
    forgetDeletedItem: () => {},
    scheduleTaxonomyRefresh: () => {},
    setErrorMessage: () => {},
    setStatusMessage: () => {},
  })

  // Create a dirty draft in the task view, then switch to note view with another note active.
  store().setActiveView("task", false)
  store().openNewDraft()
  const taskDraftKey = store().activeKey!
  const taskDraftUid = store().openItems.find((entry) => entry.key === taskDraftKey)!.uid
  store().patchEntryForm(taskDraftKey, (form) => ({ ...form, description: "task draft text" }))

  store().openExistingItem(item(1))
  store().setActiveView("note", true)
  store().setBeforeViewClaim((entry) =>
    isEntryDirty(entry) && canSaveEntry(entry)
      ? { wait: engine.saveEntry(entry.key, "flush") }
      : {},
  )

  let releaseCreate!: (reply: Response) => void
  replies.push(
    new Promise((resolve) => {
      releaseCreate = resolve
    }),
  )

  // Select the background task draft in Notes: beforeViewClaim starts POST synchronously.
  store().activateEntry(taskDraftKey)
  const focused = store().openItems.find((entry) => entry.key === taskDraftKey)!
  assert.equal(
    focused.saveStatus,
    "saving",
    "activateEntry must not overwrite saveStatus set by beforeViewClaim",
  )
  assert.equal(
    focused.needsReconcile,
    true,
    "activateEntry must not overwrite needsReconcile set by beforeViewClaim",
  )

  // Clear the draft while POST is still pending, then switch away via Recent (activateEntry).
  store().patchEntryForm(taskDraftKey, (form) => ({ ...form, description: "" }))
  store().activateEntry("note:1")
  assert.ok(
    store().openItems.some((entry) => entry.key === taskDraftKey),
    "cleared draft with in-flight POST must not be silently discarded",
  )

  // Delayed POST succeeds, attaching itemId 99; subsequent flush deletes the cleared item.
  const created: ItemRecord = {
    ...item(99),
    uid: taskDraftUid,
    description: "task draft text",
    revision: 1,
  }
  releaseCreate(Response.json({ item: created }, { status: 201 }))
  replies.push(Response.json({ deleted: true }, { status: 200 }))
  assert.equal(await engine.flushAllPendingSaves(), true)
  assert.deepEqual(
    requests.map((r) => r.method),
    ["POST", "DELETE"],
  )
  assert.equal(requests[1]?.body.itemId, 99)
  assert.equal(requests[1]?.body.expectedRevision, 1)
  reset()
})

test("sidebar and Recent switch the active editor and release only an untouched draft", () => {
  reset()
  store().setActiveView("note", true)
  store().openExistingItem(item(2))
  store().openExistingItem(item(1))
  const note2Before = store().openItems.find((entry) => entry.key === "note:2")!.lastActivatedAt
  store().openNewDraft()
  const beforeSidebar = store().openRequestCount
  store().openExistingItem(item(2))
  assert.equal(store().activeKey, "note:2")
  assert.equal(store().openItems.length, 2)
  assert.equal(store().openRequestCount, beforeSidebar + 1)
  assert.ok(
    store().openItems.find((entry) => entry.key === "note:2")!.lastActivatedAt > note2Before,
  )

  store().openNewDraft()
  const beforeRecent = store().openRequestCount
  store().activateEntry("note:1")
  assert.equal(store().activeKey, "note:1")
  assert.equal(store().openItems.length, 2)
  assert.equal(store().openRequestCount, beforeRecent + 1)

  store().openNewDraft()
  const draftKey = store().activeKey!
  store().patchEntryForm(draftKey, (form) => ({ ...form, description: "unfinished" }))
  store().activateEntry("note:2")
  store().closeEntry("note:2")
  assert.equal(store().activeKey, draftKey)
  assert.equal(
    store().openItems.find((entry) => entry.key === draftKey)?.form.description,
    "unfinished",
  )
  reset()
})
