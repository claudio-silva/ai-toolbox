import { createHash } from 'node:crypto';
import type { Authorization } from './authorization.ts';
import { findProhibition, type Verdict } from './classify.ts';
import type { Clock, Random } from './clock.ts';
import type { Config, FieldConfig, FormConfig, Hidden, Identified, OperationName, Operations } from './config.ts';
import { Controls, isBox, isChooser, isUsable, isWritable, POLL_MS, type Place } from './controls.ts';
import type { Decision } from './decision.ts';
import { StopError } from './errors.ts';
import { stoppedAt } from './executor.ts';
import type { Upload } from './files.ts';
import type { Gate } from './gate.ts';
import type { Hand } from './hand.ts';
import { typingMs } from './input/typing.ts';
import type { WriteRecord } from './journal.ts';
import { formNumber, formState } from './page/form.ts';
import { ancestors, descendants, linkUrl, textOf, valueOf, type DomNode, type Page, type PageNode } from './page/model.ts';
import { activatedBy, addressIn, linkIn, opensTab, submissionOf } from './page/native.ts';
import { addressMatches, objectIn, pathMatches } from './page/pattern.ts';
import { called, findAll, findOne, mayBeUnread, parseSelector, UNREAD, type Target } from './page/target.ts';
import { centsOf, normalize, quoted, sameText } from './page/text.ts';
import type { RunResult } from './result.ts';
import { withoutHash, type Session } from './session.ts';
import type { EffectState, Store } from './store.ts';

/** A declared operation, already compared with everything that does not depend on the page. */
export interface OperationPlan {
  run: string;
  client: string;
  key: string;
  operation: OperationName;
  authorization: Authorization;
  /** Private copies of the photos of a publication, with the approved sums. */
  photos: Upload | null;
  onStop: 'shot' | null;
}

/** What is needed to look for the proof of an effect, also after a restart. It has no text written by anyone. */
export interface Proof {
  operation: OperationName;
  object: string;
  /** A digest of what each field has to show. */
  values: Record<string, string>;
  photos: number | null;
  /** The listings, or the messages, that were already there. */
  known: string[];
  /** Whether a text has line breaks, any of which may have sent a part of it. */
  breaksLines: boolean;
}

/** One listing of the account, in the page that lists them. */
interface Row {
  node: PageNode;
  object: string;
  url: string;
  status: 'active' | 'withdrawn' | 'other';
}

/** A listing as the site shows it. */
interface View {
  values: Record<string, string>;
  photos: number;
}

interface Message {
  id: string;
  isOwn: boolean;
  text: string;
}

/** Time for a page to show what the declaration says that it has. */
const READY_MS = 10_000;
/** Time for the page to show that the site has answered, before it is opened again. */
const ANSWER_MS = 15_000;
const UPLOAD_MS = 60_000;
/** What each page of a proof may take, besides the pause between actions. */
const PAGE_MS = 15_000;
/** Pages opened from the submission until the end of the proof. */
const PROOF_PAGES = { publish: 3, edit: 3, withdraw: 1, message: 2 } as const;
/** A publication that finds more new listings than these cannot tell which one is its own. */
const MAX_CANDIDATES = 3;

/** While a page is still being built. */
const UNREADY: ReadonlySet<string> = new Set(['not_found', 'ambiguous', 'unsupported', 'expect_failed']);

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const collapse = (text: string) => text.normalize('NFC').replace(/\s+/gu, ' ').trim();

/** The form in which two values of a field are compared, or null when it is not a value of that kind. */
export function canonical(as: FieldConfig['as'], value: string): string | null {
  if (as === 'decimal') return centsOf(value)?.toString() ?? null;
  if (as === 'choice') return normalize(value);
  if (as === 'check') return value === 'true' || value === 'false' ? value : null;
  return collapse(value);
}

const fieldsOf = (declared: Operations, operation: OperationName): Record<string, FieldConfig> => (operation === 'withdraw' ? {} : declared[operation]!.form.fields);

/** Every CSS selector of a declaration. */
function cssIn(value: unknown): string[] {
  if (typeof value === 'string') return value.startsWith('css:') ? [value] : [];
  return typeof value === 'object' && value !== null ? Object.values(value).flatMap(cssIn) : [];
}

/** Identifiers that mean the same inside a selector. */
const PLAIN = /^[\w.-]+$/;

/** What a press sends besides the fields that people see, and where. */
interface Pressed {
  to: string;
  hidden: Hidden;
}

/** What a row shows and where it leads, with the identity of every node: a list drawn again has other ones. */
const marksOf = (node: DomNode, { id, tag, text, attributes, children } = node): unknown[] => [
  id,
  tag,
  text,
  attributes.href === undefined ? null : addressIn(node, attributes.href),
  Object.entries(attributes).filter(([name, value]) => name.startsWith('data-') && /\d/.test(value)),
  children.map((child) => marksOf(child)),
];

/** Where the link that a click activates leads, or null when it stays in the page. */
function linkOf(control: DomNode | null): string | null {
  const link = control && linkIn(control);
  return !link || withoutHash(link.address) === withoutHash(control.document.url) ? null : link.address;
}
const isInside = (node: PageNode, container: PageNode) => node === container || [...ancestors(node)].includes(container);

const unproved = (detail: string) => new StopError('unknown_outcome', detail);

/**
 * Executes the declared operations. The sequence is always the same: read what the site
 * has, open the page, fill it in, compare it whole with what was approved, press, and open the site again to see
 * whether it happened. Whatever is not as declared stops it.
 */
