# Pasting links in Notes

[Notes declares its text documents as Markdown](../../apps/notes-next/src/components/editor/AtomicEditor.tsx).
[AtomicEditor](../../lib/atomic-editor/README.md#pasting-urls) handles URL paste
for Markdown, MDX, MDC, plain text and documents with no known type.

Hold Shift during a system paste to replace the selection or insert at the
caret with the clipboard’s plain text. Use your browser’s plain-paste shortcut,
typically **Shift+Cmd+V** on Mac or **Shift+Ctrl+V** on Windows. The Mac
[Paste and Match Style shortcut](https://support.apple.com/en-us/102553)
is **Option+Shift+Cmd+V**.

## Examples

With `https://www.example.com/docs/?ref=abc` on the clipboard, the pasted
destination keeps the full address. A generated label omits the scheme,
leading `www.`, query string and trailing slash.

| Where you paste | Result |
| --- | --- |
| At a caret in prose | `[example.com/docs](https://www.example.com/docs/?ref=abc)` |
| Over the words “Read this” | `[Read this](https://www.example.com/docs/?ref=abc)` |
| Between the parentheses in `[Read this]()` | `[Read this](https://www.example.com/docs/?ref=abc)` |
| Over “Read this” in `[Read this](old)` | `[https://www.example.com/docs/?ref=abc](old)` |
| Over the entire `[Read this](old)` | `[example.com/docs](https://www.example.com/docs/?ref=abc)` |
| Inside Markdown code or with Shift held | `https://www.example.com/docs/?ref=abc` |

AtomicEditor recognizes one HTTP or HTTPS URL or a single copied HTML link
whose visible text matches the clipboard document. For a copied link, it
uses the anchor’s destination and prefers the visible label when generating
a link. Literal paste uses the plain-text clipboard content, including any
whitespace. A literal edit leaves Markdown punctuation up to the author.

## Implementation and tests

The [editor configuration](../../lib/atomic-editor/src/AtomicCodeMirrorEditor.tsx)
disables the Markdown language package’s URL handler. The
[paste extension](../../lib/atomic-editor/src/link-paste.ts) checks Shift before
processing clipboard formats and uses the Markdown syntax tree to evaluate
each selection. One paste creates a single undoable edit.

Run the [mounted editor tests](../../lib/atomic-editor/src/__tests__/link-paste.test.tsx)
from the repository root with
`pnpm --filter @atomic-editor/editor exec vitest run src/__tests__/link-paste.test.tsx`.
