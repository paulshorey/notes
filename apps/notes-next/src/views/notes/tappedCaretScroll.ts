import { EditorView } from "@codemirror/view"

const MIN_KEYBOARD_HEIGHT = 100
const TAP_SLOP = 12
const KEYBOARD_OPEN_WINDOW = 1800
const BLANK_LINE_SETTLE_DELAY = 100
const TEXT_LINE_SETTLE_DELAY = 200

type EditContextElement = HTMLElement & {
  editContext?: { updateSelectionBounds: (bounds: DOMRect) => void } | null
}

function measureCollapsedSelection(editor: HTMLElement, range: Range) {
  const view = EditorView.findFromDOM(editor)
  if (view?.contentDOM !== editor) return
  const position = view.posAtDOM(range.startContainer, range.startOffset)
  const caret = range.cloneRange()
  let emptyLine: Element | null = null

  // Native element boundaries have no rectangle. Map back to the text
  // boundary in CodeMirror so the caret stays on the selected wrapped row.
  for (const side of [1, -1] as const) {
    const { node, offset } = view.domAtPos(position, side)
    caret.setStart(node, offset)
    caret.collapse(true)
    const bounds = caret.getBoundingClientRect()
    if (bounds.height > 0) return bounds
    if (node instanceof Element && node.matches(".cm-line") && !node.textContent) {
      emptyLine = node
    }
  }

  // Empty lines have no text boundary. Report a caret at the line's start.
  if (emptyLine) {
    const bounds = emptyLine.getBoundingClientRect()
    const x = window.getComputedStyle(emptyLine).direction === "rtl" ? bounds.right : bounds.left
    return new DOMRect(x, bounds.top, 0, bounds.height)
  }
}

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

  // Android can scroll to the previous EditContext bounds as soon as CodeMirror
  // updates the selection offsets. Publish the native range in capture phase,
  // before CodeMirror's selectionchange handler and its next layout measurement.
  const syncSelectionBounds = () => {
    const editor = document.activeElement as EditContextElement | null
    if (!editor?.editContext || !stack.contains(editor)) return
    const selection = document.getSelection()
    if (!selection?.rangeCount) return
    const range = selection.getRangeAt(0)
    const container = range.commonAncestorContainer
    if (!editor.contains(container)) return
    const nativeBounds = range.getBoundingClientRect()
    const bounds =
      !nativeBounds.height && range.collapsed
        ? measureCollapsedSelection(editor, range)
        : nativeBounds
    if (bounds && bounds.height > 0) editor.editContext.updateSelectionBounds(bounds)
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
    const safeBottom = Math.min(bottom, keyboardTop - clearance)
    if (caret.top >= top && caret.bottom <= safeBottom) return
    cancel()
    const caretCenter = (caret.top + caret.bottom) / 2
    const visibleCenter = (top + bottom) / 2
    // Ease a partially visible caret or text less than one row below the visible area.
    // Fully hidden blank lines and distant carets recover immediately.
    const atEdge = caret.bottom > top && caret.top < bottom + clearance
    const ease = atEdge && !window.matchMedia("(prefers-reduced-motion: reduce)").matches
    stack.scrollBy({
      top: caretCenter - visibleCenter,
      behavior: ease ? "smooth" : "instant",
    })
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

  document.addEventListener("selectionchange", syncSelectionBounds, { capture: true })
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
    document.removeEventListener("selectionchange", syncSelectionBounds, { capture: true })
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
