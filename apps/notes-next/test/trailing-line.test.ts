import assert from "node:assert/strict"
import test from "node:test"
import { EditorState, Transaction } from "@codemirror/state"
import { history, redo, undo } from "@codemirror/commands"
import {
  noteDocument,
  noteText,
  trailingLine,
} from "../src/components/editor/extensions/trailingLine"

test("opening a note supplies a writable line without changing the draft", () => {
  assert.equal(noteDocument(""), "")
  assert.equal(noteDocument("one"), "one\n")
  for (const draft of ["one", "one\ntwo", "one\n", "one\n\n"]) {
    assert.equal(noteText(noteDocument(draft)), draft)
  }
})

test("typing into the blank line keeps the caret with the text and supports undo", () => {
  let state = EditorState.create({
    doc: noteDocument("one"),
    extensions: [history(), trailingLine],
  })
  const dispatch = (tr: ReturnType<EditorState["update"]>) => {
    state = tr.state
  }
  dispatch(state.update({ changes: { from: 4, insert: "two" }, selection: { anchor: 7 } }))
  assert.equal(state.doc.toString(), "one\ntwo\n")
  assert.equal(state.selection.main.head, 7)
  assert.equal(noteText(state.doc.toString()), "one\ntwo")
  undo({ state, dispatch })
  assert.equal(state.doc.toString(), "one\n")
  redo({ state, dispatch })
  assert.equal(state.doc.toString(), "one\ntwo\n")
  dispatch(state.update({ changes: { from: 0, to: state.doc.length } }))
  assert.equal(state.doc.toString(), "")
})

test("editing above the final line doesn't grow the document on each save", () => {
  let state = EditorState.create({ extensions: [trailingLine] })
  for (const character of "hello") {
    state = state.update(state.replaceSelection(character)).state
    const draft = noteText(state.doc.toString())
    assert.equal(noteDocument(draft), state.doc.toString())
  }
  assert.equal(state.doc.toString(), "hello\n")
  assert.equal(state.selection.main.head, 5)
  state = state.update({ changes: { from: 0, to: 5 } }).state
  assert.equal(state.doc.toString(), "")
})

for (const [name, event, anchor] of [
  ["Backspace from the trailing line", "delete.backward", 6],
  ["Delete at the end of the text", "delete.forward", 5],
] as const) {
  test(`${name} leaves the previous text edit at the top of history`, () => {
    let state = EditorState.create({ extensions: [history(), trailingLine] })
    let changed = false
    const dispatch = (tr: ReturnType<EditorState["update"]>) => {
      changed = tr.docChanged
      state = tr.state
    }
    dispatch(state.update(state.replaceSelection("hello")))
    dispatch(state.update({ selection: { anchor } }))

    dispatch(
      state.update({
        changes: { from: 5, to: 6 },
        selection: { anchor: 5 },
        annotations: Transaction.userEvent.of(event),
      }),
    )
    assert.equal(state.doc.toString(), "hello\n")
    assert.equal(state.selection.main.head, 5)
    assert.equal(changed, false)

    assert.equal(undo({ state, dispatch }), true)
    assert.equal(state.doc.toString(), "")
    assert.equal(redo({ state, dispatch }), true)
    assert.equal(state.doc.toString(), "hello\n")
  })
}
