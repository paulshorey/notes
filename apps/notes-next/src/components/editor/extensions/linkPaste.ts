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

  // Resolve against the outer Markdown tree even in a fenced language.
  for (let node: SyntaxNode | null = syntaxTree(state).resolve(from, 1); node; node = node.parent) {
    if (node.to < to) continue
    if (node.name === "InlineCode" || node.name === "FencedCode" || node.name === "CodeBlock") {
      return literal
    }
    if (node.name === "Link" || node.name === "Image") {
      const [open, close, destination] = node.getChildren("LinkMark")
      if (!open || !close || !destination) continue

      const wholeLink = from === node.from && to === node.to
      const label = from === open.to && to === close.from && !range.empty
      if (node.name === "Link" && (wholeLink || (label && state.selection.ranges.length === 1))) {
        // Keep Markdown inside the label and any optional title intact.
        const url = node.getChild("URL")
        return {
          from: url?.from ?? destination.to,
          to: url?.to ?? destination.to,
          insert: formatLinkHref(href),
        }
      }
      if (from > node.from && to < node.to) return literal
    }
    if (node.name === "Autolink" && from > node.from && to < node.to) return literal
    if (node.name === "LinkReference" && from > node.from) {
      return literal
    }
  }

  // An incomplete destination or placeholder containing spaces may not parse as a link.
  if (state.sliceDoc(Math.max(0, from - 2), from) === "](") return literal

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

  return {
    keydown: trackShift,
    keyup: trackShift,
    blur() {
      shift = false
    },
    paste(event: { clipboardData: Pick<DataTransfer, "getData"> | null }, view: PasteView) {
      const data = event.clipboardData
      const { state } = view
      if (state.readOnly || !data) return false

      // Returning false here would let lang-markdown turn a URL into a link.
      if (shift) {
        const text = data.getData("text/plain")
        if (!text) return false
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
        const changes = linkChange(state, range, link)
        return { changes, range: EditorSelection.cursor(changes.from + changes.insert.length) }
      })
      view.dispatch({ ...transaction, scrollIntoView: true, userEvent: "input.paste" })
      return true
    },
  }
}

export function linkPasteHandler(isEnabled: () => boolean): Extension {
  return Prec.high(EditorView.domEventHandlers(createPasteHandlers(isEnabled)))
}
