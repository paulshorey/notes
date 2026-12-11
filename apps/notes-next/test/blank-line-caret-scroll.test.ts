import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { EditorState } from "@codemirror/state"
import { EditorView } from "@codemirror/view"
import { keepBlankLineCaretVisible } from "../src/views/notes/blankLineCaretScroll"

function setup(t: TestContext, doc = "first\n\nlast") {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const page = new EventTarget()
  const viewport = Object.assign(new EventTarget(), { height: 800, offsetTop: 0, scale: 1 })
  const caret = { top: 450, bottom: 478 }
  const editor = {}
  class TestLine {
    closest(selector: string) {
      if (selector === ".cm-line") return this
      if (selector === ".cm-editor") return editor
      return null
    }

    getBoundingClientRect() {
      return caret
    }
  }

  const line = new TestLine()
  const view = {
    dom: editor,
    contentDOM: { contains: (node: unknown) => node === line },
    state: EditorState.create({ doc, selection: { anchor: 6 } }),
    hasFocus: true,
    posAtDOM: () => 6,
  }
  t.mock.method(EditorView, "findFromDOM", (node: unknown) => (node === editor ? view : null))

  const scrolls: ScrollToOptions[] = []
  const stack = Object.assign(new EventTarget(), {
    clientTop: 0,
    clientHeight: 720,
    getBoundingClientRect: () => ({ top: 70 }),
    contains: (node: unknown) => node === line || node === editor,
    scrollBy: (options: ScrollToOptions) => scrolls.push(options),
  })

  const browserGlobals = {
    document: page,
    Element: TestLine,
    window: { visualViewport: viewport, setTimeout, clearTimeout },
  }
  const restoreGlobals = Object.entries(browserGlobals).map(([key, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { value, configurable: true })
    return () => {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })
  const cleanup = keepBlankLineCaretVisible(stack as unknown as HTMLDivElement)
  t.after(() => {
    cleanup?.()
    restoreGlobals.forEach((restore) => restore())
  })

  function pointer(type: string, { pointerType = "touch", clientY = 450 } = {}) {
    const event = Object.assign(new Event(type), {
      pointerType,
      isPrimary: true,
      clientX: 80,
      clientY,
    })
    Object.defineProperty(event, "target", { value: line })
    page.dispatchEvent(event)
  }

  function openKeyboard() {
    Object.assign(viewport, { height: 480, offsetTop: 20 })
    viewport.dispatchEvent(new Event("resize"))
  }

  return { stack, viewport, caret, view, scrolls, pointer, openKeyboard, cleanup }
}

test("a blank-line tap centers an obscured caret once after the keyboard and native scroll settle", (t) => {
  const { stack, caret, scrolls, pointer, openKeyboard } = setup(t)
  pointer("pointerdown")
  openKeyboard()
  t.mock.timers.tick(60)
  Object.assign(caret, { top: 525, bottom: 553 })
  stack.dispatchEvent(new Event("scroll"))
  t.mock.timers.tick(99)
  assert.deepEqual(scrolls, [])
  t.mock.timers.tick(1)
  assert.deepEqual(scrolls, [{ top: 254, behavior: "instant" }])

  stack.dispatchEvent(new Event("scroll"))
  t.mock.timers.tick(100)
  assert.equal(scrolls.length, 1)
})

test("a blank-line tap also centers a caret above the visible stack", (t) => {
  const { caret, scrolls, pointer, openKeyboard } = setup(t)
  pointer("pointerdown")
  Object.assign(caret, { top: 20, bottom: 48 })
  openKeyboard()
  t.mock.timers.tick(100)
  assert.deepEqual(scrolls, [{ top: -251, behavior: "instant" }])
})

for (const { name, doc, pointerType, obscured } of [
  { name: "visible blank line", obscured: false },
  { name: "text line", doc: "first\ntext", obscured: true },
  { name: "mouse click", pointerType: "mouse", obscured: true },
]) {
  test(`a ${name} gets no correction when the keyboard opens`, (t) => {
    const { caret, scrolls, pointer, openKeyboard } = setup(t, doc)
    pointer("pointerdown", { pointerType })
    if (obscured) Object.assign(caret, { top: 525, bottom: 553 })
    openKeyboard()
    t.mock.timers.tick(100)
    assert.deepEqual(scrolls, [])
  })
}

const cancellations: Record<string, (fixture: ReturnType<typeof setup>, t: TestContext) => void> = {
  drag: ({ pointer }) => pointer("pointermove", { clientY: 470 }),
  zoom: ({ viewport }) => {
    viewport.scale = 1.1
    viewport.dispatchEvent(new Event("resize"))
  },
  "document edit": ({ view }) => {
    view.state = view.state.update({
      changes: { from: 0, insert: "a" },
      selection: { anchor: 6 },
    }).state
  },
  expiry: (_, t) => t.mock.timers.tick(1800),
  unmount: ({ cleanup }) => cleanup?.(),
}

test("a selection that moved before the correction does not revive the old tap", (t) => {
  const { stack, caret, view, scrolls, pointer, openKeyboard } = setup(t)
  pointer("pointerdown")
  openKeyboard()
  Object.assign(caret, { top: 525, bottom: 553 })
  view.state = view.state.update({ selection: { anchor: 1 } }).state
  t.mock.timers.tick(100)
  assert.deepEqual(scrolls, [])

  view.state = view.state.update({ selection: { anchor: 6 } }).state
  stack.dispatchEvent(new Event("scroll"))
  t.mock.timers.tick(100)
  assert.deepEqual(scrolls, [])
})

for (const [reason, cancel] of Object.entries(cancellations)) {
  test(`a blank-line tap gets no correction after ${reason}`, (t) => {
    const fixture = setup(t)
    fixture.pointer("pointerdown")
    Object.assign(fixture.caret, { top: 525, bottom: 553 })
    cancel(fixture, t)
    fixture.openKeyboard()
    t.mock.timers.tick(100)
    assert.deepEqual(fixture.scrolls, [])
  })
}
