import { EditorView } from "@codemirror/view"

const MIN_KEYBOARD_HEIGHT = 100
const TAP_SLOP = 12
const KEYBOARD_OPEN_WINDOW = 1800
const SCROLL_SETTLE_DELAY = 100
const CARET_MARGIN = 8

export function keepBlankLineCaretVisible(stack: HTMLDivElement) {
  const viewport = window.visualViewport
  if (!viewport) return

  let tap: {
    view: EditorView
    document: EditorView["state"]["doc"]
    line: HTMLElement
    position: number
    x: number
    y: number
    viewportHeight: number
    scale: number
  } | null = null
  let settleTimer: number | undefined
  let expiryTimer: number | undefined

  const cancel = () => {
    window.clearTimeout(settleTimer)
    window.clearTimeout(expiryTimer)
    tap = null
  }

  const rememberTap = (event: PointerEvent) => {
    cancel()
    if (event.pointerType !== "touch" || !event.isPrimary || !(event.target instanceof Element))
      return
    const line = event.target.closest<HTMLElement>(".cm-line")
    if (!line || !stack.contains(line)) return
    const view = EditorView.findFromDOM(line.closest(".cm-editor") ?? line)
    if (!view?.contentDOM.contains(line)) return
    const doc = view.state.doc
    const position = view.posAtDOM(line)
    if (doc.lineAt(position).length !== 0) return
    tap = {
      view,
      document: doc,
      line,
      position,
      x: event.clientX,
      y: event.clientY,
      viewportHeight: viewport.height,
      scale: viewport.scale,
    }
    expiryTimer = window.setTimeout(cancel, KEYBOARD_OPEN_WINDOW)
  }

  const cancelIfDragging = (event: PointerEvent) => {
    if (tap && Math.hypot(event.clientX - tap.x, event.clientY - tap.y) > TAP_SLOP) cancel()
  }

  const reveal = () => {
    const target = tap
    cancel()
    if (!target || target.viewportHeight - viewport.height < MIN_KEYBOARD_HEIGHT) return
    if (target.scale !== viewport.scale) return
    const { view, position, line } = target
    if (!view.hasFocus || !stack.contains(view.dom) || view.state.doc !== target.document) return
    const selection = view.state.selection.main
    if (!selection.empty || selection.head !== position) return
    const caret =
      view.contentDOM.contains(line) && view.posAtDOM(line) === position
        ? line.getBoundingClientRect()
        : view.coordsAtPos(position)
    if (!caret || caret.bottom <= caret.top) return

    const stackTop = stack.getBoundingClientRect().top + stack.clientTop
    const top = Math.max(stackTop, viewport.offsetTop)
    const bottom = Math.min(stackTop + stack.clientHeight, viewport.offsetTop + viewport.height)
    if (bottom <= top) return

    // Native keyboard scrolling can move in the wrong direction when the
    // collapsed DOM range on a blank line has no rectangle. Use the line
    // geometry once the viewport and the browser's scrolling have settled.
    if (caret.bottom > bottom) {
      stack.scrollBy({ top: caret.bottom - bottom + CARET_MARGIN, behavior: "instant" })
    } else if (caret.top < top) {
      stack.scrollBy({ top: caret.top - top - CARET_MARGIN, behavior: "instant" })
    }
  }

  const settle = () => {
    if (!tap) return
    if (viewport.scale !== tap.scale) {
      cancel()
      return
    }
    if (tap.viewportHeight - viewport.height < MIN_KEYBOARD_HEIGHT) return
    window.clearTimeout(settleTimer)
    settleTimer = window.setTimeout(reveal, SCROLL_SETTLE_DELAY)
  }

  document.addEventListener("pointerdown", rememberTap, true)
  document.addEventListener("pointermove", cancelIfDragging, true)
  document.addEventListener("pointercancel", cancel, true)
  stack.addEventListener("wheel", cancel, { passive: true })
  stack.addEventListener("scroll", settle, { passive: true })
  viewport.addEventListener("resize", settle)
  viewport.addEventListener("scroll", settle)
  return () => {
    cancel()
    document.removeEventListener("pointerdown", rememberTap, true)
    document.removeEventListener("pointermove", cancelIfDragging, true)
    document.removeEventListener("pointercancel", cancel, true)
    stack.removeEventListener("wheel", cancel)
    stack.removeEventListener("scroll", settle)
    viewport.removeEventListener("resize", settle)
    viewport.removeEventListener("scroll", settle)
  }
}
