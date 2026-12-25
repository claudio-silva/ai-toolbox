import { between, type Clock, type Random } from './clock.ts';
import { classify, refuseAddress, refuseMode } from './classify.ts';
import { Controls, isUsable, placeOf, POLL_MS, type Place } from './controls.ts';
import { conversationCss, readConversation, showsAccount } from './conversation.ts';
import type { Decision } from './decision.ts';
import { StopError, UNREADY } from './errors.ts';
import type { Upload } from './files.ts';
import { addressFrom, classifyGeneral, whyNot } from './general.ts';
import type { Gate } from './gate.ts';
import { cssInCondition, evaluate, type Condition, type Evaluation } from './page/condition.ts';
import { linkUrl, type Page, type PageNode } from './page/model.ts';
import { outline } from './page/outline.ts';
import { called, cssOf, findAll, findOne, search, type Target } from './page/target.ts';
import { withoutReferences } from './page/text.ts';
import type { RunResult } from './result.ts';
import { withoutHash, type Session } from './session.ts';
import type { Field, Step, StepOf } from './steps.ts';

export interface Plan {
  run: string;
  steps: readonly Step[];
  onStop: 'shot' | null;
}

/** Some changes, such as the value of a field, are not reported by Chrome. */
const REREAD_MS = 1000;

/** Interprets the free steps of one execution, and stops at the first deviation. The steps never change. */
export class Executor {
  private readonly gate: Gate;
  private readonly session: Session;
  private readonly plan: Plan;
  private readonly clock: Clock;
  private readonly random: Random;
  private readonly prepare: (files: readonly string[]) => Upload;
  private readonly controls: Controls;
  private readonly data: Record<string, unknown> = {};

  constructor(parts: { gate: Gate; session: Session; plan: Plan; clock: Clock; random: Random; prepare: (files: readonly string[]) => Upload }) {
    const { gate, session, plan, clock, random } = parts;
    this.gate = gate;
    this.session = session;
    this.plan = plan;
    this.clock = clock;
    this.random = random;
    this.prepare = parts.prepare;
    this.controls = new Controls({
      gate,
      session,
      run: plan.run,
      clock,
      random,
      judge: (type, page, node, inherited) => {
        const { general } = session.site;
        const verdict = general ? classifyGeneral(general, session.grant.info.mode, page, node) : classify(session.site, type, page, node, inherited);
        if ('reason' in verdict) throw gate.refuse(session, verdict.reason, verdict.criterion, verdict.detail);
        return verdict;
      },
    });
  }

  async run(epoch: number): Promise<RunResult> {
    const { plan, controls } = this;
    let done = 0;
    let stopped: { path: string; error: StopError } | null = null;
    try {
      for (const [index, step] of plan.steps.entries()) {
        await this.step(step, String(index + 1));
        done += 1;
      }
    } catch (error) {
      if (!(error instanceof StopError)) console.error(error);
      stopped = { path: controls.path, error: error instanceof StopError ? error : new StopError('unsupported', 'internal error of the service') };
    }
    const result: RunResult = { run: plan.run, epoch, status: stopped ? 'stopped' : 'done', done };
    if (stopped) result.stoppedAt = stoppedAt(stopped.path, stopped.error, controls.report.acted);
    if (Object.keys(this.data).length > 0) result.data = this.data;
    await controls.describeEnd(result, stopped !== null, plan.onStop === 'shot');
    return result;
  }

  private async step(step: Step, path: string): Promise<void> {
    const { controls } = this;
    controls.at(path);
    if (step.verb === 'if') {
      const page = await this.gate.read(this.session, cssInCondition(step.condition));
      const { ok, unknown, observed } = evaluate(page, step.condition, this.session.references);
      if (unknown) throw new StopError('unsupported', observed);
      if (!ok) return;
      for (const [index, inner] of step.branch.entries()) await this.step(inner, `${path}.then.${index + 1}`);
    } else {
      const denied = refuseMode(this.session.grant.info.mode, step.verb);
      if (denied) throw this.gate.refuse(this.session, denied.reason, denied.criterion, denied.detail);
      try {
        await this.perform(step, path);
      } catch (error) {
        const isMissing = error instanceof StopError && error.reason === 'not_found' && controls.missing;
        if (!step.optional || !isMissing) throw error;
      }
    }
    controls.path = path;
    if (step.expect) await this.require(step.expect, step.timeoutMs);
  }

