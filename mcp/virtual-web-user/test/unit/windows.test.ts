import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import type { InputChannel } from '../../src/chrome/cdp-input.ts';
import type { InputContext } from '../../src/input/driver.ts';
import type { Point } from '../../src/protocol.ts';
import type { Desktop } from '../../src/windows/desktop.ts';
import { WindowsInput } from '../../src/windows/input.ts';
import { Keyboard, Scan, type Layouts, type Stroke } from '../../src/windows/keyboard.ts';
import type { Watch } from '../../src/windows/machine.ts';
import { originOf } from '../../src/windows/origin.ts';
import { StopError } from '../../src/errors.ts';
import { releaseAll } from '../../src/windows/send.ts';
import { createShared, FAILED, READY, Slot } from '../../src/windows/shared.ts';
import { TickCheck } from '../../src/windows/tick-check.ts';
import type { Emission } from '../../src/windows/win32.ts';
import { seeded } from '../support/clock.ts';

const MARK = 77;
const CHROME = 1;
const OTHER = 2;
const FILES = 3;
const A = 0x1e;
const DEAD = 0x28;

/** A keyboard with letters, a dead acute accent, and `€` in AltGr+E. The numbers of its keys are those of the letters. */
const layouts: Layouts = {
  scanOf: (key) => (key === 0xde ? DEAD : key === 0x41 ? A : key === 0x20 || (key >= 0x41 && key <= 0x5a) ? key : 0),
  write: (() => {
    let pending = false;
    return (key: number, _: number, state: Uint8Array) => {
      const wasPending = pending;
      pending = false;
      if (state[0x11]) return key === 0x45 ? { count: 1, text: '€' } : { count: 0, text: '' };
      if (key === 0xde) {
        pending = true;
        return { count: -1, text: '´' };
      }
      if (key === 0x20) return { count: 1, text: wasPending ? '´' : ' ' };
      const letter = String.fromCharCode(key + 32);
      const isCapital = Boolean(state[0x10]) !== Boolean(state[0x14]);
      if (wasPending && letter !== 'a') return { count: 2, text: `´${letter}` };
      const text = wasPending ? 'á' : letter;
      return { count: 1, text: isCapital ? text.toUpperCase() : text };
    };
  })(),
};

