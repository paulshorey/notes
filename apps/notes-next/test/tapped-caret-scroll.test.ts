import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { EditorSelection, EditorState } from "@codemirror/state"
import { EditorView } from "@codemirror/view"
import { keepTappedCaretVisible } from "../src/views/notes/tappedCaretScroll"

function setup(t: TestContext, doc = "first\n\nlast") {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] })
  const page = new EventTarget()
  const viewport = Object.assign(new EventTarget(), { height: 800, offsetTop: 0, scale: 1 })
  const caret = { top: 420, bottom: 448 }
  const lineBounds = { top: 450, bottom: 478 }
  const coordinates: [number, -1 | 1][] = []
  const editor = {}
  class TestLine {
    closest(selector: string) {
      if (selector === ".cm-line") return this
      if (selector === ".cm-editor") return editor
      return null
    }

    getBoundingClientRect() {
      return lineBounds
    }
  }

  const line = new TestLine()
  const view = {
    dom: editor,
    contentDOM: { contains: (node: unknown) => node === line },
    state: EditorState.create({ doc, selection: { anchor: 6 } }),
    hasFocus: true,
    posAtDOM: () => 6,
    defaultLineHeight: 28,
    coordsAtPos: (position: number, side: -1 | 1) => {
      coordinates.push([position, side])
      return caret
    },
  }
  t.mock.method(EditorView, "findFromDOM", (node: unknown) => (node === editor ? view : null))

  const scrolls: ScrollToOptions[] = []
  let frameId = 0
  const frames = new Map<number, FrameRequestCallback>()
  const advanceFrame = (elapsed: number) => {
    t.mock.timers.tick(elapsed)
    for (const [id, callback] of [...frames]) {
      frames.delete(id)
      callback(Date.now())
    }
  }
  const stack = Object.assign(new EventTarget(), {
    style: { scrollPaddingBottom: "" },
    scrollTop: 0,
    scrollTo(options: ScrollToOptions) {
      this.scrollTop = options.top ?? this.scrollTop
      scrolls.push(options)
    },
    clientTop: 0,
    clientHeight: 720,
    getBoundingClientRect: () => ({ top: 70 }),
    contains: (node: unknown) => node === line || node === editor,
    scrollBy: (options: ScrollToOptions) => scrolls.push(options),
  })

  const browserGlobals = {
    document: page,
    Element: TestLine,
    window: Object.assign(new EventTarget(), {
      visualViewport: viewport,
      performance: { now: () => Date.now() },
      requestAnimationFrame: (callback: FrameRequestCallback) => {
        frames.set(++frameId, callback)
        return frameId
      },
      cancelAnimationFrame: (id: number) => frames.delete(id),
      setTimeout,
      clearTimeout,
      matchMedia: () => ({ matches: false }),
    }),
  }
  const restoreGlobals = Object.entries(browserGlobals).map(([key, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { value, configurable: true })
    return () => {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })
  const cleanup = keepTappedCaretVisible(stack as unknown as HTMLDivElement)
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

  return {
    stack,
    viewport,
    caret,
    lineBounds,
    coordinates,
    view,
    scrolls,
    pointer,
    openKeyboard,
    cleanup,
    advanceFrame,
    pageWindow: browserGlobals.window,
  }
}

test("keyboard resize gives native reveal the covered part of the scrollport before any correction", (t) => {
  const { stack, viewport, scrolls, pointer, openKeyboard } = setup(t, "first\ntext")
  pointer("pointerdown")
  openKeyboard()
  assert.equal(stack.style.scrollPaddingBottom, "290px")
  assert.deepEqual(scrolls, [])

  // The browser placed the caret within the visible area on its first scroll.
  t.mock.timers.tick(200)
  assert.deepEqual(scrolls, [])
  viewport.height = 800
  viewport.dispatchEvent(new Event("resize"))
  assert.equal(stack.style.scrollPaddingBottom, "")
})