  private async perform(step: Exclude<Step, { verb: 'if' }>, path: string): Promise<void> {
    const { controls } = this;
    switch (step.verb) {
      case 'open':
        return this.open(step);
      case 'click':
        return controls.click(this.place(step.target));
      case 'fill':
        return this.eachField(step, `${path}.fill`, ({ target, value }) => controls.fill(this.place(target), value));
      case 'choose':
        return this.eachField(step, `${path}.choose`, ({ target, value }) => controls.choose(this.place(target), value));
      case 'check':
        return this.eachField(step, `${path}.check`, ({ target, value }) => controls.check(this.place(target), value));
      case 'upload':
        return this.upload(step);
      case 'move':
      case 'hover':
        return this.point(step);
      case 'drag':
        return this.drag(step);
      case 'scroll':
        return this.scroll(step);
      case 'back':
        return this.back();
      case 'wait':
      case 'expect':
        return this.require(step.condition, step.timeoutMs);
      case 'look':
        return this.look(step);
      case 'messages':
        return this.messages(step, path);
      case 'find': {
        const page = await this.gate.read(this.session, cssOf(step.target));
        this.data[step.as ?? path] = search(page, step.target, this.session.references);
        return;
      }
      case 'shot': {
        const node = step.target && (await this.gate.resolve(this.session, step.target)).node;
        this.data[step.as ?? path] = { jpeg: await this.gate.capture(this.session, node) };
      }
    }
  }

  private place(target: Target): Place {
    return placeOf(target, this.session.references);
  }

