import { StopError } from '../errors.ts';
import type { InputContext, InputDriver, Key, PathPoint } from '../input/driver.ts';
import type { Point, Rect } from '../protocol.ts';
import type { Params } from './connection.ts';
import type { InputMethod } from './methods.ts';

/** The way to the page that the gate opens only while an action or a reading motion is in progress. */
export interface InputChannel {
  send(method: InputMethod, params: Params): Promise<unknown>;
  once(event: string, listener: (params: Params) => void): void;
  /** The size of the page in physical and in CSS pixels. */
  measure(): Promise<{ layoutViewport: Size; cssLayoutViewport: Size }>;
  /** The number of the process that has the windows of Chrome. */
  browserProcess(): Promise<number>;
  /** The place of the window of the page, as Chrome measures it. */
  bounds(): Promise<Rect>;
}

interface Size {
  clientWidth: number;
  clientHeight: number;
}

const KEYS: Record<Key, Params> = {
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
  ShiftEnter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', modifiers: 8 },
  SelectAll: { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2, commands: ['selectAll'] },
};

/** Physical key of a character, when it has an obvious one. */
function physicalKey(character: string): Params {
  if (/^[a-z]$/i.test(character)) return { code: `Key${character.toUpperCase()}`, windowsVirtualKeyCode: character.toUpperCase().charCodeAt(0) };
  if (/^\d$/.test(character)) return { code: `Digit${character}`, windowsVirtualKeyCode: character.charCodeAt(0) };
  if (character === ' ') return { code: 'Space', windowsVirtualKeyCode: 32 };
  return {};
}

/** Input through the DevTools Protocol. Pages could tell it from a real mouse, so among strict sites it only serves simulated ones. */
export class CdpInput implements InputDriver {
  readonly kind = 'cdp';
  private readonly channel: InputChannel;
  private at: Point | null = null;
  private down = false;

  constructor(channel: InputChannel) {
    this.channel = channel;
  }

  accepts(site: { simulated: boolean; general?: unknown }): boolean {
    return site.simulated || site.general !== undefined;
  }

  position(): Promise<Point | null> {
    return Promise.resolve(this.at);
  }

  async move(context: InputContext, path: readonly PathPoint[]): Promise<void> {
    const sent: Promise<unknown>[] = [];
    try {
      for (const { x, y, wait } of path) {
        await context.pause(wait);
        context.guard();
        this.at = { x, y };
        // Chrome answers once per frame; waiting for each answer would distort the rhythm of the path.
        sent.push(this.mouse('mouseMoved', this.down ? { button: 'left', buttons: 1 } : {}));
      }
    } finally {
      await Promise.all(sent);
    }
  }

  confirm(_context: InputContext, at: Point): Promise<void> {
    if (this.at?.x !== at.x || this.at.y !== at.y) return Promise.reject(new Error('the pointer is not where it was left'));
    return Promise.resolve();
  }

  async press(context: InputContext): Promise<void> {
    context.guard();
    this.down = true;
    await this.mouse('mousePressed', { button: 'left', buttons: 1, clickCount: 1 });
  }

  async release(): Promise<void> {
    if (!this.down) return;
    this.down = false;
    await this.mouse('mouseReleased', { button: 'left', buttons: 0, clickCount: 1 });
  }

  async wheel(context: InputContext, deltaY: number): Promise<void> {
    context.guard();
    await this.mouse('mouseWheel', { deltaX: 0, deltaY });
  }

  async key(context: InputContext, key: Key): Promise<void> {
    context.guard();
    // Without a text, a key writes nothing.
    await this.channel.send('Input.dispatchKeyEvent', { type: KEYS[key].text === undefined ? 'rawKeyDown' : 'keyDown', ...KEYS[key] });
    const { commands: _, text: __, ...up } = KEYS[key];
    await this.channel.send('Input.dispatchKeyEvent', { type: 'keyUp', ...up });
  }

  async type(context: InputContext, character: string): Promise<void> {
    context.guard();
    // No single key writes these: they come from an emoji panel or from an input method, without key events.
    if (/^\p{Cc}$/u.test(character) || [...character].length > 1) {
      await this.channel.send('Input.insertText', { text: character });
      return;
    }
    const key = { key: character, ...physicalKey(character) };
    await this.channel.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key, text: character });
    await this.channel.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  }

  async chooseFiles(context: InputContext, open: () => Promise<void>, files: readonly string[]): Promise<void> {
    context.guard();
    await this.channel.send('Page.setInterceptFileChooserDialog', { enabled: true });
    try {
      const opened: Params[] = [];
      this.channel.once('Page.fileChooserOpened', (params) => opened.push(params));
      await open();
      for (let waited = 0; opened.length === 0; waited += 50) {
        if (waited >= 5000) throw new StopError('expect_failed', 'the file chooser did not open');
        await context.wait(50);
      }
      context.guard();
      await this.channel.send('DOM.setFileInputFiles', { files, backendNodeId: opened[0]!.backendNodeId });
    } finally {
      await this.channel.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
    }
  }

  async navigate(context: InputContext, url: string): Promise<void> {
    context.guard();
    await this.channel.send('Page.navigate', { url });
  }

  async back(context: InputContext, entry: { id: number }): Promise<void> {
    context.guard();
    await this.channel.send('Page.navigateToHistoryEntry', { entryId: entry.id });
  }

  reset(): void {
    this.at = null;
    this.down = false;
  }

  private mouse(type: string, params: Params): Promise<unknown> {
    return this.channel.send('Input.dispatchMouseEvent', { type, ...this.at, ...params });
  }
}