export class Operation {
  private readonly gate: Gate;
  private readonly session: Session;
  private readonly config: Config;
  private readonly declared: Operations;
  private readonly clock: Clock;
  private readonly store: Store;
  private readonly controls: Controls;
  /** The authorized object, which the declaration calls `{object}`. */
  private object = '';
  /** The selectors of the declaration, evaluated in every reading. */
  private css: string[] = [];
  private effect: NonNullable<RunResult['effect']> = 'not_started';
  /** The button of the operation is being pressed. Everything else that is clicked can only prepare or close something. */
  private isPressing = false;
  /** Where the link being clicked is expected to lead. */
  private follows: string | null = null;
  /** The button of the operation may have been pressed, so the authorization is spent. */
  private isSpent = false;
  /** The write is in the action log, and so counts for the limits. */
  private isAnnounced = false;
  /** Fields in which something was typed or chosen. */
  private readonly touched: string[] = [];
  private created: string | null = null;

  constructor(parts: { gate: Gate; session: Session; run: string; config: Config; clock: Clock; random: Random; store: Store }) {
    const { gate, session, clock } = parts;
    this.gate = gate;
    this.session = session;
    this.config = parts.config;
    this.declared = session.site.operations!;
    this.clock = clock;
    this.store = parts.store;
    this.controls = new Controls({ gate, session, run: parts.run, clock, random: parts.random, judge: (_, page, node) => this.judge(page, node) });
  }

  async run(plan: OperationPlan, epoch: number): Promise<RunResult> {
    return this.answer(plan.run, epoch, plan.onStop === 'shot', async () => {
      try {
        this.about(plan.authorization.object);
        await { publish: () => this.publish(plan), edit: () => this.edit(plan), withdraw: () => this.withdraw(plan), message: () => this.message(plan) }[plan.operation]();
      } finally {
        this.session.grant.endSubmission();
        this.record(plan.client, plan.key);
      }
    });
  }

  /** Looks for the proof of an effect whose result is not known. It never repeats the effect. */
  async verify(run: string, { client, key, proof }: { client: string; key: string; proof: Proof }, epoch: number): Promise<RunResult> {
    this.effect = 'unknown';
    return this.answer(run, epoch, false, async () => {
      this.about(proof.object);
      await this.prove(proof);
      this.record(client, key);
    });
  }

  private about(object: string): void {
    this.object = object;
    this.css = [...new Set(cssIn(this.declared).map((target) => parseSelector(this.filled(target)).css!))];
  }

  /** A target of the declaration, for the authorized object. */
  private filled(target: string): string {
    if (!target.includes('{object}')) return target;
    if (!PLAIN.test(this.object)) throw this.refuse('the identifier of the object cannot be used in a selector');
    return target.replaceAll('{object}', this.object);
  }

  private async answer(run: string, epoch: number, withShot: boolean, work: () => Promise<void>): Promise<RunResult> {
    const { controls } = this;
    let error: StopError | null = null;
    try {
      await work();
    } catch (reason) {
      if (!(reason instanceof StopError)) console.error(reason);
      error = reason instanceof StopError ? reason : new StopError('unsupported', 'internal error of the service');
      if (this.effect === 'unknown' && error.reason !== 'unknown_outcome') error = new StopError('unknown_outcome', { ...error.info, detail: `the effect could not be confirmed (${error.message})` });
    }
    const result: RunResult = { run, epoch, status: error ? 'stopped' : 'done', effect: this.effect };
    if (error) result.stoppedAt = stoppedAt(controls.path, error, controls.report.acted);
    if (this.created !== null) result.object = this.created;
    await controls.describeEnd(result, error !== null, withShot);
    return result;
  }

  // The four operations

  private async publish(plan: OperationPlan): Promise<void> {
    const { entry, form, photos, landing } = this.declared.publish!;
    const { authorization } = plan;
    const known = (await this.listings()).map(({ object }) => object);
    await this.openEntry('form', entry);
    const { page } = await this.see((now) => Object.values(form.fields).map((field) => this.field(now, field)));
    for (const [name, field] of Object.entries(form.fields)) {
      const empty = field.empty ?? (field.as === 'check' ? 'false' : '');
      if (!this.isEqual(field, valueOf(this.field(page, field)), empty)) throw new StopError('unsupported', `the form did not open empty (${name}); the site restored a draft`);
    }
    if (this.pictures(page, photos.thumbnail).length > 0) throw new StopError('unsupported', 'the form did not open empty (photos); the site restored a draft');
    const proof = this.proofOf(plan, known);
    this.controls.beforeBreak = () => this.intend(plan, proof);
    try {
      await this.fillIn(form, authorization);
      const { paths } = plan.photos!;
      let pictures: string[] = [];
      for (const [index, path] of paths.entries()) {
        this.controls.at(`photos.${index + 1}`);
        const place = this.place((now) => this.one(now, photos.button));
        await this.controls.upload(place, [path], this.css, async () => {
          const { value } = await this.see((now) => {
            const shown = this.pictures(now, photos.thumbnail);
            if (shown.length !== index + 1) throw new StopError('expect_failed', `there are ${shown.length} photos, expected ${index + 1}`);
            return shown;
          }, UPLOAD_MS);
          // The site keeps the order in which they were sent.
          if (pictures.some((picture, position) => value[position] !== picture)) throw new StopError('unsupported', 'the order of the photos changed');
          pictures = value;
        });
      }
      const document = (await this.read()).document;
      await this.submit(plan, form, document, known, true, (now) => {
        if (this.pictures(now, photos.thumbnail).join('\n') !== pictures.join('\n')) throw this.refuse('the photos are not the authorized ones');
        return {};
      }, (now) => pathMatches(landing, now.url));
    } catch (error) {
      await this.checkUnsent(plan, proof, 1, async () => (await this.listings()).some(({ object }) => !known.includes(object)));
      throw error;
    }
  }

