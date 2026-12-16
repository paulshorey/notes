import { syntaxTree } from '@codemirror/language';
import {
  EditorSelection,
  Prec,
  type EditorState,
  type SelectionRange,
} from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';

const textTypes = new Set([
  '',
  'unknown',
  'md',
  'mdx',
  'mdc',
  'markdown',
  'mkd',
  'txt',
  'text',
  'plain',
  'plaintext',
  'plain text',
  'text/plain',
  'text/markdown',
  'text/x-markdown',
  'text/mdx',
  'text/mdc',
]);

export function supportsLinkPaste(fileType?: string, fileName?: string) {
  const declared = fileType?.split(';')[0].trim().replace(/^\./, '');
  const extension = fileName?.match(/\.([^./\\]+)$/)?.[1];
  return textTypes.has((declared || extension || '').toLowerCase());
}

function displayText(href: string) {
  return href
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/\?.*$/, '')
    .replace(/\/$/, '');
}

function markdownLink(label: string, href: string) {
  const text = label.replace(/[\\[\]]/g, '\\$&');
  const target = /[\s()]/.test(href) ? `<${href}>` : href;
  return `[${text}](${target})`;
}

function clipboardLink(plain: string, html: string) {
  if (html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const anchors = Array.from(doc.querySelectorAll('a[href]')).filter((a) =>
      a.getAttribute('href')?.trim(),
    );
    if (anchors.length === 1) {
      const anchor = anchors[0];
      const collapse = (text: string | null) =>
        (text ?? '').replace(/\s+/g, ' ').trim();
      const label = collapse(anchor.textContent);
      if (label === collapse(doc.body.textContent)) {
        return { href: anchor.getAttribute('href')!.trim(), label };
      }
    }
  }

  const href = plain.trim();
  if (!/^https?:\/\/\S+$/i.test(href)) return null;
  try {
    new URL(href);
    return { href, label: '' };
  } catch {
    return null;
  }
}

// A closing parenthesis outside balanced URL parentheses ends the destination.
function destinationClosed(text: string) {
  let depth = 0;
  for (const [mark] of text.matchAll(/\\.|[()]/g)) {
    if (mark === '(') depth++;
    if (mark === ')' && --depth < 0) return true;
  }
  return false;
}

function endsInBracketedLabel(text: string) {
  let depth = 0;
  for (const token of text.matchAll(/\\.|[[\]]/g)) {
    const [mark] = token;
    if (mark === '[') depth++;
    if (mark === ']' && depth > 0) {
      if (token.index === text.length - 1) return true;
      depth--;
    }
  }
  return false;
}

function pasteMode(
  state: EditorState,
  range: Pick<SelectionRange, 'from' | 'to' | 'empty'>,
): 'literal' | 'generate' | 'selection' {
  const { from, to } = range;
  const tree = syntaxTree(state);
  let wholeLink = false;
  // Resolve the outer Markdown tree even when a fenced language is loaded.
  for (
    let node: SyntaxNode | null = tree.resolve(from, 1);
    node;
    node = node.parent
  ) {
    if (node.to < to) continue;
    const inside = from > node.from && to < node.to;
    switch (node.name) {
      case 'FencedCode':
      case 'CodeBlock':
        return 'literal';
      case 'InlineCode':
        if (inside) return 'literal';
        break;
      case 'Link':
      case 'Image':
      case 'Autolink':
        // A standalone [word] also parses as a Link without a destination.
        if (
          node.name === 'Link' &&
          state.sliceDoc(node.to, node.to + 1) !== '(' &&
          !node.getChild('LinkLabel') &&
          node.getChildren('LinkMark').length < 4
        )
          break;
        if (from === node.from && to === node.to) {
          wholeLink = true;
          break;
        }
        if (inside || !range.empty) return 'literal';
        break;
      case 'LinkReference':
        if (from > node.from) return 'literal';
    }
  }
  if (wholeLink) return 'generate';

  if (range.empty) {
    for (
      let node: SyntaxNode | null = tree.resolve(from, -1);
      node?.to === from;
      node = node.parent
    ) {
      if (node.name === 'CodeBlock' || node.name === 'LinkReference')
        return 'literal';
      if (
        node.name === 'FencedCode' &&
        node.getChildren('CodeMark').length === 1
      )
        return 'literal';
    }
  }

  // Incomplete links and placeholders containing spaces can lack a URL node.
  const line = state.doc.lineAt(from);
  const opening = state.sliceDoc(line.from, from).lastIndexOf('](');
  if (opening !== -1 && to <= line.to) {
    const start = line.from + opening + 2;
    if (from === start) return 'literal';
    const close = tree.resolve(start - 1, -1);
    const parsedLabel =
      close.name === 'LinkMark' &&
      close.parent?.to === close.to &&
      (close.parent.name === 'Link' || close.parent.name === 'Image');
    if (
      !destinationClosed(state.sliceDoc(start, to)) &&
      (parsedLabel || endsInBracketedLabel(state.sliceDoc(line.from, start - 1)))
    )
      return 'literal';
  }
  return range.empty ? 'generate' : 'selection';
}

export function linkPaste(isEnabled: () => boolean) {
  // ClipboardEvent lacks modifier keys. Each mounted editor owns this state.
  let shift = false;
  function trackShift(event: KeyboardEvent) {
    shift = event.shiftKey;
  }
  function resetShift() {
    shift = false;
  }
  return Prec.high(
    EditorView.domEventHandlers({
      keydown: trackShift,
      keyup: trackShift,
      blur: resetShift,
      contextmenu: resetShift,
      paste(event, view) {
        const { state } = view;
        const data = event.clipboardData;
        if (state.readOnly || !data) return false;
        const plain = data.getData('text/plain');
        const paste = { scrollIntoView: true, userEvent: 'input.paste' };

        // Consume Shift-paste before any clipboard transform, including future ones.
        if (shift) {
          if (plain)
            view.dispatch({ ...state.replaceSelection(plain), ...paste });
          return true;
        }

        if (!isEnabled()) return false;
        const link = clipboardLink(plain, data.getData('text/html'));
        if (!link) return false;
        const changes = state.changeByRange((range) => {
          const { from } = range;
          // Select All can include the line break after the selected text.
          // Leave that break outside the generated label.
          const endsLine =
            range.to > from &&
            state.sliceDoc(range.to - 1, range.to) === '\n';
          const to = endsLine ? range.to - 1 : range.to;
          const mode = pasteMode(state, { from, to, empty: from === to });
          if (mode === 'literal') {
            if (!plain) return { range };
            const insert = state.toText(plain);
            return {
              changes: { from, to: range.to, insert },
              range: EditorSelection.cursor(from + insert.length),
            };
          }
          const selectedText =
            mode === 'selection' ? state.sliceDoc(from, to) : '';
          const label = selectedText.trim()
            ? selectedText
            : link.label || displayText(link.href);
          const insert = state.toText(markdownLink(label, link.href));
          return {
            changes: { from, to, insert },
            range: EditorSelection.cursor(from + insert.length),
          };
        });
        view.dispatch({ ...changes, ...paste });
        return true;
      },
    }),
  );
}
