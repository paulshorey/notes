import { EditorState } from "@codemirror/state"

// The final line belongs to the editor. Keep it out of draft signatures and save requests.
export const noteDocument = (text: string) => (text ? text + "\n" : "")
export const noteText = (doc: string) => (doc.endsWith("\n") ? doc.slice(0, -1) : doc)

// Append in the same undo step. The selection stays before the new line, even on paste.
export const trailingLine = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged) return tr
  const doc = tr.newDoc
  const previous = tr.startState.doc
  // Erasing the last character also restores the empty editor and its placeholder.
  if (doc.length === 1 && doc.lines === 2 && previous.length > 1) {
    return [tr, { sequential: true, changes: { from: 0, to: 1 } }]
  }
  if (doc.line(doc.lines).length === 0) return tr

  // Keep the caret movement when deleting only the editor's final newline.
  if (
    previous.length === doc.length + 1 &&
    previous.sliceString(doc.length) === "\n" &&
    doc.eq(previous.slice(0, doc.length))
  ) {
    return { selection: tr.newSelection, effects: tr.effects, scrollIntoView: tr.scrollIntoView }
  }

  return [tr, { sequential: true, changes: { from: doc.length, insert: "\n" } }]
})
