import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import type { ItemRecord } from "@lib/db-items"
import { readItemsCache, writeItemsCache, type WorkspaceLists } from "../src/lib/itemsCache"
import { markItemDeletionConfirmed, unmarkItemDeletedByUser } from "../src/lib/userDeletedItems"
import { useWorkspaceStore as store } from "../src/stores/workspaceStore"
import { createListRefresh } from "../src/workspace/listRefresh"

const user = { id: 1, username: "test", email: null, phone: null, preferences: {} }
const item = (id: number, revision = 1): ItemRecord => ({
  id,
  uid: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
  revision,
  workspaceId: 2,
  description: `revision ${revision}`,
  category: null,
  subcategory: null,
  status: null,
  tags: [],
  lastSaveId: null,
  timeDue: null,
  timeRemind: null,
  timeStart: null,
  timeEnd: null,
  entryDate: null,
  timeModified: "2026-01-01T00:00:00Z",
  timeCreated: "2026-01-01T00:00:00Z",
})

function setup(t: TestContext, initial: Partial<WorkspaceLists> = {}) {
  const storage = new Map<string, string>()
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  }
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", { value: { localStorage }, configurable: true })
  const lists = { items: [], tags: [], categories: [], statuses: [], ...initial }
  store.setState({ user, activeWorkspaceId: 2, ...lists })
  writeItemsCache({ userId: user.id, user, workspaces: [], activeWorkspaceId: 2, ...lists })
  const loading: boolean[] = []
  const loader = createListRefresh((value) => loading.push(value))
  const stop = loader.watchWorkspace()
  t.after(() => {
    stop()
    store.getState().reset()
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow)
    else Reflect.deleteProperty(globalThis, "window")
  })

  const replies: Array<(body: Partial<WorkspaceLists>, status?: number) => void> = []
  t.mock.method(
    globalThis,
    "fetch",
    (url: string, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
        const field = url.split("?")[0]!.slice("/api/".length) as keyof WorkspaceLists
        replies.push((body, status = 200) =>
          resolve(Response.json({ [field]: body[field] }, { status })),
        )
      }),
  )
  const remapped: WorkspaceLists[] = []
  const refresh = () => loader.loadLists(1, 2, (data) => remapped.push(data))
  return { loader, refresh, remapped, replies, lists, loading, stop }
}

test("a delayed refresh keeps saves, additions and deletions in the store, cache and editor remap", async (t) => {
  const { refresh, remapped, replies, lists } = setup(t, { items: [item(1), item(2), item(3)] })
  const pending = refresh()
  store.getState().setItems([item(1, 2), item(3), item(4)])
  const fresh = { ...lists, items: [item(1), item(2), item(3, 2)] }
  replies.forEach((reply) => reply(fresh))
  assert.equal(await pending, true)
  const expected = [item(1, 2), item(3, 2), item(4)]
  assert.deepEqual(store.getState().items, expected)
  assert.deepEqual(readItemsCache(1)?.items, expected)
  assert.deepEqual(remapped[0]?.items, expected)
})

test("remapping reads live items when a save lands while another list is pending", async (t) => {
  const { refresh, remapped, replies, lists } = setup(t)
  const pending = refresh()
  const updated = new Promise<void>((resolve) => {
    const stop = store.subscribe(() => {
      stop()
      resolve()
    })
  })
  replies[0]!({ items: [item(1)] })
  await updated
  store.getState().setItems([item(1, 2)])
  replies.slice(1).forEach((reply) => reply(lists))
  await pending
  assert.deepEqual(remapped[0]?.items, [item(1, 2)])
})

test("superseded reads cannot clear a newer spinner, remap editors or write cached data", async (t) => {
  const { refresh, remapped, replies, loading, lists } = setup(t)
  const first = refresh()
  const second = refresh()
  replies.slice(0, 4).forEach((reply) => reply({ ...lists, items: [item(1)] }))
  assert.equal(await first, false)
  assert.deepEqual(loading, [true])
  assert.deepEqual(readItemsCache(1)?.items, [])
  assert.equal(remapped.length, 0)
  replies.slice(4).forEach((reply) => reply({ ...lists, items: [item(2)] }))
  assert.equal(await second, true)
  assert.deepEqual(loading, [true, false])
  assert.deepEqual(remapped[0]?.items, [item(2)])
})

