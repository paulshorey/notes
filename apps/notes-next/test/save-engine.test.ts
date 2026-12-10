import assert from "node:assert/strict"
import test from "node:test"
import type { CategoryRecord, ItemRecord, StatusRecord, TagRecord } from "@lib/db-items"
import { RequestError } from "../src/lib/api"
import {
  applyTaxonomyToOpenOrDetached,
  findMissingTagIds,
  incrementPendingTaxonomy,
  prepareGroupActionWrites,
  pruneDeletedTagsFromDetachedSaves,
  releasePendingTaxonomy,
  runTrackedDelete,
  runTrackedTaxonomy,
} from "../src/lib/detachedTaxonomy"
import {
  mergeStartupCategories,
  mergeStartupItems,
  mergeStartupStatuses,
  mergeStartupTags,
  remapOpenEntryAfterRefresh,
} from "../src/lib/startupItems"
import { stateWithDetachedSaves } from "../src/lib/openItemsExit"
import { reconcileOpenItems, toSnapshot } from "../src/lib/openItemsStorage"
import {
  markItemDeletedByUser,
  markItemDeletionConfirmed,
  unmarkItemDeletedByUser,
  wasItemDeletedByUser,
  wasItemDeletionConfirmed,
} from "../src/lib/userDeletedItems"
import { createSaveAttempts } from "../src/lib/saveAttempts"
import { createSaveEngine, openItemWithDetachedSave } from "../src/lib/saveEngine"
import {
  activate,
  closeEntry,
  createEmptyOpenItemsState,
  findEntryForItem,
  getActiveEntry,
  isEmptyDraft,
  openExistingItem,
  openNewDraft,
  patchEntry,
  patchEntryForm,
  type OpenItemEntry,
} from "../src/stores/openItems"
import { useWorkspaceStore } from "../src/stores/workspaceStore"
import type { DetachedSave } from "../src/workspace/shared"

const original: ItemRecord = {
  id: 17,
  uid: "00000000-0000-4000-8000-000000000017",
  workspaceId: 1,
  description: "original",
  category: null,
  subcategory: null,
  status: null,
  tags: [],
  timeStart: null,
  timeEnd: null,
  entryDate: null,
  timeDue: null,
  timeRemind: null,
  revision: 1,
  lastSaveId: null,
  timeCreated: "2026-01-01T00:00:00.000Z",
  timeModified: "2026-01-01T00:00:00.000Z",
}

const revision = (description: string, day: number): ItemRecord => ({
  ...original,
  description,
  revision: day,
  timeModified: `2026-01-0${day}T00:00:00.000Z`,
})

const saved = (item: ItemRecord, status = 200) => Response.json({ item }, { status })
const conflict = (item: ItemRecord) =>
  Response.json({ error: "Item changed", code: "item_changed", item }, { status: 409 })
const failed = () => Response.json({ error: "Save failed", code: "internal" }, { status: 500 })

// Queue HTTP replies independently of the ring. A pending reply lets the test choose
// exactly when a request is acknowledged, even after another request has been sent.
function setup(
  item: ItemRecord | null = original,
  options?: {
    findMissingTagIds?: (tagIds: number[]) => Promise<Set<number> | null>
    isGroupDialogOpen?: () => boolean
  },
) {
  const empty = createEmptyOpenItemsState()
  let ring = item ? openExistingItem(empty, item).state : openNewDraft(empty, {}).state
  let cached = item
  const replies: (Response | Promise<Response>)[] = []
  const requests: {
    method: string | undefined
    keepalive: boolean
    body: {
      itemId?: number
      expectedRevision?: number
      saveId?: string
      item: { description?: string; uid?: string; tagIds?: number[]; categoryId?: number | null }
    }
  }[] = []
  const notices: { uid: string | null; text: string | null; error: string | null } = {
    uid: null,
    text: null,
    error: null,
  }
  const statusMessages: string[] = []
  const detachedSaves = new Map<string, DetachedSave>()
  const directWrites = new Set<Promise<boolean>>()
  const backgroundWrites = new Set<Promise<boolean>>()
  const pendingTaxonomyByUid = new Map<string, number>()
  const saveInFlight = new Map<string, Promise<void>>()
  const queuedAutosaveKeys = new Set<string>()
  const exitKeys = new Set<string>()
  const shared = {
    detachedSaves,
    saveInFlight,
    queuedAutosaveKeys,
    patchEntry: (key: string, patch: Partial<OpenItemEntry>) => {
      if ("conflict" in patch) {
        notices.uid = patch.conflict?.uid ?? null
        notices.text = patch.conflict?.description ?? null
      }
      ring = patchEntry(ring, key, patch)
    },
  }
  const engine = createSaveEngine({
    ...shared,
    fetch: async (url, init) => {
      if (init?.body === undefined) assert.equal(url, "/api/items?userId=1&workspaceId=1")
      else assert.equal(url, "/api/items")
      requests.push({
        method: init?.method ?? "GET",
        keepalive: init?.keepalive ?? false,
        body: JSON.parse(String(init?.body ?? "{}")),
      })
      const reply = replies.shift()
      assert.ok(reply, "unexpected request")
      return reply
    },
    timeoutSignal: () => new AbortController().signal,
    getOpenItems: () => ring.openItems,
    getUser: () => ({ id: 1 }),
    getWorkspaceId: () => original.workspaceId,
    isGroupDialogOpen: options?.isGroupDialogOpen ?? (() => false),
    directWrites,
    backgroundWrites,
    groupDeferredSaveKeys: new Set(),
    exitKeepaliveKeys: exitKeys,
    attempts: createSaveAttempts(),
    failedSignatures: new Map(),
    hasPendingTaxonomy: (uid) => (pendingTaxonomyByUid.get(uid) ?? 0) > 0,
    findMissingTagIds: options?.findMissingTagIds,
    persistOpenItems: () => {},
    finishViewClaim: () => {},
    mergeSavedItem: (_, item) => {
      cached = item
    },
    forgetDeletedItem: () => {},
    scheduleTaxonomyRefresh: () => {},
    setErrorMessage: (error) => {
      notices.error = error
    },
    setStatusMessage: (status) => {
      statusMessages.push(status)
    },
  })
  const active = () => {
    const entry = getActiveEntry(ring)
    assert.ok(entry)
    return entry
  }
  return {
    engine,
    active,
    replies,
    requests,
    notices,
    statusMessages,
    detachedSaves,
    saveInFlight,
    directWrites,
    backgroundWrites,
    pendingTaxonomyByUid,
    getRing: () => ring,
    getOpenItems: () => ring.openItems,
    activateEntry(key: string) {
      ring = activate(ring, key)
    },
    patchEntry: (
      key: string,
      patch: Partial<OpenItemEntry> | ((entry: OpenItemEntry) => Partial<OpenItemEntry>),
    ) => {
      ring = patchEntry(ring, key, patch)
    },
    patchEntryForm: (
      key: string,
      form:
        | OpenItemEntry["form"]
        | ((current: OpenItemEntry["form"]) => OpenItemEntry["form"]),
    ) => {
      ring = patchEntryForm(ring, key, form)
    },
    cached: () => cached,
    show: () => exitKeys.clear(),
    newDraft() {
      ring = openNewDraft(ring, {}).state
    },
    openExisting(item: ItemRecord) {
      const opened = openExistingItem(ring, item)
      ring = opened.state
      engine.detachRemovedEntries(opened.removed)
    },
    focus(key: string) {
      ring = activate(ring, key, 10, { discardEmptyOutgoing: false })
    },
    editEntry(key: string, description: string) {
      const entry = ring.openItems.find((item) => item.key === key)
      assert.ok(entry)
      shared.patchEntry(key, { form: { ...entry.form, description } })
    },
    entry: (key: string) => ring.openItems.find((entry) => entry.key === key),
    restoreWithoutVersion() {
      shared.patchEntry(active().key, { baseTimeModified: null, baseRevision: null })
    },
    edit(description: string) {
      const entry = active()
      shared.patchEntry(entry.key, { form: { ...entry.form, description } })
    },
    save: () => engine.saveEntry(active().key, "autosave"),
    syncStatus: () => engine.syncSaveStatuses(ring.openItems),
    close() {
      const key = active().key
      const closed = closeEntry(ring, key)
      ring = closed.state
      engine.detachRemovedEntries(closed.removed)
      return key
    },
    async closeDirtyEntry() {
      const key = this.close()
      // A detached save is fire-and-forget in the UI. Wait for its HTTP operation
      // before reopening, so the test covers a settled failure under the draft key.
      const pending = saveInFlight.get(key)
      assert.ok(pending)
      await assert.rejects(pending, /Save failed/)
      assert.ok(detachedSaves.has(key))
    },
    reopen(item: ItemRecord) {
      openItemWithDetachedSave(item, {
        ...shared,
        ...engine,
        getPendingTaxonomyCount: (uid) => pendingTaxonomyByUid.get(uid) ?? 0,
        openExistingItem: (item) => {
          const opened = openExistingItem(ring, item)
          ring = opened.state
          return opened.removed
        },
      })
    },
  }
}

test("a duplicate create updates a known hide-time create using the returned version", async () => {
  const h = setup(null)
  const found = { ...original, uid: h.active().uid }
  h.edit("original")
  h.replies.push(saved(found, 201))
  h.engine.flushOnExit()
  found.lastSaveId = h.requests[0]!.body.saveId!
  h.edit("latest")
  h.replies.push(saved(found), saved({ ...found, description: "latest" }))
  assert.equal(await h.save(), true)
  assert.deepEqual(
    h.requests.map((r) => r.method),
    ["POST", "POST", "PATCH"],
  )
  assert.equal(h.requests[1]?.body.item.uid, found.uid)
  assert.equal(h.requests[2]?.body.itemId, found.id)
  assert.equal(h.requests[2]?.body.item.description, "latest")
  assert.equal(h.requests[2]?.body.expectedRevision, found.revision)
  assert.equal(h.cached()?.description, "latest")
})

test("a new revision repeating the baseline is protected; an already satisfied edit needs no write", async () => {
  for (const storedText of ["original", "current"]) {
    const h = setup()
    h.edit("current")
    h.replies.push(conflict(revision(storedText, 2)))
    assert.equal(await h.save(), storedText === "current")
    assert.equal(h.requests.length, 1)
    assert.equal(h.active().form.description, "current")
  }
})

test("a 409 with another tab's edit preserves the draft and shows the stored text", async () => {
  const h = setup()
  h.edit("local edit")
  h.replies.push(conflict(revision("remote edit", 2)))
  assert.equal(await h.save(), false)
  assert.equal(h.requests.length, 1)
  assert.deepEqual(h.notices, { uid: original.uid, text: "remote edit", error: null })
  assert.equal(h.active().form.description, "local edit")
  assert.equal(h.active().saveStatus, "error")
})

test("when A wins, keepalive B conflicts and C continues from A", async () => {
  const h = setup()
  const a = revision("A", 2)
  const c = revision("C", 4)
  let acknowledgeA!: (reply: Response) => void
  let acknowledgeB!: (reply: Response) => void
  h.replies.push(
    new Promise((resolve) => {
      acknowledgeA = resolve
    }),
    new Promise((resolve) => {
      acknowledgeB = resolve
    }),
  )
  h.edit("A")
  const inFlight = h.save()
  h.edit("B")
  h.engine.flushOnExit()
  acknowledgeA(saved(a))
  assert.equal(await inFlight, true)
  acknowledgeB(conflict(a))
  assert.equal(h.active().form.description, "B")
  h.edit("C")
  h.replies.push(saved(c))
  assert.equal(await h.save(), true)
  assert.deepEqual(
    h.requests.map((r) => [
      r.method,
      r.body.item.description,
      r.keepalive,
      r.body.expectedRevision,
    ]),
    [
      ["PATCH", "A", false, original.revision],
      ["PATCH", "B", true, original.revision],
      ["PATCH", "C", false, a.revision],
    ],
  )
  assert.equal(h.cached()?.description, "C")
  assert.equal(h.notices.uid, null)
})

test("reopening a failed detached draft checks its version and preserves another tab's edit", async () => {
  const h = setup(null)
  const lastKnown = { ...original, uid: h.active().uid }
  h.edit("original")
  h.replies.push(saved(lastKnown, 201))
  assert.equal(await h.save(), true)
  const draftKey = h.active().key
  h.edit("unsaved before closing")
  h.replies.push(failed())
  await h.closeDirtyEntry()
  const remote = { ...revision("another tab's edit", 2), uid: lastKnown.uid }
  assert.equal(h.requests[1]?.body.expectedRevision, lastKnown.revision)
  h.reopen(remote)
  assert.notEqual(h.active().key, draftKey)
  assert.equal(h.active().form.description, "unsaved before closing")
  h.replies.push(conflict(remote))
  assert.equal(await h.save(), false)
  assert.deepEqual(
    h.requests.map((r) => r.method),
    ["POST", "PATCH", "PATCH"],
  )
  const update = h.requests[2]!.body
  assert.equal(update.expectedRevision, lastKnown.revision)
  assert.equal(update.itemId, lastKnown.id)
  assert.equal(update.item.description, "unsaved before closing")
  assert.equal(h.notices.uid, lastKnown.uid)
  assert.equal(h.notices.text, remote.description)
  assert.equal(h.active().form.description, update.item.description)
})

test("an update answered 404 recreates the edited item under the entry uid", async () => {
  const h = setup()
  h.edit("recreated")
  const recreated = { ...revision("recreated", 2), id: 31 }
  h.replies.push(
    Response.json({ error: "Item missing", code: "not_found" }, { status: 404 }),
    saved(recreated, 201),
  )
  assert.equal(await h.save(), true)
  assert.deepEqual(
    h.requests.map((r) => r.method),
    ["PATCH", "POST"],
  )
  assert.equal(h.requests[1]?.body.item.uid, original.uid)
  assert.equal(h.requests[1]?.body.item.description, "recreated")
  assert.equal(h.active().itemId, recreated.id)
  assert.equal(h.active().baseTimeModified, recreated.timeModified)
})

