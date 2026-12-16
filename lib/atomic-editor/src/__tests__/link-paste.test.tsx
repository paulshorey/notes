import { afterEach, assert, expect, test } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { EditorSelection } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { undo } from '@codemirror/commands';
import {
  AtomicCodeMirrorEditor,
  type AtomicCodeMirrorEditorProps,
} from '../AtomicCodeMirrorEditor';

const url = 'https://www.example.com/path?ref=abc';
const link = `[example.com/path](${url})`;
const hosts = new Map<HTMLElement, Root>();

afterEach(() => {
  for (const [host, root] of hosts) {
    act(() => root.unmount());
    host.remove();
  }
  hosts.clear();
});

function editor(doc: string, props: Partial<AtomicCodeMirrorEditorProps> = {}) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  hosts.set(host, root);
  const render = (options: Partial<AtomicCodeMirrorEditorProps>) =>
    act(() =>
      root.render(<AtomicCodeMirrorEditor markdownSource={doc} {...options} />),
    );
  render(props);
  const content = host.querySelector<HTMLElement>('.cm-content')!;
  const view = EditorView.findFromDOM(content)!;
  function send(plain = url, html = '') {
    const data = new DataTransfer();
    if (plain) data.setData('text/plain', plain);
    if (html) data.setData('text/html', html);
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: data });
    content.dispatchEvent(event);
    return view.state.doc.toString();
  }
  return { view, content, render, send };
}

function paste(doc: string, ...ranges: [number, number][]) {
  const { view, send } = editor(doc);
  view.dispatch({
    selection: EditorSelection.create(
      ranges.map(([a, b]) => EditorSelection.range(a, b)),
    ),
  });
  send();
  return view.state;
}

function pasteClipboard(text: string) {
  return editor('').send(text);
}

test('pasteClipboard converts a standalone plain URL', () => {
  assert.equal(
    pasteClipboard(
      'https://starcraftrv.com/rvs/travel-trailers/2025-super-lite/floorplans/',
    ),
    '[starcraftrv.com/rvs/travel-trailers/2025-super-lite/floorplans](https://starcraftrv.com/rvs/travel-trailers/2025-super-lite/floorplans/)',
  );
});

test('pasteClipboard strips www from link display text', () => {
  assert.equal(
    pasteClipboard('https://www.example.com/page/'),
    '[example.com/page](https://www.example.com/page/)',
  );
});

test('pasteClipboard strips query string from link display text', () => {
  assert.equal(
    pasteClipboard('https://example.com/path?ref=abc&utm_source=x'),
    '[example.com/path](https://example.com/path?ref=abc&utm_source=x)',
  );
});

test('a URL uses the selected text in either direction and leaves the caret after the link', () => {
  const before = 'some text before: ';
  const label = 'custom link text';
  const after = ' - some text after';
  const state = paste(before + label + after, [
    before.length + label.length,
    before.length,
  ]);
  const inserted = `[${label}](${url})`;
  assert.equal(state.doc.toString(), before + inserted + after);
  assert.equal(state.selection.main.head, before.length + inserted.length);
  assert.ok(state.selection.main.empty);
  assert.equal(
    paste('a [b] \\ c', [0, 9]).doc.toString(),
    `[a \\[b\\] \\\\ c](${url})`,
  );
});

test('paste inserts only the URL at an empty destination or over existing destination text', () => {
  for (const [prefix, selected, suffix] of [
    ['[Custom link text](', '', ')'],
    ['[Custom link text](', 'old url', ')'],
    ['![image](', 'old', ')'],
    ['[a](<', 'old', '> "title")'],
    ['[a](', 'old(path)', ' "title")'],
    ['[a](prefix/', 'part', ')'],
    ['[a](', '', ''],
    ['<', 'https://old.example', '>'],
  ] as const) {
    const state = paste(prefix + selected + suffix, [
      prefix.length,
      prefix.length + selected.length,
    ]);
    assert.equal(state.doc.toString(), prefix + url + suffix);
  }
});