test("leaving and returning to a workspace invalidates old responses and errors", async (t) => {
  const { refresh, remapped, replies, lists, loader } = setup(t)
  const pending = refresh()
  store.getState().setActiveWorkspaceId(3)
  store.getState().setActiveWorkspaceId(2)
  assert.equal(await loader.loadItems(1, 3), false)
  assert.equal(await loader.loadItems(2, 2), false)
  replies.forEach((reply, i) => reply({ ...lists, items: [item(1)] }, i === 1 ? 500 : 200))
  assert.equal(await pending, false)
  assert.equal(remapped.length, 0)
  assert.deepEqual(store.getState().items, [])
  assert.deepEqual(readItemsCache(1)?.items, [])
})

test("signing out and back in invalidates pending reads even with the same workspace", async (t) => {
  const { refresh, remapped, replies, lists } = setup(t)
  const pending = refresh()
  store.getState().setUser(null)
  store.getState().setUser(user)
  replies.forEach((reply) => reply({ ...lists, items: [item(1)] }))
  assert.equal(await pending, false)
  assert.deepEqual(remapped, [])
  assert.deepEqual(readItemsCache(1)?.items, [])
})

test("stopping the watcher clears cold loading and discards the old response after restart", async (t) => {
  const { loader, loading, replies, stop } = setup(t)
  const old = loader.loadItems(1)
  stop()
  assert.deepEqual(loading, [true, false])
  t.after(loader.watchWorkspace())

  const current = loader.loadItems(1)
  replies[0]!({ items: [item(1)] })
  assert.equal(await old, false)
  assert.deepEqual(loading, [true, false, true])
  assert.deepEqual(store.getState().items, [])

  replies[1]!({ items: [item(2)] })
  assert.equal(await current, true)
  assert.deepEqual(loading, [true, false, true, false])
  assert.deepEqual(readItemsCache(1)?.items, [item(2)])
})

test("a confirmed deletion stays absent when a stale response names an item missing from the local list", async (t) => {
  const { loader, replies } = setup(t)
  const pending = loader.loadItems(1)
  markItemDeletionConfirmed(1)
  t.after(() => unmarkItemDeletedByUser(1))
  replies[0]!({ items: [item(1), item(2)] })
  assert.equal(await pending, true)
  assert.deepEqual(store.getState().items, [item(2)])
  assert.deepEqual(readItemsCache(1)?.items, [item(2)])
})

test("late vocabulary counts preserve a tag rename, moved subcategory and new status", async (t) => {
  const tag = { id: 1, label: "before", workspaceId: 2, lastUsedAt: null, itemCount: 0 }
  const sub = { ...tag, categoryId: 1 }
  const source = { ...tag, subcategories: [sub] }
  const destination = { ...tag, id: 2, subcategories: [] }
  const { loader, replies, lists } = setup(t, { tags: [tag], categories: [source, destination] })
  const pending = loader.loadTaxonomy(1, 2)
  const live = {
    tags: [{ ...tag, label: "after" }],
    statuses: [{ ...tag, position: 0 }],
    categories: [
      { ...source, subcategories: [] },
      { ...destination, subcategories: [{ ...sub, categoryId: 2 }] },
    ],
  }
  store.setState(live)
  replies.forEach((reply) => reply({ ...lists, tags: [{ ...tag, itemCount: 3 }] }))
  await pending
  const cached = readItemsCache(1)
  assert.deepEqual(cached?.categories, live.categories)
  assert.deepEqual(cached?.statuses, live.statuses)
  assert.deepEqual(cached?.tags, [{ ...tag, label: "after", itemCount: 3 }])
})

test("unchanged vocabulary keeps server recency order and newer reads win even if they finish first", async (t) => {
  const tag = { id: 1, label: "z", workspaceId: 2, lastUsedAt: null, itemCount: 0 }
  const { loader, replies, lists } = setup(t)
  const first = loader.loadTaxonomy(1, 2)
  const second = loader.loadTaxonomy(1, 2)
  const tags = [tag, { ...tag, id: 2, label: "a" }]
  replies.slice(3).forEach((reply) => reply({ ...lists, tags }))
  assert.equal(await second, true)
  replies.slice(0, 3).forEach((reply) => reply(lists))
  assert.equal(await first, false)
  assert.deepEqual(store.getState().tags, tags)
  assert.deepEqual(readItemsCache(1)?.tags, tags)
})

