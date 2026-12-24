import { between, type Random } from './clock.ts';
import { StopError } from './errors.ts';
import type { InputContext, InputDriver, Key, PathPoint } from './input/driver.ts';
import { digestOf, isInside, planPath, pointIn } from './input/path.ts';
import { KEY_INTERVAL_MS, pressesOf } from './input/typing.ts';
import type { Page, PageNode } from './page/model.ts';
import { fromChrome } from './page/roles.ts';
import { called } from './page/target.ts';
import { quoted, sameText } from './page/text.ts';
import type { Point, Rect, Viewport } from './protocol.ts';

/** Fresh readings of one element, provided by the gate. */
export interface Eyes {
  box(id: number): Promise<Rect | null>;
  hit(point: Point): Promise<number | null>;
  element(id: number): Promise<{ role: string; name: string; disabled: boolean; focused: boolean; expanded: boolean } | null>;
  subtree(id: number): Promise<Map<number, { tag: string; role: string | null; parent: number | null }> | null>;
  viewport(): Promise<Viewport>;
}

/**
 * The decision to press, made again with the pointer already in place. It throws when it is not the same, and
 * returns a way to know, without asking Chrome, whether the page has changed since that reading.
 */
export type FinalCheck = () => Promise<() => boolean>;

export interface PointerRecord {
  point: { x: number; y: number; width: number; height: number };
  trajectory: string;
}

