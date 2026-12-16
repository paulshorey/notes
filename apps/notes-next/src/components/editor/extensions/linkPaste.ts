import { syntaxTree } from "@codemirror/language"
import {
  EditorSelection,
  Prec,
  type EditorState,
  type Extension,
  type SelectionRange,
  type TransactionSpec,
} from "@codemirror/state"
import type { SyntaxNode } from "@lezer/common"
import { EditorView } from "@codemirror/view"

export type ParsedHtmlAnchor = {
  href: string
  text: string
}

export type ParsedHtmlAnchorDocument = {
  anchors: ParsedHtmlAnchor[]
  bodyText: string
}

export type HtmlAnchorParser = (html: string) => ParsedHtmlAnchorDocument | null

const collapseWhitespace = (value: string) => value.replace(/\s+/g, " ").trim()

export const parseHtmlAnchorsWithDomParser: HtmlAnchorParser = (html) => {
  if (typeof DOMParser === "undefined") {
    return null
  }

  const document = new DOMParser().parseFromString(html, "text/html")
  const anchors = Array.from(document.querySelectorAll("a[href]"))
    .map((anchor) => ({
      href: anchor.getAttribute("href")?.trim() ?? "",
      text: collapseWhitespace(anchor.textContent ?? ""),
    }))
    .filter((anchor) => anchor.href !== "")

  return {
    anchors,
    bodyText: collapseWhitespace(document.body?.textContent ?? ""),
  }
}

export function isStandaloneUrl(text: string): boolean {
  const candidate = text.trim()
  if (candidate === "" || /\s/.test(candidate) || !/^https?:\/\//i.test(candidate)) {
    return false
  }

  try {
    new URL(candidate)
    return true
  } catch {
    return false
  }
}

