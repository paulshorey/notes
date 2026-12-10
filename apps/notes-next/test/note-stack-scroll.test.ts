import assert from "node:assert/strict"
import test from "node:test"
import {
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
