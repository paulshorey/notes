import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { after, describe, test } from "node:test"
import { createItemsRouteHandlers } from "../app/api/_lib/items-app-route-handlers"
import { getDb } from "@lib/db-items/db/postgres"
import { itemsAppService } from "@lib/db-items/services/items-app"
import { createWorkspaceForUser } from "@lib/db-items/sql/workspace"
import type { ItemRecord } from "@lib/db-items"
import { createSaveEngine } from "../src/lib/saveEngine"
import { createSaveAttempts } from "../src/lib/saveAttempts"
import { reconcileOpenItems, toSnapshot } from "../src/lib/openItemsStorage"
import {
  createEmptyOpenItemsState,
  getActiveEntry,
  openNewDraft,
  patchEntry,
} from "../src/stores/openItems"

const testUrl = process.env.DB_ITEMS_TEST_URL ?? process.env.DB_NOTES_TEST_URL
describe("recovering editor saves through the item routes", { skip: !testUrl }, () => {
  const users: number[] = []
  after(async () => {
    await getDb().query("DELETE FROM public.user_v1 WHERE id=ANY($1::int[])", [users])
    await getDb().end()
  })
  async function setup() {
    process.env.DB_ITEMS_URL = testUrl!
    const user = (
      await getDb().query<{ id: number }>(
        "INSERT INTO public.user_v1(username) VALUES($1) RETURNING id",
        [randomUUID()],
      )
    ).rows[0]!
    users.push(user.id)
    const workspace = await createWorkspaceForUser(user.id, "personal")
    const routes = createItemsRouteHandlers(
      { ...itemsAppService, embedItemForItemsApp: async () => false },
      async () => user.id,
    )
    const session = new Map<string, string>()
    const journal = {
      getItem: (key: string) => session.get(key) ?? null,
      setItem: (key: string, value: string) => {
        session.set(key, value)
      },
      removeItem: (key: string) => {
        session.delete(key)
      },
    }
    let ring = openNewDraft(createEmptyOpenItemsState(), {}).state
    const active = () => getActiveEntry(ring)!
    let snapshot = toSnapshot(user.id, workspace.id, ring)
    const requests: {
      method: string
      status: number
      item?: ItemRecord
      body: Record<string, unknown>
    }[] = []
    let lastHide: Promise<Response> | undefined
    let beforePatch: (() => Promise<void>) | undefined
    const exitKeys = new Set<string>()
    const engine = () =>
      createSaveEngine({
        fetch: async (url, init) => {
          const request = new Request(new URL(String(url), "http://localhost"), init)
          const method = request.method as keyof typeof routes
          const body = init?.body ? JSON.parse(String(init.body)) : {}
          if (!init?.keepalive && method === "PATCH" && beforePatch) {
            const run = beforePatch
            beforePatch = undefined
            await run()
          }
          const result = routes[method](request).then(async (response) => {
            const data = await response.clone().json()
            requests.push({ method, status: response.status, item: data.item, body })
            return response
          })
          if (init?.keepalive) lastHide = result
          return result
        },
        timeoutSignal: (ms) => AbortSignal.timeout(ms),
        getUser: () => user,
        getWorkspaceId: () => workspace.id,
        getOpenItems: () => ring.openItems,
        isGroupDialogOpen: () => false,
        detachedSaves: new Map(),
        saveInFlight: new Map(),
        directWrites: new Set(),
        queuedAutosaveKeys: new Set(),
        groupDeferredSaveKeys: new Set(),
        exitKeepaliveKeys: exitKeys,
        attempts: createSaveAttempts(journal),
        failedSignatures: new Map(),
        patchEntry: (key, patch) => {
          ring = patchEntry(ring, key, patch)
        },
        persistOpenItems: () => {
          snapshot = toSnapshot(user.id, workspace.id, ring)
        },
        finishViewClaim: () => {},
        mergeSavedItem: () => {},
        forgetDeletedItem: () => {},
        scheduleTaxonomyRefresh: () => {},
        setErrorMessage: (message) => assert.fail(message),
        setStatusMessage: () => {},
      })
    let saver = engine()
    const stored = async () =>
      (await itemsAppService.listItemsForItemsApp({ userId: user.id, workspaceId: workspace.id }))
        .items
    return {
      active,
      requests,
      stored,
      edit(description: string) {
        ring = patchEntry(ring, active().key, { form: { ...active().form, description } })
      },
      resolve: () => saver.keepEntryOverStoredItem(active().conflict!),
      acceptStored: () => saver.acceptStoredItem(active().conflict!),
      save: () => saver.saveEntry(active().key, "autosave"),
      hide: async () => {
        exitKeys.clear()
        saver.flushOnExit()
        assert.ok(lastHide)
        await lastHide
      },
      async reload() {
        const items = await stored()
        ring = reconcileOpenItems(snapshot, (id) => items.find((i) => i.id === id)).state
        saver = engine()
        exitKeys.clear()
      },
      interceptPatch(run: () => Promise<void>) {
        beforePatch = run
      },
      async external(fields: Record<string, unknown>) {
        const [item] = await stored()
        const response = await routes.PATCH(
          new Request("http://localhost/api/items", {
            method: "PATCH",
            body: JSON.stringify({
              itemId: item!.id,
              expectedRevision: item!.revision,
              item: fields,
            }),
          }),
        )
        assert.equal(response.status, 200)
      },
    }
  }

  test("a reload recovers the first winning create across two hides and preserves raw typing", async () => {
    const h = await setup()
    h.edit("first\n")
    await h.hide()
    h.edit("second ")
    await h.hide()
    await h.reload()
    h.edit("latest\n")
    assert.equal(await h.save(), true)
    assert.deepEqual(
      h.requests.map((r) => [r.method, r.status]),
      [
        ["POST", 201],
        ["POST", 200],
        ["POST", 200],
        ["PATCH", 200],
      ],
    )
    assert.deepEqual(
      (await h.stored()).map((i) => i.description),
      ["latest"],
    )
    assert.equal(h.active().form.description, "latest\n")
    assert.equal(h.active().conflict, undefined)
  })
  test("a matching normalized create after reload needs no follow-up PATCH", async () => {
    const h = await setup()
    h.edit("first \n")
    await h.hide()
    await h.reload()
    assert.equal(await h.save(), true)
    assert.deepEqual(
      h.requests.map((r) => r.status),
      [201, 200],
    )
    assert.equal(h.active().form.description, "first \n")
    assert.equal((await h.stored()).length, 1)
  })
  test("an existing note continues from its hidden update after reload", async () => {
    const h = await setup()
    h.edit("A")
    await h.save()
    h.edit("B \n")
    await h.hide()
    await h.reload()
    h.edit("C")
    assert.equal(await h.save(), true)
    assert.deepEqual(
      h.requests.map((r) => r.status),
      [201, 200, 409, 200],
    )
    assert.deepEqual(
      (await h.stored()).map((i) => i.description),
      ["C"],
    )
    assert.equal(h.active().conflict, undefined)
  })
  test("a new draft cleared after a hidden create is removed on the next guarded save", async () => {
    const h = await setup()
    h.edit("A")
    await h.hide()
    await h.reload()
    h.edit("")
    assert.equal(await h.save(), true)
    assert.equal(h.active().form.description, "")
    assert.equal(await h.save(), true)
    assert.deepEqual(await h.stored(), [])
  })
  for (const deleteItem of [false, true]) {
    test(`a cleared draft with an unfamiliar revision can ${deleteItem ? "explicitly delete it" : "adopt it without a write"}`, async () => {
      const h = await setup()
      h.edit("first")
      await h.hide()
      await h.external({ description: "changed elsewhere" })
      await h.reload()
      h.edit("")

      assert.equal(await h.save(), false)
      assert.equal(h.active().itemId, null)
      const conflict = h.active().conflict!
      assert.equal(conflict.description, "changed elsewhere")
      assert.deepEqual(h.requests.map((request) => request.method), ["POST", "POST"])

      if (deleteItem) {
        assert.equal(await h.resolve(), true)
        assert.equal(h.requests[2]?.method, "DELETE")
        assert.equal(h.requests[2]?.body.expectedRevision, conflict.revision)
        assert.deepEqual(await h.stored(), [])
      } else {
        assert.equal(await h.acceptStored(), true)
        assert.equal(h.requests.length, 2)
        assert.equal(h.active().form.description, conflict.description)
        assert.equal((await h.stored())[0]?.revision, conflict.revision)
      }
    })
  }
  for (const timing of ["before lookup", "before retry"] as const) {
    test(`a genuine edit ${timing} protects a deliberate return to the same text`, async () => {
      const h = await setup()
      h.edit("first")
      await h.hide()
      await h.reload()
      h.edit("latest")
      const restore = async () => {
        await h.external({ description: "other" })
        await h.external({ description: "first" })
      }
      if (timing === "before lookup") await restore()
      else h.interceptPatch(restore)
      assert.equal(await h.save(), false)
      assert.equal(h.active().conflict?.description, "first")
      assert.equal(h.active().form.description, "latest")
      assert.deepEqual(
        (await h.stored()).map((i) => i.description),
        ["first"],
      )
    })
  }
  test("an evicted winning attempt preserves the row and the draft", async () => {
    const h = await setup()
    for (let index = 0; index < 10; index++) {
      h.edit(`draft ${index}`)
      await h.hide()
    }
    await h.reload()
    assert.equal(await h.save(), false)
    assert.equal(h.active().form.description, "draft 9")
    assert.equal(h.active().conflict?.description, "draft 0")
    assert.deepEqual(
      (await h.stored()).map((i) => i.description),
      ["draft 0"],
    )
  })
  test("a text-only resolution preserves the exact due instant", async () => {
    const h = await setup()
    h.edit("first")
    await h.save()
    const due = "2027-02-02T12:00:42.567Z"
    await h.external({ timeDue: due })
    h.edit("second")
    assert.equal(await h.save(), false)
    assert.equal(h.active().conflict?.timeDue, due)
    assert.equal(await h.resolve(), true)
    assert.deepEqual(h.requests.at(-1)?.body.item, {
      workspaceId: (await h.stored())[0]!.workspaceId,
      description: "second",
    })
    assert.equal((await h.stored())[0]?.timeDue, due)
  })
})