  private async eachField<T>({ fields, optional }: { fields: readonly Field<T>[]; optional: boolean }, path: string, work: (field: Field<T>) => Promise<boolean>): Promise<void> {
    const { controls } = this;
    controls.forget();
    for (const [index, field] of fields.entries()) {
      // Such a selector may have text of the page, which cannot go to the action log.
      const isNeutral = field.target.every(({ css, text }) => css === undefined && text === undefined);
      controls.at(`${path}.${isNeutral ? field.label : `#${index + 1}`}`);
      try {
        await work(field);
      } catch (error) {
        if (!optional || !(error instanceof StopError) || error.reason !== 'not_found' || !controls.missing) throw error;
      }
    }
    await controls.recheck();
  }

  // Navigation

  private async open({ to, link }: StepOf<'open'>): Promise<void> {
    const { session } = this;
    const { site } = session;
    if (link) {
      const { node } = await this.controls.find(this.place(link), isUsable);
      const url = linkUrl(node);
      if (url === null) throw new StopError('unsupported', `${called(node)} is not a link`);
      return this.follow(url);
    }
    if (site.general) {
      const address = addressFrom(to!, session.lastPage?.page.url ?? '');
      const denied = address === null ? { reason: 'forbidden' as const, detail: `${to} is not an address; use a whole one, such as https://example.com/page, or one relative to the current page` } : whyNot(site.general, address);
      if (denied !== null) throw this.gate.refuse(session, denied.reason, 'policy', denied.detail);
      return this.controls.act('open', { opensPage: true, url: address!, origin: 'address' }, (hand) => hand.navigate(address!));
    }
    if (Object.hasOwn(site.entries, to!)) {
      const url = new URL(site.entries[to!]!, site.origins[0]).href;
      return this.controls.act('open', { opensPage: true, url, origin: 'entry', entry: to! }, (hand) => hand.navigate(url));
    }
    if (!/^(\/|https?:)/.test(to!)) throw new StopError('not_found', { detail: `${to} is not an entry of this site`, suggestions: Object.keys(site.entries) });
    return this.follow(new URL(to!, site.origins[0]).href);
  }

  /** Goes to the address of a link; in a strict site, a page of this session has to have shown it. */
  private async follow(url: string): Promise<void> {
    const seenIn = this.admitAddress(url);
    if (!this.session.site.general && (!seenIn || (url.includes('#') && !this.session.fragments.has(url)))) throw this.gate.refuse(this.session, 'forbidden', 'site-border', 'the address is not an entry, and was not seen in this session');
    await this.controls.act('open', { opensPage: true, url, origin: 'link', ...(seenIn && { seenIn }) }, (hand) => hand.navigate(url));
  }

  private async back(): Promise<void> {
    const { session, gate } = this;
    await gate.pace(session);
    const entry = await gate.previousEntry(session);
    if (!entry || !session.owns(entry.url)) throw gate.refuse(session, 'left_site', 'site-border', 'there is no earlier page of this site');
    const seenIn = this.admitAddress(entry.url);
    await this.controls.act('back', { opensPage: true, url: entry.url, origin: 'link', ...(seenIn && { seenIn }) }, (hand) => hand.back(entry));
  }

  /** The `seq` of the action after which an address was seen, if it was, once it is known that a free step may go there. */
  private admitAddress(url: string): number | undefined {
    const { session } = this;
    const seen = session.seen.get(withoutHash(url));
    const denied = seen?.denied ?? refuseAddress(session.site, url);
    if (denied) throw this.gate.refuse(session, denied.reason, denied.criterion, seen?.denied ? `the link that showed this address cannot be followed: ${denied.detail}` : denied.detail);
    return seen?.after;
  }

  // Pointer and controls

  private async point(step: StepOf<'move'> | StepOf<'hover'>): Promise<void> {
    const { controls } = this;
    const to = step.verb === 'move' ? step.to : step.target;
    if ('x' in to) {
      await this.gate.pace(this.session);
      return controls.act('move', {}, (hand) => hand.moveToFraction(to));
    }
    const { page, node } = await controls.find(this.place(to), undefined, [], false);
    await controls.act(step.verb, {}, async (hand) => {
      await hand.aim(node, page);
      if (step.verb === 'hover') await hand.dwell(step.forMs);
    });
  }

  private async drag(step: StepOf<'drag'>): Promise<void> {
    const { controls } = this;
    const { references } = this.session;
    const { to: goal } = step;
    const css = [...cssOf(step.from), ...('x' in goal ? [] : cssOf(goal))];
    const end = (page: Page, node: PageNode): Decision => controls.decide('drag', page, node);
    const start = (page: Page) => end(page, findOne(page, step.from, references));
    const found = await controls.find(this.place(step.from), undefined, css);
    const from = start(found.page);
    if ('x' in goal) {
      const drop = async () => {
        const { page, node } = await this.gate.nodeAt(this.session, goal);
        return end(page, node);
      };
      const to = await drop();
      return controls.act('drag', {}, (hand) => hand.drag(from.node, to.node, goal, from.page, controls.again(from, css, start), controls.against(to, drop)));
    }
    const drop = (page: Page) => end(page, findOne(page, goal, references));
    const to = drop(found.page);
    await controls.act('drag', {}, (hand) => hand.drag(from.node, to.node, null, from.page, controls.again(from, css, start), controls.again(to, css, drop)));
  }

  private async scroll(step: StepOf<'scroll'>): Promise<void> {
    const { controls } = this;
    if (typeof step.to !== 'string') {
      const { node, page } = await controls.find(this.place(step.to), undefined, [], false);
      return controls.act('scroll', {}, (hand) => hand.bring(node, page));
    }
    await this.gate.pace(this.session);
    const rounds = step.to === 'page' ? 1 : 30;
    await controls.act('scroll', {}, async (hand) => {
      for (let round = 0; round < rounds; round += 1) {
        const page = await this.gate.current(this.session);
        const moved = await hand.scrollBy(between(this.random, [0.7, 0.9]), page);
        if (rounds === 1 && moved) return;
        await hand.dwell(between(this.random, [150, 500]));
        const { viewport } = await this.gate.read(this.session);
        if (viewport.pageY + viewport.height >= viewport.contentHeight - 2) return;
        if (!moved) throw new StopError('expect_failed', 'the page did not scroll');
      }
      throw new StopError('expect_failed', 'the page keeps growing');
    });
  }

  private async upload(step: StepOf<'upload'>): Promise<void> {
    const { paths, cleanup } = this.prepare(step.files);
    const images: Target = [{ role: 'img' }];
    // A form may only send them when it is submitted, in a later step.
    this.session.cleanups.push(cleanup);
    await this.controls.upload(this.place(step.to), paths, [], async (before) => {
      const min = findAll(before, images, this.session.references).length + paths.length;
      const { ok, observed } = await this.until({ count: { target: images, min } }, step.timeoutMs);
      if (!ok) throw new StopError('expect_failed', `not all the images appeared (${observed})`);
    });
  }

  private async look(step: StepOf<'look'>): Promise<void> {
    const { session } = this;
    const page = await this.gate.read(session, step.scope ? cssOf(step.scope) : []);
    const scope = step.scope ? findOne(page, step.scope, session.references) : undefined;
    this.data[step.as ?? this.controls.path] = outline(page, session.references, { scope, onlyInteractive: step.onlyInteractive, maxTokens: step.maxTokens });
  }

  /** The conversation of the page, only through what the declaration of the site names. */
  private async messages(step: StepOf<'messages'>, path: string): Promise<void> {
    const { session, gate, clock } = this;
    const { account, message } = session.site.operations ?? {};
    if (!account || !message) throw new StopError('unsupported', 'messages needs a strict site that declares the operation message');
    const css = conversationCss(account, message);
    const deadline = clock.now() + step.timeoutMs;
    for (;;) {
      const page = await gate.read(session, css);
      try {
        if (!showsAccount(page, account, session.references)) throw gate.refuse(session, 'forbidden', 'account', 'the page shows another account');
        this.data[step.as ?? path] = readConversation(page, message, session.references);
        return;
      } catch (error) {
        if (!(error instanceof StopError) || !UNREADY.has(error.reason) || clock.now() >= deadline) throw error;
      }
      await gate.idle(session, POLL_MS);
    }
  }

  // Conditions

  private async require(condition: Condition, timeoutMs: number): Promise<void> {
    const { ok, unknown, observed } = await this.until(condition, timeoutMs);
    if (!ok) throw new StopError(unknown ? 'unsupported' : 'expect_failed', observed);
  }

  /** Reads until a condition is true or the time is over. It never repeats an action. */
  private async until(condition: Condition, timeoutMs: number): Promise<Evaluation> {
    const { session, gate, clock } = this;
    const css = cssInCondition(condition);
    const deadline = clock.now() + timeoutMs;
    let readAt = clock.now();
    for (;;) {
      const last = clock.now() >= deadline;
      const again = last || clock.now() - readAt >= REREAD_MS;
      if (again) readAt = clock.now();
      const page = again ? await gate.read(session, css) : await gate.current(session, css);
      try {
        const evaluation = evaluate(page, condition, session.references);
        if (evaluation.ok || last) return evaluation;
      } catch (error) {
        // The page may be half built; an expired reference never comes back.
        if (last || !(error instanceof StopError) || error.reason === 'stale_ref') throw error;
      }
      await gate.idle(session, Math.min(POLL_MS, deadline - clock.now()), { motionUntil: deadline });
    }
  }
}

/** Where and why an execution stopped. Its detail may quote the page, except when it is about a reference. */
export function stoppedAt(step: string | null, { reason, info }: StopError, acted: boolean): NonNullable<RunResult['stoppedAt']> {
  const { detail } = info;
  return { step, reason, acted, ...info, ...(detail !== undefined && reason !== 'stale_ref' && { detail: withoutReferences(detail) }) };
}