test("a failed save keeps error status until the draft changes", async () => {
  const h = setup()
  h.edit("first edit")
  h.replies.push(failed())
  assert.equal(await h.save(), false)
  assert.equal(h.notices.error, "Save failed")
  h.syncStatus()
  assert.equal(h.active().saveStatus, "error")
  h.edit("second edit")
  h.syncStatus()
  assert.equal(h.active().saveStatus, "unsaved")
})

test("when hide-time B wins, a late response to A cannot revert B or discard C", async () => {
  const h = setup()
  let acknowledge!: (response: Response) => void
  const b = revision("B", 2)
  h.replies.push(
    new Promise((resolve) => {
      acknowledge = resolve
    }),
    saved(b),
  )
  h.edit("A")
  const pending = h.save()
  h.edit("B")
  h.engine.flushOnExit()
  h.edit("C")
  b.lastSaveId = h.requests[1]!.body.saveId!
  acknowledge(conflict(b))
  assert.equal(await pending, true)
  assert.equal(h.requests.length, 2)
  assert.equal(h.cached()?.description, "B")
  assert.equal(h.active().form.description, "C")
  assert.equal(h.active().saveStatus, "unsaved")
  h.replies.push(saved(revision("C", 3)))
  assert.equal(await h.save(), true)
  assert.equal(h.requests[2]?.body.expectedRevision, b.revision)
})

test("a duplicate create accepts matching content and asks before overwriting other content", async () => {
  for (const storedText of ["local", "remote"]) {
    const h = setup(null)
    const found = { ...revision(storedText, 2), uid: h.active().uid }
    h.edit("local")
    h.replies.push(saved(found))
    assert.equal(await h.save(), storedText === "local")
    assert.equal(h.requests.length, 1)
    if (storedText === "local") {
      assert.equal(h.active().itemId, found.id)
      continue
    }
    assert.equal(h.active().form.description, "local")
    assert.equal(h.notices.text, "remote")
    const newer = { ...revision("third edit", 3), uid: found.uid }
    h.replies.push(conflict(newer))
    assert.equal(await h.engine.keepEntryOverStoredItem(found), false)
    assert.equal(h.requests[1]?.body.expectedRevision, found.revision)
    assert.equal(h.notices.text, newer.description)
  }
})

test("a concurrent edit between duplicate lookup and follow-up PATCH is shown", async () => {
  const h = setup(null)
  const found = { ...original, uid: h.active().uid }
  h.edit("original")
  h.replies.push(saved(found, 201))
  h.engine.flushOnExit()
  found.lastSaveId = h.requests[0]!.body.saveId!
  h.edit("local")
  h.replies.push(saved(found), conflict({ ...found, description: "remote" }))
  assert.equal(await h.save(), false)
  assert.equal(h.requests[2]?.body.expectedRevision, found.revision)
  assert.equal(h.notices.text, "remote")
  assert.equal(h.active().form.description, "local")
})

test("an unresolved conflict pauses automatic, hide-time and session flushes", async () => {
  const h = setup()
  h.edit("local")
  const remote = revision("remote", 3)
  h.replies.push(conflict(remote))
  assert.equal(await h.save(), false)
  assert.equal(h.notices.text, "remote")
  h.engine.flushOnExit()
  assert.equal(await h.save(), false)
  assert.equal(await h.engine.flushAllPendingSaves(), false)
  assert.equal(h.requests.length, 1)
})

test("an empty edit checks the stored version on autosave and on exit", async () => {
  const h = setup()
  h.edit("")
  const remote = revision("added elsewhere", 2)
  h.replies.push(conflict(remote), conflict(remote))
  assert.equal(await h.save(), false)
  assert.equal(h.notices.text, remote.description)
  assert.equal(h.active().itemId, original.id)
  h.engine.flushOnExit()
  assert.deepEqual(
    h.requests.map((r) => [r.method, r.keepalive, r.body.expectedRevision]),
    [["DELETE", false, original.revision]],
  )
})

test("a whitespace-only edit persists locally and skips the exit PATCH", async () => {
  const h = setup()
  h.edit("original  \n")
  h.engine.flushOnExit()
  assert.equal(h.requests.length, 0)
  assert.equal(await h.save(), true)
  assert.equal(h.active().form.description, "original  \n")
  assert.equal(h.active().saveStatus, "saved")
})

test("using the saved version clears a stale error and adopts its filing label", async () => {
  const h = setup(null)
  const uid = h.active().uid
  const remote = {
    ...revision("remote", 2),
    uid,
    category: { id: 1, label: "Work" },
    subcategory: { id: 2, label: "Today" },
  }
  h.edit("local")
  h.replies.push(saved(remote))
  assert.equal(await h.save(), false)
  assert.equal(h.active().saveStatus, "error")
  assert.equal(await h.engine.acceptStoredItem(remote), true)
  assert.equal(h.active().saveStatus, "saved")
  assert.equal(h.active().categoryInputValue, "Work › Today")
  assert.equal(h.requests.length, 1)
})

for (const close of [false, true]) {
  test(`undo while saving is flushed before ${close ? "close and session change" : "session change"}`, async () => {
    const h = setup()
    const b = revision("B", 2)
    let acknowledge!: (response: Response) => void
    h.replies.push(
      new Promise((resolve) => {
        acknowledge = resolve
      }),
      saved(revision("original", 3)),
    )
    h.edit("B")
    const saving = h.save()
    h.edit("original")
    if (close) h.close()
    const flushing = h.engine.flushAllPendingSaves()
    acknowledge(saved(b))
    assert.equal(await saving, true)
    assert.equal(await flushing, true)
    assert.equal(h.requests.length, 2)
    assert.equal(h.requests[1]?.body.item.description, "original")
    assert.equal(h.requests[1]?.body.expectedRevision, b.revision)
    assert.equal(h.cached()?.description, "original")
  })
}

test("a restored draft without a version compares the stored item before writing", async () => {
  for (const changed of [false, true]) {
    const h = setup()
    h.restoreWithoutVersion()
    h.edit("local")
    h.engine.flushOnExit()
    assert.equal(h.requests.length, 0)
    const stored = revision(changed ? "other tab" : "original", 2)
    h.replies.push(Response.json({ items: [stored] }))
    assert.equal(await h.save(), false)
    assert.equal(h.requests.length, 1)
    assert.equal(h.notices.text, stored.description)
  }
})

test("a lost update reply followed by undo still reconciles before session change", async () => {
  const h = setup()
  let loseReply!: (error: Error) => void
  h.replies.push(
    new Promise((_, reject) => {
      loseReply = reject
    }),
  )
  h.edit("B")
  const saving = h.save()
  h.edit("original")
  const flushing = h.engine.flushAllPendingSaves()
  const b = revision("B", 2)
  b.lastSaveId = h.requests[0]!.body.saveId!
  h.replies.push(conflict(b), saved(revision("original", 3)))
  loseReply(new TypeError("connection reset"))
  assert.equal(await saving, false)
  assert.equal(await flushing, true)
  assert.equal(h.requests[2]?.body.expectedRevision, b.revision)
  assert.equal(h.cached()?.description, "original")
})

test("reopening before a detached reply uses only that request's actual acknowledgment", async () => {
  for (const succeeds of [false, true]) {
    const h = setup(null)
    const first = { ...original, uid: h.active().uid }
    h.edit("original")
    h.replies.push(saved(first, 201))
    await h.save()
    const next = { ...revision("detached", 2), uid: first.uid }
    let settle!: (reply: Response) => void
    h.edit("detached")
    h.replies.push(
      new Promise((resolve) => {
        settle = resolve
      }),
    )
    h.close()
    h.reopen({ ...revision("refreshed remotely", 3), uid: first.uid })
    h.edit("latest local")
    const flush = h.engine.flushAllPendingSaves()
    h.replies.push(saved({ ...revision("latest local", 4), uid: first.uid }))
    settle(succeeds ? saved(next) : failed())
    assert.equal(await flush, true)
    assert.equal(h.requests[2]?.body.expectedRevision, succeeds ? next.revision : first.revision)
    assert.equal(h.requests[2]?.body.item.description, "latest local")
  }
})

test("a session flush includes an undo made while its own request is pending", async () => {
  const h = setup()
  let acknowledge!: (response: Response) => void
  const b = revision("B", 2)
  h.edit("B")
  h.replies.push(
    new Promise((resolve) => {
      acknowledge = resolve
    }),
    saved(revision("original", 3)),
  )
  const flushing = h.engine.flushAllPendingSaves()
  h.edit("original")
  acknowledge(saved(b))
  assert.equal(await flushing, true)
  assert.equal(h.requests[1]?.body.expectedRevision, b.revision)
  assert.equal(h.cached()?.description, "original")
})

test("a slow conflict belongs only to the previous draft and resolving it preserves the new draft", async () => {
  const h = setup()
  let release!: (response: Response) => void
  h.replies.push(
    new Promise((resolve) => {
      release = resolve
    }),
  )
  h.edit("draft one")
  const saving = h.save()
  const first = h.active().key
  h.newDraft()
  h.edit("draft two")
  release(conflict(revision("remote", 2)))
  assert.equal(await saving, false)
  assert.equal(h.active().conflict, undefined)
  assert.equal(h.active().form.description, "draft two")
  const conflicted = h.entry(first)!
  assert.equal(conflicted.conflict?.description, "remote")
  assert.equal(await h.engine.acceptStoredItem(conflicted.conflict!), true)
  assert.equal(h.entry(first)?.form.description, "remote")
  assert.equal(h.active().form.description, "draft two")
  assert.equal(h.requests.length, 1)
})

test("a later hide may win after an earlier hide's pending ID was recorded", async () => {
  const h = setup(null)
  h.edit("foreground")
  const uid = h.active().uid
  let release!: (value: Response) => void
  h.replies.push(
    new Promise((resolve) => {
      release = resolve
    }),
  )
  const slow = h.save()
  h.edit("first hide")
  const winner = { ...revision("first hide", 1), uid }
  h.replies.push(saved(winner, 201))
  h.engine.flushOnExit()
  winner.lastSaveId = h.requests[1]!.body.saveId!
  h.show()
  h.edit("latest")
  h.replies.push(saved(winner))
  h.engine.flushOnExit()
  release(saved(winner))
  assert.equal(await slow, true)
  assert.equal(h.active().form.description, "latest")
  assert.equal(h.active().conflict, undefined)
  h.replies.push(saved({ ...revision("latest", 2), uid }))
  assert.equal(await h.save(), true)
  assert.equal(h.active().baseRevision, 2)
  assert.equal(h.cached()?.description, "latest")
})

test("a cleared draft with an in-flight POST is not reused by + and its delayed reply stays isolated", async () => {
  const h = setup(null)
  const firstKey = h.active().key
  const firstUid = h.active().uid
  let releaseCreate!: (reply: Response) => void
  h.replies.push(
    new Promise((resolve) => {
      releaseCreate = resolve
    }),
  )
  h.edit("first note")
  const saving = h.save()

  // User clears the draft while POST is in flight, focuses another card, then presses +.
  h.edit("")
  h.openExisting(original)
  h.focus(h.active().key)
  h.newDraft()

  const secondKey = h.active().key
  const secondUid = h.active().uid
  assert.notEqual(secondKey, firstKey)
  assert.notEqual(secondUid, firstUid)
  h.edit("brand new note")

  const createdFirst = { ...original, id: 88, uid: firstUid, description: "first note", revision: 1 }
  releaseCreate(saved(createdFirst, 201))
  assert.equal(await saving, true)

  assert.equal(h.entry(firstKey)?.itemId, 88)
  assert.equal(h.entry(secondKey)?.itemId, null)
  assert.equal(h.entry(secondKey)?.form.description, "brand new note")
})

test("a cleared draft after a lost create reply is not reused before reconciliation", async () => {
  const h = setup(null)
  const firstKey = h.active().key
  const firstUid = h.active().uid
  h.edit("lost reply note")
  h.replies.push(failed())
  assert.equal(await h.save(), false)

  // Clear the draft (now blank, still needsReconcile) and press + to start another note.
  h.edit("")
  h.newDraft()

  const secondKey = h.active().key
  assert.notEqual(secondKey, firstKey)
  assert.notEqual(h.entry(secondKey)?.uid, firstUid)
  h.edit("separate note")

  // Reconciling the first draft finds it never reached the server and leaves the new draft untouched.
  h.replies.push(Response.json({ items: [] }))
  assert.equal(await h.engine.saveEntry(firstKey, "flush"), true)
  assert.equal(h.entry(firstKey)?.deferredCreateLookup, true)
  assert.equal(h.entry(secondKey)?.itemId, null)
  assert.equal(h.entry(secondKey)?.form.description, "separate note")
})

test("accepting a background card's saved version bumps editorSessionId so subsequent edits use the accepted revision", async () => {
  const h = setup()
  let release!: (response: Response) => void
  h.replies.push(
    new Promise((resolve) => {
      release = resolve
    }),
  )
  h.edit("rejected local text")
  const saving = h.save()
  const backgroundKey = h.active().key
  const sessionBefore = h.entry(backgroundKey)!.editorSessionId

  h.newDraft()
  h.edit("active draft")

  const remote = revision("accepted remote text", 2)
  release(conflict(remote))
  assert.equal(await saving, false)

  assert.equal(await h.engine.acceptStoredItem(remote), true)
  const resolved = h.entry(backgroundKey)!
  assert.equal(resolved.form.description, "accepted remote text")
  assert.equal(resolved.conflict, null)
  assert.equal(resolved.saveStatus, "saved")
  assert.equal(resolved.editorSessionId, sessionBefore + 1)

  // Editing the background card next sends against the newly accepted revision.
  h.editEntry(backgroundKey, "accepted remote text + edit")
  h.replies.push(saved(revision("accepted remote text + edit", 3)))
  assert.equal(await h.engine.saveEntry(backgroundKey, "autosave"), true)
  assert.equal(h.requests[1]?.body.expectedRevision, remote.revision)
  assert.equal(h.entry(backgroundKey)?.baseRevision, 3)
})

