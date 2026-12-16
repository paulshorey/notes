import assert from "node:assert/strict"
import test from "node:test"
import { markdownLanguage } from "@codemirror/lang-markdown"
import { EditorSelection, EditorState, type TransactionSpec } from "@codemirror/state"
import {
  buildMarkdownLink,
  createPasteHandlers,
  extractSingleAnchor,
  type HtmlAnchorParser,
} from "../src/components/editor/extensions/linkPaste"

function pasteClipboard(plain: string, html = "", parse?: HtmlAnchorParser) {
  const { view } = pasteFixture("", [0, 0])
  const clipboardData = { getData: (type: string) => (type === "text/html" ? html : plain) }
  const handled = createPasteHandlers(() => true, parse).paste({ clipboardData }, view)
  return handled ? view.state.doc.toString() : null
}

test("pasteClipboard converts a standalone plain URL", () => {
  assert.equal(
    pasteClipboard("https://starcraftrv.com/rvs/travel-trailers/2025-super-lite/floorplans/"),
    "[starcraftrv.com/rvs/travel-trailers/2025-super-lite/floorplans](https://starcraftrv.com/rvs/travel-trailers/2025-super-lite/floorplans/)",
  )
})

test("pasteClipboard strips www from link display text", () => {
  assert.equal(
    pasteClipboard("https://www.example.com/page/"),
    "[example.com/page](https://www.example.com/page/)",
  )
})

test("pasteClipboard strips query string from link display text", () => {
  assert.equal(
    pasteClipboard("https://example.com/path?ref=abc&utm_source=x"),
    "[example.com/path](https://example.com/path?ref=abc&utm_source=x)",
  )
})

test("pasteClipboard converts a single anchor's text and href", () => {
  const parse = () => ({
    anchors: [
      {
        href: "https://www.pinterest.com/pin/zoom-travel-trailer-floorplans--26529085296736010/",
        text: "Roaming Times",
      },
    ],
    bodyText: "Roaming Times",
  })

  assert.equal(
    pasteClipboard("", "<a>ignored by test parser</a>", parse),
    "[Roaming Times](https://www.pinterest.com/pin/zoom-travel-trailer-floorplans--26529085296736010/)",
  )
})

test("pasteClipboard leaves normal plain text alone", () => {
  assert.equal(pasteClipboard("Roaming Times"), null)
})

test("pasteClipboard leaves multi-line text alone", () => {
  assert.equal(pasteClipboard("https://example.com\nhttps://example.org"), null)
})

test("extractSingleAnchor rejects rich html whose body text does not match the anchor", () => {
  const parse = () => ({
    anchors: [{ href: "https://example.com", text: "Example" }],
    bodyText: "Prefix Example",
  })

  assert.equal(extractSingleAnchor("<div>ignored</div>", parse), null)
})

test("pasteClipboard falls back to href-derived text when anchor text is empty", () => {
  const parse = () => ({
    anchors: [{ href: "https://example.com/path/", text: "" }],
    bodyText: "",
  })

  assert.equal(
    pasteClipboard("", "<a href='https://example.com/path/'></a>", parse),
    "[example.com/path](https://example.com/path/)",
  )
})

test("buildMarkdownLink escapes brackets and backslashes in link text", () => {
  assert.equal(
    buildMarkdownLink("A [label] \\ value", "https://example.com"),
    "[A \\[label\\] \\\\ value](https://example.com)",
  )
})

test("buildMarkdownLink wraps hrefs with parentheses to keep markdown valid", () => {
  assert.equal(
    buildMarkdownLink("Example", "https://example.com/path(test)"),
    "[Example](<https://example.com/path(test)>)",
  )
})

const url = "https://www.example.com/path?ref=abc"
const link = `[example.com/path](${url})`

function pasteFixture(doc: string, ...ranges: [number, number][]) {
  const state = EditorState.create({
    doc,
    selection: EditorSelection.create(ranges.map(([a, b]) => EditorSelection.range(a, b))),
    extensions: [markdownLanguage, EditorState.allowMultipleSelections.of(true)],
  })
  const view = {
    state,
    dispatch(spec: TransactionSpec) {
      const tr = this.state.update(spec)
      assert.ok(tr.isUserEvent("input.paste"))
      this.state = tr.state
    },
  }
  const handlers = createPasteHandlers(() => true)
  const event = { clipboardData: { getData: (type: string) => (type === "text/plain" ? url : "") } }
  return { handlers, event, view }
}

function paste(doc: string, ...ranges: [number, number][]) {
  const { handlers, event, view } = pasteFixture(doc, ...ranges)
  assert.equal(handlers.paste(event, view), true)
  return view.state
}

test("a URL uses the selected text in either direction and leaves the caret after the link", () => {
  const before = "some text before: "
  const label = "custom link text"
  const after = " - some text after"
  const state = paste(before + label + after, [before.length + label.length, before.length])
  const inserted = `[${label}](${url})`
  assert.equal(state.doc.toString(), before + inserted + after)
  assert.equal(state.selection.main.head, before.length + inserted.length)
  assert.ok(state.selection.main.empty)
  assert.equal(paste("a [b] \\ c", [0, 9]).doc.toString(), `[a \\[b\\] \\\\ c](${url})`)
})

test("paste inserts only the URL at an empty destination or over existing destination text", () => {
  for (const [prefix, selected, suffix] of [
    ["[Custom link text](", "", ")"],
    ["[Custom link text](", "old url", ")"],
    ["![image](", "old", ")"],
    ["[a](<", "old", '> "title")'],
    ["[a](", "old(path)", ' "title")'],
    ["[a](prefix/", "part", ")"],
    ["[a](", "", ""],
    ["<", "https://old.example", ">"],
  ] as const) {
    const state = paste(prefix + selected + suffix, [
      prefix.length,
      prefix.length + selected.length,
    ])
    assert.equal(state.doc.toString(), prefix + url + suffix)
  }
})