test('an incomplete destination takes the URL literally up to its closing delimiter', () => {
  for (const doc of ['[a](old/', '[](old/', '[a [b] c](old/']) {
    expect(paste(doc, [doc.length, doc.length]).doc.toString()).toBe(
      doc + url,
    );
  }
  assert.equal(
    paste('![a](old part)', [9, 13]).doc.toString(),
    `![a](old ${url})`,
  );
  assert.equal(
    paste('[a](old part) prose', [14, 19]).doc.toString(),
    `[a](old part) [prose](${url})`,
  );
  assert.equal(paste(']()', [2, 2]).doc.toString(), `](${url})`);
  assert.equal(
    paste('literal ](some word)', [15, 19]).doc.toString(),
    `literal ](some [word](${url}))`,
  );
});

test('each selection gets its own label or destination in the same paste', () => {
  const state = paste(
    'One [two]() three ',
    [0, 3],
    [10, 10],
    [12, 17],
    [18, 18],
  );
  assert.equal(
    state.doc.toString(),
    `[One](${url}) [two](${url}) [three](${url}) ${link}`,
  );
  assert.equal(state.selection.ranges.length, 4);
});

test('link reference names stay literal without changing the reference syntax', () => {
  assert.equal(
    paste('[label][ref]', [8, 11]).doc.toString(),
    `[label][${url}]`,
  );
  assert.equal(paste('[label][]', [8, 8]).doc.toString(), `[label][${url}]`);
  assert.equal(
    paste('[ref]: old', [10, 10]).doc.toString(),
    `[ref]: old${url}`,
  );
});

test('code keeps literal URLs, adjacent prose gets a Markdown link', () => {
  assert.equal(paste('`x`', [1, 2]).doc.toString(), '`' + url + '`');
  assert.equal(paste('see `x`', [4, 4]).doc.toString(), `see ${link}\`x\``);
  assert.equal(paste('`x`', [0, 3]).doc.toString(), `[\`x\`](${url})`);
  assert.equal(
    paste('```js\n\n```', [6, 6]).doc.toString(),
    '```js\n' + url + '\n```',
  );
  assert.equal(paste('```js\n', [6, 6]).doc.toString(), '```js\n' + url);
  assert.equal(paste('    code', [8, 8]).doc.toString(), '    code' + url);
  assert.equal(
    paste('```js\n\n```', [10, 10]).doc.toString(),
    '```js\n\n```' + link,
  );
  assert.equal(paste('[a](b)', [6, 6]).doc.toString(), '[a](b)' + link);
});

test('pasting anywhere inside a link overwrites only the selected range, including the entire label', () => {
  assert.equal(paste('[label](old)', [1, 6]).doc.toString(), `[${url}](old)`);
  assert.equal(
    paste('[label](old)', [2, 4]).doc.toString(),
    `[l${url}el](old)`,
  );
  assert.equal(paste('[label]()', [3, 3]).doc.toString(), `[la${url}bel]()`);
  assert.equal(paste('[]()', [1, 1]).doc.toString(), `[${url}]()`);
  assert.equal(
    paste('[a [b] c]()', [10, 10]).doc.toString(),
    `[a [b] c](${url})`,
  );
  assert.equal(
    paste('[![alt](img.png)](old)', [1, 16]).doc.toString(),
    `[${url}](old)`,
  );
});

test('selecting a complete link builds a new link and undo restores the old label and title', () => {
  const old = '[**label**](old "title")';
  const { view, send } = editor(old + ' next');
  view.dispatch({ selection: { anchor: 0, head: old.length } });
  expect(send()).toBe(link + ' next');
  expect(view.state.selection.main.head).toBe(link.length);
  expect(undo(view)).toBe(true);
  expect(view.state.doc.toString()).toBe(old + ' next');
});

test('code and link interiors preserve plain clipboard text exactly', () => {
  for (const doc of ['[label](old)', '`label`', '```js\nlabel\n```']) {
    const { view, send } = editor(doc);
    const anchor = doc.indexOf('label');
    view.dispatch({ selection: { anchor, head: anchor + 5 } });
    const plain = '  https://example.com/(  ';
    expect(send(plain, '<a href="https://other.example">Other</a>')).toBe(
      doc.replace('label', plain),
    );
  }
  for (const value of [
    'https://example.com/Foo_(bar)',
    'https://example.com/(',
    'https://example.com/)',
  ]) {
    const { view, send } = editor('[a]()');
    view.dispatch({ selection: { anchor: 4 } });
    expect(send(value)).toBe(`[a](${value})`);
  }
});

