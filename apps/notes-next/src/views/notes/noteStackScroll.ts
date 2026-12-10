import type { OpenItemKey } from "@/stores/openItems"

export interface ScrollableCardElement {
  querySelector: (selector: string) => unknown
  scrollIntoView: (options: ScrollIntoViewOptions) => void
}

export interface ScrollableStackContainer {
  scrollTop: number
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
 * Position the stack container after mounting or switching workspaces:
 * scrolls directly to an active card below index 0, or resets `scrollTop` to 0
 * when the first card is active so the previous workspace's scroll offset does
 * not carry into the new stack.
 */
export function positionStackForWorkspaceRestore({
  stack,
  targetCard,
  respectRevealMatch,
}: {
  stack: ScrollableStackContainer | null
  targetCard: ScrollableCardElement | null
  respectRevealMatch: boolean
}): "card" | "top" | "none" {
  if (targetCard) {
    return scrollCardIntoView(targetCard, { behavior: "auto", respectRevealMatch })
      ? "card"
      : "none"
  }
  if (stack) {
    stack.scrollTop = 0
    return "top"
  }
  return "none"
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