test("a stack resized above the keyboard needs no native scroll padding", (t) => {
  const { stack, pointer, openKeyboard } = setup(t)
  stack.clientHeight = 420
  pointer("pointerdown")
  openKeyboard()
  assert.equal(stack.style.scrollPaddingBottom, "")
})

test("keyboard scroll padding follows viewport panning and a subsequent layout resize", (t) => {
  const { stack, viewport, pageWindow, pointer, openKeyboard } = setup(t)
  pointer("pointerdown")
  openKeyboard()
  assert.equal(stack.style.scrollPaddingBottom, "290px")

  viewport.offsetTop = 100
  viewport.dispatchEvent(new Event("scroll"))
  assert.equal(stack.style.scrollPaddingBottom, "210px")

  stack.getBoundingClientRect = () => ({ top: 10 })
  pageWindow.dispatchEvent(new Event("scroll"))
  assert.equal(stack.style.scrollPaddingBottom, "150px")

  stack.clientHeight = 420
  pageWindow.dispatchEvent(new Event("resize"))
  assert.equal(stack.style.scrollPaddingBottom, "")
})

test("cancellation restores inline scroll padding that the keyboard overrode", (t) => {
  const { stack, pointer, openKeyboard } = setup(t)
  stack.style.scrollPaddingBottom = "12px"
  pointer("pointerdown")
  pointer("pointercancel")
  assert.equal(stack.style.scrollPaddingBottom, "12px")

  pointer("pointerdown")
  openKeyboard()
  assert.equal(stack.style.scrollPaddingBottom, "290px")
  pointer("pointercancel")
  assert.equal(stack.style.scrollPaddingBottom, "12px")
})

test("closing the keyboard cancels a scheduled correction before another resize", (t) => {
  const { stack, viewport, caret, scrolls, pointer, openKeyboard } = setup(t, "first\ntext")
  pointer("pointerdown")
  Object.assign(caret, { top: 475, bottom: 495 })
  openKeyboard()
  t.mock.timers.tick(100)

  viewport.height = 800
  viewport.dispatchEvent(new Event("resize"))
  assert.equal(stack.style.scrollPaddingBottom, "")

  // The viewport can shrink again before the browser delivers the next resize.
  viewport.height = 480
  t.mock.timers.tick(100)
  assert.deepEqual(scrolls, [])
  viewport.dispatchEvent(new Event("resize"))
  t.mock.timers.tick(200)
  assert.deepEqual(scrolls, [{ top: 200, behavior: "smooth" }])
})

test("a fallback correction respects reduced motion and releases keyboard scroll padding", (t) => {
  const { stack, pageWindow, caret, scrolls, pointer, openKeyboard } = setup(t, "first\ntext")
  pageWindow.matchMedia = () => ({ matches: true })
  pointer("pointerdown")
  Object.assign(caret, { top: 475, bottom: 495 })
  openKeyboard()
  t.mock.timers.tick(200)
  assert.deepEqual(scrolls, [{ top: 200, behavior: "instant" }])
  assert.equal(stack.style.scrollPaddingBottom, "")
})

test("a blank-line tap centers an obscured caret once after the keyboard and native scroll settle", (t) => {
  const { advanceFrame, stack, lineBounds, scrolls, pointer, openKeyboard } = setup(t)
  pointer("pointerdown")
  openKeyboard()
  t.mock.timers.tick(60)
  Object.assign(lineBounds, { top: 525, bottom: 553 })
  stack.dispatchEvent(new Event("scroll"))
  t.mock.timers.tick(99)
  assert.deepEqual(scrolls, [])
  t.mock.timers.tick(1)
  advanceFrame(60)
  assert.ok(stack.scrollTop > 0 && stack.scrollTop < 254)
  stack.dispatchEvent(new Event("scroll"))
  advanceFrame(120)
  assert.deepEqual(scrolls.at(-1), { top: 254, behavior: "instant" })

  stack.dispatchEvent(new Event("scroll"))
  t.mock.timers.tick(100)
  assert.equal(scrolls.length, 2)
})