test('a single HTML anchor supplies the label and href unless text is selected', () => {
  const html = `<a href="${url}"><b>Title</b></a>`;
  expect(editor('').send('Title', html)).toBe(`[Title](${url})`);
  expect(editor('').send('', `<a href="${url}"></a>`)).toBe(link);
  expect(editor('').send('Prefix Title', 'Prefix ' + html)).toBe(
    'Prefix Title',
  );
  const { view, send } = editor('label');
  view.dispatch({ selection: { anchor: 0, head: 5 } });
  expect(send('Title', html)).toBe(`[label](${url})`);
});

test('ordinary and multiline text stay plain and generated destinations handle parentheses', () => {
  for (const text of ['Roaming Times', url + '\n' + url])
    expect(pasteClipboard(text)).toBe(text);
  expect(pasteClipboard('https://example.com/path(test)')).toBe(
    '[example.com/path(test)](<https://example.com/path(test)>)',
  );
});

test('Shift bypasses rich and plain URL handling for either paste shortcut', () => {
  for (const fileType of ['md', 'ts']) {
    for (const modifier of ['metaKey', 'ctrlKey']) {
      const { view, content, send } = editor('selected', {
        fileType,
      });
      view.dispatch({ selection: { anchor: 0, head: 8 } });
      content.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'V',
          shiftKey: true,
          [modifier]: true,
          bubbles: true,
        }),
      );
      expect(send('', '<a href="other">Rich</a>')).toBe('selected');
      expect(send(url, '<a href="other">Rich</a>')).toBe(url);
    }
  }
});

test('release, focus loss, an unshifted keydown and a context menu restore normal paste', () => {
  for (const reset of ['keyup', 'blur', 'keydown', 'contextmenu']) {
    const { content, send } = editor('');
    content.dispatchEvent(
      new KeyboardEvent('keydown', { shiftKey: true, bubbles: true }),
    );
    content.dispatchEvent(
      new KeyboardEvent(reset, { shiftKey: false, bubbles: true }),
    );
    expect(send()).toBe(link);
  }
});

test('switching the file type on a mounted editor controls both caret and selected text paste', () => {
  const { view, render, send } = editor('label', { fileType: 'ts' });
  view.dispatch({ selection: { anchor: 0, head: 5 } });
  expect(send()).toBe(url);
  expect(undo(view)).toBe(true);
  render({ fileType: 'md' });
  expect(send()).toBe(`[label](${url})`);
  expect(undo(view)).toBe(true);
  render({ fileType: 'ts' });
  view.dispatch({ selection: { anchor: 5 } });
  expect(send()).toBe('label' + url);
});

test('file type defaults cover Markdown, plain text and unknown documents', () => {
  for (const fileName of [
    'readme.MD',
    'post.mdx',
    'rules.mdc',
    'a.txt',
    'no-extension',
    undefined,
  ])
    expect(editor('', { fileName }).send()).toBe(link);
  for (const fileType of [
    '.md',
    'mdx',
    'mdc',
    'text/markdown',
    'text/plain',
    'plaintext',
    'unknown',
  ])
    expect(editor('', { fileType }).send()).toBe(link);
  expect(editor('', { fileName: 'index.ts' }).send()).toBe(url);
  expect(
    editor('', { fileType: 'application/json', fileName: 'post.md' }).send(),
  ).toBe(url);
});

test('selecting a line keeps its trailing newline outside the generated link', () => {
  expect(paste('word\n', [0, 5]).doc.toString()).toBe(`[word](${url})\n`);
  expect(paste('[old](url)\n', [0, 11]).doc.toString()).toBe(link + '\n');
});

test('selecting only whitespace uses a generated label', () => {
  expect(paste(' ', [0, 1]).doc.toString()).toBe(link);
  expect(paste('\n', [0, 1]).doc.toString()).toBe(link + '\n');
  expect(paste('\n\n', [0, 2]).doc.toString()).toBe(link + '\n');
});
test('read-only documents never accept link or Shift paste', () => {
  const { content, send } = editor('keep', { readOnly: true });
  expect(send()).toBe('keep');
  content.dispatchEvent(
    new KeyboardEvent('keydown', { shiftKey: true, bubbles: true }),
  );
  expect(send()).toBe('keep');
});