/** A screen of 4000 × 2000 at the scale of 150%, with the window of Chrome in the middle. `onSend` runs inside the call that sends. */
function machine() {
  const shared = createShared();
  const sent: Emission[][] = [];
  const failures: string[] = [];
  const state = { cursor: { x: 10, y: 10 }, front: CHROME, frame: { x: 500, y: 200, width: 3000, height: 1500 }, screen: { x: 0, y: 0, width: 4000, height: 2000 }, covered: false, isHidden: false, raised: 0, isFullScreen: false, capsLock: false, sees: true, tick: 0, touchAfter: 0, fileWindow: false, box: '', address: 'Address: C:\\Other', arrivals: 0, onSend: (() => {}) as (events: Emission[]) => void };
  const down = new Set<string>();
  const deliver = (events: readonly Emission[]) => {
    for (const event of events) {
      if ('mouse' in event) {
        const { flags, x = 0, y = 0 } = event.mouse;
        if (flags & 1) state.cursor = { x: Math.floor((x * 4000) / 65_536), y: Math.floor((y * 2000) / 65_536) };
        if (flags & 2) down.add('button');
        if (flags & 4) down.delete('button');
        if (flags & 4 && state.cursor.y < 260) [state.front, state.isHidden] = [CHROME, false];
      } else if (!(event.key.flags & 4)) down[event.key.flags & 2 ? 'delete' : 'add'](String((event.key.flags & 1 ? 0xe000 : 0) + event.key.scan));
    }
  };
  const desktop: Desktop = {
    ...layouts,
    send(events) {
      sent.push([...events]);
      state.onSend([...events]);
      deliver(events);
      if (state.sees) {
        Atomics.store(shared.slots, Slot.SeenAt, state.tick);
        Atomics.add(shared.slots, Slot.Seen, events.length);
      }
      if (state.touchAfter === sent.length) state.tick += 1;
      return true;
    },
    lastInputTick: () => state.tick,
    cursor: () => state.cursor,
    screen: () => state.screen,
    primaryButton: () => 1,
    foreground: () => state.front,
    windowAt: () => (state.covered ? OTHER : CHROME),
    pageWindows: () => [CHROME],
    // Chrome hides them while it is completely covered, and may show them again only when it has the focus.
    pageAreas: () => state.isHidden ? [] : [{ x: 500, y: 320, width: 3000, height: 1380 }],
    frameOf: () => state.frame,
    scaleOf: () => 1.5,
    isMinimised: () => false,
    restore: () => {},
    raise: () => void ([state.raised, state.covered] = [state.raised + 1, false]),
    isFullScreenInFront: () => state.isFullScreen,
    // Windows does not find a window that has another one in front of it as a dialog.
    emptyTitle: () => (state.fileWindow || state.covered ? null : { x: 2000, y: 220 }),
    layout: () => 1,
    capsLock: () => state.capsLock,
    fileWindow: () => (state.fileWindow ? FILES : null),
    fileNameBox: () => 4,
    textOf: () => state.box,
    addressOf: () => [state.address],
    isOpen: () => state.fileWindow,
    close: () => void ([state.fileWindow, state.front] = [false, CHROME]),
  };
  const watch: Watch = {
    shared,
    userActed: () => Atomics.exchange(shared.slots, Slot.Pending, 0) === 1 && (state.arrivals += 1) > 0,
    fail: ({ message }) => void failures.push(message),
  };
  Atomics.store(shared.slots, Slot.Watch, READY);
  const channel = { send: async () => ({}), measure: async () => ({ layoutViewport: { clientWidth: 2985, clientHeight: 1380 }, cssLayoutViewport: { clientWidth: 1990, clientHeight: 920 } }), browserProcess: async () => 9 } as unknown as InputChannel;
  const context: InputContext = { guard: () => {}, pause: async () => {}, wait: async () => {}, until: (work) => work, now: () => 0, random: seeded(3) };
  /** What the thread of the watch does when the user arrives. */
  const arrive = () => {
    Atomics.store(shared.slots, Slot.Pending, 1);
    releaseAll(shared, (events) => {
      sent.push([...events]);
      deliver(events);
      Atomics.add(shared.slots, Slot.Seen, events.length);
      return true;
    });
  };
  return { input: new WindowsInput(channel, desktop, watch, MARK), context, state, sent, failures, down, arrive, isPending: () => Atomics.load(shared.slots, Slot.Pending) === 1 };
}
const userIsThere = () => {
  throw new StopError('user_active', 'the user is there');
};
const at = (x: number, y: number) => [{ x, y, wait: 10 }];
const mouseFlags = (sent: Emission[][]) => sent.flat().flatMap((event) => ('mouse' in event ? [event.mouse.flags] : []));

