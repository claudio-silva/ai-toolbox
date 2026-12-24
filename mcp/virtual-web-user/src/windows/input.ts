import { basename, dirname } from 'node:path/win32';
import type { InputChannel } from '../chrome/cdp-input.ts';
import { between } from '../clock.ts';
import { StopError } from '../errors.ts';
import type { InputContext, InputDriver, Key, PathPoint } from '../input/driver.ts';
import { planPath } from '../input/path.ts';
import type { Point } from '../protocol.ts';
import type { Desktop } from './desktop.ts';
import { absolute, samePlace, toPage, toScreen, type Geometry } from './geometry.ts';
import { Keyboard, Scan, VK_A, type Stroke } from './keyboard.ts';
import type { Watch } from './machine.ts';
import { buttonDown, keyDown, moveTo, releaseAll, releaseSlot, turnWheel, unicode } from './send.ts';
import { KEYS, READY, Slot } from './shared.ts';
import type { Emission } from './win32.ts';

/** A notch of the wheel, which scrolls 100 CSS pixels with the settings that Windows comes with. */
const NOTCH = { units: 120, pixels: 100 };
/** A path starts closer than this to where the pointer is, unless it was planned without knowing it. In CSS pixels. */
const FIRST_STEP = 40;
/** How long a window may take to open, to close, or to get the focus. */
const WINDOW_MS = { open: 8000, other: 5000, raise: 2000 };
/** The name box of the file window drops what exceeds this, and Chrome then receives fewer files without any error. */
const NAME_BOX_LIMIT = 255;

const REFUSED = 'Windows refused the input, as it does while a window with more privileges has the focus';
const USER_ACTED = 'the user is using the machine';
const isSame = (one: Point, other: Point) => one.x === other.x && one.y === other.y;

const KEY: Record<Exclude<Key, 'SelectAll'>, { scan: number; shift?: boolean }> = {
  Tab: { scan: Scan.Tab },
  Escape: { scan: Scan.Escape },
  ArrowDown: { scan: Scan.Down },
  ArrowUp: { scan: Scan.Up },
  Delete: { scan: Scan.Delete },
  ShiftEnter: { scan: Scan.Enter, shift: true },
};

/**
 * The mouse and the keyboard of the machine, which the user shares. Before every event it confirms that the user is not
 * there and that the window of Chrome has the focus and has not moved. What it holds is written where the thread that
 * watches the user can release it.
 */
export class WindowsInput implements InputDriver {
  readonly kind = 'windows';
  private readonly channel: InputChannel;
  private readonly desktop: Desktop;
  private readonly watch: Watch;
  private readonly mark: number;
  private readonly keyboard: Keyboard;
  /** The window of the tab, once it is known. */
  private window: number | null = null;
  /** Where the page was the last time that it was measured. */
  private geometry: Geometry | null = null;
  /** Chrome was asked to show the tab in that window. */
  private isShown = false;
  /** Where the pointer was confirmed. */
  private confirmed: Point | null = null;
  /** The time that Windows gave to the last event of the service in this session. */
  private last: number | null = null;

  constructor(channel: InputChannel, desktop: Desktop, watch: Watch, mark: number) {
    this.channel = channel;
    this.desktop = desktop;
    this.watch = watch;
    this.mark = mark;
    this.keyboard = new Keyboard(desktop);
  }

  accepts(): boolean {
    return true;
  }

  obstacle(): string | null {
    const { desktop, window } = this;
    if (window !== null && desktop.foreground() === window) return null;
    return desktop.isFullScreenInFront(window) ? 'a window occupies the whole screen, and the window of Chrome would cover it' : null;
  }

  async position(): Promise<Point | null> {
    this.window ??= await this.findWindow();
    if (this.desktop.isMinimised(this.window) || this.desktop.pageAreas(this.window).length === 0) return null;
    return toPage(await this.measure(), this.desktop.cursor());
  }

  async move(context: InputContext, path: readonly PathPoint[]): Promise<void> {
    this.confirmed = null;
    const geometry = await this.bringToFront(context);
    const from = toPage(geometry, this.desktop.cursor());
    const [first] = path;
    // It may have been away from the page, or gone to the title bar just now.
    const back = first && Math.hypot(first.x - from.x, first.y - from.y) > FIRST_STEP ? planPath(from, first, context.random) : [];
    await this.follow(context, [...back, ...path].map((point) => ({ ...toScreen(geometry, point), wait: point.wait })), () => this.requireFocus(geometry));
  }