export function formatUrlDisplayText(url: string): string {
  return url
    .replace(/^https?:\/\//i, "")
    .replace(/^www\./i, "")
    .replace(/\?.*$/, "")
    .replace(/\/$/, "")
}

export function escapeLinkText(text: string): string {
  return text.replaceAll("\\", "\\\\").replaceAll("[", "\\[").replaceAll("]", "\\]")
}

export function formatLinkHref(url: string): string {
  return /[\s()]/.test(url) ? `<${url}>` : url
}

export function buildMarkdownLink(text: string, url: string): string {
  return `[${escapeLinkText(text)}](${formatLinkHref(url)})`
}

function destinationParenthesisBalance(text: string): number {
  let depth = 0
  for (const [mark] of text.matchAll(/\\.|[()]/g)) {
    if (mark === "(") depth++
    if (mark === ")" && --depth < 0) return -1
  }
  return depth
}

function formatDestinationHref(url: string): string {
  return /\s/.test(url) || destinationParenthesisBalance(url) !== 0 ? `<${url}>` : url
}

export function extractSingleAnchor(
  html: string,
  parse: HtmlAnchorParser = parseHtmlAnchorsWithDomParser,
): ParsedHtmlAnchor | null {
  const parsed = parse(html)
  if (!parsed || parsed.anchors.length !== 1) {
    return null
  }

  const anchor = parsed.anchors[0]
  if (!anchor || parsed.bodyText !== anchor.text) {
    return null
  }

  return anchor
}

function clipboardLink(data: Pick<DataTransfer, "getData">, parse: HtmlAnchorParser) {
  const html = data.getData("text/html")
  const anchor = html && extractSingleAnchor(html, parse)
  if (anchor) return anchor

  const href = data.getData("text/plain").trim()
  return isStandaloneUrl(href) ? { href, text: "" } : null
}

function linkChange(state: EditorState, range: SelectionRange, link: ParsedHtmlAnchor) {
  const { from, to } = range
  const { href } = link
  const literal = { from, to, insert: href }
  const tree = syntaxTree(state)

  // Resolve against the outer Markdown tree even in a fenced language.
  for (let node: SyntaxNode | null = tree.resolve(from, 1); node; node = node.parent) {
    if (node.to < to) continue
    const inside = from > node.from && to < node.to
    if ((node.name === "InlineCode" && inside) || node.name === "FencedCode" || node.name === "CodeBlock") {
      return literal
    }
    if (node.name === "Link" || node.name === "Image") {
      const [open, close, destination, end] = node.getChildren("LinkMark")
      if (!open || !close || !destination || !end || state.sliceDoc(destination.from, destination.to) !== "(") {
        if (inside && node.getChild("LinkLabel")) return literal
        continue
      }

      const wholeLink = from === node.from && to === node.to
      const label = from === open.to && to === close.from && !range.empty
      const url = node.getChild("URL")
      if (node.name === "Link" && (wholeLink || (label && state.selection.ranges.length === 1))) {
        // Keep Markdown inside the label and any optional title intact.
        const targetFrom = url?.from ?? destination.to
        const targetTo = url?.to ?? destination.to
        const insert = formatDestinationHref(href)
        return {
          from: targetFrom,
          to: targetTo,
          insert,
          cursor: node.to + insert.length - (targetTo - targetFrom),
        }
      }
      if (inside) {
        const replacesDestination = url
          ? from === url.from && to === url.to
          : from >= destination.to && to <= end.from
        return replacesDestination ? { from, to, insert: formatDestinationHref(href) } : literal
      }
      if (from >= destination.to && to === node.to) return literal
    }
    if (node.name === "Autolink" && inside) return literal
    if (node.name === "LinkReference" && from > node.from) {
      return literal
    }
  }

  if (range.empty) {
    for (let node: SyntaxNode | null = tree.resolve(from, -1); node?.to === from; node = node.parent) {
      if (node.name === "CodeBlock" || node.name === "LinkReference") return literal
      if (node.name === "FencedCode" && node.getChildren("CodeMark").length === 1) return literal
    }
  }

  // With an unfinished destination the parser can recognize just the label.
  const line = state.doc.lineAt(from)
  const opening = state.sliceDoc(line.from, from).lastIndexOf("](")
  if (opening !== -1 && to <= line.to) {
    const destinationStart = line.from + opening + 2
    if (from === destinationStart) return literal
    const close = tree.resolve(destinationStart - 1, -1)
    const label = close.parent
    if (
      close.name === "LinkMark" &&
      label?.to === close.to &&
      (label.name === "Link" || label.name === "Image") &&
      destinationParenthesisBalance(state.sliceDoc(destinationStart, to)) >= 0
    ) {
      return literal
    }
  }

  const text = state.sliceDoc(from, to) || link.text || formatUrlDisplayText(href)
  return { from, to, insert: buildMarkdownLink(text, href) }
}

type PasteView = { state: EditorState; dispatch: (spec: TransactionSpec) => void }

export function createPasteHandlers(
  isEnabled: () => boolean,
  parse = parseHtmlAnchorsWithDomParser,
) {
  // ClipboardEvent has no shiftKey. Each editor tracks its own modifier state.
  let shift = false
  function trackShift(event: Pick<KeyboardEvent, "shiftKey">) {
    shift = event.shiftKey
  }

  function resetShift() {
    shift = false
  }

  return {
    keydown: trackShift,
    keyup: trackShift,
    blur: resetShift,
    contextmenu: resetShift,
    paste(event: { clipboardData: Pick<DataTransfer, "getData"> | null }, view: PasteView) {
      const data = event.clipboardData
      const { state } = view
      if (state.readOnly || !data) return false

      // Returning false here would let lang-markdown turn a URL into a link.
      if (shift) {
        const text = data.getData("text/plain")
        if (!text) return true
        view.dispatch({
          ...state.replaceSelection(text),
          scrollIntoView: true,
          userEvent: "input.paste",
        })
        return true
      }

      if (!isEnabled()) return false
      const link = clipboardLink(data, parse)
      if (!link) return false

      const transaction = state.changeByRange((range) => {
        const { cursor, ...changes } = linkChange(state, range, link)
        return { changes, range: EditorSelection.cursor(cursor ?? changes.from + changes.insert.length) }
      })
      view.dispatch({ ...transaction, scrollIntoView: true, userEvent: "input.paste" })
      return true
    },
  }
}

export function linkPasteHandler(isEnabled: () => boolean): Extension {
  return Prec.high(EditorView.domEventHandlers(createPasteHandlers(isEnabled)))
}