  private async edit(plan: OperationPlan): Promise<void> {
    const { open, page: address, object, form, thumbnail, landing } = this.declared.edit!;
    const { authorization } = plan;
    const row = (await this.listings()).find((one) => one.object === authorization.object);
    if (!row) throw new StopError('not_found', 'the listing is not in the list of the account');
    if (row.status !== 'active') throw new StopError('unsupported', 'the listing is not active');
    const before = await this.view(authorization.object, row.url);
    const proof = this.proofOf(plan, []);
    if (before.photos !== authorization.photoCount) throw this.refuse('the listing does not have the authorized number of photos');
    if (this.differs(before, proof).length === 0) return this.satisfied();
    const { account } = this.session.grant.info;
    // A value that differs from what the site shows, or from the last one that was confirmed, is a change for the limits.
    const unconfirmed = this.limited(form.fields).filter((name) => this.store.confirmed(account, authorization.object, name) !== proof.values[name]);
    const changes = this.changesOf(form.fields, [...new Set([...this.differs(before, proof), ...unconfirmed])]);
    this.checkLimits(plan, changes);

    this.controls.at('form');
    this.follows = address;
    await this.controls.act('click', { opensPage: true }, await this.pressing((now) => this.one(now, open)));
    this.follows = null;
    const { page } = await this.see((now) => {
      if (objectIn(address, now.url) !== authorization.object) throw new StopError('expect_failed', 'the page that opened is not the one that edits this listing');
      this.identify(now, null, object, authorization.object);
      return Object.values(form.fields).map((field) => this.field(now, field));
    });
    await this.dismiss();
    // Some sites save each field by itself, so a crash from here on must not leave the impression that nothing happened.
    this.intend(plan, proof);
    try {
      await this.fillIn(form, authorization);
      await this.submit(plan, form, page.document, [], true, (now) => {
        if (objectIn(address, now.url) !== authorization.object) throw this.refuse('the page is no longer the one that edits this listing');
        this.identify(now, null, object, authorization.object);
        if (this.pictures(now, thumbnail).length !== authorization.photoCount) throw this.refuse('the form does not have the authorized number of photos');
        return changes;
      }, (now) => pathMatches(landing, now.url));
    } catch (error) {
      if (this.effect === 'not_started' && this.touched.length > 0) await this.checkUntouched(plan, before, proof, error);
      throw error;
    }
  }

  private async withdraw(plan: OperationPlan): Promise<void> {
    const { button, confirm, ...sent } = this.declared.withdraw!;
    const { object } = plan.authorization;
    const row = (await this.listings()).find((one) => one.object === object);
    if (!row) throw new StopError('not_found', 'the listing is not in the list of the account');
    if (row.status === 'withdrawn') return this.satisfied();
    if (row.status !== 'active') throw new StopError('unsupported', 'the listing is not active');
    const proof = this.proofOf(plan, []);
    const opener = (now: Page): PageNode => {
      const current = this.rows(now).find((one) => one.object === object);
      if (current?.status !== 'active') throw new StopError('not_found', 'the listing is no longer active in the list');
      return this.one(now, button, current.node);
    };
    const isGone = (now: Page) => this.rows(now).every((one) => one.object !== object || one.status === 'withdrawn');
    const compare = (pressed: Pressed) => (now: Page, node: PageNode) => {
      this.compareDestination(now, node, pressed.to);
      this.compareForm(now, node, { fields: {}, hidden: pressed.hidden }, {});
      return {};
    };
    this.controls.at('withdraw');
    if (!confirm) {
      await this.press(plan, proof, opener, compare(sent), false, true, isGone);
      return this.prove(proof);
    }
    if (this.all(await this.read(), confirm.dialog).length > 0) throw new StopError('unsupported', 'a confirmation was already open');
    const first = await this.press(plan, proof, opener, compare(sent), false, false, (now) => this.all(now, confirm.dialog).length === 1);
    // Without the dialog nobody knows what the button did.
    if (this.effect === 'unknown') return this.prove(proof);
    // The site has answered with a question, so whoever asked to stop does not have to wait for anything else.
    this.session.grant.endSubmission();
    const chosen = this.rows(first.page).find((one) => one.object === object)!.node.dom!;
    this.controls.at('confirm');
    const accept = (now: Page): PageNode => {
      const dialog = this.one(now, confirm.dialog);
      this.identify(now, dialog, confirm.object, object);
      return this.one(now, confirm.button, dialog);
    };
    try {
      await this.press(plan, proof, accept, (now, node) => {
        // The list behind the dialog may be missing from the accessibility tree, but not from the document.
        const current = now.dom.get(chosen.id);
        if (now.document !== first.page.document || !current || JSON.stringify(marksOf(current)) !== JSON.stringify(marksOf(chosen))) throw new StopError('moved', 'the row of the listing changed while the confirmation was open');
        return compare(confirm)(now, node);
      }, false, true, (now) => this.all(now, confirm.dialog).length === 0 && isGone(now));
    } catch (error) {
      if (this.effect === 'not_started' && (await this.wasWithdrawn(plan, proof))) return;
      throw error;
    }
    await this.prove(proof);
  }

