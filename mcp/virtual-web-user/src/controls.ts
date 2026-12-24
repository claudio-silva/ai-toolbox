import type { Verdict } from './classify.ts';
import { between, type Clock, type Random } from './clock.ts';
import { sameDecision, type Decision } from './decision.ts';
import { StopError } from './errors.ts';
import type { ActionReport, ActionSpec, Gate } from './gate.ts';
import type { FinalCheck, Hand } from './hand.ts';
import { typingMs, withPlainBreaks } from './input/typing.ts';
import type { ActionType } from './journal.ts';
import { ancestors, descendants, isDisabled, isNativeSelect, isPresented, nativeOptions, textOf, valueOf, type Page, type PageNode } from './page/model.ts';
import { byAttributeId, isEditable } from './page/native.ts';
import { changes, outline } from './page/outline.ts';
import { CHECKABLE, EDITABLE } from './page/roles.ts';
import { called, cssOf, describe, findOne, type References, type Target } from './page/target.ts';
import { cleaned, oneLine, quoted, sameText, shownUrl } from './page/text.ts';
import type { RunResult } from './result.ts';
import { withoutHash, type Session } from './session.ts';

export type Accepts = (node: PageNode) => boolean;

/** How to find a control in any reading of the page. */
export interface Place {
  css: readonly string[];
  find: (page: Page, accepts?: Accepts) => PageNode;
  /** When there is one, an earlier reading may be used to look for it. */
  target?: Target;
}

export const placeOf = (target: Target, references: References): Place => ({ css: cssOf(target), find: (page, accepts) => findOne(page, target, references, accepts), target });

/** Decides whether a control may be used, and throws the refusal when it may not. */
export type Judge = (type: ActionType, page: Page, node: PageNode, inherited: boolean) => Verdict;
type Same = (actual: string, wanted: string) => boolean;

export const POLL_MS = 120;
/** Time for a control to show what was done to it. */
const CONTROL_MS = 3000;
const ZONES = new Set(['dialog', 'alertdialog', 'form', 'article', 'region', 'complementary', 'main']);

/**
 * The use of the controls of a page: each one is found, judged, judged again with the pointer already there, and then
 * has to show what was done to it. Free steps and declared operations use the same controls, with different judges.
 */
export class Controls {
  readonly gate: Gate;
  readonly session: Session;
  private readonly run: string;
  private readonly clock: Clock;
  private readonly random: Random;
  private readonly judge: Judge;
  /** Where the work is, for the action log and for whoever asked for it. */
  path = '';
  report: ActionReport = { acted: false, committed: false };
  /** A line break was typed, which may have sent what came before it. */
  brokeLine = false;
  /** Called before each line break. */
  beforeBreak: () => void = () => {};
  /** What the fields used since the last call to `forget` have to hold. */
  private kept: Kept[] = [];
  /** The page before the last action. */
  private before: Page | null = null;
  /** The last element that the work was about. */
  private focus: PageNode | null = null;

  constructor(parts: { gate: Gate; session: Session; run: string; clock: Clock; random: Random; judge: Judge }) {
    this.gate = parts.gate;
    this.session = parts.session;
    this.run = parts.run;
    this.clock = parts.clock;
    this.random = parts.random;
    this.judge = parts.judge;
  }

  /** Whether the last control that was looked for does not exist. */
  get missing(): boolean {
    return this.focus === null;
  }

  at(path: string): void {
    this.path = path;
    this.report = { acted: false, committed: false };
  }

  /** Finds a control, after waiting for the rhythm. */
  async find(place: Place, accepts?: Accepts, css: readonly string[] = [], enabled = true): Promise<{ page: Page; node: PageNode }> {
    const { gate, session } = this;
    this.focus = null;
    await gate.pace(session);
    const selectors = [...place.css, ...css];
    const read = async () => {
      const page = await gate.read(session, selectors);
      return { page, node: place.find(page, accepts) };
    };
    const found = place.target ? await gate.resolve(session, place.target, accepts, selectors) : await read();
    this.focus = found.node;
    if (enabled && isDisabled(found.node)) throw new StopError('unsupported', `${called(found.node)} is disabled`);
    return found;
  }

