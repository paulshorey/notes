import assert from "node:assert/strict"
import test from "node:test"
import type { ItemRecord } from "@lib/db-items"
import { ITEMS_APP_SEARCH_MAX_RESULTS } from "@lib/db-items/item-search-constants"
import { requestItemSearch, searchResultsWithCurrentItems } from "../src/lib/itemSearch"

const search = { userId: 3, workspaceId: 12, query: "first" }

test("search keeps relevance and uses the newer revision of a matching item", () => {
  const oldItem: ItemRecord = {
    id: 17,
    uid: "from-search",
    workspaceId: search.workspaceId,
    category: null,
    subcategory: null,
    status: null,
    tags: [],
    description: "Old heading",
    timeStart: null,
    timeEnd: null,
    entryDate: null,
    timeDue: null,
    timeRemind: null,
    revision: 1,
    lastSaveId: null,
    timeCreated: "2026-12-16T12:00:00.000Z",
    timeModified: "2026-12-16T12:00:00.000Z",
  }
  const savedItem = { ...oldItem, revision: 2, description: "Updated heading" }
  const otherResult = { ...oldItem, id: 18, uid: "other-result", revision: 2 }
  const results = [
    { item: oldItem, similarity: 0.9 },
    { item: otherResult, similarity: 0.8 },
  ]
  const currentItems = [
    savedItem,
    { ...otherResult, revision: 1 },
    { ...otherResult, uid: "different-identity", revision: 3 },
  ]

  assert.deepEqual(searchResultsWithCurrentItems(results, currentItems), [
    { item: savedItem, similarity: 0.9 },
    results[1],
  ])
  assert.deepEqual(searchResultsWithCurrentItems(results, []), results)
})

test("superseded searches cannot publish late results or errors over a newer search", async (t) => {
  const requests: Array<{
    signal: AbortSignal
    finish: (response: Response) => void
  }> = []
  // Let cancelled responses finish anyway, as when a browser has buffered the body.
  t.mock.method(
    globalThis,
    "fetch",
    (_url: string, init: RequestInit) =>
      new Promise<Response>((finish) => {
        requests.push({ signal: init.signal!, finish })
      }),
  )

  const publish = t.mock.fn()
  const first = new AbortController()
  const old = requestItemSearch(search, first.signal, publish)
  first.abort()
  const next = new AbortController()
  const changed = requestItemSearch({ ...search, query: "second" }, next.signal, publish)
  next.abort()
  const live = requestItemSearch(
    { ...search, workspaceId: 15 },
    new AbortController().signal,
    publish,
  )
  assert.deepEqual(
    requests.map((r) => r.signal.aborted),
    [true, true, false],
  )

  const results = [{ item: { id: 17 }, similarity: 0.7 }]
  requests[2]!.finish(Response.json({ results }))
  await live
  requests[1]!.finish(Response.json({ error: "Stale failure" }, { status: 500 }))
  requests[0]!.finish(Response.json({ results: [] }))
  await Promise.all([old, changed])
  assert.deepEqual(
    publish.mock.calls.map(({ arguments: args }) => args),
    [[results, null]],
  )
})

test("the active query sends the workspace and limit and reports a search failure", async (t) => {
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "/api/items/search")
    assert.equal(init.method, "POST")
    assert.deepEqual(JSON.parse(String(init.body)), {
      ...search,
      limit: ITEMS_APP_SEARCH_MAX_RESULTS,
    })
    return Response.json({ error: "Search unavailable." }, { status: 503 })
  })
  const publish = t.mock.fn()
  await requestItemSearch(search, new AbortController().signal, publish)
  assert.deepEqual(
    publish.mock.calls.map(({ arguments: args }) => args),
    [[[], "Search unavailable."]],
  )
})

test("search reports a stalled request and the next search can succeed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const publish = t.mock.fn()
  const signal = new AbortController().signal
  const results = [{ item: { id: 17 }, similarity: 0.9 }]
  let respond = false
  const fetch = t.mock.method(globalThis, "fetch", (_url: string, init: RequestInit) =>
    respond
      ? Promise.resolve(Response.json({ results }))
      : new Promise<Response>((_, reject) => {
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason))
        }),
  )
  const stalled = requestItemSearch(search, signal, publish)
  t.mock.timers.tick(45_000)
  await stalled
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(signal.aborted, false)
  assert.match(publish.mock.calls[0]?.arguments[1] ?? "", /too long/i)

  respond = true
  await requestItemSearch({ ...search, query: "retry" }, signal, publish)
  assert.deepEqual(publish.mock.calls[1]?.arguments, [results, null])
})