test("a new touch stops a correction already in motion", (t) => {
  const { advanceFrame, lineBounds, stack, scrolls, pointer, openKeyboard } = setup(t)
  pointer("pointerdown")
  Object.assign(lineBounds, { top: 525, bottom: 553 })
  openKeyboard()
  t.mock.timers.tick(100)
  advanceFrame(45)
  assert.ok(stack.scrollTop > 0 && stack.scrollTop < 254)
  pointer("pointerdown")
  advanceFrame(180)
  assert.equal(scrolls.length, 1)
})

test("closing the keyboard stops an in-motion correction and clears the tap", (t) => {
  const { advanceFrame, lineBounds, stack, viewport, scrolls, pointer, openKeyboard } = setup(t)
  pointer("pointerdown")
  Object.assign(lineBounds, { top: 525, bottom: 553 })
  openKeyboard()
  t.mock.timers.tick(100)
  advanceFrame(45)
  assert.ok(stack.scrollTop > 0 && stack.scrollTop < 254)

  viewport.height = 800
  viewport.dispatchEvent(new Event("resize"))
  assert.equal(stack.style.scrollPaddingBottom, "")
  openKeyboard()
  t.mock.timers.tick(100)
  advanceFrame(180)
  assert.equal(scrolls.length, 1)
})

test("a late keyboard opening can finish centering after the tap window", (t) => {
  const { advanceFrame, lineBounds, stack, pointer, openKeyboard } = setup(t)
  pointer("pointerdown")
  t.mock.timers.tick(1690)
  Object.assign(lineBounds, { top: 525, bottom: 553 })
  openKeyboard()
  t.mock.timers.tick(100)
  t.mock.timers.tick(10)
  advanceFrame(23)
  advanceFrame(132)
  assert.ok(stack.scrollTop < 254)
  advanceFrame(33)
  assert.equal(stack.scrollTop, 254)
  assert.equal(stack.style.scrollPaddingBottom, "")
})

test("independent scrolling can restart a late correction from the new scroll position", (t) => {
  const { advanceFrame, lineBounds, stack, pointer, openKeyboard } = setup(t)
  pointer("pointerdown")
  t.mock.timers.tick(1690)
  Object.assign(lineBounds, { top: 525, bottom: 553 })
  openKeyboard()
  t.mock.timers.tick(100)
  advanceFrame(33)

  stack.scrollTop = 10
  Object.assign(lineBounds, { top: 515, bottom: 543 })
  stack.dispatchEvent(new Event("scroll"))
  advanceFrame(33)
  assert.equal(stack.scrollTop, 10)
  t.mock.timers.tick(100)

  advanceFrame(33)
  assert.ok(stack.scrollTop > 10 && stack.scrollTop < 254)
  advanceFrame(147)
  assert.equal(stack.scrollTop, 254)
  assert.equal(stack.style.scrollPaddingBottom, "")
})

test("an independent scroll during late centering keeps the browser’s visible placement", (t) => {
  const { advanceFrame, lineBounds, stack, scrolls, pointer, openKeyboard } = setup(t)
  pointer("pointerdown")
  t.mock.timers.tick(1690)
  Object.assign(lineBounds, { top: 525, bottom: 553 })
  openKeyboard()
  t.mock.timers.tick(100)
  advanceFrame(45)
  stack.scrollTop = 240
  Object.assign(lineBounds, { top: 285, bottom: 313 })
  stack.dispatchEvent(new Event("scroll"))
  advanceFrame(30)
  t.mock.timers.tick(100)
  assert.equal(stack.scrollTop, 240)
  assert.equal(stack.style.scrollPaddingBottom, "")

  Object.assign(lineBounds, { top: 525, bottom: 553 })
  stack.dispatchEvent(new Event("scroll"))
  t.mock.timers.tick(100)
  advanceFrame(180)
  assert.equal(scrolls.length, 1)
})

