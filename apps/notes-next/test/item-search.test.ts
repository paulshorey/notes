import assert from "node:assert/strict"
import test from "node:test"
import { ITEMS_APP_SEARCH_MAX_RESULTS } from "@lib/db-items/item-search-constants"
import { requestItemSearch } from "../src/lib/itemSearch"

const search = { userId: 3, workspaceId: 12, query: "first" }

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