test("a closed card's detached conflict can be resolved while closed and clears only after acknowledgment", async () => {
  const h = setup()
  h.edit("closed local edit")
  const remote = revision("remote change", 2)
  h.replies.push(conflict(remote))

  const closedKey = h.close()
  assert.equal(h.entry(closedKey), undefined)
  // Wait for the detached save to settle on the conflict.
  await h.engine.flushAllPendingSaves()

  const detached = h.detachedSaves.get(closedKey)
  assert.ok(detached)
  assert.equal(detached.conflict?.revision, remote.revision)
  // Flush still reports false while the detached conflict is unresolved.
  assert.equal(await h.engine.flushAllPendingSaves(), false)
  assert.ok(h.detachedSaves.has(closedKey))

  // Resolve by saving local edits while keeping the card closed; a failed retry
  // keeps the detached record pending so a subsequent flush retries with the captured revision.
  h.replies.push(failed())
  assert.equal(await h.engine.keepEntryOverStoredItem(remote), false)
  assert.equal(h.requests[1]?.body.expectedRevision, remote.revision)
  assert.ok(h.detachedSaves.has(closedKey), "detached record stays pending after a failed retry")

  // A second conflict during retry surfaces the newer revision rather than overwriting it.
  const remote3 = revision("newer remote change", 3)
  h.replies.push(conflict(remote3))
  assert.equal(await h.engine.flushAllPendingSaves(), false)
  assert.equal(h.requests[2]?.body.expectedRevision, remote.revision)
  assert.equal(h.detachedSaves.get(closedKey)?.conflict?.revision, remote3.revision)

  // Resolving against the newer conflict sends against revision 3 and clears only after ack.
  let ack!: (reply: Response) => void
  h.replies.push(
    new Promise((resolve) => {
      ack = resolve
    }),
  )
  const resolving = h.engine.keepEntryOverStoredItem(remote3)
  assert.ok(h.detachedSaves.has(closedKey), "detached record remains until acknowledged")
  assert.equal(h.requests[3]?.body.expectedRevision, remote3.revision)

  ack(saved(revision("closed local edit", 4)))
  assert.equal(await resolving, true)
  assert.equal(h.detachedSaves.has(closedKey), false)
  assert.equal(await h.engine.flushAllPendingSaves(), true)
})

test("flushing before a pending tag request completes awaits the tag, saves it, and handles failure/retry and duplicate cards", async () => {
  const h = setup()
  const secondItem: ItemRecord = {
    ...original,
    id: 18,
    uid: "00000000-0000-4000-8000-000000000018",
    description: "second note",
  }
  h.openExisting(secondItem)
  const card2 = h.active()
  const card1 = h.entry("note:17")!

  const deps = {
    getOpenItems: h.getOpenItems,
    detachedSaves: h.detachedSaves,
    pendingTaxonomyByUid: h.pendingTaxonomyByUid,
    patchEntry: h.patchEntry,
    persistOpenItems: () => {},
    saveEntry: h.engine.saveEntry,
  }

  // Both cards request the same new tag "urgent", then card 1 closes before the tag POST returns.
  h.patchEntry(card1.key, { pendingTagLabels: ["urgent"] })
  h.patchEntry(card2.key, { pendingTagLabels: ["urgent"] })
  incrementPendingTaxonomy(h.pendingTaxonomyByUid, card1.uid)
  incrementPendingTaxonomy(h.pendingTaxonomyByUid, card2.uid)

  h.focus(card1.key)
  const closedKey = h.close()
  assert.ok(h.detachedSaves.has(closedKey), "closing with pending tag detaches card 1")

  let resolveTag!: (tagId: number | null) => void
  const sharedTagRequest = new Promise<number | null>((resolve) => {
    resolveTag = resolve
  })

  const trackFor = (targetKey: string, targetUid: string) => {
    const run = (async () => {
      try {
        const tagId = await sharedTagRequest
        applyTaxonomyToOpenOrDetached(
          deps,
          targetKey,
          targetUid,
          (entry) => ({
            pendingTagLabels: [],
            ...(tagId !== null
              ? { form: { ...entry.form, selectedTagIds: [...entry.form.selectedTagIds, tagId] } }
              : {}),
          }),
          (record) => ({
            ...record,
            pendingTagLabels: [],
            ...(tagId !== null
              ? { form: { ...record.form, selectedTagIds: [...record.form.selectedTagIds, tagId] } }
              : {}),
          }),
        )
        return tagId !== null
      } finally {
        releasePendingTaxonomy(deps, targetKey, targetUid)
      }
    })()
    h.directWrites.add(run)
    void run.finally(() => h.directWrites.delete(run))
    return run
  }

  trackFor(closedKey, card1.uid)
  trackFor(card2.key, card2.uid)

  // Flush starts BEFORE the tag request completes (must await directWrites rather than spinning).
  const firstFlush = h.engine.flushAllPendingSaves()
  // First attempt fails: flush returns false, pending labels clear, clean detached card drops.
  resolveTag(null)
  assert.equal(await firstFlush, false)
  assert.equal(h.detachedSaves.has(closedKey), false)
  assert.deepEqual(h.entry(card2.key)?.pendingTagLabels, [])

  // Retry succeeds on both a closed card and an open card sharing the same tag label.
  h.openExisting(original)
  h.patchEntry(card1.key, { pendingTagLabels: ["urgent"] })
  h.patchEntry(card2.key, { pendingTagLabels: ["urgent"] })
  incrementPendingTaxonomy(h.pendingTaxonomyByUid, card1.uid)
  incrementPendingTaxonomy(h.pendingTaxonomyByUid, card2.uid)
  h.focus(card1.key)
  h.close()

  let resolveRetry!: (tagId: number | null) => void
  const retryTagRequest = new Promise<number | null>((resolve) => {
    resolveRetry = resolve
  })
  const trackRetry = (targetKey: string, targetUid: string) => {
    const run = (async () => {
      try {
        const tagId = await retryTagRequest
        applyTaxonomyToOpenOrDetached(
          deps,
          targetKey,
          targetUid,
          (entry) => ({
            pendingTagLabels: [],
            ...(tagId !== null
              ? { form: { ...entry.form, selectedTagIds: [...entry.form.selectedTagIds, tagId] } }
              : {}),
          }),
          (record) => ({
            ...record,
            pendingTagLabels: [],
            ...(tagId !== null
              ? { form: { ...record.form, selectedTagIds: [...record.form.selectedTagIds, tagId] } }
              : {}),
          }),
        )
        return tagId !== null
      } finally {
        releasePendingTaxonomy(deps, targetKey, targetUid)
      }
    })()
    h.directWrites.add(run)
    void run.finally(() => h.directWrites.delete(run))
    return run
  }
  trackRetry(closedKey, card1.uid)
  trackRetry(card2.key, card2.uid)

  const tagged1: ItemRecord = { ...revision("original", 2), tags: [{ id: 42, label: "urgent" }] }
  const tagged2: ItemRecord = { ...secondItem, revision: 2, tags: [{ id: 42, label: "urgent" }] }
  h.replies.push(saved(tagged1), saved(tagged2))

  const secondFlush = h.engine.flushAllPendingSaves()
  resolveRetry(42)
  assert.equal(await secondFlush, true)
  assert.equal(h.detachedSaves.has(closedKey), false)
  assert.deepEqual(h.entry(card2.key)?.form.selectedTagIds, [42])
  assert.deepEqual(
    h.requests.map((r) => r.body.item.tagIds),
    [[42], [42]],
  )
})

test("a late category reply after undoing edits and closing saves only the category and keeps undone text out", async () => {
  const h = setup()
  const uid = h.active().uid
  const deps = {
    getOpenItems: h.getOpenItems,
    detachedSaves: h.detachedSaves,
    pendingTaxonomyByUid: h.pendingTaxonomyByUid,
    patchEntry: h.patchEntry,
    persistOpenItems: () => {},
    saveEntry: h.engine.saveEntry,
  }

  // Saved text is "original" (A). User types "temporary B", starts category creation, undoes back to "original", then closes.
  h.edit("temporary B")
  incrementPendingTaxonomy(h.pendingTaxonomyByUid, uid)
  h.edit("original")
  const closedKey = h.close()
  assert.ok(h.detachedSaves.has(closedKey))
  assert.equal(h.detachedSaves.get(closedKey)?.form.description, "original")

  // Category creation finishes after close: outgoing PATCH must include only categoryId, never "temporary B".
  const categorized: ItemRecord = {
    ...revision("original", 2),
    category: { id: 9, label: "work" },
  }
  h.replies.push(saved(categorized))
  applyTaxonomyToOpenOrDetached(
    deps,
    closedKey,
    uid,
    (entry) => ({ form: { ...entry.form, selectedCategoryId: 9 } }),
    (record) => ({ ...record, form: { ...record.form, selectedCategoryId: 9 } }),
  )
  releasePendingTaxonomy(deps, closedKey, uid)

  assert.equal(await h.engine.flushAllPendingSaves(), true)
  assert.equal(h.requests.length, 1)
  assert.equal(h.requests[0]?.method, "PATCH")
  assert.equal(h.requests[0]?.body.item.categoryId, 9)
  assert.equal("description" in h.requests[0]!.body.item, false)
  assert.equal(h.cached()?.description, "original")
  assert.equal(h.detachedSaves.has(closedKey), false)
})

test("clearing the lone draft while its POST is pending keeps it closable, isolates the fresh draft, and retries failed DELETE", async () => {
  const h = setup(null)
  const firstKey = h.active().key
  const firstUid = h.active().uid
  let releaseCreate!: (reply: Response) => void
  h.replies.push(
    new Promise((resolve) => {
      releaseCreate = resolve
    }),
  )
  h.edit("pending create")
  const saving = h.save()

  h.edit("")
  assert.equal(isEmptyDraft(h.active()), false, "unsettled lone draft stays closable")

  h.close()
  const fresh = h.active()
  assert.notEqual(fresh.key, firstKey)
  assert.notEqual(fresh.uid, firstUid)
  assert.equal(isEmptyDraft(fresh), true)

  // Queue a failed reply for the automatic follow-up DELETE triggered after POST 201 lands.
  const created = { ...original, id: 77, uid: firstUid, description: "pending create", revision: 1 }
  h.replies.push(failed())
  releaseCreate(saved(created, 201))
  assert.equal(await saving, true)

  // Flush observes the failed follow-up DELETE (or retries it) and keeps the detached record until acknowledged.
  h.replies.push(failed())
  assert.equal(await h.engine.flushAllPendingSaves(), false)
  const failedDelete = h.requests.find((request) => request.method === "DELETE")
  assert.ok(failedDelete)
  assert.equal(failedDelete.body.itemId, 77)
  assert.equal(failedDelete.body.expectedRevision, 1)
  assert.ok(h.detachedSaves.has(firstKey), "detached record stays pending after failed DELETE")

  // Retrying DELETE succeeds, clears the detached record, and leaves the fresh draft isolated.
  h.replies.push(Response.json({ deleted: true }, { status: 200 }))
  assert.equal(await h.engine.flushAllPendingSaves(), true)
  const lastDelete = h.requests[h.requests.length - 1]
  assert.equal(lastDelete?.method, "DELETE")
  assert.equal(lastDelete?.body.itemId, 77)
  assert.equal(lastDelete?.body.expectedRevision, 1)
  assert.equal(h.detachedSaves.has(firstKey), false)
  assert.equal(h.active().key, fresh.key)
  assert.equal(h.active().itemId, null)
  assert.equal(h.active().form.description, "")
})

test("a closed tag-only blank draft is released after tag failure or success and does not reappear on restore", async () => {
  const h = setup(null)
  const deps = {
    getOpenItems: h.getOpenItems,
    detachedSaves: h.detachedSaves,
    pendingTaxonomyByUid: h.pendingTaxonomyByUid,
    directWrites: h.directWrites,
    isSameScope: () => true,
    patchEntry: h.patchEntry,
    persistOpenItems: () => {},
    saveEntry: h.engine.saveEntry,
  }

  for (const tagId of [null, 42]) {
    const draft = h.active()
    h.patchEntry(draft.key, { pendingTagLabels: ["urgent"] })
    let resolveTag!: (id: number | null) => void
    const pendingTag = new Promise<number | null>((resolve) => {
      resolveTag = resolve
    })
    const tracked = runTrackedTaxonomy(deps, draft.key, draft.uid, async () => {
      const createdId = await pendingTag
      applyTaxonomyToOpenOrDetached(
        deps,
        draft.key,
        draft.uid,
        (entry) => ({
          pendingTagLabels: [],
          ...(createdId !== null
            ? { form: { ...entry.form, selectedTagIds: [createdId] } }
            : {}),
        }),
        (record) => ({
          ...record,
          pendingTagLabels: [],
          ...(createdId !== null
            ? { form: { ...record.form, selectedTagIds: [createdId] } }
            : {}),
        }),
      )
      return createdId !== null
    })

    const closedKey = h.close()
    assert.ok(h.detachedSaves.has(closedKey), "detached while tag request is pending")

    resolveTag(tagId)
    assert.equal(await tracked, tagId !== null)
    assert.equal(
      h.detachedSaves.has(closedKey),
      false,
      "blank tag-only draft is released once no saveable write remains",
    )

    // Persisting and reconciling a reload snapshot does not revive the closed blank draft.
    const snapshot = toSnapshot(1, 1, stateWithDetachedSaves(h.getRing(), h.detachedSaves))
    const { state: restored } = reconcileOpenItems(snapshot, () => undefined)
    assert.equal(
      restored.openItems.some((entry) => entry.uid === draft.uid),
      false,
    )
  }
})