test("a blank-line tap also centers a caret above the visible stack", (t) => {
  const { advanceFrame, lineBounds, scrolls, pointer, openKeyboard } = setup(t)
  pointer("pointerdown")
  Object.assign(lineBounds, { top: 20, bottom: 48 })
  openKeyboard()
  t.mock.timers.tick(100)
  advanceFrame(180)
  assert.deepEqual(scrolls, [{ top: -251, behavior: "instant" }])
})

for (const { name, pointerType, obscured } of [
  { name: "visible blank line", obscured: false },
  { name: "mouse click", pointerType: "mouse", obscured: true },
]) {
  test(`a ${name} gets no correction when the keyboard opens`, (t) => {
    const { lineBounds, scrolls, pointer, openKeyboard } = setup(t)
    pointer("pointerdown", { pointerType })
    if (obscured) Object.assign(lineBounds, { top: 525, bottom: 553 })
    openKeyboard()
    t.mock.timers.tick(100)
    assert.deepEqual(scrolls, [])
  })
}

test("an obscured text caret uses its wrapped row and selection position", (t) => {
  const { caret, coordinates, lineBounds, view, scrolls, pointer, openKeyboard } = setup(
    t,
    "first\nsome wrapped text",
  )
  pointer("pointerdown")
  view.state = view.state.update({
    selection: EditorSelection.create([EditorSelection.cursor(18, -1)]),
  }).state
  Object.assign(lineBounds, { top: 350, bottom: 558 })
  Object.assign(caret, { top: 520, bottom: 548 })
  openKeyboard()
  t.mock.timers.tick(200)
  assert.deepEqual(coordinates, [[18, -1]])
  assert.deepEqual(scrolls, [{ top: 249, behavior: "smooth" }])
})

test("a visible caret stays in place when a wrapped line extends past the keyboard", (t) => {
  const { lineBounds, scrolls, pointer, openKeyboard } = setup(t, "first\nsome wrapped text")
  pointer("pointerdown")
  Object.assign(lineBounds, { top: 350, bottom: 558 })
  openKeyboard()
  t.mock.timers.tick(200)
  assert.deepEqual(scrolls, [])
})

test("a text caret within one line of the keyboard is centered", (t) => {
  const { caret, scrolls, pointer, openKeyboard } = setup(t, "first\ntext")
  pointer("pointerdown")
  Object.assign(caret, { top: 475, bottom: 495 })
  openKeyboard()
  t.mock.timers.tick(200)
  assert.deepEqual(scrolls, [{ top: 200, behavior: "smooth" }])
})

test("text recovery gives a delayed viewport pan time to reveal the caret", (t) => {
  const { caret, viewport, scrolls, pointer, openKeyboard } = setup(t, "first\ntext")
  pointer("pointerdown")
  Object.assign(caret, { top: 475, bottom: 495 })
  openKeyboard()
  t.mock.timers.tick(140)
  assert.deepEqual(scrolls, [])

  viewport.offsetTop = 100
  viewport.dispatchEvent(new Event("scroll"))
  t.mock.timers.tick(200)
  assert.deepEqual(scrolls, [])
})

test("text does not move when the stack ends before the keyboard clearance", (t) => {
  const { stack, caret, scrolls, pointer, openKeyboard } = setup(t, "first\ntext")
  stack.clientHeight = 365
  pointer("pointerdown")
  Object.assign(caret, { top: 410, bottom: 430 })
  openKeyboard()
  t.mock.timers.tick(200)
  assert.deepEqual(scrolls, [])
})

test("text within the keyboard clearance is centered when the stack ends just above it", (t) => {
  const { stack, caret, scrolls, pointer, openKeyboard } = setup(t, "first\ntext")
  stack.clientHeight = 420
  pointer("pointerdown")
  Object.assign(caret, { top: 465, bottom: 485 })
  openKeyboard()
  t.mock.timers.tick(200)
  assert.deepEqual(scrolls, [{ top: 195, behavior: "smooth" }])
})

