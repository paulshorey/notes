import assert from "node:assert/strict"
import test from "node:test"
import {
  positionStackForWorkspaceRestore,
  resolveInitialScrollTarget,
  scrollCardIntoView,
  type ScrollableCardElement,
} from "../src/views/notes/noteStackScroll"

function makeCard(hasRevealMatch: boolean) {
  const calls: ScrollIntoViewOptions[] = []
  const card: ScrollableCardElement = {
    querySelector: (selector) => (selector === ".cm-initialRevealMatch" && hasRevealMatch ? {} : null),
    scrollIntoView: (options) => {
      calls.push(options)
    },
  }
  return { card, calls }
}

test("resolveInitialScrollTarget scrolls on mount when a bookmarked card sits below the top card", () => {
  const stack = [{ key: "note:1" }, { key: "note:2" }, { key: "note:3" }]

  assert.equal(resolveInitialScrollTarget(stack, "note:3"), "note:3")
  assert.equal(resolveInitialScrollTarget(stack, "note:1"), null)
  assert.equal(resolveInitialScrollTarget(stack, "note:99"), null)
  assert.equal(resolveInitialScrollTarget([], "note:1"), null)
  assert.equal(resolveInitialScrollTarget(stack, null), null)
})

test("scrollCardIntoView falls back to scrolling the card when search reveal finds no literal match", () => {
  const { card, calls } = makeCard(false)

  const scrolled = scrollCardIntoView(card, { behavior: "smooth", respectRevealMatch: true })

  assert.equal(scrolled, true)
  assert.deepEqual(calls, [{ behavior: "smooth", block: "start" }])
})

test("scrollCardIntoView defers to CodeMirror reveal when a literal match highlight is present", () => {
  const { card, calls } = makeCard(true)

  const scrolled = scrollCardIntoView(card, { behavior: "smooth", respectRevealMatch: true })

  assert.equal(scrolled, false)
  assert.deepEqual(calls, [])
})

test("scrollCardIntoView ignores a fading match highlight when selection is not a search reveal", () => {
  const { card, calls } = makeCard(true)

  const scrolled = scrollCardIntoView(card, { behavior: "auto", respectRevealMatch: false })

  assert.equal(scrolled, true)
  assert.deepEqual(calls, [{ behavior: "auto", block: "start" }])
})

test("two successive searches on the same card fall back to card scroll once the stale literal highlight clears", () => {
  let hasRevealMatch = true
  const calls: ScrollIntoViewOptions[] = []
  const card: ScrollableCardElement = {
    querySelector: (selector) => (selector === ".cm-initialRevealMatch" && hasRevealMatch ? {} : null),
    scrollIntoView: (options) => {
      calls.push(options)
    },
  }

  // First search has a literal match: CodeMirror owns scrolling.
  assert.equal(scrollCardIntoView(card, { behavior: "smooth", respectRevealMatch: true }), false)
  assert.equal(calls.length, 0)

  // Second search is semantic-only: revealInitialMatch clears the stale highlight before the stack checks.
  hasRevealMatch = false
  assert.equal(scrollCardIntoView(card, { behavior: "smooth", respectRevealMatch: true }), true)
  assert.deepEqual(calls, [{ behavior: "smooth", block: "start" }])
})

test("positionStackForWorkspaceRestore resets scrollTop when switching to a workspace whose first card is active", () => {
  const stack = { scrollTop: 840 }

  const result = positionStackForWorkspaceRestore({
    stack,
    targetCard: null,
    respectRevealMatch: false,
  })

  assert.equal(result, "top")
  assert.equal(stack.scrollTop, 0)
})

test("positionStackForWorkspaceRestore scrolls to a restored active card below the top", () => {
  const stack = { scrollTop: 840 }
  const { card, calls } = makeCard(false)

  const result = positionStackForWorkspaceRestore({
    stack,
    targetCard: card,
    respectRevealMatch: false,
  })

  assert.equal(result, "card")
  assert.deepEqual(calls, [{ behavior: "auto", block: "start" }])
})