  decide(type: ActionType, page: Page, node: PageNode, inherited = false): Decision {
    return { page, node, verdict: this.judge(type, page, node, inherited) };
  }

  /**
   * The same decision, from a new reading, for when the pointer is already over the target: the control is found
   * again and judged again, together with everything else that the decision depends on.
   */
  again(first: Decision, css: readonly string[], decide: (page: Page) => Decision): FinalCheck {
    return this.against(first, async () => decide(await this.gate.read(this.session, css)));
  }

  against(first: Decision, decide: () => Promise<Decision>): FinalCheck {
    const { node } = first;
    const moved = (what: string) => new StopError('moved', `${called(node)} ${what} while the pointer was approaching`);
    return async () => {
      let now: Decision;
      try {
        now = await decide();
      } catch (error) {
        if (error instanceof StopError && error.reason === 'not_found') throw moved('disappeared');
        throw error;
      }
      if (!sameDecision(first, now)) throw moved('changed');
      return () => this.gate.isCurrent(this.session, now.page);
    };
  }

  async act(type: ActionType, spec: Partial<Omit<ActionSpec, 'type' | 'run' | 'step'>>, perform: (hand: Hand) => Promise<void>): Promise<void> {
    const { session, gate } = this;
    this.before = session.lastPage?.page ?? null;
    await gate.act(session, { opensPage: false, ...spec, type, run: this.run, step: this.path }, this.report, async (hand) => {
      await perform(hand);
      await gate.settle(session);
      // Reading now detects at once a challenge or an exit from the site.
      await gate.read(session);
    });
  }

  async click(place: Place): Promise<void> {
    const decide = (page: Page) => this.decide('click', page, place.find(page, isUsable));
    const { page, node } = await this.find(place, isUsable);
    const first = decide(page);
    const { href, newWindow, opensPage } = first.verdict;
    if (newWindow) return this.act('open', { opensPage: true, url: href!, origin: 'link' }, (hand) => hand.navigate(href!));
    await this.act('click', { opensPage }, (hand) => hand.click(node, page, this.again(first, place.css, decide)));
  }

  /** The three below return whether anything had to be done. */
  async fill(place: Place, value: string, same: Same = (a, b) => withPlainBreaks(a) === withPlainBreaks(b)): Promise<boolean> {
    const { page, node } = await this.find(place, isWritable);
    const first = this.prepare('fill', page, node);
    const isSingleLine = node.dom?.tag === 'INPUT' || node.dom?.attributes['aria-multiline'] === 'false';
    if (isSingleLine && /[\r\n]/.test(value)) throw new StopError('unsupported', `${called(node)} accepts a single line only`);
    // What a secret field holds is never read, so it is always written, and only confirmed to hold something.
    const isHidden = Boolean(node.dom?.secret);
    const kept = isHidden
      ? this.keep(place, isWritable, 'hidden content', (field) => field.dom?.secret?.filled === (value !== ''))
      : this.keep(place, isWritable, value, (field) => same(valueOf(field), value));
    if (!isHidden && kept.same(node)) return false;
    if (typingMs(value) > this.session.grant.end - this.clock.now()) throw new StopError('limit_reached', 'the text takes longer to type than the time left in the session');
    let pressed = 0;
    const watchBreak = async (press: () => Promise<void>) => {
      this.beforeBreak();
      this.brokeLine = true;
      await press();
      pressed += 1;
      const now = place.find(await this.gate.read(this.session, place.css), isWritable);
      const isThere = now.dom?.secret ? now.dom.secret.filled : withPlainBreaks(valueOf(now)).split('\n').length > pressed;
      if (!isThere) throw new StopError('expect_failed', `${called(node)} did not keep the line break, and the site may have sent the text`);
    };
    await this.act('fill', {}, async (hand) => {
      await hand.click(node, page, this.again(first, place.css, (now) => this.prepare('fill', now, place.find(now, isWritable))));
      await hand.replaceText(node, value, watchBreak);
      // Some fields only write or limit their value when they are left, which would otherwise happen after the last decision.
      if (LEFT_WITH_TAB.has(node.role) && !isEditable(node.dom!)) await hand.key('Tab', node);
      await this.holds(kept);
    });
    return true;
  }

