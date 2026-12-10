import type { OpenItemKey } from "@/stores/openItems"

export interface ScrollableCardElement {
  querySelector: (selector: string) => unknown
  scrollIntoView: (options: ScrollIntoViewOptions) => void
}

/**
 * Determine whether a newly mounted `NotesView` should scroll to the active
 * entry (for example a bookmarked `?item=` or cross-view selection below the
 * first card).
 */
export function resolveInitialScrollTarget(
  openItems: readonly { key: OpenItemKey }[],
  activeKey: OpenItemKey | null,
): OpenItemKey | null {
  if (openItems.length === 0 || activeKey === null) return null
  if (openItems[0]?.key === activeKey) return null
  return openItems.some((entry) => entry.key === activeKey) ? activeKey : null
}

/**
 * Scroll a stacked note card into view unless CodeMirror already rendered a
 * literal search-reveal highlight inside it (semantic search results without
 * a literal match have no `.cm-initialRevealMatch`, so they fall back to
 * scrolling the card itself).
 */
export function scrollCardIntoView(
  card: ScrollableCardElement,
  {
    behavior,
    respectRevealMatch,
  }: {
    behavior: ScrollBehavior
    respectRevealMatch: boolean
  },
): boolean {
  if (respectRevealMatch && card.querySelector(".cm-initialRevealMatch") !== null) {
    return false
  }
  card.scrollIntoView({ behavior, block: "start" })
  return true
}