test("a pending category request on a lone blank draft blocks reuse, silent discard, and stays isolated", async () => {
  const h = setup(null)
  const deps = {
    getOpenItems: h.getOpenItems,
    detachedSaves: h.detachedSaves,
    pendingTaxonomyByUid: h.pendingTaxonomyByUid,
    directWrites: h.directWrites,
    isSameScope: () => true,
    patchEntry: h.patchEntry,
    persistOpenItems: () => {},
    saveEntry: h.engine.saveEntry,
  }

  const first = h.active()
  let resolveCategory!: (categoryId: number) => void
  const pendingCategory = new Promise<number>((resolve) => {
    resolveCategory = resolve
  })
  const tracked = runTrackedTaxonomy(deps, first.key, first.uid, async () => {
    const categoryId = await pendingCategory
    applyTaxonomyToOpenOrDetached(
      deps,
      first.key,
      first.uid,
      (entry) => ({ form: { ...entry.form, selectedCategoryId: categoryId } }),
      (record) => ({ ...record, form: { ...record.form, selectedCategoryId: categoryId } }),
    )
    return true
  })

  // While the category request is open, the blank draft is unsettled: X stays visible,
  // + opens a separate draft instead of reusing it, and sidebar activation does not discard it.
  assert.equal(isEmptyDraft(h.entry(first.key)!), false)
  h.openExisting(original)
  assert.ok(h.entry(first.key), "sidebar open does not discard draft with pending category request")
  h.activateEntry(first.key)
  h.activateEntry("note:17")
  assert.ok(h.entry(first.key), "Recent activation does not discard draft with pending category request")

  h.activateEntry(first.key)
  h.newDraft()
  const second = h.active()
  assert.notEqual(second.key, first.key)
  assert.notEqual(second.uid, first.uid)

  resolveCategory(9)
  assert.equal(await tracked, true)
  assert.equal(h.entry(first.key)?.form.selectedCategoryId, 9)
  assert.equal(h.entry(first.key)?.pendingTaxonomyCount, 0)
  assert.equal(h.entry(second.key)?.form.selectedCategoryId, null)
})

test("reopening a conflicted closed note restores error status until resolved", async () => {
  const h = setup()
  h.edit("local edit before close")
  const remote = revision("remote change", 2)
  h.replies.push(conflict(remote))

  const closedKey = h.close()
  assert.equal(await h.engine.flushAllPendingSaves(), false)
  assert.equal(h.detachedSaves.get(closedKey)?.conflict?.revision, remote.revision)

  h.reopen(remote)
  h.syncStatus()
  assert.equal(h.active().conflict?.revision, remote.revision)
  assert.equal(h.active().saveStatus, "error")

  assert.equal(await h.engine.acceptStoredItem(remote), true)
  assert.equal(h.active().conflict, null)
  assert.equal(h.active().saveStatus, "saved")
  assert.equal(h.active().form.description, "remote change")
})

test("a failed trash DELETE preserves a completed tag on a closed note, while successful DELETE drops it", async () => {
  for (const deleteSucceeds of [false, true]) {
    const h = setup()
    const item = h.active()
    const deps = {
      getOpenItems: h.getOpenItems,
      detachedSaves: h.detachedSaves,
      pendingTaxonomyByUid: h.pendingTaxonomyByUid,
      directWrites: h.directWrites,
      isSameScope: () => true,
      patchEntry: h.patchEntry,
      persistOpenItems: () => {},
      saveEntry: h.engine.saveEntry,
    }

    h.patchEntry(item.key, { pendingTagLabels: ["urgent"] })
    let resolveTag!: (tagId: number) => void
    const pendingTag = new Promise<number>((resolve) => {
      resolveTag = resolve
    })
    const tracked = runTrackedTaxonomy(deps, item.key, item.uid, async () => {
      const tagId = await pendingTag
      applyTaxonomyToOpenOrDetached(
        deps,
        item.key,
        item.uid,
        (entry) => ({
          pendingTagLabels: [],
          form: { ...entry.form, selectedTagIds: [tagId] },
        }),
        (record) => ({
          ...record,
          pendingTagLabels: [],
          form: { ...record.form, selectedTagIds: [tagId] },
        }),
      )
      return true
    })

    const closedKey = h.close()
    assert.ok(h.detachedSaves.has(closedKey))

    // Trash handler marks item deleted while waiting for directWrites; tag POST succeeds during that window.
    markItemDeletedByUser(original.id)
    resolveTag(42)
    assert.equal(await tracked, true)
    assert.equal(h.requests.length, 0, "must not PATCH while trash DELETE is in flight")
    assert.deepEqual(h.detachedSaves.get(closedKey)?.pendingTagLabels, [])
    assert.deepEqual(h.detachedSaves.get(closedKey)?.form.selectedTagIds, [42])

    if (deleteSucceeds) {
      h.detachedSaves.delete(closedKey)
      assert.equal(await h.engine.flushAllPendingSaves(), true)
      assert.equal(h.requests.length, 0)
      unmarkItemDeletedByUser(original.id)
    } else {
      // Trash DELETE failed: unmark and flush saves the completed tag against the item's revision.
      unmarkItemDeletedByUser(original.id)
      const tagged: ItemRecord = { ...revision("original", 2), tags: [{ id: 42, label: "urgent" }] }
      h.replies.push(saved(tagged))
      assert.equal(await h.engine.flushAllPendingSaves(), true)
      assert.equal(h.requests.length, 1)
      assert.equal(h.requests[0]?.body.expectedRevision, original.revision)
      assert.deepEqual(h.requests[0]?.body.item.tagIds, [42])
      assert.equal(h.detachedSaves.has(closedKey), false)
    }
  }
})

test("reopening while a category request is pending preserves pendingTaxonomyCount across deletion into a blank draft", async () => {
  const h = setup()
  const deps = {
    getOpenItems: h.getOpenItems,
    detachedSaves: h.detachedSaves,
    pendingTaxonomyByUid: h.pendingTaxonomyByUid,
    directWrites: h.directWrites,
    isSameScope: () => true,
    patchEntry: h.patchEntry,
    persistOpenItems: () => {},
    saveEntry: h.engine.saveEntry,
  }

  const first = h.active()
  let resolveCategory!: (categoryId: number) => void
  const pendingCategory = new Promise<number>((resolve) => {
    resolveCategory = resolve
  })
  const tracked = runTrackedTaxonomy(deps, first.key, first.uid, async () => {
    const categoryId = await pendingCategory
    applyTaxonomyToOpenOrDetached(
      deps,
      first.key,
      first.uid,
      (entry) => ({ form: { ...entry.form, selectedCategoryId: categoryId } }),
      (record) => ({ ...record, form: { ...record.form, selectedCategoryId: categoryId } }),
    )
    return true
  })

  // Close and reopen the card while category creation is still in flight.
  h.close()
  h.reopen(original)
  assert.equal(h.active().pendingTaxonomyCount, 1)

  // Clear text and acknowledge DELETE: the entry becomes a blank draft with the same UID,
  // but pendingTaxonomyCount still blocks reuse and keeps X visible.
  h.edit("")
  h.replies.push(Response.json({ deleted: true }, { status: 200 }))
  assert.equal(await h.save(), true)
  assert.equal(h.active().itemId, null)
  assert.equal(isEmptyDraft(h.active()), false)

  h.newDraft()
  const fresh = h.active()
  assert.notEqual(fresh.key, first.key)
  assert.notEqual(fresh.uid, first.uid)

  resolveCategory(9)
  assert.equal(await tracked, true)
  assert.equal(h.entry(first.key)?.form.selectedCategoryId, 9)
  assert.equal(h.entry(first.key)?.pendingTaxonomyCount, 0)
  assert.equal(h.entry(fresh.key)?.form.selectedCategoryId, null)
})

test("a clean saved note closed with only a pending taxonomy request is omitted from reload snapshots", async () => {
  const h = setup()
  const item = h.active()
  const deps = {
    getOpenItems: h.getOpenItems,
    detachedSaves: h.detachedSaves,
    pendingTaxonomyByUid: h.pendingTaxonomyByUid,
    directWrites: h.directWrites,
    isSameScope: () => true,
    patchEntry: h.patchEntry,
    persistOpenItems: () => {},
    saveEntry: h.engine.saveEntry,
  }

  let resolveCategory!: (categoryId: number) => void
  const pendingCategory = new Promise<number>((resolve) => {
    resolveCategory = resolve
  })
  const tracked = runTrackedTaxonomy(deps, item.key, item.uid, async () => {
    const categoryId = await pendingCategory
    applyTaxonomyToOpenOrDetached(
      deps,
      item.key,
      item.uid,
      (entry) => ({ form: { ...entry.form, selectedCategoryId: categoryId } }),
      (record) => ({ ...record, form: { ...record.form, selectedCategoryId: categoryId } }),
    )
    return true
  })

  const closedKey = h.close()
  assert.ok(h.detachedSaves.has(closedKey), "kept in memory for the live callback")

  // Reloading before the callback settles must not include the clean closed note in the persisted ring.
  const snapshot = toSnapshot(1, 1, stateWithDetachedSaves(h.getRing(), h.detachedSaves))
  const { state: restored } = reconcileOpenItems(snapshot, (id) => (id === original.id ? original : undefined))
  assert.equal(
    restored.openItems.some((entry) => entry.itemId === original.id),
    false,
  )

  // Clean up the pending promise.
  h.replies.push(saved({ ...revision("original", 2), category: { id: 9, label: "work" } }))
  resolveCategory(9)
  assert.equal(await tracked, true)
  assert.equal(await h.engine.flushAllPendingSaves(), true)
})

test("a tag completed while trash DELETE is in flight stays paused during delete and saves once unmarked", async () => {
  unmarkItemDeletedByUser(original.id)
  const h = setup()
  const item = h.active()
  const deps = {
    getOpenItems: h.getOpenItems,
    detachedSaves: h.detachedSaves,
    pendingTaxonomyByUid: h.pendingTaxonomyByUid,
    directWrites: h.directWrites,
    isSameScope: () => true,
    patchEntry: h.patchEntry,
    persistOpenItems: () => {},
    saveEntry: h.engine.saveEntry,
  }

  h.patchEntry(item.key, { pendingTagLabels: ["urgent"] })
  let resolveTag!: (tagId: number) => void
  const pendingTag = new Promise<number>((resolve) => {
    resolveTag = resolve
  })
  const tracked = runTrackedTaxonomy(deps, item.key, item.uid, async () => {
    const tagId = await pendingTag
    applyTaxonomyToOpenOrDetached(
      deps,
      item.key,
      item.uid,
      (entry) => ({
        pendingTagLabels: [],
        form: { ...entry.form, selectedTagIds: [tagId] },
      }),
      (record) => ({
        ...record,
        pendingTagLabels: [],
        form: { ...record.form, selectedTagIds: [tagId] },
      }),
    )
    return true
  })

  const closedKey = h.close()
  markItemDeletedByUser(original.id)
  resolveTag(42)
  assert.equal(await tracked, true)

  // While the delete request is in flight, the tag stays on the detached record without sending PATCH/POST.
  assert.equal(wasItemDeletedByUser(original.id), true)
  assert.equal(await h.engine.flushAllPendingSaves(), true)
  assert.equal(h.requests.length, 0)
  assert.deepEqual(h.detachedSaves.get(closedKey)?.form.selectedTagIds, [42])
  assert.deepEqual(h.detachedSaves.get(closedKey)?.pendingTagLabels, [])

  // Once a failed delete unmarks the item, a subsequent flush saves the tag against the original revision.
  unmarkItemDeletedByUser(original.id)
  h.replies.push(saved({ ...revision("original", 2), tags: [{ id: 42, label: "urgent" }] }))
  assert.equal(await h.engine.flushAllPendingSaves(), true)
  assert.equal(h.requests.length, 1)
  assert.equal(h.requests[0]?.method, "PATCH")
  assert.equal(h.requests[0]?.body.expectedRevision, original.revision)
  assert.deepEqual(h.requests[0]?.body.item.tagIds, [42])
  assert.equal(h.detachedSaves.has(closedKey), false)
})

test("an open note's autosave is not silently swallowed while a trash attempt is marked", async () => {
  unmarkItemDeletedByUser(original.id)
  const h = setup()
  h.edit("edited while trash starts")
  markItemDeletedByUser(original.id)
  h.replies.push(saved(revision("edited while trash starts", 2)))
  assert.equal(await h.save(), true)
  assert.equal(h.requests.length, 1)
  assert.equal(h.requests[0]?.method, "PATCH")
  assert.equal(h.requests[0]?.body.expectedRevision, original.revision)
  unmarkItemDeletedByUser(original.id)
})

test("a pending trash rejection blocks flush until the resumed detached save is acknowledged (including retry)", async () => {
  unmarkItemDeletedByUser(original.id)
  const h = setup()
  h.edit("unsaved edit before trash")

  let rejectDelete!: (error: unknown) => void
  const deletePending = runTrackedDelete(
    original.id,
    {
      backgroundWrites: h.backgroundWrites,
      detachedSaves: h.detachedSaves,
      isSameScope: () => true,
      saveEntry: h.engine.saveEntry,
      onError: () => {},
    },
    (markRequested) =>
      new Promise<boolean>((_resolve, reject) => {
        markRequested()
        rejectDelete = reject
      }),
  )

  // Close the dirty card while DELETE is pending; detached save pauses behind the delete mark.
  const closedKey = h.close()
  assert.ok(h.detachedSaves.has(closedKey))

  // Sign-out flush starts while DELETE is pending and must wait for its outcome.
  const flushDuringDelete = h.engine.flushAllPendingSaves()

  // Server definitively rejects DELETE (403); handler unmarks and resumes detached save,
  // whose first attempt fails (500) so the detached record stays pending.
  h.replies.push(failed())
  rejectDelete(new RequestError("Forbidden", 403))
  assert.equal(await deletePending, false)
  assert.equal(await flushDuringDelete, false, "flush must not report success when trash fails")
  assert.equal(wasItemDeletedByUser(original.id), false)
  assert.ok(h.detachedSaves.has(closedKey), "detached edit remains pending after failed resumed save")

  // Subsequent retry succeeds against the original revision and clears the detached record.
  h.replies.push(saved(revision("unsaved edit before trash", 2)))
  assert.equal(await h.engine.flushAllPendingSaves(), true)
  const lastPatch = h.requests[h.requests.length - 1]
  assert.equal(lastPatch?.method, "PATCH")
  assert.equal(lastPatch?.body.expectedRevision, original.revision)
  assert.equal(lastPatch?.body.item.description, "unsaved edit before trash")
  assert.equal(h.detachedSaves.has(closedKey), false)
})