  async choose(place: Place, value: string): Promise<boolean> {
    const { page, node } = await this.find(place, isChooser);
    const first = this.prepare('choose', page, node);
    const kept = this.keep(place, isChooser, value, (field) => sameText(valueOf(field), value));
    if (kept.same(node)) return false;
    const native = isNativeSelect(node) ? this.arrowsTo(page, node, value) : null;
    const check = this.again(first, place.css, (now) => this.prepare('choose', now, place.find(now, isChooser)));
    await this.act('choose', {}, async (hand) => {
      await (native === null ? this.pickFromList(hand, first, value, check) : this.pickNative(hand, first, native, check));
      await this.holds(kept);
    });
    return true;
  }

  async check(place: Place, value: boolean): Promise<boolean> {
    const { page, node } = await this.find(place, isBox);
    const first = this.prepare('check', page, node);
    const kept = this.keep(place, isBox, String(value), (box) => valueOf(box) === String(value));
    if (kept.same(node)) return false;
    if (!value && /radio/.test(node.role)) throw new StopError('unsupported', 'a radio button is only turned off by choosing another one');
    await this.act('check', {}, async (hand) => {
      await hand.click(node, page, this.again(first, place.css, (now) => this.prepare('check', now, place.find(now, isBox))));
      await this.holds(kept);
    });
    return true;
  }

  /** `arrived` waits for what shows that the site has the files, and gets the page from before. */
  async upload(place: Place, paths: string[], css: readonly string[], arrived: (before: Page) => Promise<void>): Promise<void> {
    const { page, node } = await this.find(place, isUsable, css);
    const first = this.prepare('upload', page, node);
    const check = this.again(first, place.css, (now) => this.prepare('upload', now, place.find(now, isUsable)));
    await this.act('upload', {}, async (hand) => {
      await hand.chooseFiles(node, page, paths, check);
      await arrived(page);
    });
  }

  /** Starts a group of fields that `recheck` will confirm together. */
  forget(): void {
    this.kept = [];
  }

  /** One field may have changed another. */
  async recheck(): Promise<void> {
    if (this.kept.length < 2) return;
    const page = await this.gate.read(this.session, this.kept.flatMap(({ place }) => place.css));
    for (const kept of this.kept.slice(0, -1)) {
      this.path = kept.path;
      if (!kept.same(kept.place.find(page, kept.accepts))) await this.holds(kept);
    }
  }

  /** The final page, in a few lines. Nothing is read when the right to the browser is over. */
  async describeEnd(result: RunResult, stopped: boolean, withShot: boolean): Promise<void> {
    const { session, gate, before } = this;
    const downloads = session.refusedDownloads.splice(0);
    if (downloads.length > 0) result.refusedDownloads = downloads.slice(0, 10);
    const pages = gate.remainingPages(session);
    result.remaining = { ...(Number.isFinite(pages) && { pages }), sessionSeconds: Math.max(0, Math.round((session.grant.end - this.clock.now()) / 1000)) };
    if (session.grant.interrupted) return;
    try {
      const page = await gate.current(session);
      result.page = { url: shownUrl(page.url), title: cleaned(page.title) };
      if (before && isSamePage(before, page)) {
        const lines = changes(outline(before, session.references), outline(page, session.references), stopped ? 12 : 4);
        if (lines) result.changes = lines.split('\n').map((line) => oneLine(line, stopped ? 200 : 90)).join('\n');
      }
      if (stopped) {
        const target = this.focus && page.byId.get(this.focus.id);
        const zone = target && [target, ...ancestors(target)].find((node) => ZONES.has(node.role));
        const scope = zone ?? page.nodes.find((node) => node.role === 'main');
        // Without a target, the rest of the page is about other things, and often about other people.
        result.near = outline(page, session.references, { scope, brief: scope?.role === 'main' || !zone, maxTokens: 350 }).split('\n').slice(1).join('\n');
      }
      if (stopped && withShot) result.shot = await gate.capture(session, null);
    } catch (error) {
      // What happened matters more than a description that is no longer possible, and nothing here changes it.
      if (!(error instanceof StopError)) console.error(error);
    }
  }