/** The least that is set aside before a key to confirm the focus. */
const CONFIRMING_MS = 50;
const CONTROLS = new Set(['BUTTON', 'A', 'LABEL', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY']);
const CONTROL_ROLES = new Set(['button', 'link', 'checkbox', 'switch', 'radio', 'textbox', 'combobox', 'menuitem', 'tab', 'option']);

const round = (value: number) => Math.round(value * 100) / 100;

/**
 * Mouse and keyboard during one action. Every operation goes through the context of the gate, so it stops with
 * the grant. A press is only possible right after confirming what is under the pointer, and a pressed button is
 * always released.
 */
export class Hand {
  /** An input that the page can react to was emitted. */
  acted = false;
  /** The input that carries the effect was emitted. */
  committed = false;
  pointer: PointerRecord | null = null;
  private readonly driver: InputDriver;
  private readonly context: InputContext;
  private readonly recovery: InputContext;
  private readonly eyes: Eyes;
  private readonly random: Random;
  private readonly onCommit: () => void;
  private confirmed: Point | null = null;
  private pressedAt: Point | null = null;
  private readonly travelled: PathPoint[] = [];

  constructor(driver: InputDriver, context: InputContext, recovery: InputContext, eyes: Eyes, onCommit: () => void) {
    this.driver = driver;
    this.context = context;
    this.recovery = recovery;
    this.eyes = eyes;
    this.random = context.random;
    this.onCommit = onCommit;
  }

  /** `commits` marks the click that carries an effect. */
  async click(node: PageNode, page: Page, check: FinalCheck, commits = false): Promise<void> {
    await this.aim(node, page);
    await this.decide(node, check);
    await this.press(commits);
    await this.recovery.pause(between(this.random, [45, 130]));
    await this.release();
  }

  /**
   * The last thing before pressing. The page is read again and the decision repeated; then what is under the pointer
   * is confirmed. If Chrome reported any change in between, both are repeated, so what remains unseen is a change
   * between the last answer of Chrome and the press.
   */
  private async decide(node: PageNode, check: FinalCheck): Promise<void> {
    const point = this.confirmed!;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const isCurrent = await check();
      const verdict = await this.confirm(node, point);
      if (verdict !== 'ok') throw verdict === 'moved' ? moved(node) : verdict;
      if (isCurrent()) return;
    }
    this.confirmed = null;
    throw new StopError('moved', `the page keeps changing around ${called(node)}`);
  }

  /** Leaves the pointer over an element, confirmed. */
  async aim(node: PageNode, page: Page): Promise<void> {
    await this.reveal(node, page);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const box = await this.eyes.box(node.id);
      if (!box) throw moved(node);
      const point = pointIn(box, this.random);
      const from = await this.moveTo(point);
      const verdict = await this.confirm(node, point);
      if (verdict === 'ok') {
        this.note(point, box);
        return;
      }
      if (verdict === 'moved') continue;
      // What covers a part of it, or is just leaving, may not be at another point.
      if (verdict.reason !== 'covered' || attempt > 0) throw verdict;
      await this.stepAside(node, box, point, from);
    }
    throw moved(node);
  }

  /**
   * The way to an element may cross a menu that opens under the pointer, covers the element, and stays open while the
   * pointer is over it. As a person would, it leaves by one side after another until the element can be seen, and
   * first by the one that is farthest from where it came.
   */
  private async stepAside(node: PageNode, { x, y, width, height }: Rect, covered: Point, from: Point): Promise<void> {
    const visible = await this.eyes.viewport();
    const away = between(this.random, [30, 60]);
    const [middleX, middleY] = [x + width / 2, y + height / 2];
    const distance = (point: Point) => Math.hypot(point.x - from.x, point.y - from.y);
    const sides = [{ x: x - away, y: middleY }, { x: x + width + away, y: middleY }, { x: middleX, y: y - away }, { x: middleX, y: y + height + away }]
      .map((point) => ({ x: Math.round(point.x), y: Math.round(point.y) }))
      .filter((point) => isInside(point, { x: 1, y: 1, width: visible.width - 2, height: visible.height - 2 }))
      .toSorted((a, b) => distance(b) - distance(a));
    for (const side of sides) {
      await this.moveTo(side);
      const [hit, subtree] = await Promise.all([this.eyes.hit(covered), this.eyes.subtree(node.id)]);
      if (hit !== null && subtree?.has(hit)) return;
    }
  }

  /** Moves to a fraction of the visible area. */
  async moveToFraction(fraction: Point): Promise<void> {
    const { width, height } = await this.eyes.viewport();
    const point = pixelAt(fraction, { width, height });
    await this.moveTo(point);
    await this.driver.confirm(this.context, point);
    this.note(point, { x: 0, y: 0, width, height });
  }

  /** `checkDrop` repeats the decision about the destination, before letting go. With `at`, it is a fraction of the visible area over `to`. */
  async drag(from: PageNode, to: PageNode, at: Point | null, page: Page, check: FinalCheck, checkDrop: FinalCheck): Promise<void> {
    if (!at) await this.reveal(to, page);
    await this.aim(from, page);
    const origin = this.confirmed!;
    const start = this.pointer;
    const visible = await this.eyes.viewport();
    const target = await this.eyes.box(to.id);
    if (!target || (!at && !fits(target, visible))) throw new StopError('unsupported', 'the start and the end of the drag do not fit together in the visible area');
    await this.decide(from, check);
    await this.press();
    try {
      await this.context.pause(between(this.random, [90, 220]));
      let dropped = false;
      for (let attempt = 0; attempt < 2 && !dropped; attempt += 1) {
        const box = await this.eyes.box(to.id);
        if (!box) throw moved(to);
        const point = at ? pixelAt(at, visible) : pointIn(box, this.random);
        await this.moveTo(point);
        await this.context.pause(between(this.random, [80, 200]));
        const verdict = await this.confirm(to, point);
        if (verdict !== 'ok' && verdict !== 'moved' && (verdict.reason !== 'covered' || at !== null || attempt > 0)) throw verdict;
        dropped = verdict === 'ok';
      }
      if (!dropped) throw moved(to);
      await this.decide(to, checkDrop);
      this.context.guard();
      await this.release();
      if (start) this.pointer = { point: start.point, trajectory: digestOf(this.travelled) };
    } catch (error) {
      await this.giveBack(origin);
      throw error;
    }
  }

  /**
   * Replaces the content of the field that was just clicked, one character at a time. The focus is confirmed before
   * each key. A line break is always `Shift+Enter`, because `Enter` alone sends the text in many sites, and no page declares it.
   * `watchBreak` presses each one, and looks at what the page did with it.
   */
  async replaceText(field: PageNode, text: string, watchBreak: (press: () => Promise<void>) => Promise<void>): Promise<void> {
    if (!(await this.eyes.element(field.id))?.focused) throw new StopError('unsupported', `${called(field)} did not become ready for typing`);
    const beat = this.startRhythm(field);
    await beat(() => this.driver.key(this.context, 'SelectAll'));
    if (text === '') return beat(() => this.driver.key(this.context, 'Delete'));
    for (const character of pressesOf(text)) {
      if (character === '\n') await watchBreak(() => beat(() => this.driver.key(this.context, 'ShiftEnter')));
      else await beat(() => this.driver.type(this.context, character));
    }
  }

  /**
   * Presses keys at a human rhythm, measured from one key to the next: the time that confirming the focus and talking
   * to the browser take is part of each interval, not added to it. Only a browser slower than the interval stretches it.
   */
  private startRhythm(field: PageNode): (press: () => Promise<void>) => Promise<void> {
    const { context } = this;
    let last: number | null = null;
    let confirming = CONFIRMING_MS;
    return async (press) => {
      const next = last === null ? context.now() : last + between(this.random, KEY_INTERVAL_MS);
      // The focus is confirmed as late as possible, by the longest that it took recently.
      const early = next - confirming - context.now();
      if (early > 0) await context.pause(early);
      const started = context.now();
      await this.holdsFocus(field);
      confirming = Math.max(CONFIRMING_MS, context.now() - started, confirming * 0.9);
      const left = next - context.now();
      if (left > 0) await context.pause(left);
      context.guard();
      last = context.now();
      await press();
    };
  }

  /** A key goes to whatever has the focus, so that is confirmed right before it. */
  async key(key: Exclude<Key, 'ShiftEnter'>, holder: PageNode): Promise<void> {
    await this.holdsFocus(holder);
    await this.driver.key(this.context, key);
  }

  /** Whether the list of a native control is open; its options are not in the page. */
  async isOpen(node: PageNode): Promise<boolean> {
    return (await this.eyes.element(node.id))?.expanded === true;
  }

  private async holdsFocus(field: PageNode): Promise<void> {
    const live = await this.eyes.element(field.id);
    if (!live?.focused || fromChrome(live.role) !== field.role) throw new StopError('moved', `${called(field)} lost the focus`);
    this.context.guard();
    this.acted = true;
  }

  async chooseFiles(node: PageNode, page: Page, files: readonly string[], check: FinalCheck): Promise<void> {
    await this.aim(node, page);
    await this.driver.chooseFiles(
      this.context,
      async () => {
        await this.decide(node, check);
        await this.press();
        await this.recovery.pause(between(this.random, [45, 130]));
        await this.release();
      },
      files,
    );
  }

  async navigate(url: string): Promise<void> {
    this.context.guard();
    this.acted = true;
    await this.context.until(this.driver.navigate(this.context, url));
  }

  async back(entry: { id: number }): Promise<void> {
    this.context.guard();
    this.acted = true;
    await this.context.until(this.driver.back(this.context, entry));
  }

  async dwell(ms: number): Promise<void> {
    await this.context.pause(ms);
  }

  /** Scrolls the page by a fraction of the visible area. Returns whether it moved. */
  async scrollBy(fraction: number, page: Page): Promise<boolean> {
    const before = await this.eyes.viewport();
    await this.leaveScrollable(page, before);
    this.context.guard();
    this.acted = true;
    await this.roll(fraction * before.height);
    const after = await this.steadyViewport();
    return after.pageY !== before.pageY;
  }

  /** Whatever happened, no button stays pressed. */
  async finish(): Promise<void> {
    if (this.pressedAt) await this.giveBack(this.pressedAt);
  }

  /** Scrolls until an element is comfortably in sight. */
  async bring(node: PageNode, page: Page): Promise<void> {
    this.acted = true;
    await this.reveal(node, page);
  }

  private async press(effect = false): Promise<void> {
    this.context.guard();
    if (!this.confirmed) throw new Error('nothing can be pressed before confirming what is under the pointer');
    this.pressedAt = this.confirmed;
    this.confirmed = null;
    this.acted = true;
    if (effect) {
      this.committed = true;
      this.onCommit();
    }
    await this.driver.press(this.context);
  }

  private async release(): Promise<void> {
    this.pressedAt = null;
    await this.driver.release();
  }

  /** Ends an interrupted press where it began, so that nothing is dropped anywhere else; if the user has the mouse, where it is. */
  private async giveBack(origin: Point): Promise<void> {
    if (!this.pressedAt) return;
    try {
      this.recovery.guard();
      const from = await this.driver.position();
      if (from && (from.x !== origin.x || from.y !== origin.y)) await this.driver.move(this.recovery, planPath(from, origin, this.random));
    } finally {
      await this.release();
    }
  }

  /** Returns where it came from. */
  private async moveTo(point: Point): Promise<Point> {
    this.confirmed = null;
    const from = (await this.driver.position()) ?? (await this.somewhere());
    const path = planPath(from, point, this.random);
    this.travelled.push(...path);
    await this.driver.move(this.context, path);
    return from;
  }

  /** The pointer enters the page through one of its sides. */
  private async somewhere(): Promise<Point> {
    const { width, height } = await this.eyes.viewport();
    return { x: this.random() < 0.5 ? 1 : width - 1, y: Math.round(between(this.random, [0.2, 0.8]) * height) };
  }

  /** The last check before pressing: the element is still that one, it is still there and nothing covers it. */
  private async confirm(node: PageNode, point: Point): Promise<'ok' | 'moved' | StopError> {
    this.confirmed = null;
    const [live, subtree] = await Promise.all([this.eyes.element(node.id), this.eyes.subtree(node.id)]);
    if (!subtree) return 'moved';
    if (node.role !== 'generic' && (!live || fromChrome(live.role) !== node.role || !sameText(live.name, node.name))) {
      return new StopError('moved', `${called(node)} changed while the pointer was approaching`);
    }
    if (live?.disabled) return new StopError('unsupported', `${called(node)} is disabled`);
    await this.driver.confirm(this.context, point);
    const box = await this.eyes.box(node.id);
    if (!box || !isInside(point, box)) return 'moved';
    const hit = await this.eyes.hit(point);
    if (hit === null || !subtree.has(hit)) {
      const cover = hit === null ? null : await this.eyes.element(hit);
      return new StopError('covered', `${called(node)} is covered${cover?.name ? ` by ${fromChrome(cover.role)} ${quoted(cover.name, 80)}` : ' by another element'}`);
    }
    for (let id: number | null = hit; id !== null && id !== node.id; id = subtree.get(id)?.parent ?? null) {
      const inner = subtree.get(id)!;
      if (CONTROLS.has(inner.tag) || CONTROL_ROLES.has(inner.role ?? '')) return new StopError('unsupported', `there is another control inside ${called(node)}`);
    }
    this.confirmed = point;
    return 'ok';
  }

  private note(point: Point, box: Rect): void {
    this.pointer = {
      point: { x: round(point.x - box.x), y: round(point.y - box.y), width: round(box.width), height: round(box.height) },
      trajectory: digestOf(this.travelled),
    };
  }

  /** Scrolls, with the wheel, until the element is in the visible part of every container around it. */
  private async reveal(node: PageNode, page: Page): Promise<void> {
    const containers: number[] = [];
    for (let dom = page.dom.get(node.id)?.parent; dom; dom = dom.parent) {
      if (dom.scrollable && dom.tag !== 'HTML' && dom.tag !== 'BODY') containers.unshift(dom.id);
    }
    for (const [index, id] of [...containers, node.id].entries()) await this.bringIntoView(id, containers.slice(0, index), page);
  }

  private async bringIntoView(id: number, containers: readonly number[], page: Page): Promise<void> {
    const inPage = containers.length === 0;
    let stuck = false;
    for (let round = 0; round < 30; round += 1) {
      const viewport = await this.eyes.viewport();
      const box = await this.eyes.box(id);
      if (!box) throw new StopError('unsupported', 'the position of the element cannot be confirmed');
      let area: Rect = { x: 0, y: 0, width: viewport.width, height: viewport.height };
      for (const container of containers) {
        const outer = await this.eyes.box(container);
        if (outer) area = intersect(area, outer);
      }
      const middle = Math.min(Math.max(box.y + box.height / 2, area.y + 1), area.y + area.height - 1);
      const visible = fits(box, area) || (box.height > area.height && isInside({ x: box.x + box.width / 2, y: middle }, box) && isInside({ x: box.x + box.width / 2, y: middle }, area));
      if (stuck) {
        if (visible) return;
        throw new StopError('unsupported', 'the page could not be scrolled to the element');
      }
      // Near the edges there are often fixed bars, so the element is brought closer to the middle when possible.
      const comfortable = box.y >= area.y + area.height * 0.12 && box.y + box.height <= area.y + area.height * 0.88;
      const delta = box.y + box.height / 2 - (area.y + area.height / 2);
      const atEnd = inPage && (delta < 0 ? viewport.pageY <= 0 : viewport.pageY + viewport.height >= viewport.contentHeight - 1);
      if (visible && (comfortable || atEnd || !inPage)) return;
      if (inPage) await this.leaveScrollable(page, viewport);
      else await this.moveTo({ x: Math.round(area.x + area.width * between(this.random, [0.3, 0.7])), y: Math.round(area.y + area.height * between(this.random, [0.3, 0.7])) });
      await this.roll(Math.max(-area.height * 0.85, Math.min(area.height * 0.85, delta)));
      const after = await this.steadyBox(id);
      stuck = after !== null && Math.abs(after.y - box.y) < 1;
    }
    throw new StopError('moved', 'the element keeps moving');
  }

  /** Turns the wheel in notches. */
  private async roll(delta: number): Promise<void> {
    this.confirmed = null;
    for (let left = Math.round(delta); left !== 0; ) {
      const notch = Math.sign(left) * Math.min(Math.abs(left), 100);
      await this.driver.wheel(this.context, notch);
      await this.context.pause(between(this.random, [25, 90]));
      left -= notch;
    }
  }

  /** The wheel scrolls whatever is under the pointer, so it is moved away from inner scrolling areas. */
  private async leaveScrollable(page: Page, viewport: Viewport): Promise<void> {
    const at = await this.driver.position();
    const inner = [...page.dom.values()].filter((dom) => dom.scrollable && dom.box && dom.tag !== 'HTML' && dom.tag !== 'BODY').map((dom) => onScreen(dom.box!, viewport));
    const free = (point: Point) => !inner.some((box) => isInside(point, box));
    if (at && isInside(at, { x: 0, y: 0, width: viewport.width - 1, height: viewport.height - 1 }) && free(at)) return;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const point = { x: Math.round(between(this.random, [0.1, 0.9]) * viewport.width), y: Math.round(between(this.random, [0.2, 0.8]) * viewport.height) };
      if (!free(point)) continue;
      await this.moveTo(point);
      return;
    }
  }

  private async steadyBox(id: number): Promise<Rect | null> {
    return steady(() => this.eyes.box(id), (a, b) => a?.y === b?.y && a?.x === b?.x, this.context);
  }

  private async steadyViewport(): Promise<Viewport> {
    return steady(() => this.eyes.viewport(), (a, b) => a.pageY === b.pageY, this.context);
  }
}