describe('the pointer', () => {
  it('goes to the pixel that has the point of the page, from wherever it was, and clicks there', async () => {
    const m = machine();
    await m.input.move(m.context, at(100, 200));
    expect(m.state.cursor).toEqual({ x: 500 + 150, y: 320 + 300 });
    // It was at the corner of the screen, so it did not jump.
    expect(m.sent.length).toBeGreaterThan(10);
    await m.input.confirm(m.context, { x: 100, y: 200 });
    await m.input.press(m.context);
    await m.input.release();
    await m.input.release();
    expect(mouseFlags(m.sent).filter((flags) => !(flags & 1))).toEqual([2, 4]);
    expect(await m.input.position()).toEqual({ x: 100, y: 200 });
  });

  it('gives the focus to the window with one click in its title bar, and then goes to the page', async () => {
    const m = machine();
    m.state.front = OTHER;
    const clicks: Point[] = [];
    m.state.onSend = ([event]) => {
      if (event && 'mouse' in event && event.mouse.flags === 2) clicks.push(m.state.cursor);
    };
    await m.input.move(m.context, at(100, 200));
    expect(clicks).toEqual([{ x: 2000, y: 220 }]);
    expect(m.state.cursor).toEqual({ x: 650, y: 620 });
  });

  it('puts the window in front of the one that covers it, but not when the user is there or a program has the whole screen', async () => {
    const m = machine();
    Object.assign(m.state, { front: OTHER, covered: true, isHidden: true, isFullScreen: true });
    expect(await m.input.position()).toBeNull();
    await expect(m.input.move(m.context, at(100, 200))).rejects.toMatchObject({ reason: 'moved', message: expect.stringContaining('whole screen') });
    m.state.isFullScreen = false;
    await expect(m.input.move({ ...m.context, guard: userIsThere }, at(100, 200))).rejects.toMatchObject({ reason: 'user_active' });
    expect([m.state.raised, m.sent.length]).toEqual([0, 0]);
    await m.input.move(m.context, at(100, 200));
    expect([m.state.raised, m.state.front, m.state.cursor]).toEqual([1, CHROME, { x: 650, y: 620 }]);
  });

  it('closes a file window and obtains the focus also for a scroll, which returns to where the pointer was', async () => {
    const m = machine();
    await m.input.move(m.context, at(100, 200));
    Object.assign(m.state, { front: OTHER, fileWindow: true });
    m.state.onSend = () => expect(m.state.fileWindow).toBe(false);
    await m.input.wheel(m.context, 100);
    m.state.front = OTHER;
    await m.input.wheel(m.context, 100);
    expect(mouseFlags(m.sent).filter((flags) => flags === 0x0800)).toHaveLength(2);
    expect([m.state.front, m.state.cursor]).toEqual([CHROME, { x: 650, y: 620 }]);
  });

  it('does not click for the focus where somebody else took the pointer', async () => {
    const m = machine();
    m.state.front = OTHER;
    const context = { ...m.context, guard: () => void (m.state.cursor.x === 2000 && m.state.cursor.y === 220 && (m.state.cursor = { x: 900, y: 900 })) };
    await expect(m.input.move(context, at(100, 200))).rejects.toMatchObject({ reason: 'moved' });
    expect(mouseFlags(m.sent).every((flags) => flags & 1)).toBe(true);
  });

  it.each([
    ['somebody moved it without an event', 'moved', (m: ReturnType<typeof machine>) => void (m.state.cursor = { x: 651, y: 620 })],
    ['another window covers the page', 'covered', (m: ReturnType<typeof machine>) => void (m.state.covered = true)],
    ['another window has the focus', 'moved', (m: ReturnType<typeof machine>) => void (m.state.front = OTHER)],
    ['the window moved', 'moved', (m: ReturnType<typeof machine>) => void (m.state.frame = { ...m.state.frame, x: 400 })],
  ])('does not press when, after the confirmation, %s', async (_, reason, change) => {
    const m = machine();
    await m.input.move(m.context, at(100, 200));
    await m.input.confirm(m.context, { x: 100, y: 200 });
    change(m);
    await expect((async () => m.input.press(m.context))()).rejects.toMatchObject({ reason });
    expect(mouseFlags(m.sent).every((flags) => flags & 1)).toBe(true);
  });

  it('stops a drag when the resolution changes, without another movement', async () => {
    const m = machine();
    await m.input.move(m.context, at(100, 200));
    await m.input.confirm(m.context, { x: 100, y: 200 });
    await m.input.press(m.context);
    m.state.screen = { ...m.state.screen, width: 1920 };
    const before = m.sent.length;
    await expect(m.input.move(m.context, at(110, 210))).rejects.toMatchObject({ reason: 'moved' });
    expect(m.sent).toHaveLength(before);
    await m.input.release();
    expect([...m.down]).toEqual([]);
  });
});