  private async message(plan: OperationPlan): Promise<void> {
    const { form } = this.declared.message!;
    const { object, lastMessage } = plan.authorization;
    const { page, messages } = await this.conversation(object);
    const proof = this.proofOf(plan, messages.map(({ id }) => id));
    const last = messages.findIndex(({ id }) => id === lastMessage);
    const later = messages.slice(last + 1);
    if (last >= 0 && later.length === 1 && later[0]!.isOwn && digest(later[0]!.text) === proof.values.text) return this.satisfied();
    if (last < 0 || later.length > 0) throw this.refuse('the last message of the conversation is not the one in the authorization');
    this.controls.beforeBreak = () => this.intend(plan, proof);
    try {
      await this.fillIn(form, plan.authorization);
      await this.submit(plan, form, page.document, proof.known, false, (now) => {
        this.identify(now, null, this.declared.message!.object, object);
        if (this.messages(now).at(-1)?.id !== lastMessage) throw this.refuse('another message arrived in the conversation');
        return {};
      }, (now) => this.messages(now).some(({ id, isOwn }) => isOwn && !proof.known.includes(id)));
    } catch (error) {
      await this.checkUnsent(plan, proof, PROOF_PAGES.message, async () => (await this.conversation(object)).messages.some(({ id, isOwn }) => isOwn && !proof.known.includes(id)));
      throw error;
    }
  }

  // Before the submission

  private async fillIn({ fields }: FormConfig, { operation, values, expiresAt }: Authorization): Promise<void> {
    const { controls } = this;
    // Known before the first field, because a text that stops halfway stays in the site.
    const texts = Object.keys(fields).filter((name) => fields[name]!.as === 'text');
    const needed = texts.reduce((sum, name) => sum + typingMs(values[name]!), 0);
    this.reserve(operation, needed);
    if (this.clock.now() + needed >= Date.parse(expiresAt)) throw this.refuse('the authorization expires before the typing would end');
    controls.forget();
    for (const [name, field] of Object.entries(fields)) {
      controls.at(`fields.${name}`);
      const place = this.place((now, accepts) => this.one(now, field.at, null, accepts));
      const value = values[name]!;
      try {
        if (field.as === 'choice') await controls.choose(place, value);
        else if (field.as === 'check') await controls.check(place, value === 'true');
        else await controls.fill(place, value, (a, b) => this.isEqual(field, a, b));
      } finally {
        if (controls.report.acted) this.touched.push(name);
      }
    }
  }

  /**
   * Presses the button of a form, if the whole form has what was approved: every declared field, and nothing else.
   * Then the site is opened again to prove what happened.
   */
  private async submit(plan: OperationPlan, form: FormConfig, document: string, known: string[], opensPage: boolean, compare: (now: Page) => Partial<WriteRecord>, answered: (now: Page) => boolean): Promise<void> {
    this.controls.at('submit');
    const { values } = plan.authorization;
    const proof = this.proofOf(plan, known);
    await this.press(plan, proof, (now) => this.one(now, form.submit.button), (now, node) => {
      if (now.document !== document) throw this.refuse('the page is no longer the one that was filled in');
      this.compareDestination(now, node, form.submit.to);
      this.compareForm(now, node, form, values);
      return compare(now);
    }, opensPage, true, answered);
    await this.prove(proof);
  }

  /** What the page says about where a press leads has to be what was declared, for the authorized object. */
  private compareDestination(page: Page, { dom }: PageNode, to: string): void {
    const control = dom && activatedBy(page, dom);
    const submission = control && submissionOf(page, control);
    const goal = submission && (to !== 'script' || submission.isExplicit) ? submission.action : linkOf(control);
    if (to === 'script' && goal !== null) throw this.refuse('the page shows where the button leads, and the declaration does not state it');
    if (to !== 'script' && (goal === null || !addressMatches(to, goal, this.object))) throw this.refuse('the button does not lead to the declared address');
  }

  private compareForm(page: Page, button: PageNode, { fields, hidden }: Pick<FormConfig, 'fields' | 'hidden'>, values: Record<string, string>): void {
    const compareHidden = (name: string | null, label: string, value: string) => {
      if (name === null || !Object.hasOwn(hidden, name)) throw this.refuse(`the field ${quoted(label, 60)} is not part of the declaration`);
      const source = hidden[name]!;
      if (typeof source !== 'string') return;
      if (source.includes('{object}')) {
        if (value !== source.replaceAll('{object}', () => this.object)) throw this.refuse(`the field ${quoted(label, 60)} is not that of the authorized object`);
      } else if (!this.isEqual(fields[source]!, value, values[source]!)) throw this.refuse(`the field ${quoted(label, 60)} does not follow the value of ${source}`);
    };
    const pressed = button.dom && activatedBy(page, button.dom);
    const { name: sentAs, value: sent } = pressed?.attributes ?? {};
    // Its value is sent with the form. In an `input` it is usually the label, by which the button was found.
    if (sentAs && sent && !sameText(sent, button.name)) compareHidden(sentAs, sentAs, sent);
    const names = new Map(Object.entries(fields).map(([name, field]) => [this.field(page, field).id, name]));
    const number = formNumber(page, button.dom);
    for (const [id, name] of names) {
      if (!this.isEqual(fields[name]!, valueOf(page.byId.get(id)!), values[name]!)) throw this.refuse(`${name} does not have the authorized value`);
      const own = formNumber(page, page.dom.get(id) ?? null);
      if (own !== number && own !== 0) throw this.refuse(`${name} belongs to another form`);
    }
    for (const { id, label, value, form, hidden: name } of formState(page).values()) {
      // A control outside every form may be read by a script, so it also counts, except next to a button that has nothing to fill in.
      if (names.has(id) || (form === 0 ? names.size === 0 : form !== number)) continue;
      compareHidden(name, label, value);
    }
  }