test("a failed tag creation on an unrelated blank draft does not reject directWrites or cancel Trash on another note", async () => {
  unmarkItemDeletedByUser(original.id)
  const h = setup()
  h.newDraft()
  const blankDraft = h.active()
  const deps = {
    getOpenItems: h.getOpenItems,
    detachedSaves: h.detachedSaves,
    pendingTaxonomyByUid: h.pendingTaxonomyByUid,
    directWrites: h.backgroundWrites,
    isSameScope: () => true,
    patchEntry: h.patchEntry,
    persistOpenItems: () => {},
    saveEntry: h.engine.saveEntry,
  }

  let failTag!: () => void
  const tagTracked = runTrackedTaxonomy(deps, blankDraft.key, blankDraft.uid, async () => {
    await new Promise<void>((resolve) => {
      failTag = resolve
    })
    return false
  })

  // Unrelated tag request lives in backgroundWrites, NOT directWrites, so settling directWrites
  // before deleting note 17 does not wait on or fail because of the blank draft's tag error.
  assert.equal(h.directWrites.size, 0)
  assert.equal(h.backgroundWrites.size, 1)

  let deleteExecuted = false
  const deleteResult = runTrackedDelete(
    original.id,
    {
      backgroundWrites: h.backgroundWrites,
      detachedSaves: h.detachedSaves,
      isSameScope: () => true,
      saveEntry: h.engine.saveEntry,
      onError: () => {},
    },
    async (markRequested) => {
      const settled = await Promise.allSettled([...h.directWrites])
      if (settled.some((r) => r.status === "rejected" || r.value === false)) {
        throw new Error("directWrite failed")
      }
      markRequested()
      deleteExecuted = true
      return true
    },
  )

  failTag()
  assert.equal(await tagTracked, false)
  assert.equal(await deleteResult, true)
  assert.equal(deleteExecuted, true)
  unmarkItemDeletedByUser(original.id)
})

test("overlapping deletes on stacked cards deduplicate same-item DELETE and prevent late 404 PATCH from recreating the item", async () => {
  const itemB: ItemRecord = {
    ...original,
    id: 18,
    uid: "00000000-0000-4000-8000-000000000018",
    description: "note B",
  }
  unmarkItemDeletedByUser(original.id)
  unmarkItemDeletedByUser(itemB.id)
  const h = setup()
  h.openExisting(itemB)
  const pendingDeletes = new Map<number, Promise<boolean>>()

  let finishDeleteA!: () => void
  let finishDeleteB!: () => void
  let deleteACalls = 0

  const startDelete = (id: number, onWait: (resolve: () => void) => void) =>
    runTrackedDelete(
      id,
      {
        backgroundWrites: h.backgroundWrites,
        pendingDeletes,
        detachedSaves: h.detachedSaves,
        isSameScope: () => true,
        saveEntry: h.engine.saveEntry,
        onError: () => {},
      },
      async (markRequested) => {
        if (id === original.id) deleteACalls += 1
        markRequested()
        await new Promise<void>(onWait)
        return true
      },
    )

  const deleteA1 = startDelete(original.id, (resolve) => {
    finishDeleteA = resolve
  })
  const deleteB = startDelete(itemB.id, (resolve) => {
    finishDeleteB = resolve
  })
  // Duplicate delete attempt on A while B is also deleting reuses A's in-flight promise.
  const deleteA2 = startDelete(original.id, () => {})
  assert.equal(deleteA2, deleteA1)
  assert.equal(deleteACalls, 1, "duplicate delete for the same item must not issue a second DELETE")

  // A late PATCH for A receives 404 after A's DELETE succeeds: delete mark stays intact and no POST is sent.
  h.editEntry("note:17", "late edit on A")
  let releasePatchA!: (reply: Response) => void
  h.replies.push(
    new Promise((resolve) => {
      releasePatchA = resolve
    }),
  )
  const latePatchA = h.engine.saveEntry("note:17", "autosave")

  finishDeleteA()
  finishDeleteB()
  assert.equal(await deleteA1, true)
  assert.equal(await deleteA2, true)
  assert.equal(await deleteB, true)
  assert.equal(wasItemDeletedByUser(original.id), true)

  releasePatchA(new Response(null, { status: 404 }))
  assert.equal(await latePatchA, true)
  assert.equal(
    h.requests.some((request) => request.method === "POST"),
    false,
    "late 404 PATCH must not POST-recreate deleted item A",
  )

  unmarkItemDeletedByUser(original.id)
  unmarkItemDeletedByUser(itemB.id)
})

test("a stalled post-delete refresh and a timed-out tracked write do not wedge subsequent session flushes", async () => {
  unmarkItemDeletedByUser(original.id)
  const h = setup()

  // Simulate DELETE acknowledging while post-delete bootstrap refresh stalls indefinitely.
  let neverResolvesRefresh: Promise<void> | null = null
  const deleted = await runTrackedDelete(
    original.id,
    {
      backgroundWrites: h.backgroundWrites,
      detachedSaves: h.detachedSaves,
      isSameScope: () => true,
      saveEntry: h.engine.saveEntry,
      onError: () => {},
    },
    async (markRequested) => {
      markRequested()
      return true
    },
  )
  assert.equal(deleted, true)
  if (deleted) {
    neverResolvesRefresh = new Promise<void>(() => {})
  }
  assert.ok(neverResolvesRefresh)
  assert.equal(h.backgroundWrites.size, 0, "post-delete refresh runs outside backgroundWrites")
  assert.equal(await h.engine.flushAllPendingSaves(), true)

  // A timed-out tracked taxonomy request rejects, clears backgroundWrites, and lets the next flush succeed.
  unmarkItemDeletedByUser(original.id)
  const item = h.active()
  const deps = {
    getOpenItems: h.getOpenItems,
    detachedSaves: h.detachedSaves,
    pendingTaxonomyByUid: h.pendingTaxonomyByUid,
    directWrites: h.backgroundWrites,
    isSameScope: () => true,
    patchEntry: h.patchEntry,
    persistOpenItems: () => {},
    saveEntry: h.engine.saveEntry,
  }
  const timedOut = runTrackedTaxonomy(deps, item.key, item.uid, async () => {
    try {
      await Promise.reject(new DOMException("The operation was aborted due to timeout", "TimeoutError"))
      return true
    } catch {
      return false
    }
  })
  assert.equal(await h.engine.flushAllPendingSaves(), false)
  assert.equal(await timedOut, false)
  assert.equal(h.backgroundWrites.size, 0)
  assert.equal(await h.engine.flushAllPendingSaves(), true)
})

test("selecting a note created in the current session from sidebar search targets its draft key for revealText", async () => {
  const h = setup(null)
  const draftKey = h.active().key
  const uid = h.active().uid
  h.edit("line 1\nline 2\nneedle match")
  const created: ItemRecord = {
    ...original,
    id: 88,
    uid,
    description: "line 1\nline 2\nneedle match",
    revision: 1,
  }
  h.replies.push(saved(created, 201))
  assert.equal(await h.save(), true)
  assert.equal(h.active().key, draftKey)
  assert.equal(h.active().itemId, 88)

  // Reopening from sidebar search resolves the actual open card key (`draft:0`, not `note:88`).
  h.openExisting(created)
  const resolvedKey = findEntryForItem(h.getRing(), created)?.key
  assert.equal(resolvedKey, draftKey)
  h.patchEntry(resolvedKey!, { autofocus: false, revealText: "needle" })
  assert.equal(h.entry(draftKey)?.revealText, "needle")
  assert.equal(h.entry(draftKey)?.autofocus, false)
})

test("reopening during an in-flight detached save shows saving, surfaces ordinary failure, and clears on retry", async () => {
  const h = setup()
  let settleDetached!: (reply: Response) => void
  h.replies.push(
    new Promise((resolve) => {
      settleDetached = resolve
    }),
  )
  h.edit("edited before close")
  const closedKey = h.close()

  // Reopen while the detached PATCH is still in flight.
  h.reopen(original)
  assert.equal(h.active().saveStatus, "saving")
  h.syncStatus()
  assert.equal(h.active().saveStatus, "saving")

  // Detached PATCH fails with a 500: reopened card's indicator turns to error and stays error.
  settleDetached(failed())
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(h.active().saveStatus, "error")
  h.syncStatus()
  assert.equal(h.active().saveStatus, "error")
  assert.equal(h.detachedSaves.has(closedKey), false)

  // Retry succeeds on the reopened card and transitions indicator to saved.
  h.replies.push(saved(revision("edited before close", 2)))
  assert.equal(await h.save(), true)
  assert.equal(h.active().saveStatus, "saved")
  assert.equal(h.active().baseRevision, 2)
})

test("an older failed detached PATCH does not label newer text typed on the reopened card as failed", async () => {
  const h = setup()
  let settleA!: (reply: Response) => void
  h.replies.push(
    new Promise((resolve) => {
      settleA = resolve
    }),
  )
  h.edit("A")
  h.close()

  // Reopen while A's detached PATCH is pending, then type B before A fails.
  h.reopen(original)
  assert.equal(h.active().saveStatus, "saving")
  h.edit("B")

  settleA(failed())
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(
    h.active().saveStatus,
    "unsaved",
    "newer text B settles immediately to unsaved without manual sync when A fails",
  )
  h.syncStatus()
  assert.equal(h.active().saveStatus, "unsaved")

  h.replies.push(saved(revision("B", 2)))
  assert.equal(await h.save(), true)
  assert.equal(h.requests[1]?.body.item.description, "B")
  assert.equal(h.active().saveStatus, "saved")
})

test("reopening and closing under note:id while a draft:n retry receives its own 409 recovers without conflict", async () => {
  const h = setup(null)
  const uid = h.active().uid
  const created: ItemRecord = { ...original, id: 55, uid, description: "first", revision: 1 }
  h.edit("first")
  h.replies.push(saved(created, 201))
  assert.equal(await h.save(), true)

  // Edit under draft:0, lose the PATCH acknowledgment (server actually stored rev 2 with our saveId),
  // close under draft:0, reopen under note:55, then close again under note:55 while draft:0's retry is in flight.
  let releaseRetry!: (reply: Response) => void
  h.edit("second")
  h.replies.push(failed())
  assert.equal(await h.save(), false)
  const firstSaveId = h.requests[1]!.body.saveId!
  const storedRev2: ItemRecord = {
    ...created,
    description: "second",
    revision: 2,
    lastSaveId: firstSaveId,
  }

  h.replies.push(
    new Promise((resolve) => {
      releaseRetry = resolve
    }),
  )
  h.close()
  h.reopen(created)
  const noteKey = h.active().key
  assert.equal(noteKey, "note:55")
  h.close()

  // The in-flight draft:0 retry receives a 409 carrying our own saveId while the record now lives under note:55.
  releaseRetry(conflict(storedRev2))
  assert.equal(await h.engine.flushAllPendingSaves(), true)
  assert.equal(h.detachedSaves.get(noteKey)?.conflict, undefined)
  assert.equal(h.detachedSaves.size, 0)
})

test("a delayed stale Trash cleanup refresh after card A saves rev 2 keeps A at rev 2 for its next PATCH", async () => {
  const noteB: ItemRecord = {
    ...original,
    id: 18,
    uid: "00000000-0000-4000-8000-000000000018",
    description: "note B",
    revision: 1,
  }
  const h = setup(original)
  let itemsList: ItemRecord[] = [original, noteB]

  // Trash note B starts cleanup bootstrap while note A is still at revision 1.
  const beforeCleanup = itemsList
  itemsList = [original]
  const staleCleanupResponse = [original]

  // Before the stale bootstrap lands, edit A and acknowledge revision 2.
  h.edit("saved revision 2")
  const rev2 = revision("saved revision 2", 2)
  h.replies.push(saved(rev2))
  assert.equal(await h.save(), true)
  itemsList = [rev2]
  const sessionAfterRev2 = h.active().editorSessionId

  // Delayed stale bootstrap arrives (A at rev 1): merge + remap must preserve rev 2 and editorSessionId.
  itemsList = mergeStartupItems(beforeCleanup, itemsList, staleCleanupResponse)
  assert.equal(itemsList.find((item) => item.id === original.id)?.revision, 2)
  h.patchEntry(
    h.active().key,
    remapOpenEntryAfterRefresh(h.active(), itemsList, [], [], []),
  )
  assert.equal(h.active().baseRevision, 2)
  assert.equal(h.active().form.description, "saved revision 2")
  assert.equal(h.active().editorSessionId, sessionAfterRev2)

  // Next edit on A must PATCH against revision 2, not stale revision 1.
  h.edit("saved revision 3")
  h.replies.push(saved(revision("saved revision 3", 3)))
  assert.equal(await h.save(), true)
  assert.equal(h.requests[1]?.method, "PATCH")
  assert.equal(h.requests[1]?.body.expectedRevision, 2)
  assert.equal(h.active().baseRevision, 3)
})


