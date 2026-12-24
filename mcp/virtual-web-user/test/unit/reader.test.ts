import { describe, expect, it } from 'vitest';
import { readPage } from '../../src/chrome/reader.ts';
import type { Tab } from '../../src/chrome/tab.ts';

const ANSWERS: Record<string, unknown> = {
  'DOM.getDocument': { root: { nodeId: 1 } },
  'Accessibility.getFullAXTree': { nodes: [] },
  'DOMSnapshot.captureSnapshot': { documents: [{ title: 0 }], strings: ['Page'] },
  'Page.getLayoutMetrics': { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1, clientHeight: 1 }, cssContentSize: { height: 1 } },
  'Page.getFrameTree': { frameTree: { frame: { id: 'main', url: 'http://127.0.0.1/' } } },
};

/** A page where something happens during every command. */
function changing(happens: (tab: { version: number; contentVersion: number }, sent: number) => void) {
  const tab = {
    root: null,
    document: 'd',
    url: 'http://127.0.0.1/',
    version: 0,
    contentVersion: 0,
    sent: 0,
    send(method: string) {
      tab.sent += 1;
      happens(tab, tab.sent);
      return Promise.resolve(ANSWERS[method]);
    },
  };
  return { tab, read: () => readPage(tab as unknown as Tab, [], () => true) };
}

describe('a page that changes while it is read', () => {
  it('is read again until it is coherent', async () => {
    const { tab, read } = changing((page, sent) => {
      if (sent > 20) return;
      page.version += 1;
      page.contentVersion += 1;
    });
    expect(await read()).toMatchObject({ title: 'Page' });
    expect(tab.sent).toBeGreaterThan(20);
  });

  it('is refused when it never stops, instead of joining parts of different moments', async () => {
    const { read } = changing((page) => {
      page.version += 1;
      page.contentVersion += 1;
    });
    await expect(read()).rejects.toMatchObject({ reason: 'unsupported' });
  });

  it('is read when what never stops is only an animation', async () => {
    const { read } = changing((page) => (page.version += 1));
    expect(await read()).toMatchObject({ title: 'Page' });
  });
});
