// Give native focus scrolling the visible part of the note stack. Some keyboards
// resize the layout itself, others only shrink or pan the visual viewport.
export function trackKeyboardPadding(stack: HTMLDivElement) {
  const page = stack.ownerDocument.defaultView
  const viewport = page?.visualViewport
  if (!page || !viewport) return

  const initial = stack.style.scrollPaddingBottom
  const update = () => {
    const bottom = viewport.offsetTop + viewport.height
    const covered = stack.getBoundingClientRect().bottom - bottom
    // Ignore pinch zoom and fractional differences between CSS and device pixels.
    stack.style.scrollPaddingBottom =
      viewport.scale === 1 && viewport.height > 0 && covered > 1 ? `${covered}px` : initial
  }

  update()
  for (const target of [viewport, page]) {
    target.addEventListener("resize", update)
    target.addEventListener("scroll", update)
  }

  return () => {
    for (const target of [viewport, page]) {
      target.removeEventListener("resize", update)
      target.removeEventListener("scroll", update)
    }
    stack.style.scrollPaddingBottom = initial
  }
}