test("a missing tag pruned by Trash or deleted in another tab is dropped on PATCH 400 so closed note text saves with remaining live tags and notifies the user", async () => {
  const noteB: ItemRecord = {
    ...original,
    id: 19,
    uid: "00000000-0000-4000-8000-000000000019",
    description: "note B",
    revision: 1,
  }
  unmarkItemDeletedByUser(noteB.id)
  const liveTagKeep: TagRecord = {
    id: 55,
    workspaceId: original.workspaceId,
    label: "keep",
    itemCount: 1,
    lastUsedAt: null,
  }
  let sharedTags: TagRecord[] = [liveTagKeep]
  let serverTags: TagRecord[] = [liveTagKeep]
  const noteAWithKeepTag: ItemRecord = {
    ...original,
    tags: [{ id: 55, label: "keep" }],
  }
  const h = setup(noteAWithKeepTag, {
    findMissingTagIds: (tagIds) =>
      findMissingTagIds(tagIds, {
        isSameScope: () => true,
        getTags: () => sharedTags,
        fetchLiveTags: async () => serverTags,
        setTags: (next) => {
          sharedTags = next
        },
      }),
  })
  h.openExisting(noteB)
  const entryA = h.entry("note:17")!
  const deps = {
    getOpenItems: h.getOpenItems,
    detachedSaves: h.detachedSaves,
    pendingTaxonomyByUid: h.pendingTaxonomyByUid,
    directWrites: h.backgroundWrites,
    isSameScope: () => true,
    patchEntry: h.patchEntry,
    persistOpenItems: () => {},
    saveEntry: h.engine.saveEntry,
  }

  // Note A already has live tag 55 and starts creating tag "urgent" (id 42, response held).
  h.patchEntry(entryA.key, { pendingTagLabels: ["urgent"] })
  let releaseTagCreate!: (tag: TagRecord) => void
  const tagTask = runTrackedTaxonomy(deps, entryA.key, entryA.uid, async () => {
    const created = await new Promise<TagRecord>((resolve) => {
      releaseTagCreate = resolve
    })
    applyTaxonomyToOpenOrDetached(
      deps,
      entryA.key,
      entryA.uid,
      (entry) => ({
        pendingTagLabels: entry.pendingTagLabels.filter((label) => label !== "urgent"),
        form: { ...entry.form, selectedTagIds: [...entry.form.selectedTagIds, created.id] },
      }),
      (record) => ({
        ...record,
        pendingTagLabels: (record.pendingTagLabels ?? []).filter((label) => label !== "urgent"),
        form: { ...record.form, selectedTagIds: [...record.form.selectedTagIds, created.id] },
      }),
    )
    return true
  })

  // Close A while the tag response is still held.
  h.focus(entryA.key)
  h.close()
  assert.ok(h.detachedSaves.has(entryA.key))

  // Trash unrelated note B succeeds and prunes unused tag 42 on the server (same server state as another tab deleting 42).
  const deletedB = await runTrackedDelete(
    noteB.id,
    {
      backgroundWrites: h.backgroundWrites,
      detachedSaves: h.detachedSaves,
      isSameScope: () => true,
      saveEntry: h.engine.saveEntry,
      onError: () => {},
    },
    async (markRequested) => {
      markRequested()
      serverTags = [liveTagKeep]
      return true
    },
  )
  assert.equal(deletedB, true)
  unmarkItemDeletedByUser(noteB.id)

  // First PATCH with [55, 42] gets HTTP 400; retry drops missing 42 and saves cleanly with live tag 55.
  h.replies.push(
    Response.json(
      { error: "One or more tag ids were not found for this workspace." },
      { status: 400 },
    ),
  )
  h.replies.push(
    saved({
      ...noteAWithKeepTag,
      revision: 2,
      tags: [{ id: 55, label: "keep" }],
    }),
  )

  const flushPromise = h.engine.flushAllPendingSaves()
  releaseTagCreate({
    id: 42,
    workspaceId: original.workspaceId,
    label: "urgent",
    itemCount: 0,
    lastUsedAt: null,
  })

  assert.equal(await tagTask, true)
  assert.equal(await flushPromise, true)
  assert.equal(h.detachedSaves.size, 0)
  assert.equal(h.requests.length, 2)
  assert.deepEqual(h.requests[0]?.body.item.tagIds, [42, 55])
  assert.equal(h.requests[1]?.body.item.tagIds, undefined)
  assert.equal(h.statusMessages.at(-1), "Note saved; a removed tag could not be attached.")
  assert.deepEqual(h.cached()?.tags, [{ id: 55, label: "keep" }])
})

test("two independent clients: deleting an unused tag in Tab B never resurrects it when Tab A closes and saves text", async () => {
  // Server state shared by Tab A and Tab B: Tab A created tag 42 ("Urgent"), then Tab B deleted tag 42.
  let serverTags: TagRecord[] = []
  let tabATags: TagRecord[] = [
    { id: 42, workspaceId: original.workspaceId, label: "Urgent", itemCount: 0, lastUsedAt: null },
  ]
  const tabA = setup(original, {
    findMissingTagIds: (tagIds) =>
      findMissingTagIds(tagIds, {
        isSameScope: () => true,
        getTags: () => tabATags,
        fetchLiveTags: async () => serverTags,
        setTags: (next) => {
          tabATags = next
        },
      }),
  })

  tabA.patchEntry(tabA.active().key, (entry) => ({
    form: { ...entry.form, description: "Tab A text edit", selectedTagIds: [42] },
  }))
  tabA.replies.push(
    Response.json(
      { error: "One or more tag ids were not found for this workspace." },
      { status: 400 },
    ),
  )
  tabA.replies.push(
    saved({
      ...original,
      description: "Tab A text edit",
      revision: 2,
      tags: [],
    }),
  )

  // Tab A closes the note after Tab B already deleted tag 42 on the server.
  serverTags = []
  tabA.close()
  assert.equal(await tabA.engine.flushAllPendingSaves(), true)
  assert.deepEqual(
    tabA.requests.map((r) => r.method),
    ["PATCH", "PATCH"],
    "Tab A only retries PATCH without recreating the tag deleted in Tab B",
  )
  assert.equal(tabA.detachedSaves.size, 0)
  assert.equal(tabA.requests.length, 2)
  assert.equal(tabA.requests[1]?.body.item.description, "Tab A text edit")
  assert.equal(tabA.requests[1]?.body.item.tagIds, undefined)
  assert.equal(tabA.statusMessages.at(-1), "Note saved; a removed tag could not be attached.")
  assert.deepEqual(tabATags, [])
  assert.equal(tabA.cached()?.description, "Tab A text edit")
  assert.deepEqual(tabA.cached()?.tags, [])
})

test("a second tag removed while the first missing-tag lookup is in flight is dropped on the second retry with plural notice", async () => {
  const tagB: TagRecord = {
    id: 55,
    workspaceId: original.workspaceId,
    label: "tagB",
    itemCount: 1,
    lastUsedAt: null,
  }
  let sharedTags: TagRecord[] = [tagB]
  let fetchCount = 0
  const h = setup(original, {
    findMissingTagIds: (tagIds) =>
      findMissingTagIds(tagIds, {
        isSameScope: () => true,
        getTags: () => sharedTags,
        fetchLiveTags: async () => {
          fetchCount += 1
          // First GET sees 42 gone and 55 still live; 55 is deleted before retry PATCH, so second GET returns [].
          return fetchCount === 1 ? [tagB] : []
        },
        setTags: (next) => {
          sharedTags = next
        },
      }),
  })

  h.patchEntry(h.active().key, (entry) => ({
    form: { ...entry.form, description: "saved despite two deleted tags", selectedTagIds: [42, 55] },
  }))
  h.replies.push(
    Response.json(
      { error: "One or more tag ids were not found for this workspace." },
      { status: 400 },
    ),
  )
  h.replies.push(
    Response.json(
      { error: "One or more tag ids were not found for this workspace." },
      { status: 400 },
    ),
  )
  h.replies.push(
    saved({
      ...original,
      description: "saved despite two deleted tags",
      revision: 2,
      tags: [],
    }),
  )
  h.close()
  assert.equal(await h.engine.flushAllPendingSaves(), true)
  assert.equal(fetchCount, 2)
  assert.equal(h.detachedSaves.size, 0)
  assert.equal(h.requests.length, 3)
  assert.deepEqual(h.requests[0]?.body.item.tagIds, [42, 55])
  assert.deepEqual(h.requests[1]?.body.item.tagIds, [55])
  assert.equal(h.requests[2]?.body.item.description, "saved despite two deleted tags")
  assert.equal(h.requests[2]?.body.item.tagIds, undefined)
  assert.equal(h.statusMessages.at(-1), "Note saved; removed tags could not be attached.")
})

test("a cleanup refresh before a tag create resolves preserves pendingTagLabels whether the card stays open or closes", async () => {
  // Case 1: card stays open through the refresh and tag completion.
  const openH = setup(original)
  const openEntry = openH.active()
  const openDeps = {
    getOpenItems: openH.getOpenItems,
    detachedSaves: openH.detachedSaves,
    pendingTaxonomyByUid: openH.pendingTaxonomyByUid,
    directWrites: openH.backgroundWrites,
    isSameScope: () => true,
    patchEntry: openH.patchEntry,
    persistOpenItems: () => {},
    saveEntry: openH.engine.saveEntry,
  }
  openH.patchEntry(openEntry.key, { pendingTagLabels: ["urgent"] })
  let releaseOpenTag!: () => void
  const openTagTask = runTrackedTaxonomy(openDeps, openEntry.key, openEntry.uid, async () => {
    await new Promise<void>((resolve) => {
      releaseOpenTag = resolve
    })
    applyTaxonomyToOpenOrDetached(
      openDeps,
      openEntry.key,
      openEntry.uid,
      (entry) => {
        const hadPending = entry.pendingTagLabels.includes("urgent")
        const pendingTagLabels = entry.pendingTagLabels.filter((label) => label !== "urgent")
        if (!hadPending) return { pendingTagLabels }
        return {
          pendingTagLabels,
          form: { ...entry.form, selectedTagIds: [...entry.form.selectedTagIds, 77] },
        }
      },
      (record) => record,
    )
    return true
  })

  // Cleanup refresh from trashing another note lands while A is clean and open.
  openH.patchEntry(
    openEntry.key,
    remapOpenEntryAfterRefresh(openH.active(), [original], [], [], []),
  )
  assert.deepEqual(openH.active().pendingTagLabels, ["urgent"])
  releaseOpenTag()
  assert.equal(await openTagTask, true)
  assert.deepEqual(openH.active().form.selectedTagIds, [77])
  assert.deepEqual(openH.active().pendingTagLabels, [])

  // Case 2: card is closed after the refresh lands, before the tag response arrives.
  const closedH = setup(original)
  const closedEntry = closedH.active()
  const closedDeps = {
    getOpenItems: closedH.getOpenItems,
    detachedSaves: closedH.detachedSaves,
    pendingTaxonomyByUid: closedH.pendingTaxonomyByUid,
    directWrites: closedH.backgroundWrites,
    isSameScope: () => true,
    patchEntry: closedH.patchEntry,
    persistOpenItems: () => {},
    saveEntry: closedH.engine.saveEntry,
  }
  closedH.patchEntry(closedEntry.key, { pendingTagLabels: ["urgent"] })
  let releaseClosedTag!: () => void
  const closedTagTask = runTrackedTaxonomy(closedDeps, closedEntry.key, closedEntry.uid, async () => {
    await new Promise<void>((resolve) => {
      releaseClosedTag = resolve
    })
    applyTaxonomyToOpenOrDetached(
      closedDeps,
      closedEntry.key,
      closedEntry.uid,
      (entry) => entry,
      (record) => {
        const hadPending = (record.pendingTagLabels ?? []).includes("urgent")
        const pendingTagLabels = (record.pendingTagLabels ?? []).filter((label) => label !== "urgent")
        if (!hadPending) return { ...record, pendingTagLabels }
        return {
          ...record,
          pendingTagLabels,
          form: { ...record.form, selectedTagIds: [...record.form.selectedTagIds, 88] },
        }
      },
    )
    return true
  })

  closedH.patchEntry(
    closedEntry.key,
    remapOpenEntryAfterRefresh(closedH.active(), [original], [], [], []),
  )
  closedH.close()
  assert.deepEqual(closedH.detachedSaves.get(closedEntry.key)?.pendingTagLabels, ["urgent"])

  closedH.replies.push(
    saved({
      ...original,
      revision: 2,
      tags: [{ id: 88, label: "urgent" }],
    }),
  )
  releaseClosedTag()
  assert.equal(await closedTagTask, true)
  assert.equal(await closedH.engine.flushAllPendingSaves(), true)
  assert.equal(closedH.detachedSaves.size, 0)
  assert.deepEqual(closedH.requests[0]?.body.item.tagIds, [88])
})

test("owned-409 follow-up PATCH with missing-tag drop stays tied to its attempted form when typing and undoing before close", async () => {
  let releaseTagLookup!: (tags: TagRecord[]) => void
  const h = setup(original, {
    findMissingTagIds: (tagIds) =>
      findMissingTagIds(tagIds, {
        isSameScope: () => true,
        getTags: () => [],
        fetchLiveTags: () =>
          new Promise<TagRecord[]>((resolve) => {
            releaseTagLookup = resolve
          }),
        setTags: () => {},
      }),
  })

  // First PATCH with text "A" loses its reply (server actually stored rev 2 with our saveId).
  h.edit("A")
  h.replies.push(failed())
  assert.equal(await h.save(), false)
  const ownedSaveId = h.requests[0]!.body.saveId!
  const storedRev2: ItemRecord = {
    ...original,
    description: "A",
    revision: 2,
    lastSaveId: ownedSaveId,
  }

  // Attach missing tag 42 to "A", then trigger save:
  // 1) Initial PATCH (rev 1) gets owned 409 (rev 2 with "A").
  // 2) Follow-up PATCH inside recover() (rev 2) sends tagIds: [42] and gets HTTP 400.
  // 3) While tag lookup is held, user types "B", then undoes back to "A" and closes the card.
  h.patchEntry(h.active().key, (entry) => ({
    form: { ...entry.form, selectedTagIds: [42] },
  }))
  h.replies.push(conflict(storedRev2))
  h.replies.push(
    Response.json(
      { error: "One or more tag ids were not found for this workspace." },
      { status: 400 },
    ),
  )
  let releaseFinalPatch!: (reply: Response) => void
  h.replies.push(
    new Promise((resolve) => {
      releaseFinalPatch = resolve
    }),
  )

  const savePromise = h.save()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.ok(releaseTagLookup, "missing-tag lookup should be waiting on live tag list")

  // Type "B" during lookup, release lookup (drops 42), undo to "A", and close.
  h.edit("B")
  releaseTagLookup([])
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(h.requests.length, 4)
  assert.equal(
    h.requests[3]?.body.item.description,
    undefined,
    "retry PATCH must stay tied to attempted text 'A' (unchanged from rev 2), never smuggling in 'B'",
  )
  assert.equal(h.requests[3]?.body.item.tagIds, undefined)

  h.edit("A")
  h.close()
  releaseFinalPatch(
    saved({
      ...storedRev2,
      description: "A",
      revision: 3,
      tags: [],
    }),
  )
  assert.equal(await savePromise, true)
  assert.equal(await h.engine.flushAllPendingSaves(), true)
  assert.equal(h.detachedSaves.size, 0)
  assert.equal(h.cached()?.description, "A")
})