test("a current failure clears the loading state and leaves the list alone", async (t) => {
  const { loader, replies, loading } = setup(t)
  const pending = loader.loadItems(1)
  replies[0]!({}, 500)
  await assert.rejects(pending, /Request failed/)
  assert.deepEqual(loading, [true, false])
  assert.deepEqual(store.getState().items, [])
})

test(
  "a stalled item read times out, clears loading and allows a retry",
  { timeout: 1000 },
  async (t) => {
    const { loader, replies, loading } = setup(t)
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const pending = assert.rejects(loader.loadItems(1), { name: "RequestError", status: 408 })
    t.mock.timers.tick(10_000)
    await pending
    assert.deepEqual(loading, [true, false])

    const retry = loader.loadItems(1)
    replies[1]!({ items: [item(1)] })
    assert.equal(await retry, true)
    assert.deepEqual(store.getState().items, [item(1)])
    assert.deepEqual(loading, [true, false, true, false])
  },
)

test("a newer taxonomy-only read supplies its results to a pending editor remap", async (t) => {
  const { loader, refresh, remapped, replies, lists } = setup(t)
  const pending = refresh()
  const vocabulary = loader.loadTaxonomy(1, 2)
  const tags = [{ id: 1, label: "added", workspaceId: 2, lastUsedAt: null, itemCount: 0 }]
  replies.slice(0, 4).forEach((reply) => reply({ ...lists, items: [item(1)] }))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(remapped.length, 0)
  replies.slice(4).forEach((reply) => reply({ ...lists, tags }))
  await Promise.all([pending, vocabulary])
  assert.deepEqual(remapped[0]?.items, [item(1)])
  assert.deepEqual(remapped[0]?.tags, tags)
})

test("a failed full read waits for its siblings, clears loading and skips remapping before retry", async (t) => {
  const { refresh, remapped, loading, replies, lists } = setup(t)
  let settled = false
  const pending = assert.rejects(refresh(), { status: 500 }).then(() => {
    settled = true
  })
  replies[1]!({}, 500)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(settled, false)
  assert.deepEqual(loading, [true])

  for (const index of [0, 2, 3]) replies[index]!({ ...lists, items: [item(1)] })
  await pending
  assert.deepEqual(loading, [true, false])
  assert.equal(remapped.length, 0)

  const retry = refresh()
  replies.slice(4).forEach((reply) => reply({ ...lists, items: [item(1)] }))
  assert.equal(await retry, true)
  assert.deepEqual(remapped[0]?.items, [item(1)])
})

test("a current failed replacement taxonomy read prevents an incomplete editor remap", async (t) => {
  const { loader, refresh, remapped, replies, lists } = setup(t)
  const full = assert.rejects(refresh(), { status: 500 })
  const taxonomy = assert.rejects(loader.loadTaxonomy(1, 2), { status: 500 })
  replies.forEach((reply, index) => reply(lists, index === 4 ? 500 : 200))
  await Promise.all([full, taxonomy])
  assert.deepEqual(remapped, [])
})

test("a full refresh follows a taxonomy retry when the failed read loses ownership", async (t) => {
  const { loader, refresh, remapped, replies, lists } = setup(t)
  const full = refresh()
  const first = loader.loadTaxonomy(1, 2)
  replies.slice(0, 4).forEach((reply) => reply({ ...lists, items: [item(1)] }))
  replies[4]!({}, 500)
  await new Promise((resolve) => setImmediate(resolve))
  const retry = loader.loadTaxonomy(1, 2)
  replies.slice(5).forEach((reply) => reply(lists))

  assert.deepEqual(await Promise.all([full, first, retry]), [true, false, true])
  assert.deepEqual(remapped[0]?.items, [item(1)])
})

test("a full refresh discards replacement read errors when the workspace changes during the wait", async (t) => {
  const { loader, refresh, remapped, replies, lists } = setup(t)
  const full = refresh()
  const taxonomy = loader.loadTaxonomy(1, 2)
  replies.slice(0, 4).forEach((reply) => reply(lists))
  replies[4]!({}, 500)
  await new Promise((resolve) => setImmediate(resolve))
  store.getState().setActiveWorkspaceId(3)
  replies.slice(5).forEach((reply) => reply(lists))

  assert.deepEqual(await Promise.all([full, taxonomy]), [false, false])
  assert.deepEqual(remapped, [])
})
