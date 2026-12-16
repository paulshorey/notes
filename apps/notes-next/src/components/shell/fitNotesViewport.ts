// Some keyboards resize only the visual viewport. Fit the shell on viewport
// events so the toolbar follows the keyboard animation.
export function fitNotesViewport(page: HTMLDivElement | null) {
  const viewport = window.visualViewport
  if (!page || !viewport) return

  const reset = () => {
    page.style.position = ""
    page.style.inset = ""
    page.style.maxHeight = ""
  }
  const fit = () => {
    const hiddenHeight = window.innerHeight - viewport.height
    if (Math.abs(viewport.scale - 1) > 0.001 || viewport.height <= 0 || hiddenHeight <= 1)
      return reset()
    // offsetTop is relative to the layout viewport, like a fixed element.
    const top = Math.max(0, Math.min(viewport.offsetTop, hiddenHeight))
    page.style.position = "fixed"
    page.style.inset = `${top}px 0 auto`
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
