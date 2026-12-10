import assert from "node:assert/strict"
import test from "node:test"
import type { CategoryRecord, ItemRecord, StatusRecord, TagRecord } from "@lib/db-items"
import { RequestError } from "../src/lib/api"
import {
  applyTaxonomyToOpenOrDetached,
  createTagRecoveryTracker,
  incrementPendingTaxonomy,
  prepareGroupActionWrites,
  pruneDeletedTagsFromDetachedSaves,
  recoverPrunedTagIds,
  releasePendingTaxonomy,
  resolveTagValuesForEntry,
  runTrackedDelete,
  runTrackedTaxonomy,
  type TagRecoveryResult,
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
  unmarkItemDeletedByUser,
  wasItemDeletedByUser,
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
  type OpenItemEntry,
} from "../src/stores/openItems"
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
    recoverPrunedTagIds?: (tagIds: number[]) => Promise<TagRecoveryResult | null>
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
    recoverPrunedTagIds: options?.recoverPrunedTagIds,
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
    setStatusMessage: () => {},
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

test("a successful Trash that prunes an unattached newly created tag recovers on PATCH 400 before flush succeeds", async () => {
  const noteB: ItemRecord = {
    ...original,
    id: 19,
    uid: "00000000-0000-4000-8000-000000000019",
    description: "note B",
    revision: 1,
  }
  unmarkItemDeletedByUser(noteB.id)
  const tracker = createTagRecoveryTracker()
  let liveTags: TagRecord[] = []
  let nextTagId = 99
  const h = setup(original, {
    recoverPrunedTagIds: (tagIds) =>
      recoverPrunedTagIds(tagIds, {
        userId: 1,
        workspaceId: original.workspaceId,
        tracker,
        isSameScope: () => true,
        getTags: () => liveTags,
        fetchLiveTags: async () => liveTags,
        setTags: (next) => {
          liveTags = next
        },
        createTag: async (label) => {
          const recreated: TagRecord = {
            id: nextTagId++,
            workspaceId: original.workspaceId,
            label,
            itemCount: 0,
            lastUsedAt: null,
          }
          liveTags = [...liveTags, recreated]
          return recreated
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

  // Start creating tag "urgent" on saved note A (server creates id 42, response held), then close A.
  h.patchEntry(entryA.key, { pendingTagLabels: ["urgent"] })
  let releaseTagCreate!: (tag: TagRecord) => void
  const tagTask = runTrackedTaxonomy(deps, entryA.key, entryA.uid, async () => {
    const created = await new Promise<TagRecord>((resolve) => {
      releaseTagCreate = resolve
    })
    tracker.recordCreated(1, original.workspaceId, created)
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

  // Trash unrelated note B succeeds and prunes unused tag 42 on the server.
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
      liveTags = []
      return true
    },
  )
  assert.equal(deletedB, true)
  unmarkItemDeletedByUser(noteB.id)

  // First PATCH with pruned tag ID 42 gets HTTP 400; retry with recreated tag ID 99 succeeds.
  h.replies.push(
    Response.json(
      { error: "One or more tag ids were not found for this workspace." },
      { status: 400 },
    ),
  )
  h.replies.push(
    saved({
      ...original,
      revision: 2,
      tags: [{ id: 99, label: "urgent" }],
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
  assert.deepEqual(h.requests[0]?.body.item.tagIds, [42])
  assert.deepEqual(h.requests[1]?.body.item.tagIds, [99])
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

test("owned-409 follow-up PATCH with pruned-tag recovery stays tied to its attempted form when typing and undoing before close", async () => {
  const tracker = createTagRecoveryTracker()
  tracker.recordCreated(1, original.workspaceId, { id: 42, label: "urgent" })
  let releaseTagLookup!: (tags: TagRecord[]) => void
  const h = setup(original, {
    recoverPrunedTagIds: (tagIds) =>
      recoverPrunedTagIds(tagIds, {
        userId: 1,
        workspaceId: original.workspaceId,
        tracker,
        isSameScope: () => true,
        getTags: () => [],
        fetchLiveTags: () =>
          new Promise<TagRecord[]>((resolve) => {
            releaseTagLookup = resolve
          }),
        setTags: () => {},
        createTag: async (label) => ({
          id: 99,
          workspaceId: original.workspaceId,
          label,
          itemCount: 0,
          lastUsedAt: null,
        }),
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

  // Attach pruned tag 42 to "A", then trigger save:
  // 1) Initial PATCH (rev 1) gets owned 409 (rev 2 with "A", no tag 42 yet).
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
  assert.ok(releaseTagLookup, "pruned-tag recovery should be waiting on live tag lookup")

  // Type "B" during tag lookup, then release tag lookup (recreates 99), undo to "A", and close.
  h.edit("B")
  releaseTagLookup([])
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(h.requests.length, 4)
  assert.equal(
    h.requests[3]?.body.item.description,
    undefined,
    "retry PATCH must stay tied to attempted text 'A' (unchanged from rev 2), never smuggling in 'B'",
  )
  assert.deepEqual(h.requests[3]?.body.item.tagIds, [99])

  h.edit("A")
  h.close()
  releaseFinalPatch(
    saved({
      ...storedRev2,
      description: "A",
      revision: 3,
      tags: [{ id: 99, label: "urgent" }],
    }),
  )
  assert.equal(await savePromise, true)
  assert.equal(await h.engine.flushAllPendingSaves(), true)
  assert.equal(h.detachedSaves.size, 0)
  assert.equal(h.cached()?.description, "A")
  assert.deepEqual(h.cached()?.tags, [{ id: 99, label: "urgent" }])
})

test("a delayed Trash cleanup refresh arriving after tag creation finishes but before item save keeps the new tag on the draft", async () => {
  const h = setup(original)
  const beforeTags: TagRecord[] = []
  let liveTags: TagRecord[] = []

  // Tag creation finishes on open note A while an older Trash cleanup response (tags: []) is still in flight.
  const createdTag: TagRecord = {
    id: 42,
    workspaceId: original.workspaceId,
    label: "urgent",
    itemCount: 0,
    lastUsedAt: null,
  }
  liveTags = [createdTag]
  h.patchEntry(h.active().key, (entry) => ({
    pendingTagLabels: [],
    form: { ...entry.form, selectedTagIds: [createdTag.id] },
  }))

  // Delayed Trash cleanup response arrives with stale tags: [] and note A at rev 1.
  liveTags = mergeStartupTags(beforeTags, liveTags, [])
  assert.deepEqual(
    liveTags.map((tag) => tag.id),
    [42],
  )
  h.patchEntry(
    h.active().key,
    remapOpenEntryAfterRefresh(h.active(), [original], [], [], liveTags),
  )
  assert.deepEqual(h.active().form.selectedTagIds, [42])

  // Closing and flushing A still saves the newly created tag.
  h.replies.push(
    saved({
      ...original,
      revision: 2,
      tags: [{ id: 42, label: "urgent" }],
    }),
  )
  h.close()
  assert.equal(await h.engine.flushAllPendingSaves(), true)
  assert.equal(h.detachedSaves.size, 0)
  assert.equal(h.requests.length, 1)
  assert.deepEqual(h.requests[0]?.body.item.tagIds, [42])
})

test("explicit tag deletion during recovery lookup drops the deleted tag, hides it from stale picker updates, and saves closed note text", async () => {
  const tracker = createTagRecoveryTracker()
  tracker.recordCreated(1, original.workspaceId, { id: 42, label: "urgent" })
  tracker.recordRecovery(42, { id: 99, label: "urgent" })
  let publishedTags: TagRecord[] = [
    {
      id: 99,
      workspaceId: original.workspaceId,
      label: "urgent",
      itemCount: 0,
      lastUsedAt: null,
    },
  ]
  let releaseTagLookup!: (tags: TagRecord[]) => void
  let createTagCalls = 0
  const h = setup(original, {
    recoverPrunedTagIds: (tagIds) =>
      recoverPrunedTagIds(tagIds, {
        userId: 1,
        workspaceId: original.workspaceId,
        tracker,
        isSameScope: () => true,
        getTags: () => publishedTags,
        fetchLiveTags: () =>
          new Promise<TagRecord[]>((resolve) => {
            releaseTagLookup = resolve
          }),
        setTags: (next) => {
          publishedTags = next
        },
        createTag: async (label) => {
          createTagCalls += 1
          return {
            id: 100,
            workspaceId: original.workspaceId,
            label,
            itemCount: 0,
            lastUsedAt: null,
          }
        },
      }),
  })

  // Closed note A has changed text AND original pruned ID 42 after another card recovered 42 -> 99.
  h.patchEntry(h.active().key, (entry) => ({
    form: { ...entry.form, description: "keep this text", selectedTagIds: [42] },
  }))
  h.replies.push(
    Response.json(
      { error: "One or more tag ids were not found for this workspace." },
      { status: 400 },
    ),
  )
  h.replies.push(
    saved({
      ...original,
      description: "keep this text",
      revision: 2,
      tags: [],
    }),
  )

  h.close()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.ok(releaseTagLookup, "recovery should be awaiting live tag list")

  // User explicitly deletes replacement tag 99 ("urgent") while the lookup is still pending.
  const { deleted, aliasIds } = await tracker.runDelete(
    1,
    original.workspaceId,
    { id: 99, label: "urgent" },
    async () => true,
  )
  assert.equal(deleted, true)
  assert.ok(aliasIds.has(42) && aliasIds.has(99))
  publishedTags = []

  // Stale tag-list response still includes deleted 99; recovery filters it out of picker state,
  // drops 42 from the detached form without calling createTag, and retries PATCH to save the text.
  releaseTagLookup([
    {
      id: 99,
      workspaceId: original.workspaceId,
      label: "urgent",
      itemCount: 0,
      lastUsedAt: null,
    },
  ])
  assert.equal(await h.engine.flushAllPendingSaves(), true)
  assert.equal(createTagCalls, 0, "recovery must not POST a tag after explicit deletion")
  assert.deepEqual(publishedTags, [], "stale tag lookup must not re-publish deleted tag 99 into picker")
  assert.equal(h.detachedSaves.size, 0, "detached record releases once text edit saves")
  assert.equal(h.requests.length, 2)
  assert.deepEqual(h.requests[0]?.body.item.tagIds, [42])
  assert.equal(h.requests[1]?.body.item.description, "keep this text")
  assert.equal(h.requests[1]?.body.item.tagIds, undefined)
  assert.equal(h.cached()?.description, "keep this text")
  assert.deepEqual(h.cached()?.tags, [])

  // Explicit deletion also prunes matching tag IDs from idle detached records directly.
  const idleDetached = new Map<string, DetachedSave>([
    [
      "note:17",
      {
        uid: original.uid,
        itemId: original.id,
        view: "note",
        form: { ...h.active().form, description: original.description ?? "", selectedTagIds: [42] },
        baseRevision: 1,
        baseTimeModified: original.timeModified,
        savedSignature: null,
      },
    ],
  ])
  pruneDeletedTagsFromDetachedSaves(idleDetached, new Map(), aliasIds, () => {})
  assert.deepEqual(idleDetached.get("note:17")?.form.selectedTagIds, [])
})

test("rejected tag DELETE (409) leaves recovery lineage intact so a closed note carrying an old alias still attaches the live replacement", async () => {
  const tracker = createTagRecoveryTracker()
  tracker.recordCreated(1, original.workspaceId, { id: 42, label: "urgent" })
  tracker.recordRecovery(42, { id: 99, label: "urgent" })
  const liveTag99: TagRecord = {
    id: 99,
    workspaceId: original.workspaceId,
    label: "urgent",
    itemCount: 1,
    lastUsedAt: null,
  }
  let publishedTags: TagRecord[] = [liveTag99]
  const h = setup(original, {
    recoverPrunedTagIds: (tagIds) =>
      recoverPrunedTagIds(tagIds, {
        userId: 1,
        workspaceId: original.workspaceId,
        tracker,
        isSameScope: () => true,
        getTags: () => publishedTags,
        fetchLiveTags: async () => [liveTag99],
        setTags: (next) => {
          publishedTags = next
        },
        createTag: async () => {
          throw new Error("should reuse live replacement 99 instead of creating")
        },
      }),
  })

  // Start an explicit DELETE of 99 that will be rejected with 409.
  let rejectDelete!: (error: Error) => void
  const deletePromise = tracker.runDelete(
    1,
    original.workspaceId,
    { id: 99, label: "urgent" },
    () =>
      new Promise<boolean>((_, reject) => {
        rejectDelete = reject
      }),
  )

  // Closed note carrying old alias 42 gets HTTP 400 and waits on the in-flight DELETE outcome.
  h.patchEntry(h.active().key, (entry) => ({
    form: { ...entry.form, selectedTagIds: [42] },
  }))
  h.replies.push(
    Response.json(
      { error: "One or more tag ids were not found for this workspace." },
      { status: 400 },
    ),
  )
  h.replies.push(
    saved({
      ...original,
      revision: 2,
      tags: [{ id: 99, label: "urgent" }],
    }),
  )
  h.close()
  await new Promise((resolve) => setTimeout(resolve, 0))

  rejectDelete(new RequestError("Tag delete conflict", 409))
  await assert.rejects(deletePromise, { status: 409 })

  assert.equal(await h.engine.flushAllPendingSaves(), true)
  assert.equal(h.detachedSaves.size, 0)
  assert.equal(h.requests.length, 2)
  assert.deepEqual(h.requests[1]?.body.item.tagIds, [99])
  assert.deepEqual(h.cached()?.tags, [{ id: 99, label: "urgent" }])
})

test("renaming a recovered tag and then explicitly deleting it prevents a closed note holding the original ID from recreating the old label", async () => {
  const tracker = createTagRecoveryTracker()
  tracker.recordCreated(1, original.workspaceId, { id: 42, label: "urgent" })
  tracker.recordRecovery(42, { id: 99, label: "urgent" })
  tracker.recordRenamed({ id: 99, label: "later" })
  const { deleted } = await tracker.runDelete(
    1,
    original.workspaceId,
    { id: 99, label: "later" },
    async () => true,
  )
  assert.equal(deleted, true)

  let createTagCalls = 0
  const h = setup(original, {
    recoverPrunedTagIds: (tagIds) =>
      recoverPrunedTagIds(tagIds, {
        userId: 1,
        workspaceId: original.workspaceId,
        tracker,
        isSameScope: () => true,
        getTags: () => [],
        fetchLiveTags: async () => [],
        setTags: () => {},
        createTag: async (label) => {
          createTagCalls += 1
          return {
            id: 101,
            workspaceId: original.workspaceId,
            label,
            itemCount: 0,
            lastUsedAt: null,
          }
        },
      }),
  })

  h.patchEntry(h.active().key, (entry) => ({
    form: { ...entry.form, description: "saved without resurrected tag", selectedTagIds: [42] },
  }))
  h.replies.push(
    Response.json(
      { error: "One or more tag ids were not found for this workspace." },
      { status: 400 },
    ),
  )
  h.replies.push(
    saved({
      ...original,
      description: "saved without resurrected tag",
      revision: 2,
      tags: [],
    }),
  )
  h.close()
  assert.equal(await h.engine.flushAllPendingSaves(), true)
  assert.equal(createTagCalls, 0, "must not POST the old label 'urgent' after rename + delete")
  assert.equal(h.detachedSaves.size, 0)
  assert.equal(h.cached()?.description, "saved without resurrected tag")
  assert.deepEqual(h.cached()?.tags, [])
})

test("a slow recovery lookup merges with a newer tag created on another card so the picker never loses it", async () => {
  const tracker = createTagRecoveryTracker()
  tracker.recordCreated(1, original.workspaceId, { id: 42, label: "urgent" })
  let sharedTags: TagRecord[] = []
  let releaseLookup!: (tags: TagRecord[]) => void

  const recoveryPromise = recoverPrunedTagIds([42], {
    userId: 1,
    workspaceId: original.workspaceId,
    tracker,
    isSameScope: () => true,
    getTags: () => sharedTags,
    fetchLiveTags: () =>
      new Promise<TagRecord[]>((resolve) => {
        releaseLookup = resolve
      }),
    setTags: (next) => {
      sharedTags = next
    },
    createTag: async (label) => {
      const created: TagRecord = {
        id: 99,
        workspaceId: original.workspaceId,
        label,
        itemCount: 0,
        lastUsedAt: null,
      }
      sharedTags = [...sharedTags, created]
      return created
    },
  })

  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.ok(releaseLookup)

  // While card A's lookup is in flight, card B creates tag "project" (id 55) in the shared tag store.
  const projectTag: TagRecord = {
    id: 55,
    workspaceId: original.workspaceId,
    label: "project",
    itemCount: 0,
    lastUsedAt: null,
  }
  sharedTags = [projectTag]
  tracker.recordCreated(1, original.workspaceId, projectTag)

  // Card A's older GET response arrives without "project".
  releaseLookup([])
  const result = await recoveryPromise
  assert.equal(result?.replacements.get(42), 99)
  assert.ok(
    sharedTags.some((tag) => tag.id === 55 && tag.label === "project"),
    "shared tag store must preserve card B's newly created 'project' tag",
  )
  assert.ok(
    sharedTags.some((tag) => tag.id === 99 && tag.label === "urgent"),
    "shared tag store must also include recovered 'urgent' tag",
  )
})

test("production prepareGroupActionWrites settles pending detached taxonomy callbacks across failed check and retry before preview/submit", async () => {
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

  // Start creating tag "urgent" on saved note A, then close A while tag POST is pending.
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

  // First preparation attempt aborts while the tag callback is still held (simulating modal cancel/retry).
  const firstController = new AbortController()
  const firstAttempt = prepareGroupActionWrites(prepareDeps, firstController.signal)
  firstController.abort(new DOMException("Aborted", "AbortError"))
  await assert.rejects(firstAttempt, { name: "AbortError" })
  assert.equal(h.requests.length, 0, "aborted preparation must not preview or flush early")

  // Retry calls the production prepareGroupActionWrites, waits for tag 77 + flush, then previews & submits.
  const retryController = new AbortController()
  const retryAttempt = prepareGroupActionWrites(prepareDeps, retryController.signal)
  const storedWithTag: ItemRecord = {
    ...original,
    revision: 2,
    tags: [{ id: 77, label: "urgent" }],
  }
  h.replies.push(saved(storedWithTag))
  releaseTagCreate()
  await retryAttempt
  assert.equal(await tagTask, true)
  assert.equal(h.detachedSaves.size, 0)
  assert.equal(h.requests.length, 1)
  assert.deepEqual(h.requests[0]?.body.item.tagIds, [77])

  // Fresh preview requested AFTER prepareGroupActionWrites sees revision 2 with tag 77, and submit uses that snapshot.
  const previewSnapshot = { revision: h.cached()!.revision, tagIds: h.cached()!.tags.map((t) => t.id) }
  assert.deepEqual(previewSnapshot, { revision: 2, tagIds: [77] })
  groupDialogOpen = false
})

test("Trash cleanup arriving after tag creation finishes but before autosave keeps the tag edit for close/flush recovery", async () => {
  const tracker = createTagRecoveryTracker()
  const createdTag: TagRecord = {
    id: 42,
    workspaceId: original.workspaceId,
    label: "urgent",
    itemCount: 0,
    lastUsedAt: null,
  }
  tracker.recordCreated(1, original.workspaceId, createdTag)
  let liveTags: TagRecord[] = [createdTag]
  const h = setup(original, {
    recoverPrunedTagIds: (tagIds) =>
      recoverPrunedTagIds(tagIds, {
        userId: 1,
        workspaceId: original.workspaceId,
        tracker,
        isSameScope: () => true,
        getTags: () => liveTags,
        fetchLiveTags: async () => liveTags,
        setTags: (next) => {
          liveTags = next
        },
        createTag: async (label) => {
          const recreated: TagRecord = {
            id: 99,
            workspaceId: original.workspaceId,
            label,
            itemCount: 0,
            lastUsedAt: null,
          }
          liveTags = [...liveTags, recreated]
          return recreated
        },
      }),
  })

  // Step 1: tag POST already finished and attached ID 42 to open note A (only edit; autosave hasn't fired).
  h.patchEntry(h.active().key, (entry) => ({
    form: { ...entry.form, selectedTagIds: [42] },
  }))

  // Step 2: Trash on unrelated note B starts AFTER tag 42 existed in beforeTags, prunes unused 42,
  // and its cleanup refresh arrives with tags: [] before note A's autosave fires.
  const beforeTags = [createdTag]
  liveTags = mergeStartupTags(beforeTags, liveTags, [])
  assert.deepEqual(liveTags, [])
  const recoverableTagIds = tracker.recoverableIdsForScope(1, original.workspaceId)
  h.patchEntry(
    h.active().key,
    remapOpenEntryAfterRefresh(h.active(), [original], [], [], liveTags, recoverableTagIds),
  )
  assert.deepEqual(
    h.active().form.selectedTagIds,
    [42],
    "cleanup refresh must not strip an unacknowledged locally created tag before autosave",
  )

  // Step 3: closing and flushing note A sends PATCH [42] -> 400 -> recovers 99 -> saves cleanly.
  h.replies.push(
    Response.json(
      { error: "One or more tag ids were not found for this workspace." },
      { status: 400 },
    ),
  )
  h.replies.push(
    saved({
      ...original,
      revision: 2,
      tags: [{ id: 99, label: "urgent" }],
    }),
  )
  h.close()
  assert.equal(await h.engine.flushAllPendingSaves(), true)
  assert.equal(h.detachedSaves.size, 0)
  assert.equal(h.requests.length, 2)
  assert.deepEqual(h.requests[0]?.body.item.tagIds, [42])
  assert.deepEqual(h.requests[1]?.body.item.tagIds, [99])
})

test("prepareGroupActionWrites retry reconciles a closed draft with an unresolved lost POST before preview", async () => {
  let groupDialogOpen = true
  const h = setup(null, { isGroupDialogOpen: () => groupDialogOpen })
  const draftUid = h.active().uid

  // Start saving draft A; while POST is in flight, edit to final text and close the card.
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

  // First preparation fails while awaiting the lost in-flight POST (though the server committed id 88).
  const firstPrep = prepareGroupActionWrites(prepareDeps)
  releaseLostPost(failed())
  assert.equal(await firstSave, false)
  await assert.rejects(firstPrep, /An item could not be saved/)
  assert.equal(h.saveInFlight.size, 0)
  assert.equal(h.detachedSaves.get(draftKey)?.itemId, null)
  assert.equal(h.detachedSaves.get(draftKey)?.needsReconcile, true)

  // Retry preparation: even though itemId is still null and saveInFlight is empty,
  // needsReconcile === true must force reconciliation before preview runs.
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
  // Idempotent POST retry receives 200 with existing server copy -> recover() sends guarded PATCH -> stores final text.
  h.replies.push(saved(committedOnServer, 200))
  h.replies.push(saved(updatedOnServer, 200))
  await prepareGroupActionWrites(prepareDeps)

  assert.equal(h.detachedSaves.size, 0, "closed draft must be reconciled before preview")
  assert.equal(h.cached()?.id, 88)
  assert.equal(h.cached()?.description, "final edited text")
  assert.equal(h.cached()?.revision, 2)
  groupDialogOpen = false
})

test("a timed-out or lost-response tag DELETE unblocks closed-note saves and never resurrects the deleted tag", async () => {
  const tracker = createTagRecoveryTracker()
  tracker.recordCreated(1, original.workspaceId, { id: 42, label: "urgent" })
  tracker.recordRecovery(42, { id: 99, label: "urgent" })
  let createTagCalls = 0
  const h = setup(original, {
    recoverPrunedTagIds: (tagIds) =>
      recoverPrunedTagIds(tagIds, {
        userId: 1,
        workspaceId: original.workspaceId,
        tracker,
        isSameScope: () => true,
        getTags: () => [],
        // Server actually committed the DELETE of 99 before the response stalled/dropped.
        fetchLiveTags: async () => [],
        setTags: () => {},
        createTag: async (label) => {
          createTagCalls += 1
          return {
            id: 105,
            workspaceId: original.workspaceId,
            label,
            itemCount: 0,
            lastUsedAt: null,
          }
        },
      }),
  })

  // Start a bounded tag DELETE that stalls until its deadline aborts it.
  let abortDelete!: (error: Error) => void
  const stalledDelete = tracker.runDelete(
    1,
    original.workspaceId,
    { id: 99, label: "urgent" },
    () =>
      new Promise<boolean>((_, reject) => {
        abortDelete = reject
      }),
  )

  // Closed note carrying text edits + alias 42 gets HTTP 400 and waits on the bounded DELETE.
  h.patchEntry(h.active().key, (entry) => ({
    form: { ...entry.form, description: "text survives lost tag delete", selectedTagIds: [42] },
  }))
  h.replies.push(
    Response.json(
      { error: "One or more tag ids were not found for this workspace." },
      { status: 400 },
    ),
  )
  h.replies.push(
    saved({
      ...original,
      description: "text survives lost tag delete",
      revision: 2,
      tags: [],
    }),
  )
  h.close()
  const flushPromise = h.engine.flushAllPendingSaves()
  await new Promise((resolve) => setTimeout(resolve, 0))

  // Deadline aborts the stalled DELETE; recovery unblocks, sees 99 is gone on the server,
  // refuses to recreate it (recoverable was cleared on ambiguous failure), drops 42, and saves the text.
  abortDelete(new DOMException("The operation was aborted due to timeout", "TimeoutError"))
  await assert.rejects(stalledDelete, { name: "TimeoutError" })

  assert.equal(await flushPromise, true)
  assert.equal(createTagCalls, 0, "ambiguous/lost tag DELETE must never resurrect the deleted tag")
  assert.equal(h.detachedSaves.size, 0)
  assert.equal(h.cached()?.description, "text survives lost tag delete")
  assert.deepEqual(h.cached()?.tags, [])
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

  // First preparation fails on the note's PATCH.
  h.edit("line 1")
  h.replies.push(failed())
  await assert.rejects(prepareGroupActionWrites(prepareDeps), /Save the pending note changes/)

  // Retry preparation starts a PATCH for "line 1"; hold it while the user types "line 1\nline 2" and closes the card.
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
  assert.ok(releaseRetryPatch, "retry preparation should have sent PATCH for line 1")

  h.edit("line 1\nline 2")
  const closedKey = h.close()
  assert.ok(h.detachedSaves.has(closedKey), "closing captures the newer line 2 draft while group dialog defers it")

  // Release the first retry PATCH ("line 1" -> rev 2), and hold the second PATCH ("line 1\nline 2" -> rev 3).
  let releaseSecondPatch!: (reply: Response) => void
  h.replies.push(
    new Promise((resolve) => {
      releaseSecondPatch = resolve
    }),
  )
  releaseRetryPatch(saved(revision("line 1", 2)))
  await new Promise((resolve) => setTimeout(resolve, 0))

  assert.equal(previewCalled, false, "preview must wait until the newer closed edit is flushed")
  assert.ok(releaseSecondPatch, "recheck pass must flush the newly closed line 2 edit")

  releaseSecondPatch(saved(revision("line 1\nline 2", 3)))
  await retryAndPreview
  assert.equal(previewCalled, true)
  assert.equal(h.detachedSaves.size, 0)
  assert.equal(h.cached()?.description, "line 1\nline 2")
  assert.equal(h.cached()?.revision, 3)
  groupDialogOpen = false
})

test("two-tag recovery drops a tag explicitly deleted while another pruned tag is being recreated", async () => {
  const tracker = createTagRecoveryTracker()
  tracker.recordCreated(1, original.workspaceId, { id: 42, label: "tagA" })
  const liveTagB: TagRecord = {
    id: 55,
    workspaceId: original.workspaceId,
    label: "tagB",
    itemCount: 1,
    lastUsedAt: null,
  }
  let sharedTags: TagRecord[] = [liveTagB]
  let releaseCreateA!: (tag: TagRecord) => void
  const h = setup(original, {
    recoverPrunedTagIds: (tagIds) =>
      recoverPrunedTagIds(tagIds, {
        userId: 1,
        workspaceId: original.workspaceId,
        tracker,
        isSameScope: () => true,
        getTags: () => sharedTags,
        // Tag B (55) is live when lookup runs; Tag A (42) is missing and must be recreated.
        fetchLiveTags: async () => [liveTagB],
        setTags: (next) => {
          sharedTags = next
        },
        createTag: () =>
          new Promise<TagRecord>((resolve) => {
            releaseCreateA = resolve
          }),
      }),
  })

  // Closed dirty note carries text + pruned Tag A (42) + initially live Tag B (55).
  h.patchEntry(h.active().key, (entry) => ({
    form: { ...entry.form, description: "two tag text", selectedTagIds: [42, 55] },
  }))
  h.replies.push(
    Response.json(
      { error: "One or more tag ids were not found for this workspace." },
      { status: 400 },
    ),
  )
  h.replies.push(
    saved({
      ...original,
      description: "two tag text",
      revision: 2,
      tags: [{ id: 99, label: "tagA" }],
    }),
  )

  h.close()
  const flushPromise = h.engine.flushAllPendingSaves()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.ok(releaseCreateA, "recovery should be awaiting creation of Tag A's replacement")

  // While Tag A's creation is pending, user explicitly deletes Tag B (55).
  const { deleted, aliasIds } = await tracker.runDelete(
    1,
    original.workspaceId,
    liveTagB,
    async () => true,
  )
  assert.equal(deleted, true)
  pruneDeletedTagsFromDetachedSaves(h.detachedSaves, h.pendingTaxonomyByUid, aliasIds, () => {})

  // Tag A's replacement (99) completes; final revalidation drops deleted 55 and retries with ONLY [99].
  releaseCreateA({
    id: 99,
    workspaceId: original.workspaceId,
    label: "tagA",
    itemCount: 0,
    lastUsedAt: null,
  })
  assert.equal(await flushPromise, true)
  assert.equal(h.detachedSaves.size, 0)
  assert.equal(h.requests.length, 2)
  assert.deepEqual(h.requests[0]?.body.item.tagIds, [42, 55])
  assert.equal(h.requests[1]?.body.item.description, "two tag text")
  assert.deepEqual(h.requests[1]?.body.item.tagIds, [99])
  assert.equal(h.cached()?.description, "two tag text")
  assert.deepEqual(h.cached()?.tags, [{ id: 99, label: "tagA" }])
})

test("merging a discovered replacement ID preserves its in-flight explicit DELETE so a deleted replacement is not retried", async () => {
  const tracker = createTagRecoveryTracker()
  tracker.recordCreated(1, original.workspaceId, { id: 42, label: "urgent" })
  let sharedTags: TagRecord[] = []
  let releaseLookup!: (tags: TagRecord[]) => void
  const h = setup(original, {
    recoverPrunedTagIds: (tagIds) =>
      recoverPrunedTagIds(tagIds, {
        userId: 1,
        workspaceId: original.workspaceId,
        tracker,
        isSameScope: () => true,
        getTags: () => sharedTags,
        fetchLiveTags: () =>
          new Promise<TagRecord[]>((resolve) => {
            releaseLookup = resolve
          }),
        setTags: (next) => {
          sharedTags = next
        },
        createTag: async () => {
          throw new Error("should not create when discovered replacement 99 is being deleted")
        },
      }),
  })

  // Closed note holds pruned tag 42 + text edit; first PATCH gets 400 and awaits live tag lookup.
  h.patchEntry(h.active().key, (entry) => ({
    form: { ...entry.form, description: "text without deleted replacement", selectedTagIds: [42] },
  }))
  h.replies.push(
    Response.json(
      { error: "One or more tag ids were not found for this workspace." },
      { status: 400 },
    ),
  )
  h.replies.push(
    saved({
      ...original,
      description: "text without deleted replacement",
      revision: 2,
      tags: [],
    }),
  )
  h.close()
  const flushPromise = h.engine.flushAllPendingSaves()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.ok(releaseLookup)

  // Another card creates "urgent" as ID 99 and immediately starts explicitly deleting 99.
  const replacement99: TagRecord = {
    id: 99,
    workspaceId: original.workspaceId,
    label: "urgent",
    itemCount: 0,
    lastUsedAt: null,
  }
  tracker.recordCreated(1, original.workspaceId, replacement99)
  sharedTags = [replacement99]
  let finishDelete99!: (ok: boolean) => void
  const delete99 = tracker.runDelete(
    1,
    original.workspaceId,
    replacement99,
    () =>
      new Promise<boolean>((resolve) => {
        finishDelete99 = resolve
      }),
  )

  // Lookup returns stale [replacement99]; recordRecovery merges 99 into 42's lineage and must wait for delete99.
  releaseLookup([replacement99])
  await new Promise((resolve) => setTimeout(resolve, 0))
  finishDelete99(true)
  assert.equal((await delete99).deleted, true)

  assert.equal(await flushPromise, true)
  assert.equal(h.detachedSaves.size, 0)
  assert.equal(h.requests.length, 2)
  assert.equal(h.requests[1]?.body.item.description, "text without deleted replacement")
  assert.equal(h.requests[1]?.body.item.tagIds, undefined)
  assert.deepEqual(h.cached()?.tags, [])
})

test("resolveTagValuesForEntry keeps a pruned recoverable tag's real label on the card without leaking it into shared live tags", () => {
  const tracker = createTagRecoveryTracker()
  const createdTag: TagRecord = {
    id: 42,
    workspaceId: original.workspaceId,
    label: "urgent",
    itemCount: 0,
    lastUsedAt: null,
  }
  tracker.recordCreated(1, original.workspaceId, createdTag)
  const h = setup(original)
  h.patchEntry(h.active().key, (entry) => ({
    form: { ...entry.form, selectedTagIds: [42] },
  }))

  // Cleanup refresh removes pruned 42 from the shared live tag list (sidebar stays authoritative).
  const liveTags: TagRecord[] = mergeStartupTags([createdTag], [createdTag], [])
  assert.equal(liveTags.length, 0)

  // Card picker still renders "urgent" via tracker.getRecoverableLabel rather than "Tag #42".
  const resolveLabel = (id: number) => tracker.getRecoverableLabel(id, 1, original.workspaceId)
  const displayedLabels = h
    .active()
    .form.selectedTagIds.map((id) => liveTags.find((tag) => tag.id === id)?.label ?? resolveLabel(id) ?? `Tag #${id}`)
  assert.deepEqual(displayedLabels, ["urgent"])

  // Adding a second tag "work" preserves 42 in selectedTagIds and only creates "work" (never "Tag #42").
  const resolved = resolveTagValuesForEntry(
    [...displayedLabels, "work"],
    liveTags,
    h.active().form.selectedTagIds,
    resolveLabel,
  )
  assert.deepEqual(resolved.selectedTagIds, [42])
  assert.deepEqual(resolved.pendingTagLabels, ["work"])
})

test("deleting a tag label earlier does not cancel recovery of a newer tag deliberately recreated with the same label", async () => {
  const tracker = createTagRecoveryTracker()
  tracker.recordCreated(1, original.workspaceId, { id: 42, label: "urgent" })
  const { deleted } = await tracker.runDelete(
    1,
    original.workspaceId,
    { id: 42, label: "urgent" },
    async () => true,
  )
  assert.equal(deleted, true)

  // User later deliberately recreates "urgent" as ID 99 on a card, then Trash prunes unattached 99.
  tracker.recordCreated(1, original.workspaceId, { id: 99, label: "urgent" })
  let liveTags: TagRecord[] = []
  const h = setup(original, {
    recoverPrunedTagIds: (tagIds) =>
      recoverPrunedTagIds(tagIds, {
        userId: 1,
        workspaceId: original.workspaceId,
        tracker,
        isSameScope: () => true,
        getTags: () => liveTags,
        fetchLiveTags: async () => [],
        setTags: (next) => {
          liveTags = next
        },
        createTag: async (label) => {
          const recreated: TagRecord = {
            id: 105,
            workspaceId: original.workspaceId,
            label,
            itemCount: 0,
            lastUsedAt: null,
          }
          liveTags = [recreated]
          return recreated
        },
      }),
  })

  h.patchEntry(h.active().key, (entry) => ({
    form: { ...entry.form, description: "keep recreated urgent", selectedTagIds: [99] },
  }))
  h.replies.push(
    Response.json(
      { error: "One or more tag ids were not found for this workspace." },
      { status: 400 },
    ),
  )
  h.replies.push(
    saved({
      ...original,
      description: "keep recreated urgent",
      revision: 2,
      tags: [{ id: 105, label: "urgent" }],
    }),
  )
  h.close()
  assert.equal(await h.engine.flushAllPendingSaves(), true)
  assert.equal(h.detachedSaves.size, 0)
  assert.deepEqual(h.requests[1]?.body.item.tagIds, [105])
  assert.deepEqual(h.cached()?.tags, [{ id: 105, label: "urgent" }])
})

test("two merged pending tag deletes that both reject clear pending state so the tag stays visible and saves succeed", async () => {
  const tracker = createTagRecoveryTracker()
  const tag42: TagRecord = {
    id: 42,
    workspaceId: original.workspaceId,
    label: "urgent",
    itemCount: 1,
    lastUsedAt: null,
  }
  const tag99: TagRecord = {
    id: 99,
    workspaceId: original.workspaceId,
    label: "urgent",
    itemCount: 1,
    lastUsedAt: null,
  }
  tracker.recordCreated(1, original.workspaceId, tag42)
  tracker.recordCreated(1, original.workspaceId, tag99)

  let reject42!: (error: Error) => void
  let reject99!: (error: Error) => void
  const delete42 = tracker.runDelete(
    1,
    original.workspaceId,
    tag42,
    () =>
      new Promise<boolean>((_, reject) => {
        reject42 = reject
      }),
  )
  const delete99 = tracker.runDelete(
    1,
    original.workspaceId,
    tag99,
    () =>
      new Promise<boolean>((_, reject) => {
        reject99 = reject
      }),
  )

  // Merge 99 into 42 while both deletes are still pending, then reject both with 409.
  tracker.recordRecovery(42, tag99)
  reject42(new RequestError("Conflict", 409))
  reject99(new RequestError("Conflict", 409))
  await assert.rejects(delete42, { status: 409 })
  await assert.rejects(delete99, { status: 409 })

  assert.equal(
    tracker.isHiddenFromPicker(tag99, 1, original.workspaceId),
    false,
    "settled rejected deletes must not leave the merged lineage permanently pending",
  )
  assert.ok(tracker.recoverableIdsForScope(1, original.workspaceId).has(99))

  // Subsequent recovery and closed-note save succeeds with live tag 99.
  let sharedTags: TagRecord[] = [tag99]
  const h = setup(original, {
    recoverPrunedTagIds: (tagIds) =>
      recoverPrunedTagIds(tagIds, {
        userId: 1,
        workspaceId: original.workspaceId,
        tracker,
        isSameScope: () => true,
        getTags: () => sharedTags,
        fetchLiveTags: async () => [tag99],
        setTags: (next) => {
          sharedTags = next
        },
        createTag: async () => {
          throw new Error("should reuse live tag 99")
        },
      }),
  })
  h.patchEntry(h.active().key, (entry) => ({
    form: { ...entry.form, selectedTagIds: [42] },
  }))
  h.replies.push(
    Response.json(
      { error: "One or more tag ids were not found for this workspace." },
      { status: 400 },
    ),
  )
  h.replies.push(
    saved({
      ...original,
      revision: 2,
      tags: [{ id: 99, label: "urgent" }],
    }),
  )
  h.close()
  assert.equal(await h.engine.flushAllPendingSaves(), true)
  assert.equal(h.detachedSaves.size, 0)
  assert.deepEqual(h.requests[1]?.body.item.tagIds, [99])
})

test("prepareGroupActionWrites rechecks deferred cleared-draft creates on retry and deletes a late-committed row before preview", async () => {
  let groupDialogOpen = false
  const h = setup(original, { isGroupDialogOpen: () => groupDialogOpen })

  // Create a new draft, start saving, lose POST reply, clear the draft, and close it.
  h.newDraft()
  const draftUid = h.active().uid
  h.edit("ephemeral draft")
  h.replies.push(failed())
  assert.equal(await h.save(), false)
  const postSaveId = h.requests[0]!.body.saveId!
  h.edit("")
  // First reconciliation lookup sees no server row yet -> clears needsReconcile and sets deferredCreateLookup.
  h.replies.push(Response.json({ items: [] }))
  assert.equal(await h.save(), true)
  const draftKey = h.close()
  assert.equal(h.detachedSaves.get(draftKey)?.needsReconcile, false)
  assert.equal(h.detachedSaves.get(draftKey)?.deferredCreateLookup, true)

  // Now open the group dialog: another stored note fails on the first check while the late POST hasn't committed yet.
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
  // Pass 0 of first preparation: stored note PATCH fails, deferred draft lookup finds nothing yet.
  h.replies.push(failed())
  h.replies.push(Response.json({ items: [] }))
  await assert.rejects(prepareGroupActionWrites(prepareDeps), /Save the pending note changes/)
  assert.equal(h.detachedSaves.get(draftKey)?.deferredCreateLookup, true)

  // Before the user retries, the late POST commits on the server with id 88 and our saveId.
  const lateCommitted: ItemRecord = {
    ...original,
    id: 88,
    uid: draftUid,
    description: "ephemeral draft",
    revision: 1,
    lastSaveId: postSaveId,
  }
  // Retry preparation: stored note PATCH succeeds, resumed deferred lookup finds id 88 and DELETEs it!
  h.replies.push(saved(revision("updated stored note", 2)))
  h.replies.push(Response.json({ items: [lateCommitted] }))
  h.replies.push(Response.json({ deleted: true }, { status: 200 }))
  await prepareGroupActionWrites(prepareDeps)

  assert.equal(h.detachedSaves.size, 0, "cleared draft must be reconciled and deleted before preview")
  const deleteRequest = h.requests.find((req) => req.method === "DELETE")
  assert.ok(deleteRequest, "retry preparation must DELETE the late-committed cleared draft")
  assert.equal(deleteRequest?.body.itemId, 88)
  groupDialogOpen = false
})

test("a lost tag-delete reply on a separate same-label lineage prevents recreating the deleted label on a closed note", async () => {
  const tracker = createTagRecoveryTracker()
  // Pruned tag 42 ("urgent") on closed card A, and a separate later creation 99 ("urgent") on card B (never linked).
  tracker.recordCreated(1, original.workspaceId, { id: 42, label: "urgent" })
  tracker.recordCreated(1, original.workspaceId, { id: 99, label: "urgent" })

  // User deletes 99, server commits, and reply times out (ambiguous failure clears recoverable on 99).
  await assert.rejects(
    tracker.runDelete(1, original.workspaceId, { id: 99, label: "urgent" }, async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError")
    }),
    { name: "TimeoutError" },
  )

  let createTagCalls = 0
  const h = setup(original, {
    recoverPrunedTagIds: (tagIds) =>
      recoverPrunedTagIds(tagIds, {
        userId: 1,
        workspaceId: original.workspaceId,
        tracker,
        isSameScope: () => true,
        getTags: () => [],
        // Both 42 and 99 are absent on the server because 99's DELETE committed.
        fetchLiveTags: async () => [],
        setTags: () => {},
        createTag: async (label) => {
          createTagCalls += 1
          return {
            id: 105,
            workspaceId: original.workspaceId,
            label,
            itemCount: 0,
            lastUsedAt: null,
          }
        },
      }),
  })

  h.patchEntry(h.active().key, (entry) => ({
    form: { ...entry.form, description: "saved without resurrecting urgent", selectedTagIds: [42] },
  }))
  h.replies.push(
    Response.json(
      { error: "One or more tag ids were not found for this workspace." },
      { status: 400 },
    ),
  )
  h.replies.push(
    saved({
      ...original,
      description: "saved without resurrecting urgent",
      revision: 2,
      tags: [],
    }),
  )
  h.close()
  assert.equal(await h.engine.flushAllPendingSaves(), true)
  assert.equal(createTagCalls, 0, "separate same-label lineage with lost DELETE must block recreation")
  assert.equal(h.detachedSaves.size, 0)
  assert.equal(h.cached()?.description, "saved without resurrecting urgent")
  assert.deepEqual(h.cached()?.tags, [])
})

test("a slow recovery tag lookup preserves a completed local tag rename in the shared picker and does not match the renamed tag by its old label", async () => {
  const tracker = createTagRecoveryTracker()
  tracker.recordCreated(1, original.workspaceId, { id: 42, label: "urgent" })
  const urgentBefore: TagRecord = {
    id: 70,
    workspaceId: original.workspaceId,
    label: "urgent",
    itemCount: 1,
    lastUsedAt: null,
  }
  let sharedTags: TagRecord[] = [urgentBefore]
  let releaseLookup!: (tags: TagRecord[]) => void

  const h = setup(original, {
    recoverPrunedTagIds: (tagIds) =>
      recoverPrunedTagIds(tagIds, {
        userId: 1,
        workspaceId: original.workspaceId,
        tracker,
        isSameScope: () => true,
        getTags: () => sharedTags,
        fetchLiveTags: () =>
          new Promise<TagRecord[]>((resolve) => {
            releaseLookup = resolve
          }),
        setTags: (next) => {
          sharedTags = next
        },
        createTag: async (label) => {
          const recreated: TagRecord = {
            id: 99,
            workspaceId: original.workspaceId,
            label,
            itemCount: 0,
            lastUsedAt: null,
          }
          sharedTags = [...sharedTags, recreated]
          return recreated
        },
      }),
  })

  h.patchEntry(h.active().key, (entry) => ({
    form: { ...entry.form, description: "saved with real urgent", selectedTagIds: [42] },
  }))
  h.replies.push(
    Response.json(
      { error: "One or more tag ids were not found for this workspace." },
      { status: 400 },
    ),
  )
  h.replies.push(
    saved({
      ...original,
      description: "saved with real urgent",
      revision: 2,
      tags: [{ id: 99, label: "urgent" }],
    }),
  )
  h.close()
  const flushPromise = h.engine.flushAllPendingSaves()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.ok(releaseLookup)

  // While lookup is in flight, tag 70 is renamed from "urgent" to "today" in the shared tag store.
  const renamedToday: TagRecord = { ...urgentBefore, label: "today" }
  sharedTags = [renamedToday]
  tracker.recordRenamed(renamedToday)

  // Older lookup arrives with stale label "urgent" for id 70: picker keeps "today",
  // and recovery recreates "urgent" (99) instead of attaching renamed tag 70 ("today").
  releaseLookup([urgentBefore])
  assert.equal(await flushPromise, true)
  assert.equal(
    sharedTags.find((tag) => tag.id === 70)?.label,
    "today",
    "slow tag lookup must not roll back a completed local rename",
  )
  assert.deepEqual(
    h.requests[1]?.body.item.tagIds,
    [99],
    "retry PATCH must attach recreated 'urgent' (99), not renamed tag 70 ('today')",
  )
})

test("two-tag recovery revalidates a tag renamed while the first replacement is being created", async () => {
  const tracker = createTagRecoveryTracker()
  tracker.recordCreated(1, original.workspaceId, { id: 41, label: "project" })
  tracker.recordCreated(1, original.workspaceId, { id: 42, label: "urgent" })
  const tag70Urgent: TagRecord = {
    id: 70,
    workspaceId: original.workspaceId,
    label: "urgent",
    itemCount: 1,
    lastUsedAt: null,
  }
  let sharedTags: TagRecord[] = [tag70Urgent]
  let releaseProjectCreate!: (tag: TagRecord) => void
  const createdLabels: string[] = []
  const h = setup(original, {
    recoverPrunedTagIds: (tagIds) =>
      recoverPrunedTagIds(tagIds, {
        userId: 1,
        workspaceId: original.workspaceId,
        tracker,
        isSameScope: () => true,
        getTags: () => sharedTags,
        fetchLiveTags: async () => [tag70Urgent],
        setTags: (next) => {
          sharedTags = next
        },
        createTag: (label) => {
          createdLabels.push(label)
          if (label === "project") {
            return new Promise<TagRecord>((resolve) => {
              releaseProjectCreate = resolve
            })
          }
          const created: TagRecord = {
            id: 99,
            workspaceId: original.workspaceId,
            label,
            itemCount: 0,
            lastUsedAt: null,
          }
          sharedTags = [...sharedTags, created]
          return Promise.resolve(created)
        },
      }),
  })

  h.patchEntry(h.active().key, (entry) => ({
    form: { ...entry.form, description: "two pruned tags", selectedTagIds: [41, 42] },
  }))
  h.replies.push(
    Response.json(
      { error: "One or more tag ids were not found for this workspace." },
      { status: 400 },
    ),
  )
  h.replies.push(
    saved({
      ...original,
      description: "two pruned tags",
      revision: 2,
      tags: [
        { id: 98, label: "project" },
        { id: 99, label: "urgent" },
      ],
    }),
  )
  h.close()
  const flushPromise = h.engine.flushAllPendingSaves()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.ok(releaseProjectCreate, "recovery should be awaiting creation of 'project'")

  // Rename tag 70 from "urgent" to "today" AFTER lookup returned, while "project" create is pending.
  const tag70Today: TagRecord = { ...tag70Urgent, label: "today" }
  sharedTags = [tag70Today]
  tracker.recordRenamed(tag70Today)

  releaseProjectCreate({
    id: 98,
    workspaceId: original.workspaceId,
    label: "project",
    itemCount: 0,
    lastUsedAt: null,
  })
  assert.equal(await flushPromise, true)
  assert.deepEqual(createdLabels, ["project", "urgent"])
  assert.deepEqual(
    h.requests[1]?.body.item.tagIds,
    [98, 99],
    "retry PATCH must not attach tag 70 after it was renamed to 'today'",
  )
})

test("two-tag recovery rechecks server tags when a concurrent unrelated DELETE loses its reply during replacement creation", async () => {
  const tracker = createTagRecoveryTracker()
  tracker.recordCreated(1, original.workspaceId, { id: 42, label: "tagA" })
  const liveTagB: TagRecord = {
    id: 55,
    workspaceId: original.workspaceId,
    label: "tagB",
    itemCount: 1,
    lastUsedAt: null,
  }
  let sharedTags: TagRecord[] = [liveTagB]
  let serverTags: TagRecord[] = [liveTagB]
  let releaseCreateA!: (tag: TagRecord) => void
  const h = setup(original, {
    recoverPrunedTagIds: (tagIds) =>
      recoverPrunedTagIds(tagIds, {
        userId: 1,
        workspaceId: original.workspaceId,
        tracker,
        isSameScope: () => true,
        getTags: () => sharedTags,
        fetchLiveTags: async () => serverTags,
        setTags: (next) => {
          sharedTags = next
        },
        createTag: () =>
          new Promise<TagRecord>((resolve) => {
            releaseCreateA = resolve
          }),
      }),
  })

  h.patchEntry(h.active().key, (entry) => ({
    form: { ...entry.form, description: "text with lost delete on B", selectedTagIds: [42, 55] },
  }))
  h.replies.push(
    Response.json(
      { error: "One or more tag ids were not found for this workspace." },
      { status: 400 },
    ),
  )
  h.replies.push(
    saved({
      ...original,
      description: "text with lost delete on B",
      revision: 2,
      tags: [{ id: 99, label: "tagA" }],
    }),
  )
  h.close()
  const flushPromise = h.engine.flushAllPendingSaves()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.ok(releaseCreateA)

  // While Tag A's replacement is pending, DELETE of Tag B commits on the server and its reply times out.
  await assert.rejects(
    tracker.runDelete(1, original.workspaceId, liveTagB, async () => {
      serverTags = []
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError")
    }),
    { name: "TimeoutError" },
  )

  const replacementA: TagRecord = {
    id: 99,
    workspaceId: original.workspaceId,
    label: "tagA",
    itemCount: 0,
    lastUsedAt: null,
  }
  serverTags = [replacementA]
  releaseCreateA(replacementA)

  assert.equal(await flushPromise, true)
  assert.equal(h.detachedSaves.size, 0)
  assert.equal(h.requests.length, 2)
  assert.equal(h.requests[1]?.body.item.description, "text with lost delete on B")
  assert.deepEqual(h.requests[1]?.body.item.tagIds, [99])
  assert.equal(h.cached()?.description, "text with lost delete on B")
})

test("a delayed Trash cleanup refresh preserves newly created category, subcategory, and status through close and save", async () => {
  const h = setup(original)
  const beforeCategories: CategoryRecord[] = []
  const beforeStatuses: StatusRecord[] = []

  // New category, subcategory, and status are created and selected on open note B after Trash cleanup GET began.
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
    form: {
      ...entry.form,
      selectedCategoryId: 30,
      selectedSubcategoryId: 31,
      selectedStatusId: 40,
    },
    categoryInputValue: "work / ops",
  }))

  // Older cleanup response arrives without the new category/subcategory/status.
  const mergedCategories = mergeStartupCategories(beforeCategories, [newCategory], [])
  const mergedStatuses = mergeStartupStatuses(beforeStatuses, [newStatus], [])
  h.patchEntry(
    h.active().key,
    remapOpenEntryAfterRefresh(h.active(), [original], mergedCategories, mergedStatuses, []),
  )
  assert.equal(h.active().form.selectedCategoryId, 30)
  assert.equal(h.active().form.selectedSubcategoryId, 31)
  assert.equal(h.active().form.selectedStatusId, 40)

  // Closing and flushing B saves the filing and status cleanly.
  h.replies.push(
    saved({
      ...original,
      revision: 2,
      category: { id: 30, label: "work" },
      subcategory: { id: 31, label: "ops" },
      status: { id: 40, label: "in progress" },
    }),
  )
  h.close()
  assert.equal(await h.engine.flushAllPendingSaves(), true)
  assert.equal(h.detachedSaves.size, 0)
  assert.equal(h.requests.length, 1)
  assert.equal(h.requests[0]?.body.item.categoryId, 30)
  assert.equal(h.cached()?.category?.id, 30)
  assert.equal(h.cached()?.subcategory?.id, 31)
  assert.equal(h.cached()?.status?.id, 40)
})

test("a rejected 409 DELETE on a separate pre-existing same-label tag lets a closed note reuse that live tag instead of dropping it", async () => {
  const tracker = createTagRecoveryTracker()
  // Closed note has locally created pruned tag 42 ("urgent"); tag 99 ("urgent") exists from another tab.
  tracker.recordCreated(1, original.workspaceId, { id: 42, label: "urgent" })
  const otherTabTag99: TagRecord = {
    id: 99,
    workspaceId: original.workspaceId,
    label: "urgent",
    itemCount: 1,
    lastUsedAt: null,
  }
  let sharedTags: TagRecord[] = [otherTabTag99]
  let rejectDelete99!: (error: Error) => void
  const delete99 = tracker.runDelete(
    1,
    original.workspaceId,
    otherTabTag99,
    () =>
      new Promise<boolean>((_, reject) => {
        rejectDelete99 = reject
      }),
  )

  const h = setup(original, {
    recoverPrunedTagIds: (tagIds) =>
      recoverPrunedTagIds(tagIds, {
        userId: 1,
        workspaceId: original.workspaceId,
        tracker,
        isSameScope: () => true,
        getTags: () => sharedTags,
        fetchLiveTags: async () => [otherTabTag99],
        setTags: (next) => {
          sharedTags = next
        },
        createTag: async () => {
          throw new Error("should reuse live tag 99 once its 409 delete rejection settles")
        },
      }),
  })

  h.patchEntry(h.active().key, (entry) => ({
    form: { ...entry.form, description: "keep urgent after 409", selectedTagIds: [42] },
  }))
  h.replies.push(
    Response.json(
      { error: "One or more tag ids were not found for this workspace." },
      { status: 400 },
    ),
  )
  h.replies.push(
    saved({
      ...original,
      description: "keep urgent after 409",
      revision: 2,
      tags: [{ id: 99, label: "urgent" }],
    }),
  )
  h.close()
  const flushPromise = h.engine.flushAllPendingSaves()
  await new Promise((resolve) => setTimeout(resolve, 0))

  // Server rejects DELETE of 99 with 409; 99 stays live and recovery remaps 42 -> 99.
  rejectDelete99(new RequestError("Conflict", 409))
  await assert.rejects(delete99, { status: 409 })

  assert.equal(await flushPromise, true)
  assert.equal(h.detachedSaves.size, 0)
  assert.deepEqual(h.requests[1]?.body.item.tagIds, [99])
  assert.deepEqual(h.cached()?.tags, [{ id: 99, label: "urgent" }])
})

test("final tag revalidation refreshes again when a second ambiguous DELETE occurs while the revalidation GET is held", async () => {
  const tracker = createTagRecoveryTracker()
  tracker.recordCreated(1, original.workspaceId, { id: 42, label: "tagA" })
  const tagB: TagRecord = {
    id: 55,
    workspaceId: original.workspaceId,
    label: "tagB",
    itemCount: 1,
    lastUsedAt: null,
  }
  const tagC: TagRecord = {
    id: 66,
    workspaceId: original.workspaceId,
    label: "tagC",
    itemCount: 1,
    lastUsedAt: null,
  }
  let sharedTags: TagRecord[] = [tagB, tagC]
  let fetchCount = 0
  let releaseCreateA!: (tag: TagRecord) => void
  let releaseSecondGet!: (tags: TagRecord[]) => void
  const replacementA: TagRecord = {
    id: 99,
    workspaceId: original.workspaceId,
    label: "tagA",
    itemCount: 0,
    lastUsedAt: null,
  }
  const h = setup(original, {
    recoverPrunedTagIds: (tagIds) =>
      recoverPrunedTagIds(tagIds, {
        userId: 1,
        workspaceId: original.workspaceId,
        tracker,
        isSameScope: () => true,
        getTags: () => sharedTags,
        fetchLiveTags: () => {
          fetchCount += 1
          if (fetchCount === 1) return Promise.resolve([tagB, tagC])
          if (fetchCount === 2) {
            return new Promise<TagRecord[]>((resolve) => {
              releaseSecondGet = resolve
            })
          }
          // Third GET reflects both committed ambiguous deletes (B and C are gone, A=99 is live).
          return Promise.resolve([replacementA])
        },
        setTags: (next) => {
          sharedTags = next
        },
        createTag: () =>
          new Promise<TagRecord>((resolve) => {
            releaseCreateA = resolve
          }),
      }),
  })

  h.patchEntry(h.active().key, (entry) => ({
    form: { ...entry.form, description: "survives two ambiguous deletes", selectedTagIds: [42, 55] },
  }))
  h.replies.push(
    Response.json(
      { error: "One or more tag ids were not found for this workspace." },
      { status: 400 },
    ),
  )
  h.replies.push(
    saved({
      ...original,
      description: "survives two ambiguous deletes",
      revision: 2,
      tags: [{ id: 99, label: "tagA" }],
    }),
  )
  h.close()
  const flushPromise = h.engine.flushAllPendingSaves()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.ok(releaseCreateA)

  // First ambiguous delete (unrelated tag C) triggers final revalidation GET #2.
  await assert.rejects(
    tracker.runDelete(1, original.workspaceId, tagC, async () => {
      throw new DOMException("Timeout", "TimeoutError")
    }),
    { name: "TimeoutError" },
  )
  releaseCreateA(replacementA)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.ok(releaseSecondGet, "first ambiguous delete should have triggered revalidation GET #2")

  // While GET #2 (which still saw tag B) is held, a second ambiguous DELETE removes tag B.
  await assert.rejects(
    tracker.runDelete(1, original.workspaceId, tagB, async () => {
      throw new DOMException("Timeout", "TimeoutError")
    }),
    { name: "TimeoutError" },
  )
  // Release stale GET #2 (still containing B); loop sees newer ambiguousDeleteVersion and runs GET #3.
  releaseSecondGet([replacementA, tagB])

  assert.equal(await flushPromise, true)
  assert.equal(fetchCount, 3)
  assert.equal(h.detachedSaves.size, 0)
  assert.deepEqual(h.requests[1]?.body.item.tagIds, [99])
  assert.equal(h.cached()?.description, "survives two ambiguous deletes")
})