describe('the user arrives', () => {
  it.each([
    ['before the press is delivered', false],
    ['after it', true],
  ])('while a capital letter is typed, %s: nothing stays held and nothing else is sent', async (_, isDelivered) => {
    const m = machine();
    let presses = 0;
    m.state.onSend = ([event]) => {
      if (event && 'key' in event && !(event.key.flags & 2) && (presses += 1) === 2 && !isDelivered) m.arrive();
    };
    const context = { ...m.context, pause: async () => void (isDelivered && presses === 2 && m.arrive()) };
    await expect(m.input.type(context, 'B')).rejects.toMatchObject({ reason: 'user_active' }).catch((error: unknown) => {
      // When everything had been pressed, what is left are only releases.
      if (!isDelivered) throw error;
    });
    expect([...m.down]).toEqual([]);
    const before = m.sent.length;
    m.arrive();
    await expect(m.input.type(m.context, 'B')).rejects.toMatchObject({ reason: 'user_active' });
    expect(m.sent).toHaveLength(before);
    expect(m.failures).toEqual([]);
  });

  it('counts as not noticed when the watch misses the events of the service', async () => {
    const m = machine();
    m.state.sees = false;
    await expect(m.input.move(m.context, at(100, 200))).rejects.toMatchObject({ reason: 'user_active' });
    expect(m.failures).toHaveLength(1);
    expect(m.sent).toHaveLength(1);
  });

  it('goes on after an event that the watch missed earlier, because each one proves again that it works', async () => {
    const m = machine();
    await m.input.move(m.context, at(100, 200));
    await m.input.confirm(m.context, { x: 100, y: 200 });
    await m.input.press(m.context);
    m.state.sees = false;
    await m.input.release();
    m.state.sees = true;
    await m.input.move(m.context, at(110, 210));
    expect(m.failures).toEqual([]);
  });

  it.each([['', CHROME], [' and takes the focus', OTHER]])('is noticed between two events of the service when a touch only changes the time of the last input%s', async (_, front) => {
    const m = machine();
    let pauses = 0;
    const context = { ...m.context, pause: async () => void ((pauses += 1) === 5 && ((m.state.tick += 1), (m.state.front = front))) };
    await expect(m.input.move(context, at(100, 200))).rejects.toMatchObject({ reason: 'user_active' });
    expect([m.sent.length, m.state.arrivals]).toEqual([4, 1]);
  });

  it('is noticed when the touch arrives before the time of an event of the service is read', async () => {
    const m = machine();
    m.state.touchAfter = 4;
    await expect(m.input.move(m.context, at(100, 200))).rejects.toMatchObject({ reason: 'user_active' });
    expect([m.sent.length, m.state.arrivals]).toEqual([4, 1]);
  });

  it('is reported when only a release notices the touch, in a drag and in the last click, so that later events are too', async () => {
    const m = machine();
    const press = async () => {
      await m.input.move(m.context, at(100, 200));
      await m.input.confirm(m.context, { x: 100, y: 200 });
      await m.input.press(m.context);
      m.state.tick += 1;
    };
    await press();
    await expect(m.input.move(m.context, at(120, 200))).rejects.toMatchObject({ reason: 'user_active' });
    await m.input.release();
    await new Promise(setImmediate);
    expect([m.isPending(), m.down.size, m.state.arrivals]).toEqual([false, 0, 2]);
    m.input.reset();
    await press();
    await m.input.release();
    await new Promise(setImmediate);
    expect([m.isPending(), m.down.size, m.state.arrivals]).toEqual([false, 0, 3]);
  });

  it('is noticed before any window is changed', async () => {
    const m = machine();
    await m.input.move(m.context, at(100, 200));
    Object.assign(m.state, { front: OTHER, covered: true, fileWindow: true, tick: 1 });
    await expect(m.input.move(m.context, at(120, 200))).rejects.toMatchObject({ reason: 'user_active' });
    expect([m.state.raised, m.state.fileWindow]).toEqual([0, true]);
  });

  it('is told from the service by the mark alone, except for the Ctrl of AltGr', () => {
    expect(originOf({ isKey: true, scan: A, mark: MARK }, MARK)).toBe('own');
    expect(originOf({ isKey: true, scan: 0x21d, mark: 0 }, MARK)).toBe('windows');
    for (const event of [{ isKey: true, scan: 0x1d, mark: 0 }, { isKey: false, scan: 0, mark: 0 }, { isKey: false, scan: 0, mark: 0xff515700 }]) expect(originOf(event, MARK)).toBe('user');
  });

  it('is noticed without an event only when the difference lasts, also when the counter starts again', () => {
    const last = 0xffff_fff0;
    const check = new TickCheck(last);
    expect([check.misses(last + 20), check.misses(100), check.misses(100), check.misses(100)]).toEqual([false, false, true, false]);
    // The event arrives after the check.
    expect(check.misses(300)).toBe(false);
    check.saw(300);
    expect(check.misses(300)).toBe(false);
  });
});

const plain = (scan: number, more: Partial<Stroke> = {}) => ({ scan, shift: false, altGr: false, ...more });

describe('the keyboard', () => {
  it('finds the keys of each character, with dead keys, AltGr, and Caps Lock', () => {
    const keyboard = new Keyboard(layouts);
    const keysOf = (character: string, capsLock = false) => keyboard.strokesFor(character, 1, capsLock);
    expect(keysOf('b')).toEqual([plain(0x42)]);
    expect(keysOf('B')).toEqual([plain(0x42, { shift: true })]);
    expect(keysOf('B', true)).toEqual([plain(0x42)]);
    expect(keysOf('€')).toEqual([plain(0x45, { altGr: true })]);
    expect(keysOf('a\u0301')).toEqual([plain(DEAD), plain(A)]);
    expect([keysOf('ç'), keysOf('👍')]).toEqual([null, null]);
  });

  it('enters a character without keys whole, in a single call', async () => {
    const m = machine();
    for (const character of ['ç', '👨‍👩‍👧']) await m.input.type(m.context, character);
    expect(m.sent.map((events) => events.filter((event) => 'key' in event && event.key.flags === 4).map((event) => ('key' in event ? String.fromCharCode(event.key.scan) : '')).join(''))).toEqual(['ç', '👨‍👩‍👧']);
  });
});

