import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"

test("the app and editor resolve the same React and CodeMirror runtimes", () => {
  const app = createRequire(import.meta.url)
  const editor = createRequire(new URL("../../../lib/atomic-editor/package.json", import.meta.url))

  // Hooks and CodeMirror extensions rely on module identity across this boundary.
  for (const name of ["react", "react-dom", "@codemirror/state", "@codemirror/view"]) {
    assert.equal(editor.resolve(name), app.resolve(name), name)
  }
})
