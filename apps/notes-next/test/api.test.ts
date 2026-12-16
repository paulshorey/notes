import assert from "node:assert/strict"
import test from "node:test"
import { fetchWithTimeout, readJson, RequestError } from "../src/lib/api"

test("readJson preserves the response status on request failures", async () => {
  await assert.rejects(
    readJson(new Response(JSON.stringify({ error: "Temporarily unavailable." }), { status: 503 })),
    (error: unknown) => {
      assert.ok(error instanceof RequestError)
      assert.equal(error.message, "Temporarily unavailable.")
      assert.equal(error.status, 503)
      return true
    },
  )
})

test("readJson returns successful JSON payloads", async () => {
  const result = await readJson<{ ok: true }>(
    new Response(JSON.stringify({ ok: true }), { status: 200 }),
  )

  assert.deepEqual(result, { ok: true })
})

test("fetchWithTimeout turns a stalled request into a retryable deadline error", async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(new DOMException("Aborted", "AbortError")),
      )
    })

  try {
    await assert.rejects(
      fetchWithTimeout("https://example.test", readJson, {}, 1),
      (error: unknown) => {
        assert.ok(error instanceof RequestError)
        assert.equal(error.status, 408)
        assert.match(error.message, /too long/i)
        return true
      },
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

function stallBody(t: import("node:test").TestContext, status = 200) {
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) =>
      new Response(
        new ReadableStream({
          start(stream) {
            init.signal!.addEventListener("abort", () => stream.error(init.signal!.reason))
          },
        }),
        { status },
      ),
  )
}

test("fetchWithTimeout keeps the caller's cancellation reason during an error body read", async (t) => {
  const caller = new AbortController()
  const reason = new Error("search superseded")
  stallBody(t, 500)

  await assert.rejects(
    fetchWithTimeout(
      "/api/items/search",
      (response) => {
        const body = readJson(response)
        caller.abort(reason)
        return body
      },
      { signal: caller.signal },
    ),
    (error) => error === reason,
  )
})

test("fetchWithTimeout covers response body reads after headers arrive", async (t) => {
  stallBody(t)

  await assert.rejects(
    fetchWithTimeout("/api/backup", (response) => response.blob(), {}, 1),
    {
      name: "RequestError",
      status: 408,
    },
  )
})

test("fetchWithTimeout reports a deadline when an HTTP error body stalls", async (t) => {
  stallBody(t, 500)

  await assert.rejects(fetchWithTimeout("/api/bootstrap", readJson, {}, 1), {
    name: "RequestError",
    status: 408,
  })
})

test("fetchWithTimeout preserves HTTP errors and won't dispatch an already cancelled request", async (t) => {
  const request = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ error: "Sign in again." }, { status: 401 }),
  )

  await assert.rejects(fetchWithTimeout("/api/bootstrap", readJson), {
    status: 401,
    message: "Sign in again.",
  })
  const caller = new AbortController()
  caller.abort()
  await assert.rejects(fetchWithTimeout("/api/bootstrap", readJson, { signal: caller.signal }), {
    name: "AbortError",
  })
  assert.equal(request.mock.callCount(), 1)
})

test("fetchWithTimeout forwards cancellation from a Request input", async (t) => {
  const caller = new AbortController()
  const request = new Request("https://example.test", { signal: caller.signal })
  stallBody(t)
  const canceled = fetchWithTimeout(request, readJson)
  caller.abort()
  await assert.rejects(canceled, { name: "AbortError" })
})
