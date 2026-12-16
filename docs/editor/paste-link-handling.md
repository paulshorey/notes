# Pasting links in Notes

Hold Shift during a system paste to insert the clipboard’s plain text at the
caret or over the selection. Use your browser’s plain-paste shortcut, typically
**Shift+Cmd+V** on Mac or **Shift+Ctrl+V** on Windows. On Mac, the system
**Paste and Match Style** shortcut is **Option+Shift+Cmd+V**. [Apple’s shortcut guide](https://support.apple.com/en-us/102553).
This works with either setting of **Paste URLs as markdown links** in the account menu.

With the preference on, Notes recognizes one HTTP or HTTPS URL, or a single
copied HTML link whose visible text matches the whole clipboard document.
For a copied link, Notes uses its destination and prefers its visible label
when the user has no selection. For a plain URL, the suggested label omits the
scheme, leading `www.`, query string, and trailing slash. The target keeps them.

For example, pasting `https://www.example.com/docs/?ref=abc` gives these results.

| Where you paste | Result |
| --- | --- |
| At the caret in prose | `[example.com/docs](https://www.example.com/docs/?ref=abc)` |
| Over the words “Read this” | `[Read this](https://www.example.com/docs/?ref=abc)` |
| Between the parentheses in `[Read this]()` | `[Read this](https://www.example.com/docs/?ref=abc)` |
| Over an inline link or its complete label | The link keeps its label and optional title and gets the new destination. |
| Inside a link or image destination, an autolink, or code | Only the URL goes into the edited range. |
| With Shift held | `https://www.example.com/docs/?ref=abc` |

Notes escapes brackets and backslashes in new labels. When building a link it
encloses targets containing parentheses or whitespace in angle brackets.
When filling or replacing an existing destination, it encloses only targets
with whitespace or unbalanced parentheses.
A paste with several cursors evaluates each range separately. Updating a
destination from a selected label requires a single selection so the edit
cannot overlap another range.

The preference defaults to off. In that mode, ordinary paste goes to
CodeMirror. Its Markdown extension can still turn a selection of ordinary
text into a link when the clipboard holds a URL. At a caret the URL stays plain.

## Implementation and tests

[AtomicEditor](../../apps/notes-next/src/components/editor/AtomicEditor.tsx)
passes a [high-priority handler](../../apps/notes-next/src/components/editor/extensions/linkPaste.ts)
to the shared editor. Each editor tracks Shift on keyboard events and clears
it on blur or when the context menu opens. The handler consumes Shift-paste
before any Markdown processing, including CodeMirror’s built-in URL handler.
Each edit uses one `input.paste` transaction, so Undo restores the original text.

Run the [focused tests](../../apps/notes-next/test/link-paste.test.ts) from the
repository root with `pnpm --filter notes-next exec node --import tsx --test test/link-paste.test.ts`.