  /**
   * One input that may have the effect. With `commits`, the site was not going to ask anything else. The intention is
   * recorded before it, and everything is found and compared again with the pointer already there.
   */
  private async press(...press: Parameters<Operation['pressOnce']>): Promise<Decision> {
    this.isPressing = true;
    try {
      return await this.pressOnce(...press);
    } finally {
      this.isPressing = false;
    }
  }

  private async pressOnce(plan: OperationPlan, proof: Proof, find: (now: Page) => PageNode, compare: (now: Page, node: PageNode) => Partial<WriteRecord>, opensPage: boolean, commits: boolean, answered: (now: Page) => boolean): Promise<Decision> {
    const { controls, session, gate } = this;
    const { authorization } = plan;
    const place = this.place(find);
    const decide = (now: Page): Decision & { also: WriteRecord } => {
      this.signedIn(now);
      if (this.clock.now() >= Date.parse(authorization.expiresAt)) throw this.refuse('the authorization expired');
      const node = place.find(now, isUsable);
      return { ...controls.decide('click', now, node), also: { ...this.writeOf(plan), ...compare(now, node) } };
    };
    await controls.find(place, isUsable);
    this.reserve(plan.operation);
    // Chrome does not report a change in the state of a field, so an earlier reading is not enough to compare a form.
    const first = decide(await this.read());
    const effect = { client: plan.client, key: plan.key, name: plan.operation, proof: JSON.stringify(proof), write: first.also, commits };
    let hasAnswer = false;
    try {
      await controls.act('click', { opensPage, effect }, async (hand) => {
        this.forgetConfirmed(plan);
        await hand.click(first.node, first.page, controls.again(first, this.css, decide), true);
        await gate.settle(session);
        hasAnswer = await this.isAnswered(answered);
      });
    } catch (error) {
      if (!controls.report.committed) throw error;
      // The click was made. What the page shows now, or fails to show, proves nothing.
      if (!(error instanceof StopError)) console.error(error);
      this.effect = 'unknown';
      this.presume(plan, proof);
      if (session.grant.interrupted) throw error;
    } finally {
      this.isSpent ||= controls.report.logged === true;
      this.isAnnounced ||= commits && controls.report.logged === true;
    }
    if (commits || !hasAnswer) {
      this.effect = 'unknown';
      this.presume(plan, proof);
    }
    return first;
  }

  /** Records the intention before anything that may already be the write. */
  private intend({ client, key, operation, authorization }: OperationPlan, proof: Proof): void {
    if (this.store.findEffect(client, key)) return;
    const { account } = this.session.grant.info;
    this.store.recordIntent({ client, key, authorization: authorization.id, effect: operation, account, object: proof.object, proof: JSON.stringify(proof) }, this.clock.now());
  }

  /** Spends the limits of a write that may have happened and that no action announced. Nothing here needs the browser, which the user may already have. */
  private presume(plan: OperationPlan, proof: Proof, changes: Partial<WriteRecord> = {}): void {
    if (this.isAnnounced) return;
    this.isAnnounced = true;
    this.intend(plan, proof);
    this.forgetConfirmed(plan);
    this.gate.presume(this.session, plan.run, this.controls.path, { ...this.writeOf(plan), ...changes });
  }

  private forgetConfirmed({ operation, authorization }: OperationPlan): void {
    for (const name of this.limited(fieldsOf(this.declared, operation))) this.store.confirm(this.session.grant.info.account, authorization.object, name, null);
  }

  /** Waits for the page to react, so that opening it again does not interrupt what the site is doing. */
  private async isAnswered(answered: (now: Page) => boolean): Promise<boolean> {
    try {
      await this.see((now) => {
        if (!answered(now)) throw new StopError('expect_failed', 'the site has not answered yet');
      }, ANSWER_MS);
      return true;
    } catch (error) {
      if (error instanceof StopError && UNREADY.has(error.reason)) return false;
      throw error;
    }
  }

  /** The pages and the time of the proof are kept from the start, besides what comes `before` it. */
  private reserve(operation: OperationName, before = 0): void {
    const { grant } = this.session;
    const pages = PROOF_PAGES[operation];
    if (this.gate.remainingPages(this.session) < pages) throw new StopError('limit_reached', 'the session has no pages left to confirm the result');
    const needed = ANSWER_MS + pages * (PAGE_MS + this.config.policy.pace.pauseMs[1]);
    if (grant.end - this.clock.now() < before + needed) throw new StopError('limit_reached', 'the session has no time left to confirm the result');
  }

  /** After an edit that stopped halfway: a site that saves by itself may have changed the listing, and only the listing itself proves that it has not. */
  private async checkUntouched(plan: OperationPlan, before: View, proof: Proof, cause: unknown): Promise<void> {
    const now = await this.lookAgain(2, () => this.reach(proof.object));
    if (now && JSON.stringify(now) === JSON.stringify(before)) return;
    this.effect = 'unknown';
    this.presume(plan, proof, this.changesOf(this.declared.edit!.form.fields, this.touched));
    if (now) throw new StopError('unknown_outcome', `the site saved changes before the button was pressed, and this flow is not supported (${cause instanceof Error ? cause.message : ''})`);
  }

  /**
   * After a publication or a message that stopped before its button was pressed. A line break may have sent the first
   * part, even if the field kept the text, so only the site itself, read again, proves that it did not.
   */
  private async checkUnsent(plan: OperationPlan, proof: Proof, pages: number, hasNew: () => Promise<boolean>): Promise<void> {
    if (!this.controls.brokeLine || this.effect !== 'not_started') return;
    if ((await this.lookAgain(pages, hasNew)) === false) return;
    this.effect = 'unknown';
    this.presume(plan, proof);
  }