/** It behaves as the one of Windows: Enter goes to a folder or, with names, closes it. */
function open(m: ReturnType<typeof machine>) {
  m.state.fileWindow = true;
  m.state.front = FILES;
  m.state.box = 'old';
  m.state.onSend = (events) => {
    for (const event of events) {
      if (!('key' in event) || event.key.flags & 2) continue;
      if (m.down.has(String(Scan.Ctrl))) m.state.box = '';
      else if (event.key.flags & 4) m.state.box += String.fromCharCode(event.key.scan);
      else if (event.key.scan === Scan.Enter && m.state.box.startsWith('"')) [m.state.fileWindow, m.state.front] = [false, CHROME];
      else if (event.key.scan === Scan.Enter) [m.state.address, m.state.box] = [`Address: ${m.state.box}`, ''];
      else if (event.key.scan === A) m.state.box += 'a';
      else if (event.key.scan === 0x20) m.state.box += ' ';
      else if (event.key.scan !== Scan.Shift && event.key.scan !== Scan.Ctrl) m.state.box += String.fromCharCode(event.key.scan + (m.down.has(String(Scan.Shift)) ? 0 : 32));
    }
  };
}

describe('the file window', () => {
  const FOLDER = 'C:\\Fotos ç';

  it('receives the folder and then only the names', async () => {
    const m = machine();
    await m.input.chooseFiles(m.context, async () => open(m), [`${FOLDER}\\b 1.jpg`, `${FOLDER}\\c.jpg`]);
    expect(m.state).toMatchObject({ address: `Address: ${FOLDER}`, box: '"b 1.jpg" "c.jpg"', fileWindow: false });
  });

  it('is not opened for what it would lose', async () => {
    const m = machine();
    const asked: string[] = [];
    const choose = (files: string[]) => m.input.chooseFiles(m.context, async () => void asked.push('open'), files);
    await expect(choose([`${FOLDER}\\b.jpg`, `${FOLDER}\\repeated\\b.jpg`])).rejects.toMatchObject({ reason: 'unsupported' });
    await expect(choose(Array.from({ length: 30 }, (_, index) => `${FOLDER}\\photo-${index}.jpg`))).rejects.toMatchObject({ reason: 'unsupported' });
    expect(asked).toEqual([]);
  });

  it('does not block later work when it opens after the upload was given up', async () => {
    const m = machine();
    await expect(m.input.chooseFiles(m.context, async () => {}, [`${FOLDER}\\b.jpg`])).rejects.toMatchObject({ reason: 'expect_failed' });
    open(m);
    await m.input.move(m.context, at(100, 200));
    expect(m.state).toMatchObject({ fileWindow: false, front: CHROME });
  });

  it('is closed after a failure, but not while the user is there', async () => {
    for (const isUser of [false, true]) {
      const m = machine();
      const opens = async () => {
        open(m);
        const { onSend } = m.state;
        m.state.onSend = (events) => {
          onSend(events);
          if (m.sent.length !== 8) return;
          if (isUser) m.arrive();
          else m.state.front = OTHER;
        };
      };
      await expect(m.input.chooseFiles(m.context, opens, [`${FOLDER}\\b.jpg`])).rejects.toMatchObject({ reason: isUser ? 'user_active' : 'expect_failed' });
      expect(m.state.fileWindow).toBe(isUser);
      expect([...m.down]).toEqual([]);
    }
  });
});

describe('the installed program', () => {
  it.each([['watch', Slot.Watch], ['notice', Slot.Notice]] as const)('has the thread of the %s in its single file', (role, slot) => {
    const shared = createShared();
    void new Worker(fileURLToPath(new URL('../../dist/virtual-web-user.cjs', import.meta.url)), { workerData: { virtualWebUser: role, shared }, stderr: true }).on('error', () => {});
    // As the service does, without letting anything else run. Outside Windows the thread starts, and reports that it cannot work.
    Atomics.wait(shared.slots, slot, 0, 10_000);
    expect(Atomics.load(shared.slots, slot)).toBe(process.platform === 'win32' ? READY : FAILED);
  });
});