  async confirm(_context: InputContext, at: Point): Promise<void> {
    const geometry = await this.measure();
    this.requireFocus(geometry);
    const point = toScreen(geometry, at);
    this.requirePointer(geometry, point);
    this.confirmed = point;
  }

  press(context: InputContext): Promise<void> {
    context.guard();
    const { geometry, confirmed } = this;
    if (!geometry || !confirmed) throw new Error('nothing can be pressed before confirming where the pointer is');
    this.confirmed = null;
    this.requireFocus(geometry);
    this.requirePointer(geometry, confirmed);
    this.hold(Slot.Button, this.desktop.primaryButton(), buttonDown);
    return Promise.resolve();
  }

  release(): Promise<void> {
    releaseAll(this.watch.shared, this.send);
    return Promise.resolve();
  }

  async wheel(context: InputContext, deltaY: number): Promise<void> {
    // Whoever scrolls has not moved the pointer, which is what puts the window in front, and may take it away from here.
    const at = this.desktop.cursor();
    const geometry = await this.bringToFront(context);
    if (!isSame(this.desktop.cursor(), at)) await this.follow(context, this.pathTo(context, at), () => this.requireFocus(geometry));
    context.guard();
    this.requireFocus(geometry);
    this.requirePointer(geometry, this.desktop.cursor());
    this.emit([turnWheel(-Math.round((deltaY * NOTCH.units) / NOTCH.pixels))]);
  }

  async key(context: InputContext, key: Key): Promise<void> {
    await this.focusForKeys(context);
    if (key === 'SelectAll') return this.stroke(context, this.desktop.scanOf(VK_A, this.desktop.layout()), [Scan.Ctrl]);
    const { scan, shift } = KEY[key];
    return this.stroke(context, scan, shift ? [Scan.Shift] : []);
  }

  /** The time that the keys stay down fits in the interval that the caller measures from one character to the next. */
  async type(context: InputContext, character: string): Promise<void> {
    await this.focusForKeys(context);
    await this.write(context, character);
  }

  async chooseFiles(context: InputContext, open: () => Promise<void>, files: readonly string[]): Promise<void> {
    const folder = dirname(files[0]!);
    const names = files.map((file) => `"${basename(file)}"`).join(' ');
    if (files.some((file) => dirname(file) !== folder)) throw new StopError('unsupported', 'two of the files have the same name, and the file window of Windows only accepts files of one folder');
    if (names.length > NAME_BOX_LIMIT) throw new StopError('unsupported', `the names of the files have ${names.length} characters together, and the file window of Windows accepts ${NAME_BOX_LIMIT}; upload fewer at a time`);
    if (folder.length > NAME_BOX_LIMIT) throw new StopError('unsupported', 'the path of the folder with the files is too long for the file window of Windows');
    const { window } = await this.measure();
    const { desktop } = this;
    await open();
    const fileWindow = await this.until(context, 'the file window did not open', WINDOW_MS.open, () => desktop.fileWindow(window));
    try {
      await this.fillFileWindow(context, fileWindow, folder, names);
    } catch (error) {
      // If the user is there it stays open, because they may be looking at it.
      if (!(error instanceof StopError && error.reason === 'user_active')) desktop.close(fileWindow);
      throw error;
    }
    await this.until(context, 'Chrome did not get the focus back', WINDOW_MS.other, () => desktop.foreground() === window);
  }

  private async fillFileWindow(context: InputContext, fileWindow: number, folder: string, names: string): Promise<void> {
    const { desktop } = this;
    const focus = () => {
      if (desktop.foreground() !== fileWindow) this.prevented('expect_failed', 'the file window lost the focus');
    };
    await this.until(context, 'the file window did not get the focus', WINDOW_MS.other, () => desktop.foreground() === fileWindow);
    const box = await this.until(context, 'the file window has no box for the name', WINDOW_MS.other, () => desktop.fileNameBox(fileWindow));
    await context.pause(between(context.random, [250, 500]));
    const fill = async (text: string) => {
      // It may have the last name that was used.
      if (desktop.textOf(box) !== '') await this.stroke(context, desktop.scanOf(VK_A, desktop.layout()), [Scan.Ctrl], focus);
      for (const character of text) {
        await this.write(context, character, focus);
        await context.pause(between(context.random, [10, 40]));
      }
      await this.until(context, 'the file window did not receive the whole text', WINDOW_MS.other, () => desktop.textOf(box) === text);
    };
    // The folder first, because names with their paths would soon exceed the limit.
    const isThere = () => desktop.addressOf(fileWindow).some((address) => address.endsWith(` ${folder}`));
    if (!isThere()) {
      await fill(folder);
      await this.stroke(context, Scan.Enter, [], focus);
      await this.until(context, 'the file window did not enter the folder of the files', WINDOW_MS.other, isThere);
      await context.pause(between(context.random, [150, 300]));
    }
    await fill(names);
    await this.stroke(context, Scan.Enter, [], focus);
    await this.until(context, 'the file window did not close', WINDOW_MS.other, () => !desktop.isOpen(fileWindow));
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
    this.window = null;
    this.isShown = false;
    this.geometry = null;
    this.confirmed = null;
    this.last = null;
  }