  /** The decision to use a control that holds something. */
  private prepare(type: ActionType, page: Page, node: PageNode, inherited = false): Decision {
    // The general policy lets an agent write what it was given; reading it back is never possible.
    if (node.dom?.secret && !this.session.site.general) throw this.gate.refuse(this.session, 'forbidden', 'class', 'passwords, codes, and card details are typed by the user');
    const decision = this.decide(type, page, node, inherited);
    if (decision.verdict.href !== undefined) throw this.gate.refuse(this.session, 'unsupported', 'class', `${called(node)} is a link, which is followed with click or open`);
    return decision;
  }

  /** How many options away, in a native list; the arrows skip the inactive ones. */
  private arrowsTo(page: Page, node: PageNode, value: string): number {
    const options = nativeOptions(node);
    const matching = options.filter((option) => sameText(option.name, value));
    const wanted = this.onlyOption(page, matching, options, value);
    if (isDisabled(wanted)) throw new StopError('unsupported', `the option ${value} is disabled`);
    const at = options.findIndex((option) => option.dom?.selected);
    const to = options.indexOf(wanted);
    const crossed = options.slice(Math.min(at, to) + (to > at ? 1 : 0), Math.max(at, to) + (to > at ? 1 : 0));
    return Math.sign(to - at) * crossed.filter((option) => !isDisabled(option)).length;
  }

  /**
   * The list of a native control is not part of the page, so it is used with the keyboard, and only while it is open:
   * with it closed, the same keys would go to the form. `Tab` accepts the option, and unlike `Enter` submits nothing.
   */
  private async pickNative(hand: Hand, { page, node }: Decision, arrows: number, check: FinalCheck): Promise<void> {
    const key = async (name: 'ArrowDown' | 'ArrowUp' | 'Tab') => {
      if (!(await hand.isOpen(node))) throw new StopError('unsupported', `the list of ${called(node)} did not open, or closed again`);
      await hand.key(name, node);
    };
    await hand.click(node, page, check);
    await hand.dwell(between(this.random, [250, 600]));
    for (let left = Math.abs(arrows); left > 0; left -= 1) {
      await key(arrows > 0 ? 'ArrowDown' : 'ArrowUp');
      await hand.dwell(between(this.random, [60, 180]));
    }
    await key('Tab');
  }

  /** Opens a list made by the site and clicks one of its options. */
  private async pickFromList(hand: Hand, { page, node }: Decision, value: string, check: FinalCheck): Promise<void> {
    const wasOpen = node.states.expanded === true;
    const old = new Set(wasOpen ? [] : page.nodes.filter(isList).map((n) => n.id));
    if (!wasOpen) await hand.click(node, page, check);
    const choice = (now: Page): Decision => {
      const options = listsOf(now, node, old).flatMap((list) => [...descendants(list)].filter(isOption));
      const option = this.onlyOption(now, options.filter((n) => sameText(n.name || textOf(n), value)), options, value);
      return this.prepare('choose', now, option, true);
    };
    const deadline = this.clock.now() + CONTROL_MS;
    for (;;) {
      const now = await this.gate.read(this.session);
      const last = this.clock.now() >= deadline;
      const lists = listsOf(now, node, old);
      if (lists.length > 1 && last) throw new StopError('unsupported', `it is not clear which of the ${lists.length} open lists belongs to ${called(node)}`);
      const options = lists.length === 1 ? [...descendants(lists[0]!)].filter(isOption) : [];
      if (options.length > 0 && (last || options.some((n) => sameText(n.name || textOf(n), value)))) {
        const chosen = choice(now);
        await hand.dwell(between(this.random, [250, 700]));
        return hand.click(chosen.node, now, this.again(chosen, [], choice));
      }
      if (last) throw new StopError('unsupported', `${called(node)} did not open a list of options`);
      await this.gate.idle(this.session, POLL_MS);
    }
  }