test("text clear of the keyboard stays in place when the stack ends just above it", (t) => {
  const { stack, caret, scrolls, pointer, openKeyboard } = setup(t, "first\ntext")
  stack.clientHeight = 420
  pointer("pointerdown")
  Object.assign(caret, { top: 440, bottom: 468 })
  openKeyboard()
  t.mock.timers.tick(200)
  assert.deepEqual(scrolls, [])
})

test("a late page scroll can obscure a text caret that was visible after keyboard resize", (t) => {
  const { advanceFrame, caret, pageWindow, scrolls, pointer, openKeyboard } = setup(
    t,
    "first\ntext",
  )
  pointer("pointerdown")
  openKeyboard()
  t.mock.timers.tick(200)
  assert.deepEqual(scrolls, [])

  Object.assign(caret, { top: 540, bottom: 568 })
  pageWindow.dispatchEvent(new Event("scroll"))
  t.mock.timers.tick(200)
  advanceFrame(180)
  assert.deepEqual(scrolls, [{ top: 269, behavior: "instant" }])
})

test("an obscured text caret can recover after its coordinates become available", (t) => {
  const { advanceFrame, caret, stack, scrolls, pointer, openKeyboard } = setup(t, "first\ntext")
  pointer("pointerdown")
  Object.assign(caret, { top: 540, bottom: 540 })
  openKeyboard()
  t.mock.timers.tick(200)
  assert.deepEqual(scrolls, [])

  caret.bottom = 568
  stack.dispatchEvent(new Event("scroll"))
  t.mock.timers.tick(200)
  advanceFrame(180)
  assert.deepEqual(scrolls, [{ top: 269, behavior: "instant" }])
})

const cancellations: Record<string, (fixture: ReturnType<typeof setup>, t: TestContext) => void> = {
  drag: ({ pointer }) => pointer("pointermove", { clientY: 470 }),
  "pointer cancellation": ({ pointer }) => pointer("pointercancel"),
  wheel: ({ stack }) => stack.dispatchEvent(new Event("wheel")),
  zoom: ({ viewport }) => {
    viewport.scale = 1.1
    viewport.dispatchEvent(new Event("resize"))
  },
  "document edit": ({ view }) => {
    view.state = view.state.update({
      changes: { from: view.state.doc.length, insert: "a" },
    }).state
  },
  expiry: (_, t) => t.mock.timers.tick(1800),
  unmount: ({ cleanup }) => cleanup?.(),
}

test("a selection that moved before the correction does not revive the old tap", (t) => {
  const { stack, lineBounds, view, scrolls, pointer, openKeyboard } = setup(t)
  pointer("pointerdown")
  openKeyboard()
  Object.assign(lineBounds, { top: 525, bottom: 553 })
  view.state = view.state.update({ selection: { anchor: 1 } }).state
  t.mock.timers.tick(100)
  assert.deepEqual(scrolls, [])

  view.state = view.state.update({ selection: { anchor: 6 } }).state
  stack.dispatchEvent(new Event("scroll"))
  t.mock.timers.tick(100)
  assert.deepEqual(scrolls, [])
})

for (const [reason, cancel] of Object.entries(cancellations)) {
  test(`a late scroll gets no correction after ${reason}`, (t) => {
    const fixture = setup(t, "first\ntext")
    fixture.pointer("pointerdown")
    fixture.openKeyboard()
    t.mock.timers.tick(200)
    assert.deepEqual(fixture.scrolls, [])

    cancel(fixture, t)
    Object.assign(fixture.caret, { top: 525, bottom: 553 })
    fixture.pageWindow.dispatchEvent(new Event("scroll"))
    t.mock.timers.tick(200)
    assert.deepEqual(fixture.scrolls, [])
    assert.equal(fixture.stack.style.scrollPaddingBottom, "")
  })
}
