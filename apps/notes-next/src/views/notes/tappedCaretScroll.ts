import { EditorView } from "@codemirror/view"

const MIN_KEYBOARD_HEIGHT = 100
const RECOVERY_DURATION_MS = 180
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
  let recoveryFrame: number | undefined
  let recovering = false
  let originalScrollPaddingBottom: string | undefined

  const stopRecovery = () => {
    if (recoveryFrame !== undefined) window.cancelAnimationFrame(recoveryFrame)
    recoveryFrame = undefined
  }

  const clearKeyboardPadding = () => {
    if (originalScrollPaddingBottom === undefined) return
    stack.style.scrollPaddingBottom = originalScrollPaddingBottom
    originalScrollPaddingBottom = undefined
  }

  const cancel = () => {
    window.clearTimeout(settleTimer)
    window.clearTimeout(expiryTimer)
    expiryTimer = undefined
    stopRecovery()
    recovering = false
    clearKeyboardPadding()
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
    const tappedLine = doc.lineAt(view.posAtDOM(line))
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
    expiryTimer = window.setTimeout(() => {
      expiryTimer = undefined
      // A correction already in progress owns the tap until placement settles.
      if (!recovering) cancel()
    }, KEYBOARD_OPEN_WINDOW)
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
    const safeBottom = Math.min(bottom, keyboardTop - clearance)
    if (caret.top >= top && caret.bottom <= safeBottom) return
    const distance = (caret.top + caret.bottom - top - bottom) / 2
    const atEdge = caret.bottom > top && caret.top < bottom + clearance
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches
    if (atEdge || reducedMotion) {
      cancel()
      stack.scrollBy({ top: distance, behavior: reducedMotion ? "instant" : "smooth" })
      return
    }

    // Long native smooth scrolls can leave an obscured caret hidden for most of a second.
    // Ease out over a short, fixed interval even when the distance is large.
    recovering = true
    const start = stack.scrollTop
    const startedAt = window.performance.now()
    let expectedTop = start
    const advance = () => {
      if (
        !view.hasFocus ||
        view.state.doc !== target.document ||
        !view.state.selection.main.eq(selection)
      ) {
        cancel()
        return
      }
      if (Math.abs(stack.scrollTop - expectedTop) > 1) {
        // The browser moved the stack independently. Check its final placement.
        stopRecovery()
        scheduleReveal(target.settleDelay)
        return
      }
      const progress = Math.min(1, (window.performance.now() - startedAt) / RECOVERY_DURATION_MS)
      stack.scrollTo({ top: start + distance * (1 - (1 - progress) ** 3), behavior: "instant" })
      expectedTop = stack.scrollTop
      if (progress < 1) recoveryFrame = window.requestAnimationFrame(advance)
      else cancel()
    }
    recoveryFrame = window.requestAnimationFrame(advance)
  }

  const scheduleReveal = (delay: number) => {
    settleTimer = window.setTimeout(() => {
      reveal()
      if (recovering && recoveryFrame === undefined) {
        recovering = false
        if (expiryTimer === undefined) cancel()
      }
    }, delay)
  }

  const settle = (event: Event) => {
    if (!tap || (recoveryFrame !== undefined && event.currentTarget === stack)) return
    stopRecovery()
    if (viewport.scale !== tap.scale) {
      cancel()
      return
    }
    window.clearTimeout(settleTimer)
    if (tap.viewportHeight - viewport.height < MIN_KEYBOARD_HEIGHT) {
      if (recovering) cancel()
      else clearKeyboardPadding()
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
    scheduleReveal(tap.settleDelay)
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