test("an incomplete destination takes the URL literally up to its closing delimiter", () => {
  assert.equal(paste("[a](old/", [8, 8]).doc.toString(), `[a](old/${url}`)
  assert.equal(paste("![a](old part)", [9, 13]).doc.toString(), `![a](old ${url})`)
  assert.equal(paste("[a](old part) prose", [14, 19]).doc.toString(), `[a](old part) [prose](${url})`)
  assert.equal(paste("]()", [2, 2]).doc.toString(), `](${url})`)
  assert.equal(paste("literal ](some word)", [15, 19]).doc.toString(), `literal ](some [word](${url}))`)
})

test("replacing a complete destination encloses only URLs that need delimiters", () => {
  for (const [input, target] of [
    ["https://example.com/Foo_(bar)", "https://example.com/Foo_(bar)"],
    ["https://example.com/(", "<https://example.com/(>"],
    ["https://example.com/)", "<https://example.com/)>"],
  ] as const) {
    for (const [doc, from, to, expected] of [
      ["[a]()", 4, 4, `[a](${target})`],
      ['[a](old "title")', 4, 7, `[a](${target} "title")`],
      ["[a](<old>)", 5, 8, `[a](<${input}>)`],
    ] as const) {
      const { handlers, view } = pasteFixture(doc, [from, to])
      const clipboardData = { getData: (type: string) => (type === "text/plain" ? input : "") }
      assert.equal(handlers.paste({ clipboardData }, view), true)
      assert.equal(view.state.doc.toString(), expected)
    }
  }
})

test("each selection gets its own label or destination in the same paste", () => {
  const state = paste("One [two]() three ", [0, 3], [10, 10], [12, 17], [18, 18])
  assert.equal(state.doc.toString(), `[One](${url}) [two](${url}) [three](${url}) ${link}`)
  assert.equal(state.selection.ranges.length, 4)
})

test("Shift replaces the selection with plain text before any other paste handler can run", () => {
  for (const enabled of [true, false]) {
    const { view } = pasteFixture("selected", [0, 8])
    const handlers = createPasteHandlers(() => enabled)
    const clipboardData = {
      getData(type: string) {
        assert.equal(type, "text/plain")
        return url
      },
    }
    handlers.keydown({ shiftKey: true })
    assert.equal(handlers.paste({ clipboardData }, view), true)
    assert.equal(view.state.doc.toString(), url)
  }
})

test("Shift leaves the selection alone when the clipboard has no plain text", () => {
  const { handlers, view } = pasteFixture("selected", [0, 8])
  handlers.keydown({ shiftKey: true })
  const clipboardData = { getData: (type: string) => (type === "text/uri-list" ? url : "") }
  assert.equal(handlers.paste({ clipboardData }, view), true)
  assert.equal(view.state.doc.toString(), "selected")
  assert.equal(view.state.selection.main.to, 8)
})

test("release, focus loss, an unshifted keydown and a context menu restore normal paste", () => {
  for (const reset of ["keyup", "blur", "keydown", "contextmenu"] as const) {
    const { handlers, view, event } = pasteFixture("", [0, 0])
    handlers.keydown({ shiftKey: true })
    handlers[reset]({ shiftKey: false })
    assert.equal(handlers.paste(event, view), true)
    assert.equal(view.state.doc.toString(), link)
  }
})

test("a copied anchor supplies the target but the selection supplies the label", () => {
  const { view } = pasteFixture("label", [0, 5])
  const handlers = createPasteHandlers(
    () => true,
    () => ({
      anchors: [{ href: url, text: "Title" }],
      bodyText: "Title",
    }),
  )
  assert.equal(handlers.paste({ clipboardData: { getData: () => "Title" } }, view), true)
  assert.equal(view.state.doc.toString(), `[label](${url})`)
})

test("selecting an entire link or its label changes only the target", () => {
  const doc = '[**label**](old "title")'
  const expected = `[**label**](${url} "title")`
  for (const range of [
    [0, doc.length],
    [1, 10],
  ] as const) {
    const state = paste(doc + " next", [...range])
    assert.equal(state.doc.toString(), expected + " next")
    assert.equal(state.selection.main.head, expected.length)
  }
  assert.equal(paste("[label]()", [1, 6]).doc.toString(), `[label](${url})`)
})

test("link reference names stay literal without changing the reference syntax", () => {
  assert.equal(paste("[label][ref]", [8, 11]).doc.toString(), `[label][${url}]`)
  assert.equal(paste("[label][]", [8, 8]).doc.toString(), `[label][${url}]`)
  assert.equal(paste("[ref]: old", [10, 10]).doc.toString(), `[ref]: old${url}`)
})

test("code keeps literal URLs, adjacent prose gets a Markdown link", () => {
  assert.equal(paste("`x`", [1, 2]).doc.toString(), "`" + url + "`")
  assert.equal(paste("see `x`", [4, 4]).doc.toString(), `see ${link}\`x\``)
  assert.equal(paste("`x`", [0, 3]).doc.toString(), `[\`x\`](${url})`)
  assert.equal(paste("```js\n\n```", [6, 6]).doc.toString(), "```js\n" + url + "\n```")
  assert.equal(paste("```js\n", [6, 6]).doc.toString(), "```js\n" + url)
  assert.equal(paste("    code", [8, 8]).doc.toString(), "    code" + url)
  assert.equal(paste("```js\n\n```", [10, 10]).doc.toString(), "```js\n\n```" + link)
  assert.equal(paste("[a](b)", [6, 6]).doc.toString(), "[a](b)" + link)
})