test("a slow findMissingTagIds lookup preserves both concurrent local tag creation and rename in the shared picker", async () => {
  const urgentBefore: TagRecord = {
    id: 70,
    workspaceId: original.workspaceId,
    label: "urgent",
    itemCount: 1,
    lastUsedAt: null,
  }
  let sharedTags: TagRecord[] = [urgentBefore]
  let releaseLookup!: (tags: TagRecord[]) => void

  const lookupPromise = findMissingTagIds([42], {
    isSameScope: () => true,
    getTags: () => sharedTags,
    fetchLiveTags: () =>
      new Promise<TagRecord[]>((resolve) => {
        releaseLookup = resolve
      }),
    setTags: (next) => {
      sharedTags = next
    },
  })

  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.ok(releaseLookup)

  // While lookup is in flight, card B creates tag 55 ("project") and renames tag 70 to "today".
  const projectTag: TagRecord = {
    id: 55,
    workspaceId: original.workspaceId,
    label: "project",
    itemCount: 0,
    lastUsedAt: null,
  }
  const renamedToday: TagRecord = { ...urgentBefore, label: "today" }
  sharedTags = [projectTag, renamedToday]

  releaseLookup([urgentBefore])
  const missing = await lookupPromise
  assert.deepEqual(missing, new Set([42]))
  assert.equal(sharedTags.find((tag) => tag.id === 70)?.label, "today")
  assert.equal(sharedTags.find((tag) => tag.id === 55)?.label, "project")
})

test("pruneDeletedTagsFromDetachedSaves strips explicitly deleted tag IDs from idle detached records", () => {
  const h = setup(original)
  const idleDetached = new Map<string, DetachedSave>([
    [
      "note:17",
      {
        uid: original.uid,
        itemId: original.id,
        view: "note",
        form: { ...h.active().form, description: original.description ?? "", selectedTagIds: [42, 55] },
        baseRevision: 1,
        baseTimeModified: original.timeModified,
        savedSignature: null,
      },
    ],
  ])
  pruneDeletedTagsFromDetachedSaves(idleDetached, new Map(), new Set([42]), () => {})
  assert.deepEqual(idleDetached.get("note:17")?.form.selectedTagIds, [55])
})

test("a delayed Trash cleanup refresh arriving after tag/category/subcategory/status creation finishes keeps them on the draft", async () => {
  const h = setup(original)
  const createdTag: TagRecord = {
    id: 42,
    workspaceId: original.workspaceId,
    label: "urgent",
    itemCount: 0,
    lastUsedAt: null,
  }
  const newCategory: CategoryRecord = {
    id: 30,
    workspaceId: original.workspaceId,
    label: "work",
    itemCount: 0,
    lastUsedAt: null,
    subcategories: [
      {
        id: 31,
        categoryId: 30,
        label: "ops",
        itemCount: 0,
        lastUsedAt: null,
      },
    ],
  }
  const newStatus: StatusRecord = {
    id: 40,
    workspaceId: original.workspaceId,
    label: "in progress",
    position: 1,
    itemCount: 0,
    lastUsedAt: null,
  }
  h.patchEntry(h.active().key, (entry) => ({
    pendingTagLabels: [],
    form: {
      ...entry.form,
      selectedCategoryId: 30,
      selectedSubcategoryId: 31,
      selectedStatusId: 40,
      selectedTagIds: [42],
    },
    categoryInputValue: "work / ops",
  }))

  // Delayed Trash cleanup response arrives with empty stale lists.
  const mergedCategories = mergeStartupCategories([], [newCategory], [])
  const mergedStatuses = mergeStartupStatuses([], [newStatus], [])
  const mergedTags = mergeStartupTags([], [createdTag], [])
  h.patchEntry(
    h.active().key,
    remapOpenEntryAfterRefresh(
      h.active(),
      [original],
      mergedCategories,
      mergedStatuses,
      mergedTags,
    ),
  )
  assert.equal(h.active().form.selectedCategoryId, 30)
  assert.equal(h.active().form.selectedSubcategoryId, 31)
  assert.equal(h.active().form.selectedStatusId, 40)
  assert.deepEqual(h.active().form.selectedTagIds, [42])

  h.replies.push(
    saved({
      ...original,
      revision: 2,
      category: { id: 30, label: "work" },
      subcategory: { id: 31, label: "ops" },
      status: { id: 40, label: "in progress" },
      tags: [{ id: 42, label: "urgent" }],
    }),
  )
  h.close()
  assert.equal(await h.engine.flushAllPendingSaves(), true)
  assert.equal(h.detachedSaves.size, 0)
  assert.equal(h.requests.length, 1)
  assert.equal(h.requests[0]?.body.item.categoryId, 30)
  assert.deepEqual(h.requests[0]?.body.item.tagIds, [42])
  assert.equal(h.cached()?.category?.id, 30)
  assert.equal(h.cached()?.subcategory?.id, 31)
  assert.equal(h.cached()?.status?.id, 40)
})

test("production prepareGroupActionWrites settles pending detached taxonomy callbacks across abort and retry before preview/submit", async () => {
  let groupDialogOpen = true
  const h = setup(original, { isGroupDialogOpen: () => groupDialogOpen })
  const entryA = h.active()
  const deps = {
    getOpenItems: h.getOpenItems,
    detachedSaves: h.detachedSaves,
    pendingTaxonomyByUid: h.pendingTaxonomyByUid,
    directWrites: h.backgroundWrites,
    isSameScope: () => true,
    patchEntry: h.patchEntry,
    persistOpenItems: () => {},
    saveEntry: h.engine.saveEntry,
  }

  h.patchEntry(entryA.key, { pendingTagLabels: ["urgent"] })
  let releaseTagCreate!: () => void
  const tagTask = runTrackedTaxonomy(deps, entryA.key, entryA.uid, async () => {
    await new Promise<void>((resolve) => {
      releaseTagCreate = resolve
    })
    applyTaxonomyToOpenOrDetached(
      deps,
      entryA.key,
      entryA.uid,
      (entry) => entry,
      (record) => ({
        ...record,
        pendingTagLabels: (record.pendingTagLabels ?? []).filter((label) => label !== "urgent"),
        form: { ...record.form, selectedTagIds: [...record.form.selectedTagIds, 77] },
      }),
    )
    return true
  })
  h.close()
  assert.ok(h.detachedSaves.has(entryA.key))

  const prepareDeps = {
    backgroundWrites: h.backgroundWrites,
    settlePendingItemWrites: async () => {},
    isSameScope: () => true,
    getOpenItems: h.getOpenItems,
    detachedSaves: h.detachedSaves,
    saveEntry: h.engine.saveEntry,
    persistOpenItems: () => {},
  }

  const firstController = new AbortController()
  const firstAttempt = prepareGroupActionWrites(prepareDeps, firstController.signal)
  firstController.abort(new DOMException("Aborted", "AbortError"))
  await assert.rejects(firstAttempt, { name: "AbortError" })
  assert.equal(h.requests.length, 0)

  const retryController = new AbortController()
  const retryAttempt = prepareGroupActionWrites(prepareDeps, retryController.signal)
  h.replies.push(
    saved({
      ...original,
      revision: 2,
      tags: [{ id: 77, label: "urgent" }],
    }),
  )
  releaseTagCreate()
  await retryAttempt
  assert.equal(await tagTask, true)
  assert.equal(h.detachedSaves.size, 0)
  assert.equal(h.requests.length, 1)
  assert.deepEqual(h.requests[0]?.body.item.tagIds, [77])
  groupDialogOpen = false
})

test("prepareGroupActionWrites retry reconciles a closed draft with an unresolved lost POST before preview", async () => {
  let groupDialogOpen = true
  const h = setup(null, { isGroupDialogOpen: () => groupDialogOpen })
  const draftUid = h.active().uid

  let releaseLostPost!: (reply: Response) => void
  h.replies.push(
    new Promise((resolve) => {
      releaseLostPost = resolve
    }),
  )
  h.edit("initial text")
  const firstSave = h.engine.saveEntry(h.active().key, "flush")
  const postSaveId = h.requests[0]!.body.saveId!
  h.edit("final edited text")
  const draftKey = h.close()
  assert.ok(h.detachedSaves.has(draftKey))

  const prepareDeps = {
    backgroundWrites: h.backgroundWrites,
    settlePendingItemWrites: async () => {
      const settled = await Promise.allSettled([...h.saveInFlight.values()])
      if (settled.some((result) => result.status === "rejected")) {
        throw new Error("An item could not be saved.")
      }
    },
    isSameScope: () => true,
    getOpenItems: h.getOpenItems,
    detachedSaves: h.detachedSaves,
    saveEntry: h.engine.saveEntry,
    persistOpenItems: () => {},
  }

  const firstPrep = prepareGroupActionWrites(prepareDeps)
  releaseLostPost(failed())
  assert.equal(await firstSave, false)
  await assert.rejects(firstPrep, /An item could not be saved/)
  assert.equal(h.saveInFlight.size, 0)
  assert.equal(h.detachedSaves.get(draftKey)?.itemId, null)
  assert.equal(h.detachedSaves.get(draftKey)?.needsReconcile, true)

  const committedOnServer: ItemRecord = {
    ...original,
    id: 88,
    uid: draftUid,
    description: "initial text",
    revision: 1,
    lastSaveId: postSaveId,
  }
  const updatedOnServer: ItemRecord = {
    ...committedOnServer,
    description: "final edited text",
    revision: 2,
  }
  h.replies.push(saved(committedOnServer, 200))
  h.replies.push(saved(updatedOnServer, 200))
  await prepareGroupActionWrites(prepareDeps)

  assert.equal(h.detachedSaves.size, 0)
  assert.equal(h.cached()?.id, 88)
  assert.equal(h.cached()?.description, "final edited text")
  assert.equal(h.cached()?.revision, 2)
  groupDialogOpen = false
})

