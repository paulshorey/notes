import { EditorView } from "@codemirror/view"

const MIN_KEYBOARD_HEIGHT = 100
const TAP_SLOP = 12
const KEYBOARD_OPEN_WINDOW = 1800
const BLANK_LINE_SETTLE_DELAY = 100
const TEXT_LINE_SETTLE_DELAY = 200

export function keepTappedCaretVisible(stack: HTMLDivElement) {
  const viewport = window.visualViewport
  if (!viewport) return

  let tap: {
    view: EditorView
    document: EditorView["state"]["doc"]
    line: HTMLElement
    lineStart: number
    x: number
    y: number
    viewportHeight: number
    scale: number
    settleDelay: number
  } | null = null
  let settleTimer: number | undefined
  let expiryTimer: number | undefined
  let originalScrollPaddingBottom: string | undefined

  const clearKeyboardPadding = () => {
    if (originalScrollPaddingBottom === undefined) return
    stack.style.scrollPaddingBottom = originalScrollPaddingBottom
    originalScrollPaddingBottom = undefined
  }

  const cancel = () => {
    window.clearTimeout(settleTimer)
    window.clearTimeout(expiryTimer)
    clearKeyboardPadding()
    tap = null
  }

  const rememberTap = (event: PointerEvent) => {
    cancel()
    if (event.pointerType !== "touch" || !event.isPrimary || !(event.target instanceof Element))
      return
    // Tapping the stretched area below the text places the caret on the last line.
    const target = event.target
    const contentTap = target.closest<HTMLElement>(".cm-content") === target
    const lines = contentTap ? target.querySelectorAll<HTMLElement>(":scope > .cm-line") : null
    const line = lines ? lines[lines.length - 1] : target.closest<HTMLElement>(".cm-line")
    if (!line || !stack.contains(line)) return
    if (contentTap && event.clientY < line.getBoundingClientRect().bottom) return
    const view = EditorView.findFromDOM(line.closest(".cm-editor") ?? line)
    if (!view?.contentDOM.contains(line)) return
    const doc = view.state.doc
    const tappedLine = doc.lineAt(view.posAtDOM(line))
    if (contentTap && tappedLine.number !== doc.lines) return
    tap = {
      view,
      document: doc,
      line,
      lineStart: tappedLine.from,
      x: event.clientX,
      y: event.clientY,
      viewportHeight: viewport.height,
      scale: viewport.scale,
      settleDelay: tappedLine.length === 0 ? BLANK_LINE_SETTLE_DELAY : TEXT_LINE_SETTLE_DELAY,
    }
    expiryTimer = window.setTimeout(cancel, KEYBOARD_OPEN_WINDOW)
  }

  const cancelIfDragging = (event: PointerEvent) => {
    if (tap && Math.hypot(event.clientX - tap.x, event.clientY - tap.y) > TAP_SLOP) cancel()
  }

  const reveal = () => {
    const target = tap
    if (!target || target.viewportHeight - viewport.height < MIN_KEYBOARD_HEIGHT) return
    const { view, lineStart, line } = target
    if (!view.hasFocus || !stack.contains(view.dom) || view.state.doc !== target.document) {
      cancel()
      return
    }
    const selection = view.state.selection.main
    const selectedLine = view.state.doc.lineAt(selection.head)
    if (!selection.empty || selectedLine.from !== lineStart) {
      cancel()
      return
    }
    // Blank lines can lack a caret rectangle. Wrapped text needs the
    // caret position within the line to identify the selected visual row.
    const caret =
      selectedLine.length === 0 &&
      view.contentDOM.contains(line) &&
      view.posAtDOM(line) === lineStart
        ? line.getBoundingClientRect()
        : view.coordsAtPos(selection.head, selection.assoc || 1)
    if (!caret || caret.bottom <= caret.top) return

    const stackTop = stack.getBoundingClientRect().top + stack.clientTop
    const top = Math.max(stackTop, viewport.offsetTop)
    const keyboardTop = viewport.offsetTop + viewport.height
    const bottom = Math.min(stackTop + stack.clientHeight, keyboardTop)
    if (bottom <= top) return

    // Native scrolling can leave a text caret at the keyboard edge, with
    // no room for the next row. Allow a line of space below the caret.
    const clearance = selectedLine.length === 0 ? 0 : view.defaultLineHeight
    const scroller = view.scrollDOM
    const inner =
      scroller.scrollHeight - scroller.clientHeight > 1 ? scroller.getBoundingClientRect() : null
    const visibleTop = inner ? Math.max(top, inner.top) : top
    const visibleBottom = inner ? Math.min(bottom, inner.bottom) : bottom
    const safeBottom = Math.min(visibleBottom, keyboardTop - clearance)
    if (caret.top >= visibleTop && caret.bottom <= safeBottom) return
    cancel()
    const caretCenter = (caret.top + caret.bottom) / 2
    // Ease a partially visible caret or text less than one row below the visible area.
    // Fully hidden blank lines and distant carets recover immediately.
    const atEdge = caret.bottom > visibleTop && caret.top < visibleBottom + clearance
    const ease = atEdge && !window.matchMedia("(prefers-reduced-motion: reduce)").matches
    const behavior = ease ? "smooth" : "instant"
    if (inner) {
      const card = view.dom.closest("[data-entry-key]")?.getBoundingClientRect()
      let shift = 0
      if (card) {
        const alignTop = card.top - top
        const alignBottom = card.bottom - bottom
        if (alignTop > 0 && alignBottom > 0) shift = Math.min(alignTop, alignBottom)
        if (alignTop < 0 && alignBottom < 0) shift = Math.max(alignTop, alignBottom)
        const remaining = Math.max(0, stack.scrollHeight - stack.clientHeight - stack.scrollTop)
        shift = Math.max(-stack.scrollTop, Math.min(shift, remaining))
      }
      if (shift) stack.scrollBy({ top: shift, behavior })
      // Account for the stack scroll before deciding whether the inner viewport
      // can reveal the caret above the keyboard.
      const shiftedTop = Math.max(top, inner.top - shift)
      const shiftedBottom = Math.min(bottom, inner.bottom - shift)
      const shiftedSafeBottom = Math.min(shiftedBottom, keyboardTop - clearance)
      if (
        shiftedBottom > shiftedTop &&
        (caret.top - shift < shiftedTop || caret.bottom - shift > shiftedSafeBottom)
      ) {
        const minimumBottom = shiftedTop + (caret.bottom - caret.top)
        const center = (shiftedTop + Math.max(shiftedSafeBottom, minimumBottom)) / 2
        scroller.scrollBy({ top: caretCenter - shift - center, behavior })
      }
    } else {
      stack.scrollBy({ top: caretCenter - (top + bottom) / 2, behavior })
    }
  }

  const settle = (event: Event) => {
    if (!tap) return
    if (viewport.scale !== tap.scale) {
      cancel()
      return
    }
    window.clearTimeout(settleTimer)
    if (tap.viewportHeight - viewport.height < MIN_KEYBOARD_HEIGHT) {
      clearKeyboardPadding()
      return
    }
    if (event.currentTarget !== stack) {
      // Focus scrolling uses the current keyboard overlap. Scrolling within
      // the stack changes the caret position without moving the scrollport.
      const stackBottom = stack.getBoundingClientRect().top + stack.clientTop + stack.clientHeight
      const covered = stackBottom - (viewport.offsetTop + viewport.height)
      if (covered > 0) {
        originalScrollPaddingBottom ??= stack.style.scrollPaddingBottom
        stack.style.scrollPaddingBottom = `${covered}px`
      } else {
        clearKeyboardPadding()
      }
    }
    // Visual viewport panning to text can start after the keyboard resize.
    settleTimer = window.setTimeout(reveal, tap.settleDelay)
  }

  document.addEventListener("pointerdown", rememberTap, true)
  document.addEventListener("pointermove", cancelIfDragging, true)
  document.addEventListener("pointercancel", cancel, true)
  stack.addEventListener("wheel", cancel, { passive: true })
  stack.addEventListener("scroll", settle, { passive: true })
  window.addEventListener("resize", settle)
  window.addEventListener("scroll", settle, { passive: true })
  viewport.addEventListener("resize", settle)
  viewport.addEventListener("scroll", settle)
  return () => {
    cancel()
    document.removeEventListener("pointerdown", rememberTap, true)
    document.removeEventListener("pointermove", cancelIfDragging, true)
    document.removeEventListener("pointercancel", cancel, true)
    stack.removeEventListener("wheel", cancel)
    stack.removeEventListener("scroll", settle)
    window.removeEventListener("resize", settle)
    window.removeEventListener("scroll", settle)
    viewport.removeEventListener("resize", settle)
    viewport.removeEventListener("scroll", settle)
  }
}