  // The window

  /** Finds the page on the screen. Windows knows its exact area, so the bars of Chrome need no special treatment. */
  private async measure(): Promise<Geometry> {
    const { desktop } = this;
    this.window ??= await this.findWindow();
    const { window } = this;
    if (desktop.isMinimised(window)) return this.unavailable('it is minimised');
    // What is being dragged could end anywhere else.
    if (this.geometry && this.isHolding() && !this.isWhereItWas(this.geometry)) return this.unavailable('it moved, or the screen changed');
    const { layoutViewport, cssLayoutViewport } = await this.channel.measure();
    const { clientWidth, clientHeight } = layoutViewport;
    // Another one may belong to a side panel. The bars of the page are inside the area, and not in the size that Chrome reports.
    const areas = desktop.pageAreas(window).filter(({ width, height }) => Math.abs(width - clientWidth) <= 40 && Math.abs(height - clientHeight) <= 40);
    const frame = desktop.frameOf(window);
    if (areas.length !== 1 || !frame) return this.unavailable('the page is not visible in it');
    this.geometry = { window, frame, screen: desktop.screen(), area: areas[0]!, scale: clientWidth / cssLayoutViewport.clientWidth };
    return this.geometry;
  }

  private unavailable(why: string): never {
    return this.prevented('moved', `the window of Chrome cannot be used: ${why}`);
  }

  /** What prevents the input may be the work of the user, whose touch takes the focus before the watch notices it. */
  private prevented(reason: 'moved' | 'covered' | 'expect_failed', detail: string): never {
    this.compareTimes();
    if (this.watch.userActed()) throw new StopError('user_active', USER_ACTED);
    throw new StopError(reason, detail);
  }

  private async findWindow(): Promise<number> {
    const { desktop } = this;
    const windows = desktop.pageWindows(await this.channel.browserProcess());
    if (windows.length === 1) return windows[0]!;
    if (windows.length === 0) return this.unavailable('it is not on the screen, and the input of Windows needs a visible one');
    // The user may have others. Chrome measures them without the scale of Windows.
    const bounds = await this.channel.bounds();
    const same = windows.filter((window) => {
      const frame = desktop.frameOf(window);
      const scale = desktop.scaleOf(window);
      return frame && (['x', 'y', 'width', 'height'] as const).every((side) => Math.abs(frame[side] / scale - bounds[side]) <= 2);
    });
    return same.length === 1 ? same[0]! : this.unavailable('it has several windows, and the one with the page cannot be told from the others');
  }