  /** After a withdrawal that stopped with the confirmation open: the site may have removed the listing before asking. */
  private async wasWithdrawn(plan: OperationPlan, proof: Proof): Promise<boolean> {
    // Whoever interrupts it cannot wait for another page. The question of the site is what tells that it was still going to do it.
    if (this.session.grant.interrupted) return false;
    const row = await this.lookAgain(1, async () => (await this.listings()).find(({ object }) => object === proof.object));
    if (row?.status === 'active') return false;
    this.effect = 'unknown';
    this.presume(plan, proof);
    if (row?.status === 'withdrawn') this.effect = 'done';
    return this.effect === 'done';
  }

  /** Reads the site again without losing the place where the work stopped, which matters more than not being able to look. */
  private async lookAgain<T>(pages: number, look: () => Promise<T>): Promise<T | null> {
    const { session, controls } = this;
    if (session.grant.interrupted || this.gate.remainingPages(session) < pages) return null;
    const { path, report } = controls;
    controls.report = { acted: false, committed: false };
    try {
      return await look();
    } catch (error) {
      if (!(error instanceof StopError)) console.error(error);
      return null;
    } finally {
      controls.path = path;
      controls.report = report;
    }
  }

  private satisfied(): void {
    this.effect = 'already_satisfied';
  }

  // The proof

  /** Opens the site again and looks for the only change that the operation was meant to make. */
  private async prove(proof: Proof): Promise<void> {
    const { account } = this.session.grant.info;
    const { controls } = this;
    const { acted } = controls.report;
    controls.at('proof');
    try {
      if (proof.operation === 'withdraw') {
        const row = (await this.listings()).find((one) => one.object === proof.object);
        if (row?.status !== 'withdrawn') throw unproved('the listing does not appear as withdrawn');
      } else if (proof.operation === 'edit') {
        const wrong = this.differs(await this.reach(proof.object), proof);
        if (wrong.length > 0) throw unproved(`the listing does not show what was approved (${wrong.join(', ')})`);
      } else if (proof.operation === 'message') {
        const { messages } = await this.conversation(proof.object);
        const own = messages.filter(({ id, isOwn }) => isOwn && !proof.known.includes(id));
        const sent = own.filter(({ text }) => digest(text) === proof.values.text);
        if (sent.length !== 1) throw unproved(sent.length === 0 ? 'the message does not appear in the conversation' : 'there is more than one new message with this text');
        // What the account sent afterwards does not matter, but what came before may be a part of this message.
        if (own[0] !== sent[0]) throw unproved('the account sent something else just before this message, which may be a part of it');
      } else {
        const others = new Set([...proof.known, ...this.store.createdIn(account)]);
        const fresh = (await this.listings()).filter(({ object, status }) => status === 'active' && !others.has(object));
        // One of them may be a part of this one, sent by a line break.
        if (fresh.length > 1 && proof.breaksLines) throw unproved(`there are ${fresh.length} new listings`);
        if (fresh.length > MAX_CANDIDATES) throw unproved(`there are ${fresh.length} new listings, and it is not clear which one is this`);
        const matching: string[] = [];
        for (const { object, url } of fresh) if (this.differs(await this.view(object, url), proof).length === 0) matching.push(object);
        if (matching.length !== 1) throw unproved(matching.length === 0 ? 'no new listing shows what was approved' : 'there is more than one new listing with this content');
        this.created = matching[0]!;
      }
      this.effect = 'done';
      const fields = proof.operation === 'withdraw' || proof.operation === 'message' ? [] : this.limited(fieldsOf(this.declared, proof.operation));
      for (const name of fields) this.store.confirm(account, this.created ?? proof.object, name, proof.values[name]!);
    } finally {
      controls.report.acted ||= acted;
    }
  }

  /** A failure to write leaves `unknown` in the database, which is what a restart has to find. */
  private record(client: string, key: string): void {
    if (this.effect === 'already_satisfied') return;
    try {
      if (this.effect === 'not_started' && !this.isSpent && !this.isAnnounced) this.store.forgetIntent(client, key);
      else if (this.store.findEffect(client, key)) this.store.resolveEffect(client, key, this.effect satisfies EffectState, this.created, this.clock.now());
    } catch (error) {
      console.error(error);
    }
  }

  private proofOf({ operation, authorization, photos }: OperationPlan, known: string[]): Proof {
    const fields = fieldsOf(this.declared, operation);
    const values = Object.fromEntries(Object.entries(fields).map(([name, { as }]) => [name, digest(canonical(as, authorization.values[name]!)!)]));
    return { operation, object: authorization.object, values, photos: photos?.paths.length ?? authorization.photoCount ?? null, known, breaksLines: Object.values(authorization.values).some((value) => /[\r\n]/.test(value)) };
  }

  private differs(view: View, proof: Proof): string[] {
    const wrong = Object.keys(proof.values).filter((name) => view.values[name] !== proof.values[name]);
    return proof.photos === null || view.photos === proof.photos ? wrong : [...wrong, 'photos'];
  }

  // Limits and the authorization

  private writeOf({ operation, authorization }: OperationPlan): WriteRecord {
    const { receivedAt, initiated } = authorization;
    return { kind: operation, object: authorization.object, authorization: authorization.id, ...(receivedAt && { receivedAt }), ...(initiated && { initiated }) };
  }