test("prepareGroupActionWrites rechecks until edits typed and closed during a retry PATCH are flushed before preview", async () => {
  let groupDialogOpen = true
  const h = setup(original, { isGroupDialogOpen: () => groupDialogOpen })

  const prepareDeps = {
    backgroundWrites: h.backgroundWrites,
    settlePendingItemWrites: async () => {
      const settled = await Promise.allSettled([...h.saveInFlight.values()])
      if (settled.some((result) => result.status === "rejected")) {
        throw new Error("An item could not be saved.")
      }
    },
    isSameScope: () => true,
    getOpenItems: h.getOpenItems,
    detachedSaves: h.detachedSaves,
    saveEntry: h.engine.saveEntry,
    persistOpenItems: () => {},
  }

  h.edit("line 1")
  h.replies.push(failed())
  await assert.rejects(prepareGroupActionWrites(prepareDeps), /Save the pending note changes/)

  let releaseRetryPatch!: (reply: Response) => void
  h.replies.push(
    new Promise((resolve) => {
      releaseRetryPatch = resolve
    }),
  )
  let previewCalled = false
  const retryAndPreview = prepareGroupActionWrites(prepareDeps).then(() => {
    previewCalled = true
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.ok(releaseRetryPatch)

  h.edit("line 1\nline 2")
  const closedKey = h.close()
  assert.ok(h.detachedSaves.has(closedKey))

  let releaseSecondPatch!: (reply: Response) => void
  h.replies.push(
    new Promise((resolve) => {
      releaseSecondPatch = resolve
    }),
  )
  releaseRetryPatch(saved(revision("line 1", 2)))
  await new Promise((resolve) => setTimeout(resolve, 0))

  assert.equal(previewCalled, false)
  assert.ok(releaseSecondPatch)

  releaseSecondPatch(saved(revision("line 1\nline 2", 3)))
  await retryAndPreview
  assert.equal(previewCalled, true)
  assert.equal(h.detachedSaves.size, 0)
  assert.equal(h.cached()?.description, "line 1\nline 2")
  assert.equal(h.cached()?.revision, 3)
  groupDialogOpen = false
})

test("prepareGroupActionWrites rechecks deferred cleared-draft creates on retry and deletes a late-committed row before preview", async () => {
  let groupDialogOpen = false
  const h = setup(original, { isGroupDialogOpen: () => groupDialogOpen })

  h.newDraft()
  const draftUid = h.active().uid
  h.edit("ephemeral draft")
  h.replies.push(failed())
  assert.equal(await h.save(), false)
  const postSaveId = h.requests[0]!.body.saveId!
  h.edit("")
  h.replies.push(Response.json({ items: [] }))
  assert.equal(await h.save(), true)
  const draftKey = h.close()
  assert.equal(h.detachedSaves.get(draftKey)?.needsReconcile, false)
  assert.equal(h.detachedSaves.get(draftKey)?.deferredCreateLookup, true)

  groupDialogOpen = true
  h.editEntry("note:17", "updated stored note")
  const prepareDeps = {
    backgroundWrites: h.backgroundWrites,
    settlePendingItemWrites: async () => {},
    resumeDeferredCreateLookups: h.engine.resumeDeferredCreateLookups,
    isSameScope: () => true,
    getOpenItems: h.getOpenItems,
    detachedSaves: h.detachedSaves,
    saveEntry: h.engine.saveEntry,
    persistOpenItems: () => {},
  }
  h.replies.push(failed())
  h.replies.push(Response.json({ items: [] }))
  await assert.rejects(prepareGroupActionWrites(prepareDeps), /Save the pending note changes/)
  assert.equal(h.detachedSaves.get(draftKey)?.deferredCreateLookup, true)

  const lateCommitted: ItemRecord = {
    ...original,
    id: 88,
    uid: draftUid,
    description: "ephemeral draft",
    revision: 1,
    lastSaveId: postSaveId,
  }
  h.replies.push(saved(revision("updated stored note", 2)))
  h.replies.push(Response.json({ items: [lateCommitted] }))
  h.replies.push(Response.json({ deleted: true }, { status: 200 }))
  await prepareGroupActionWrites(prepareDeps)

  assert.equal(h.detachedSaves.size, 0)
  const deleteRequest = h.requests.find((req) => req.method === "DELETE")
  assert.ok(deleteRequest)
  assert.equal(deleteRequest?.body.itemId, 88)
  groupDialogOpen = false
})

test("typing replacement text into a cleared deferred-create draft saves on close and blocks flush until persisted", async () => {
  const h = setup(original)

  h.newDraft()
  const draftKey = h.active().key
  const draftUid = h.active().uid

  // Initial POST fails, then user clears text and GET returns empty -> deferredCreateLookup = true.
  h.edit("first draft")
  h.replies.push(failed())
  assert.equal(await h.save(), false)
  h.edit("")
  h.replies.push(Response.json({ items: [] }))
  assert.equal(await h.save(), true)
  assert.equal(h.entry(draftKey)?.deferredCreateLookup, true)

  // User types replacement text via patchEntryForm and closes before autosave fires.
  h.patchEntryForm(draftKey, (form) => ({ ...form, description: "replacement text" }))
  h.replies.push(failed()) // detached save attempt fails (offline)
  h.close()
  await new Promise((resolve) => setTimeout(resolve, 0))

  assert.equal(h.detachedSaves.get(draftKey)?.deferredCreateLookup, false)
  assert.equal(h.detachedSaves.get(draftKey)?.needsReconcile, true)
  assert.equal(h.detachedSaves.get(draftKey)?.form.description, "replacement text")

  // Flush must still fail while offline (blocking sign-out rather than discarding the draft).
  h.replies.push(failed())
  assert.equal(await h.engine.flushAllPendingSaves(), false)
  assert.ok(h.detachedSaves.has(draftKey))

  // Retry succeeds: POSTs the replacement text, clears detachedSaves, and returns true.
  const created: ItemRecord = {
    ...original,
    id: 91,
    uid: draftUid,
    description: "replacement text",
    revision: 1,
  }
  h.replies.push(saved(created, 201))
  assert.equal(await h.engine.flushAllPendingSaves(), true)
  assert.equal(h.detachedSaves.size, 0)
  const postRequests = h.requests.filter((req) => req.method === "POST")
  assert.equal(postRequests.at(-1)?.body.item.description, "replacement text")
  assert.equal(h.cached()?.id, 91)
})

test("missing-tag notice survives a transient 503 retry and displays once the follow-up flush saves", async () => {
  const h = setup(original, {
    findMissingTagIds: async (tagIds) => new Set(tagIds.filter((id) => id === 42)),
  })
  const entry = h.active()
  h.patchEntry(entry.key, {
    form: { ...entry.form, description: "text with removed tag", selectedTagIds: [42, 55] },
  })

  // First PATCH gets 400 invalid tag ids -> drops 42; immediate retry gets 503.
  h.replies.push(
    Response.json({ error: "One or more tag ids do not belong to this workspace." }, { status: 400 }),
  )
  h.replies.push(Response.json({ error: "Temporarily unavailable" }, { status: 503 }))
  const closedKey = h.close()
  await new Promise((resolve) => setTimeout(resolve, 0))

  assert.ok(h.detachedSaves.has(closedKey))
  assert.deepEqual(h.detachedSaves.get(closedKey)?.form.selectedTagIds, [55])
  assert.equal(h.statusMessages.length, 0)

  // Subsequent flush succeeds and emits the deferred missing-tag notice.
  const persisted: ItemRecord = {
    ...revision("text with removed tag", 2),
    tags: [{ id: 55, label: "kept" }],
  }
  h.replies.push(saved(persisted))
  assert.equal(await h.engine.flushAllPendingSaves(), true)
  assert.equal(h.detachedSaves.size, 0)
  assert.equal(h.cached()?.description, "text with removed tag")
  assert.equal(h.statusMessages.at(-1), "Note saved; a removed tag could not be attached.")

  // Next unrelated save on the same item does not repeat the notice.
  h.reopen(persisted)
  h.edit("later edit")
  h.replies.push(saved({ ...persisted, description: "later edit", revision: 3 }))
  assert.equal(await h.save(), true)
  assert.equal(h.statusMessages.length, 1)
})

test("overlapping trash deletes updating workspace items functionally never restore an earlier deleted item", async () => {
  const itemA: ItemRecord = { ...original, id: 101, uid: "00000000-0000-4000-8000-000000000101" }
  const itemB: ItemRecord = { ...original, id: 102, uid: "00000000-0000-4000-8000-000000000102" }
  const itemC: ItemRecord = { ...original, id: 103, uid: "00000000-0000-4000-8000-000000000103" }
  useWorkspaceStore.getState().reset()
  useWorkspaceStore.getState().setItems([itemA, itemB, itemC])

  const h = setup(itemA)
  const pendingDeletes = new Map<number, Promise<boolean>>()
  const deleteDeps = {
    backgroundWrites: h.backgroundWrites,
    pendingDeletes,
    detachedSaves: h.detachedSaves,
    isSameScope: () => true,
    saveEntry: h.engine.saveEntry,
    onError: () => {},
  }

  let releaseA!: () => void
  let releaseB!: () => void
  const deleteA = runTrackedDelete(itemA.id, deleteDeps, async (markRequested) => {
    markRequested()
    await new Promise<void>((resolve) => {
      releaseA = resolve
    })
    useWorkspaceStore.getState().setItems((prev) => prev.filter((item) => item.id !== itemA.id))
    return true
  })
  const deleteB = runTrackedDelete(itemB.id, deleteDeps, async (markRequested) => {
    markRequested()
    await new Promise<void>((resolve) => {
      releaseB = resolve
    })
    useWorkspaceStore.getState().setItems((prev) => prev.filter((item) => item.id !== itemB.id))
    return true
  })

  releaseA()
  releaseB()
  assert.deepEqual(await Promise.all([deleteA, deleteB]), [true, true])
  assert.deepEqual(
    useWorkspaceStore.getState().items.map((item) => item.id),
    [itemC.id],
  )
  unmarkItemDeletedByUser(itemA.id)
  unmarkItemDeletedByUser(itemB.id)
  useWorkspaceStore.getState().reset()
})

test("typing and undoing replacement text through patchEntryForm keeps deferredCreateLookup for prepareGroupActionWrites", async () => {
  let groupDialogOpen = false
  const h = setup(original, { isGroupDialogOpen: () => groupDialogOpen })

  h.newDraft()
  const draftKey = h.active().key
  const draftUid = h.active().uid

  // Initial POST loses its reply; user clears text and lookup returns empty -> deferredCreateLookup = true.
  h.patchEntryForm(draftKey, (form) => ({ ...form, description: "first draft" }))
  h.replies.push(failed())
  assert.equal(await h.save(), false)
  const postSaveId = h.requests[0]!.body.saveId!

  h.patchEntryForm(draftKey, (form) => ({ ...form, description: "" }))
  h.replies.push(Response.json({ items: [] }))
  assert.equal(await h.save(), true)
  assert.equal(h.entry(draftKey)?.deferredCreateLookup, true)

  // User types replacement text and undoes it back to empty before autosave runs.
  h.patchEntryForm(draftKey, (form) => ({ ...form, description: "replacement" }))
  h.patchEntryForm(draftKey, (form) => ({ ...form, description: "" }))
  assert.equal(h.entry(draftKey)?.deferredCreateLookup, true)

  // Closing retains the detached deferred-create marker for later reconciliation.
  h.close()
  assert.equal(h.detachedSaves.get(draftKey)?.deferredCreateLookup, true)

  // Group preparation rechecks deferred creates and deletes the late-committed row before preview.
  groupDialogOpen = true
  const lateCommitted: ItemRecord = {
    ...original,
    id: 92,
    uid: draftUid,
    description: "first draft",
    revision: 1,
    lastSaveId: postSaveId,
  }
  h.replies.push(Response.json({ items: [lateCommitted] }))
  h.replies.push(Response.json({ deleted: true }, { status: 200 }))
  await prepareGroupActionWrites({
    backgroundWrites: h.backgroundWrites,
    settlePendingItemWrites: async () => {},
    resumeDeferredCreateLookups: h.engine.resumeDeferredCreateLookups,
    isSameScope: () => true,
    getOpenItems: h.getOpenItems,
    detachedSaves: h.detachedSaves,
    saveEntry: h.engine.saveEntry,
    persistOpenItems: () => {},
  })

  assert.equal(h.detachedSaves.size, 0)
  const deleteRequest = h.requests.find((req) => req.method === "DELETE")
  assert.equal(deleteRequest?.body.itemId, 92)
  groupDialogOpen = false
})

test("confirmed trash deletion rejects a delayed save 200 and cleanup merge, while rejected delete lets edits resume", async () => {
  const itemConfirmed: ItemRecord = {
    ...original,
    id: 201,
    uid: "00000000-0000-4000-8000-000000000201",
    description: "to trash",
    revision: 1,
  }
  const itemKept: ItemRecord = {
    ...original,
    id: 202,
    uid: "00000000-0000-4000-8000-000000000202",
    description: "still live",
    revision: 1,
  }
  unmarkItemDeletedByUser(itemConfirmed.id)
  unmarkItemDeletedByUser(itemKept.id)

  // Order 1: autosave PATCH is in flight, confirmed DELETE finishes first, then delayed PATCH 200 arrives.
  const h1 = setup(itemConfirmed)
  useWorkspaceStore.getState().reset()
  useWorkspaceStore.getState().setItems([itemConfirmed, itemKept])

  let releasePatch1!: (reply: Response) => void
  h1.replies.push(
    new Promise((resolve) => {
      releasePatch1 = resolve
    }),
  )
  h1.edit("edited right before trash")
  const patchPromise1 = h1.save()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.ok(releasePatch1)

  const delete1 = await runTrackedDelete(
    itemConfirmed.id,
    {
      backgroundWrites: h1.backgroundWrites,
      pendingDeletes: new Map(),
      detachedSaves: h1.detachedSaves,
      isSameScope: () => true,
      saveEntry: h1.engine.saveEntry,
      onError: () => {},
    },
    async (markRequested) => {
      markRequested()
      markItemDeletionConfirmed(itemConfirmed.id)
      useWorkspaceStore
        .getState()
        .setItems((prev) => prev.filter((item) => item.id !== itemConfirmed.id))
      return true
    },
  )
  assert.equal(delete1, true)
  assert.equal(wasItemDeletionConfirmed(itemConfirmed.id), true)

  // Cleanup GET starts after delete removed itemConfirmed from live items.
  const beforeCleanup = useWorkspaceStore.getState().items
  const staleSaved: ItemRecord = {
    ...itemConfirmed,
    description: "edited right before trash",
    revision: 2,
  }
  releasePatch1(saved(staleSaved))
  await patchPromise1

  // Delayed PATCH 200 must not merge back into saved state or survive cleanup merge.
  assert.notEqual(h1.cached()?.revision, 2)
  const merged = mergeStartupItems(beforeCleanup, [staleSaved, itemKept], [staleSaved, itemKept])
  assert.deepEqual(
    merged.map((item) => item.id),
    [itemKept.id],
  )
  unmarkItemDeletedByUser(itemConfirmed.id)

  // Order 2: PATCH 200 arrives while DELETE is in flight, then DELETE is rejected -> edits resume from rev 2.
  const h2 = setup(itemKept)
  let releaseDelete2!: () => void
  const deletePromise2 = runTrackedDelete(
    itemKept.id,
    {
      backgroundWrites: h2.backgroundWrites,
      pendingDeletes: new Map(),
      detachedSaves: h2.detachedSaves,
      isSameScope: () => true,
      saveEntry: h2.engine.saveEntry,
      onError: () => {},
    },
    async (markRequested) => {
      markRequested()
      await new Promise<void>((resolve) => {
        releaseDelete2 = resolve
      })
      throw new RequestError("Forbidden", 403)
    },
  )
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(wasItemDeletedByUser(itemKept.id), true)
  assert.equal(wasItemDeletionConfirmed(itemKept.id), false)

  // In-flight PATCH 200 still lands cleanly because deletion is not yet confirmed.
  h2.edit("edit while delete pending")
  const rev2: ItemRecord = { ...itemKept, description: "edit while delete pending", revision: 2 }
  h2.replies.push(saved(rev2))
  assert.equal(await h2.save(), true)
  assert.equal(h2.active().baseRevision, 2)
  assert.equal(h2.cached()?.revision, 2)

  // Reject the delete; user can continue editing from revision 2 to revision 3.
  releaseDelete2()
  assert.equal(await deletePromise2, false)
  assert.equal(wasItemDeletedByUser(itemKept.id), false)

  h2.edit("edit after rejected delete")
  const rev3: ItemRecord = { ...itemKept, description: "edit after rejected delete", revision: 3 }
  h2.replies.push(saved(rev3))
  assert.equal(await h2.save(), true)
  assert.equal(h2.requests.at(-1)?.body.expectedRevision, 2)
  assert.equal(h2.active().baseRevision, 3)
  assert.equal(h2.cached()?.description, "edit after rejected delete")
  unmarkItemDeletedByUser(itemKept.id)
  useWorkspaceStore.getState().reset()
})
