// Some keyboards resize only the visual viewport. Cap the shell's 100dvh
// directly on viewport events so the toolbar follows the keyboard animation.
export function fitNotesViewport(page: HTMLDivElement | null) {
  const viewport = window.visualViewport
  if (!page || !viewport) return

  const reset = () => {
    page.style.maxHeight = ""
    page.style.marginTop = ""
  }
  const fit = () => {
    if (viewport.scale !== 1 || viewport.height <= 0) return reset()
    // Follow a browser pan without adding page scroll during overscroll or
    // when the layout viewport has already resized to fit the keyboard.
    const top = Math.min(viewport.offsetTop, window.innerHeight - viewport.height)
    page.style.marginTop = top > 0 ? `${top}px` : ""
    page.style.maxHeight = `${viewport.height}px`
  }

  fit()
  viewport.addEventListener("resize", fit)
  viewport.addEventListener("scroll", fit)
  window.addEventListener("resize", fit)
  return () => {
    viewport.removeEventListener("resize", fit)
    viewport.removeEventListener("scroll", fit)
    window.removeEventListener("resize", fit)
    reset()
  }
}