  /** The fields whose changes have limits of their own. */
  private limited(fields: Record<string, FieldConfig>): string[] {
    return Object.keys(fields).filter((name) => fields[name]!.spends !== undefined);
  }

  /** What the action log says about an edit. */
  private changesOf(fields: Record<string, FieldConfig>, names: string[]): Pick<WriteRecord, 'fields' | 'spends'> {
    const spends = [...new Set(names.flatMap((name) => fields[name]!.spends ?? []))].toSorted();
    return { fields: names.toSorted(), ...(spends.length > 0 && { spends }) };
  }

  /** Known before filling in anything; the gate checks it again before the click. */
  private checkLimits(plan: OperationPlan, extra: Partial<WriteRecord>): void {
    const refusal = this.gate.refuseWrite(this.session, { ...this.writeOf(plan), ...extra });
    if (refusal) throw refusal;
  }

  private refuse(detail: string): StopError {
    return this.gate.refuse(this.session, 'forbidden', 'authorization', detail);
  }

  /** The declaration says which control it is; what remains to know is whether the browser would do something else with it. */
  private judge(page: Page, node: PageNode): Verdict {
    const { session, gate } = this;
    const denied = findProhibition(session.site, page, node);
    if (denied) throw gate.refuse(session, denied.reason, denied.criterion, denied.detail);
    const control = node.dom && activatedBy(page, node.dom);
    const submission = control && submissionOf(page, control);
    // This method only closes the dialog that has the form.
    const submits = submission?.method === 'dialog' ? null : submission;
    const link = linkOf(control);
    const goal = submits?.action ?? link;
    if (submits?.opensTab || (link && opensTab(linkIn(control!)!.target))) throw gate.refuse(session, 'unsupported', 'class', `${called(node)} opens another tab`);
    const isOwn = goal === null || (URL.canParse(goal) && session.site.origins.includes(new URL(goal).origin));
    if (!isOwn) throw gate.refuse(session, 'forbidden', 'site-border', `${called(node)} leads outside the site`);
    if (!this.isPressing) {
      if (submits) throw gate.refuse(session, 'forbidden', 'class', `${called(node)} submits a form, and only the button of the operation may do that`);
      if (link !== null && !(this.follows !== null && addressMatches(this.follows, link, this.object))) throw gate.refuse(session, 'forbidden', 'class', `${called(node)} leads to a page other than the declared one`);
    }
    return { opensPage: false, submits };
  }

  // Pages

  private read(): Promise<Page> {
    return this.gate.read(this.session, this.css);
  }

  private place(find: (page: Page, accepts?: (node: PageNode) => boolean) => PageNode): Place {
    return { css: this.css, find };
  }

  /** Reads until the page is complete, with the right account, and `look` finds what it needs. */
  private async see<T>(look: (page: Page) => T, timeoutMs = READY_MS): Promise<{ page: Page; value: T }> {
    const deadline = this.clock.now() + timeoutMs;
    for (;;) {
      try {
        const page = await this.read();
        this.signedIn(page);
        return { page, value: look(page) };
      } catch (error) {
        if (!(error instanceof StopError) || !UNREADY.has(error.reason) || this.clock.now() >= deadline) throw error;
      }
      await this.gate.idle(this.session, POLL_MS);
    }
  }

  private signedIn(page: Page): void {
    const { at: where, is } = this.declared.account;
    if (!sameText(textOf(this.one(page, where)), is)) throw this.refuse('the page shows another account');
  }

  private async openEntry(step: string, entry: string): Promise<void> {
    const { site } = this.session;
    await this.load(step, { url: new URL(site.entries[entry]!, site.origins[0]).href, origin: 'entry', entry });
  }

  private async openLink(step: string, url: string): Promise<void> {
    const seen = this.session.seen.get(url);
    if (!seen?.after || seen.denied) throw this.gate.refuse(this.session, 'forbidden', 'site-border', 'the link cannot be followed');
    await this.load(step, { url, origin: 'link', seenIn: seen.after });
  }

  /** What an earlier document shows may be only what its scripts expected to happen, so it has to be another one. */
  private async load(step: string, spec: { url: string; origin: 'entry' | 'link'; entry?: string; seenIn?: number }): Promise<void> {
    this.controls.path = step;
    let old = '';
    await this.controls.act('open', { opensPage: true, ...spec }, (hand) => {
      old = this.gate.document;
      return hand.navigate(spec.url);
    });
    await this.see(({ document }) => {
      if (document === old) throw new StopError('expect_failed', 'the site did not load the page again, so what it shows proves nothing');
    });
    await this.dismiss();
  }

  /** Closes what covers the page, when the declaration says how. */
  private async dismiss(): Promise<void> {
    for (const target of this.declared.dismiss) {
      if (this.all(await this.read(), target).length === 1) await this.controls.click(this.place((now) => this.one(now, target)));
    }
  }

  private async pressing(find: (now: Page) => PageNode): Promise<(hand: Hand) => Promise<void>> {
    const { controls } = this;
    const { page, node } = await controls.find(this.place(find));
    const decide = (now: Page) => controls.decide('click', now, find(now));
    const first = decide(page);
    return (hand) => hand.click(node, page, controls.again(first, this.css, decide));
  }

  private async listings(): Promise<Row[]> {
    await this.openEntry(this.controls.path === 'proof' ? 'proof' : 'listings', this.declared.listings!.entry);
    return (await this.see((page) => this.rows(page))).value;
  }