  private onlyOption(page: Page, matching: PageNode[], all: PageNode[], value: string): PageNode {
    if (matching.length === 1) return matching[0]!;
    if (matching.length === 0) throw new StopError('not_found', { detail: `the list does not have the option ${value}`, suggestions: all.slice(0, 30).map((option) => quoted(option.name || textOf(option), 60)) });
    throw new StopError('ambiguous', { detail: `the list has ${matching.length} options ${value}`, candidates: matching.map((option) => describe(page, option, this.session.references)) });
  }

  /** What a field must hold until the end of its group. */
  private keep(place: Place, accepts: Accepts, value: string, same: Kept['same']): Kept {
    const kept = { path: this.path, place, accepts, value, same };
    this.kept.push(kept);
    return kept;
  }

  /** Waits for a control to show a value. */
  private async holds({ place, accepts, value, same }: Kept): Promise<void> {
    const deadline = this.clock.now() + CONTROL_MS;
    await this.gate.settle(this.session);
    for (;;) {
      const node = place.find(await this.gate.read(this.session, place.css), accepts);
      if (same(node)) return;
      if (this.clock.now() >= deadline) throw new StopError('expect_failed', `the value is ${quoted(valueOf(node), 80)}, expected ${quoted(value, 80)}`);
      await this.gate.idle(this.session, POLL_MS);
    }
  }
}

/** What a field was left with, to be confirmed again after the others of the same group. */
interface Kept {
  path: string;
  place: Place;
  accepts: Accepts;
  value: string;
  same: (node: PageNode) => boolean;
}

/** In the others, `Tab` could accept a suggestion. */
const LEFT_WITH_TAB: ReadonlySet<string> = new Set(['textbox', 'spinbutton']);

const isSamePage = (a: Page, b: Page) => a.document === b.document && withoutHash(a.url) === withoutHash(b.url);

export const isUsable = (node: PageNode) => node.role !== 'StaticText' && node.role !== 'InlineTextBox';

export function isWritable(node: PageNode): boolean {
  const { dom } = node;
  if (!dom || !EDITABLE.has(node.role) || node.states.readonly === true) return false;
  return dom.tag === 'INPUT' || dom.tag === 'TEXTAREA' || isEditable(dom);
}

const isList = (node: PageNode) => node.role === 'listbox' && isPresented(node);

/**
 * The list that a control opened: the one it refers to or, when it refers to none in the page, whichever appeared.
 * More than one means that nobody can tell.
 */
function listsOf(page: Page, control: PageNode, old: ReadonlySet<number>): PageNode[] {
  const dom = page.dom.get(control.id);
  const ids = [dom?.attributes['aria-controls'], dom?.attributes['aria-owns']].flatMap((value) => value?.split(/\s+/).filter(Boolean) ?? []);
  const declared = ids.flatMap((id) => {
    const element = byAttributeId(page, dom!, id);
    const node = element && page.byId.get(element.id);
    return node ? [node] : [];
  });
  return declared.length > 0 ? declared : page.nodes.filter((node) => isList(node) && !old.has(node.id));
}

const isOption = (node: PageNode) => node.role === 'option' && isPresented(node);
export const isBox = (node: PageNode) => CHECKABLE.has(node.role);

export function isChooser(node: PageNode): boolean {
  return node.role === 'combobox' || (node.role === 'button' && node.states.hasPopup === 'listbox');
}
