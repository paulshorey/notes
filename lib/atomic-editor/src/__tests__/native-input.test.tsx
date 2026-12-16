import { expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

it('opts an Android editor out of EditContext while other editors still use it', async () => {
  // CodeMirror reads the user agent when its module loads.
  const userAgent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android Chrome/133');
  class TestEditContext extends EventTarget {}
  vi.stubGlobal('EditContext', TestEditContext);

  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    const { AtomicCodeMirrorEditor } = await import('../AtomicCodeMirrorEditor');
    act(() => {
      root.render(
        <>
          <AtomicCodeMirrorEditor markdownSource="native" nativeInput />
          <AtomicCodeMirrorEditor markdownSource="standard" />
        </>,
      );
    });

    const [native, standard] = host.querySelectorAll<HTMLElement & {
      editContext?: EventTarget | null;
    }>('.cm-content');
    expect(native.getAttribute('contenteditable')).toBe('true');
    expect(native.editContext).toBeFalsy();
    expect(standard.editContext).toBeInstanceOf(TestEditContext);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    userAgent.mockRestore();
  }
});