  /** Every listing of the account. The page has to say how many there are, and to show all of them. */
  private rows(page: Page): Row[] {
    const { row, link, status, active, withdrawn, count } = this.declared.listings!;
    const nodes = this.all(page, row);
    const total = /\d+/.exec(textOf(this.one(page, count)))?.[0];
    if (total === undefined || Number(total) !== nodes.length) throw new StopError('unsupported', `the page shows ${nodes.length} listings and states a total of ${total ?? 'an unknown number'}`);
    const rows = nodes.map((node): Row => {
      const links = [node, ...descendants(node)].flatMap((inner) => {
        const url = linkUrl(inner);
        const object = url !== null && this.session.owns(url) ? objectIn(link, url) : null;
        return object === null ? [] : [{ object, url: url!.split('#', 1)[0]! }];
      });
      if (new Set(links.map(({ object }) => object)).size !== 1) throw new StopError('unsupported', 'a row of the list does not identify its listing');
      const shown = textOf(this.one(page, status, node));
      return { node, ...links[0]!, status: sameText(shown, active) ? 'active' : sameText(shown, withdrawn) ? 'withdrawn' : 'other' };
    });
    if (new Set(rows.map(({ object }) => object)).size !== rows.length) throw new StopError('ambiguous', 'there are repeated listings in the list');
    return rows;
  }

  /** Opens a listing through the list of the account. */
  private async reach(object: string): Promise<View> {
    const row = (await this.listings()).find((one) => one.object === object);
    if (!row) throw new StopError('not_found', 'the listing is not in the list of the account');
    return this.view(object, row.url);
  }

  private async view(object: string, url: string): Promise<View> {
    const declared = this.declared.view!;
    const fields = { ...this.declared.publish?.form.fields, ...this.declared.edit?.form.fields };
    await this.openLink(this.controls.path === 'proof' ? 'proof' : 'listing', url);
    const { value } = await this.see((page): View => {
      this.identify(page, null, declared.object, object);
      const values = Object.entries(declared.fields).map(([name, place]) => {
        const text = textOf(this.one(page, typeof place === 'string' ? place : place.at));
        const { as } = fields[name]!;
        const value = typeof place === 'string' ? canonical(as, text) : sameText(text, place.checked) ? 'true' : sameText(text, place.unchecked) ? 'false' : null;
        if (value === null) throw new StopError('unsupported', `the value of ${name} in the listing cannot be interpreted`);
        return [name, digest(value)];
      });
      return { values: Object.fromEntries(values) as Record<string, string>, photos: this.all(page, declared.photo).length };
    });
    return value;
  }

  private async conversation(object: string): Promise<{ page: Page; messages: Message[] }> {
    const { entry, link, object: identified } = this.declared.message!;
    const step = this.controls.path === 'proof' ? 'proof' : 'conversation';
    const find = () => [...this.session.seen.keys()].find((url) => objectIn(link, url) === object);
    if (find() === undefined) await this.openEntry(step, entry);
    const url = find();
    if (url === undefined) throw new StopError('not_found', 'the conversation is not in the list of the account');
    await this.openLink(step, url);
    const { page, value } = await this.see((now) => {
      this.identify(now, null, identified, object);
      return this.messages(now);
    });
    return { page, messages: value };
  }

  private messages(page: Page): Message[] {
    const { item, id, own, text } = this.declared.message!;
    const mine = this.all(page, own);
    const messages = this.all(page, item).map((node): Message => {
      const key = node.dom?.attributes[id];
      if (!key) throw new StopError('unsupported', 'a message of the conversation has no identifier');
      return { id: key, isOwn: mine.includes(node), text: collapse(textOf(this.one(page, text, node))) };
    });
    if (new Set(messages.map((message) => message.id)).size !== messages.length) throw new StopError('ambiguous', 'there are repeated messages in the conversation');
    return messages;
  }

  // Elements

  private targetOf(target: string): Target {
    return [parseSelector(this.filled(target))];
  }

  /** Every element that matches, all of them inside `container` if there is one. */
  private all(page: Page, target: string, container: PageNode | null = null): PageNode[] {
    const wanted = this.targetOf(target);
    if (mayBeUnread(page, wanted, this.session.references)) throw new StopError('unsupported', UNREAD);
    return findAll(page, wanted, this.session.references).filter((node) => !container || isInside(node, container));
  }

  private one(page: Page, target: string, container: PageNode | null = null, accepts: (node: PageNode) => boolean = () => true): PageNode {
    return findOne(page, this.targetOf(target), this.session.references, (node) => (!container || isInside(node, container)) && accepts(node));
  }

  private field(page: Page, { at: where, as }: FieldConfig): PageNode {
    return this.one(page, where, null, as === 'choice' ? isChooser : as === 'check' ? isBox : isWritable);
  }

  /** What tells the pictures of a form apart, in their order. */
  private pictures(page: Page, thumbnail: string): string[] {
    return this.all(page, thumbnail).map(({ dom }) => dom?.attributes.src ?? '');
  }

  private identify(page: Page, container: PageNode | null, { at: where, is }: Identified, object: string): void {
    const text = collapse(textOf(this.one(page, where, container)));
    if (text !== is.replace('{object}', () => object)) throw new StopError('expect_failed', 'the page does not identify this object');
  }

  /** Whether a control holds a value. In a text, spaces and line breaks also have to be the same. */
  private isEqual({ as }: FieldConfig, actual: string, wanted: string): boolean {
    if (as === 'text') return actual.replaceAll('\r\n', '\n') === wanted.replaceAll('\r\n', '\n');
    const value = canonical(as, actual);
    return value === canonical(as, wanted) && (value !== null || actual === wanted);
  }
}