  /**
   * Puts the window of Chrome in front and gives it the focus. Windows refuses the focus to a program that does not have
   * it, so this is done as a person would: by clicking an empty part of the title bar.
   */
  private async bringToFront(context: InputContext): Promise<Geometry> {
    const { desktop } = this;
    this.window ??= await this.findWindow();
    // A file window does not let Chrome receive anything. One can be left by an upload that was interrupted, even before
    // it opened, or by a click on a button of upload. The user, who has been away, has no use for it.
    const left = desktop.fileWindow(this.window);
    if (left !== null) {
      this.requireAway(context);
      desktop.close(left);
      await this.until(context, 'a file window that was open did not close', WINDOW_MS.other, () => !desktop.isOpen(left));
    }
    const obstacle = this.isHolding() ? null : this.obstacle();
    if (obstacle) return this.prevented('moved', obstacle);
    if (!this.isShown) {
      this.requireAway(context);
      await this.channel.send('Page.bringToFront', {});
      this.isShown = true;
    }
    const { window } = this;
    if (desktop.isMinimised(window)) {
      this.requireAway(context);
      desktop.restore(window);
      await this.until(context, 'the window of Chrome did not open again', WINDOW_MS.other, () => !desktop.isMinimised(window));
      await context.wait(300);
    }
    if (desktop.foreground() === window) return this.measure();
    if (this.isHolding()) return this.unavailable('it lost the focus');
    this.requireAway(context);
    desktop.raise(window);
    let title = desktop.emptyTitle(window);
    for (let waited = 0; !title && waited < WINDOW_MS.raise; waited += 50) {
      await context.wait(50);
      context.guard();
      title = desktop.emptyTitle(window);
    }
    const frame = desktop.frameOf(window);
    if (!title || !frame) return this.unavailable('it does not have the focus, and other windows cover its title bar');
    const place = { window, frame, screen: desktop.screen() };
    const isStill = () => {
      if (!this.isWhereItWas(place)) this.unavailable('it moved');
    };
    await this.follow(context, this.pathTo(context, title), isStill);
    context.guard();
    isStill();
    // The rest of the window belongs to the page and to the buttons of Chrome.
    if (!isSame(desktop.cursor(), title)) return this.unavailable('the pointer is not where it was left');
    if (desktop.windowAt(title) !== window) return this.unavailable('another window covers its title bar');
    this.hold(Slot.Button, desktop.primaryButton(), buttonDown);
    await context.pause(between(context.random, [45, 130])).finally(() => this.release());
    await this.until(context, 'the window of Chrome did not get the focus', WINDOW_MS.other, () => desktop.foreground() === window);
    // Chrome hides the page while other windows cover it, and may show it again only when it has the focus.
    await this.until(context, 'Chrome did not show the page again', WINDOW_MS.other, () => desktop.pageAreas(window).length > 0);
    return this.measure();
  }

  private isWhereItWas({ window, frame, screen }: Pick<Geometry, 'window' | 'frame' | 'screen'>): boolean {
    const now = this.desktop.frameOf(window);
    return now !== null && samePlace(now, frame) && samePlace(this.desktop.screen(), screen);
  }

  private requireFocus(geometry: Geometry): void {
    if (this.desktop.foreground() !== geometry.window) this.unavailable('it lost the focus');
    if (!this.isWhereItWas(geometry)) this.unavailable('it moved, or the screen changed');
  }

  /** Remote access may move the pointer when it connects, without any event. */
  private requirePointer({ window, area }: Geometry, at: Point): void {
    const cursor = this.desktop.cursor();
    if (!isSame(cursor, at)) this.prevented('moved', 'the pointer is not where it was left');
    const isInside = at.x >= area.x && at.y >= area.y && at.x < area.x + area.width && at.y < area.y + area.height;
    if (!isInside || this.desktop.windowAt(at) !== window) this.prevented('covered', 'another window covers that part of the page');
  }

  private async focusForKeys(context: InputContext): Promise<void> {
    const geometry = this.geometry ?? (await this.measure());
    context.guard();
    this.requireFocus(geometry);
  }

  private async until<T>(context: InputContext, failure: string, ms: number, ready: () => T): Promise<NonNullable<Exclude<T, false>>> {
    for (let waited = 0; ; waited += 30) {
      context.guard();
      const found = ready();
      if (found !== null && found !== false) return found as NonNullable<Exclude<T, false>>;
      if (waited >= ms) throw new StopError('expect_failed', failure);
      await context.wait(30);
    }
  }

  // Events

  /** From where the pointer is to a point of the screen. */
  private pathTo(context: InputContext, to: Point): PathPoint[] {
    return planPath(this.desktop.cursor(), to, context.random).map(({ x, y, wait }) => ({ x: Math.round(x), y: Math.round(y), wait }));
  }

  private async follow(context: InputContext, path: readonly PathPoint[], check: () => void): Promise<void> {
    let last = this.desktop.cursor();
    for (const { x, y, wait } of path) {
      await context.pause(wait);
      context.guard();
      check();
      if (x === last.x && y === last.y) continue;
      this.emit([moveTo(absolute({ x, y }, this.desktop.screen()))], undefined, undefined, last);
      last = { x, y };
    }
  }

  /** One character: with the keys of the layout in use or, when it has none for it, whole and without a key. */
  private async write(context: InputContext, character: string, check = this.stillFocused): Promise<void> {
    const strokes = this.keyboard.strokesFor(character, this.desktop.layout(), this.desktop.capsLock());
    if (!strokes) {
      context.guard();
      check();
      this.emit(unicode(character));
      return;
    }
    for (const [index, { scan, shift, altGr }] of strokes.entries()) {
      if (index > 0) await context.pause(between(context.random, [10, 25]));
      await this.stroke(context, scan, [...(shift ? [Scan.Shift] : []), ...(altGr ? [Scan.AltGr] : [])], check);
    }
  }

