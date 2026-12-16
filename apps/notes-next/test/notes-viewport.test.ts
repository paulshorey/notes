import assert from "node:assert/strict"
import test from "node:test"
import { fitNotesViewport } from "../src/components/shell/fitNotesViewport"

test("the notes shell tracks keyboard resize and pan without changing pinch zoom", (t) => {
  const viewport = Object.assign(new EventTarget(), { height: 810, offsetTop: 0, scale: 1 })
  const browser = Object.assign(new EventTarget(), { visualViewport: viewport, innerHeight: 810 })
  Object.defineProperty(globalThis, "window", { value: browser, configurable: true })
  t.after(() => {
    Reflect.deleteProperty(globalThis, "window")
  })

  const style = { maxHeight: "", marginTop: "" }
  const detach = fitNotesViewport({ style } as HTMLDivElement)
  viewport.height = 480
  viewport.dispatchEvent(new Event("resize"))
  assert.equal(style.maxHeight, "480px")

  viewport.offsetTop = 45
  viewport.dispatchEvent(new Event("scroll"))
  assert.equal(style.marginTop, "45px")
  assert.equal(style.maxHeight, "480px")

  // If the browser also shrinks the layout, don't reserve keyboard space twice.
  browser.innerHeight = 480
  browser.dispatchEvent(new Event("resize"))
  assert.equal(style.marginTop, "")
  assert.equal(style.maxHeight, "480px")

  Object.assign(viewport, { height: 240, scale: 2 })
  viewport.dispatchEvent(new Event("resize"))
  assert.deepEqual(style, { maxHeight: "", marginTop: "" })

  browser.innerHeight = 810
  Object.assign(viewport, { height: 810, offsetTop: 0, scale: 1 })
  viewport.dispatchEvent(new Event("resize"))
  assert.equal(style.maxHeight, "810px")
  detach?.()
  viewport.height = 400
  viewport.dispatchEvent(new Event("resize"))
  assert.deepEqual(style, { maxHeight: "", marginTop: "" })
})
