import assert from "node:assert/strict"
import test from "node:test"
import { trackKeyboardPadding } from "../src/views/notes/notesKeyboardPadding"

function setup() {
  const viewport = Object.assign(new EventTarget(), { height: 800, offsetTop: 0, scale: 1 })
  const page = Object.assign(new EventTarget(), { visualViewport: viewport })
  const bounds = { bottom: 790 }
  const stack = Object.assign(new EventTarget(), {
    ownerDocument: { defaultView: page },
    style: { scrollPaddingBottom: "12px" },
    scrollTop: 560,
    getBoundingClientRect: () => bounds,
  })
  const start = () => trackKeyboardPadding(stack as unknown as HTMLDivElement)
  return { viewport, page, stack, bounds, start }
}

test("reports only the overlap, including when the keyboard is already open", () => {
  const { viewport, page, stack, bounds, start } = setup()
  viewport.height = 480
  start()
  assert.equal(stack.style.scrollPaddingBottom, "310px")
  viewport.offsetTop = 100
  viewport.dispatchEvent(new Event("scroll"))
  assert.equal(stack.style.scrollPaddingBottom, "210px")
  bounds.bottom = 730
  page.dispatchEvent(new Event("scroll"))
  assert.equal(stack.style.scrollPaddingBottom, "150px")
  bounds.bottom = 580
  page.dispatchEvent(new Event("resize"))
  assert.equal(stack.style.scrollPaddingBottom, "12px")
})

test("when the layout shrinks with the keyboard, no extra inset is needed", () => {
  const { viewport, stack, bounds, start } = setup()
  start()
  viewport.height = 480
  bounds.bottom = 480.25
  viewport.dispatchEvent(new Event("resize"))
  assert.equal(stack.style.scrollPaddingBottom, "12px")
})

test("viewport changes preserve the user’s scroll position in either direction", () => {
  const { viewport, stack, start } = setup()
  start()
  viewport.height = 480
  viewport.dispatchEvent(new Event("resize"))
  for (const position of [0, 1040, 0]) {
    stack.scrollTop = position
    viewport.offsetTop = position ? 10 : 0
    viewport.dispatchEvent(new Event("scroll"))
    assert.equal(stack.scrollTop, position)
    assert.equal(stack.style.scrollPaddingBottom, position ? "300px" : "310px")
  }
})

test("zoom, dismissal and teardown release the inset and stop reacting after teardown", () => {
  const { viewport, page, stack, start } = setup()
  const stop = start()
  for (const [height, scale, expected] of [
    [480, 1, "310px"],
    [360, 1.5, "12px"],
    [480, 1, "310px"],
    [800, 1, "12px"],
    [480, 1, "310px"],
  ] as const) {
    Object.assign(viewport, { height, scale })
    viewport.dispatchEvent(new Event("resize"))
    assert.equal(stack.style.scrollPaddingBottom, expected)
  }
  stop?.()
  assert.equal(stack.style.scrollPaddingBottom, "12px")
  viewport.height = 340
  for (const target of [page, viewport]) {
    target.dispatchEvent(new Event("scroll"))
    target.dispatchEvent(new Event("resize"))
  }
  assert.equal(stack.style.scrollPaddingBottom, "12px")
})
