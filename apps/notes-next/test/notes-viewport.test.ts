import assert from "node:assert/strict"
import test from "node:test"
import { fitNotesViewport } from "../src/components/shell/fitNotesViewport"

test("the notes shell tracks keyboard resize and pan without changing pinch zoom", (t) => {
  const viewport = Object.assign(new EventTarget(), { height: 810, offsetTop: 0, scale: 1 })
  const browser = Object.assign(new EventTarget(), { visualViewport: viewport, innerHeight: 810 })
  const priorWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", { value: browser, configurable: true })
  t.after(() => {
    if (priorWindow) Object.defineProperty(globalThis, "window", priorWindow)
    else Reflect.deleteProperty(globalThis, "window")
  })

  const defaultStyle = { maxHeight: "", position: "", inset: "" }
  const style = { ...defaultStyle }
  const detach = fitNotesViewport({ style } as HTMLDivElement)
  assert.deepEqual(style, defaultStyle)
  Object.assign(viewport, { height: 480, scale: 0.99999994 })
  viewport.dispatchEvent(new Event("resize"))
  assert.deepEqual(style, { maxHeight: "480px", position: "fixed", inset: "0px 0 auto" })

  viewport.offsetTop = 45
  viewport.dispatchEvent(new Event("scroll"))
  assert.deepEqual(style, { maxHeight: "480px", position: "fixed", inset: "45px 0 auto" })

  // If the browser also shrinks the layout, don't reserve keyboard space twice.
  browser.innerHeight = 480
  browser.dispatchEvent(new Event("resize"))
  assert.deepEqual(style, defaultStyle)

  browser.innerHeight = 810
  browser.dispatchEvent(new Event("resize"))
  assert.equal(style.maxHeight, "480px")

  Object.assign(viewport, { height: 240, scale: 2 })
  viewport.dispatchEvent(new Event("resize"))
  assert.deepEqual(style, defaultStyle)

  Object.assign(viewport, { height: 480, offsetTop: 0, scale: 1 })
  viewport.dispatchEvent(new Event("resize"))
  assert.equal(style.maxHeight, "480px")
  detach?.()
  viewport.height = 400
  viewport.dispatchEvent(new Event("resize"))
  assert.deepEqual(style, defaultStyle)
})