/** Reads until two consecutive readings agree. */
async function steady<T>(read: () => Promise<T>, same: (a: T, b: T) => boolean, context: InputContext): Promise<T> {
  let last = await read();
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await context.wait(40);
    const next = await read();
    if (same(last, next)) return next;
    last = next;
  }
  return last;
}

function moved(node: PageNode): StopError {
  return new StopError('moved', `${called(node)} does not stay in place, or disappeared`);
}

/** A point given as a fraction of the visible area. */
export function pixelAt({ x, y }: Point, { width, height }: { width: number; height: number }): Point {
  return { x: Math.round(x * (width - 1)), y: Math.round(y * (height - 1)) };
}

export function onScreen(box: Rect, viewport: Viewport): Rect {
  return { ...box, x: box.x - viewport.pageX, y: box.y - viewport.pageY };
}

function fits(box: Rect, area: Rect | Viewport): boolean {
  const { x, y } = 'x' in area ? area : { x: 0, y: 0 };
  // One pixel of tolerance, for fractional positions.
  return box.x >= x - 1 && box.y >= y - 1 && box.x + box.width <= x + area.width + 1 && box.y + box.height <= y + area.height + 1;
}

function intersect(a: Rect, b: Rect): Rect {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  return { x, y, width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x), height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y) };
}