  private readonly stillFocused = (): void => this.requireFocus(this.geometry!);

  private async stroke(context: InputContext, scan: Stroke['scan'], modifiers: readonly number[], check = this.stillFocused): Promise<void> {
    const held: number[] = [];
    try {
      for (const key of [...modifiers, scan]) {
        if (held.length > 0) await context.pause(between(context.random, [8, 20]));
        context.guard();
        check();
        held.push(this.hold(this.freeKey(), key, keyDown));
      }
      await context.pause(between(context.random, [20, 45]));
    } finally {
      for (const slot of held.toReversed()) releaseSlot(this.watch.shared, slot, this.send);
    }
  }

  private freeKey(): number {
    const { slots } = this.watch.shared;
    const index = Array.from({ length: KEYS }, (_, key) => Slot.Keys + key).find((slot) => Atomics.load(slots, slot) === 0);
    if (index === undefined) throw new Error('too many keys are held');
    return index;
  }

  private isHolding(): boolean {
    const { slots } = this.watch.shared;
    return slots.subarray(Slot.Button, Slot.Keys + KEYS).some((held) => held !== 0);
  }

  /** Presses something and returns its slot, from which any thread can release it. */
  private hold(slot: number, what: number, down: (what: number) => Emission): number {
    const { slots } = this.watch.shared;
    this.emit([down(what)], () => Atomics.store(slots, slot, what), () => {
      // Another program can delay the press while the watch already releases it, which would leave it down for good.
      // It has been delivered by now, so this release comes after it; if it was not needed, it does no harm.
      Atomics.store(slots, slot, what);
      releaseSlot(this.watch.shared, slot, this.send);
    });
    return slot;
  }

  /** `from` is where a movement starts. */
  private emit(events: readonly Emission[], before = () => {}, undo = () => {}, from: Point | null = null): void {
    const { slots } = this.watch.shared;
    this.compareTimes();
    this.requireNobody();
    before();
    const seen = Atomics.load(slots, Slot.Seen);
    if (!this.send(events)) {
      undo();
      throw new StopError('moved', REFUSED);
    }
    if (Atomics.load(slots, Slot.Pending) === 1) undo();
    this.requireNobody();
    // Windows calls the watch before it ends the call that sends. If it missed this, it would miss the user as well.
    // Only these events count: one that was missed before, such as a release while the user arrived, says nothing about
    // now, and each new event proves again that the watch works.
    if (((Atomics.load(slots, Slot.Seen) - seen) | 0) >= events.length) return;
    // The user may have arrived since the last line but one.
    this.requireNobody();
    // Windows does not always admit that it refused. Then nothing happened, and there was nothing to see.
    if (from && isSame(this.desktop.cursor(), from)) throw new StopError('moved', REFUSED);
    this.watch.fail(new Error('the watch does not see the events of the service'));
    throw new StopError('user_active', 'the user can no longer be detected');
  }

  private readonly send = (events: readonly Emission[]): boolean => {
    const { slots } = this.watch.shared;
    this.compareTimes();
    const seen = Atomics.load(slots, Slot.Seen);
    const isSent = this.desktop.send(events, this.mark);
    this.last = this.desktop.lastInputTick();
    // The time of the user, who arrived after the event and before it was read.
    if (Atomics.load(slots, Slot.Seen) !== seen && Atomics.load(slots, Slot.SeenAt) !== (this.last | 0)) this.arrived();
    return isSent;
  };

  /**
   * Touch and pens do not reach the watch, and the events of the service would hide the time that they leave. Between
   * two of its events nothing else changes that time, so any change comes from the user.
   */
  private compareTimes(): void {
    if (this.last !== null && this.desktop.lastInputTick() !== this.last) this.arrived();
  }

  /** It may be found by a release, after which nothing else asks, and the watch reports nothing new until somebody has dealt with it. */
  private arrived(): void {
    Atomics.store(this.watch.shared.slots, Slot.Pending, 1);
    setImmediate(() => this.watch.userActed());
  }

  /** Before changing any window. The guard only knows of a user that was already dealt with. */
  private requireAway(context: InputContext): void {
    context.guard();
    this.compareTimes();
    this.requireNobody();
  }

  private requireNobody(): void {
    const { slots } = this.watch.shared;
    if (this.watch.userActed()) throw new StopError('user_active', USER_ACTED);
    if (Atomics.load(slots, Slot.Watch) !== READY) throw new StopError('user_active', 'the user can no longer be detected');
  }
}
