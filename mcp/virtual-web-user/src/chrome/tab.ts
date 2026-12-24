import type { Clock } from '../clock.ts';
import { ConnectionLost, type Connection, type Params } from './connection.ts';
import { READ_METHODS, type Method } from './methods.ts';

const READINGS: ReadonlySet<string> = new Set(READ_METHODS);

/** A dialog of the browser blocks the page, and with it every answer about it. */
export class DialogOpen extends Error {}

/** One tab and what its events say: address, loading, changes, dialogs. */
export class Tab {
  readonly targetId: string;
  url = 'about:blank';
  /** Changes with every full navigation. */
  document = '';
  loading = false;
  /** Increases with every change of the page that Chrome reports. */
  version = 0;
  /** The same, without the changes that only move or decorate, such as an animation. */
  contentVersion = 0;
  changedAt: number;
  /** Pages opened so far, including those opened by the site without a full navigation. */
  pages = 0;
  dialog: { type: string; message: string } | null = null;
  /** The page opened another tab. */
  popup = false;
  /** The address that the last window opened by the page was given. */
  popupUrl = '';
  closed = false;
  /** Elements that were once secret, by document: a site may stop saying it, for instance to show a password. */
  private readonly secrets = new Map<string, Set<number>>();
  /** Throws when nothing else may be read. A reading takes several commands, and each one needs the right to it. */
  mayRead: () => void = () => {};
  /** The tab, or the connection to it, was lost. It is not called when the service leaves it. */
  onLost: (crashed: boolean) => void = () => {};
  /**
   * Node id of the document, while Chrome reports changes of the whole tree. It says nothing about what happens inside
   * an element that was added later, so an addition means that the tree has to be asked for again.
   */
  root: number | null = null;
  private readonly connection: Connection;
  private readonly sessionId: string;
  private readonly clock: Clock;
  private readonly inFlight = new Set<(error: Error) => void>();
  private readonly onceListeners = new Map<string, (params: Params) => void>();
  private mainFrame = '';

  private constructor(connection: Connection, targetId: string, sessionId: string, clock: Clock) {
    this.connection = connection;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.clock = clock;
    this.changedAt = clock.now();
    connection.listen(sessionId, (method, params) => this.receive(method, params));
  }

  static async attach(connection: Connection, targetId: string, clock: Clock): Promise<Tab> {
    const { sessionId } = await connection.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
    const tab = new Tab(connection, targetId, sessionId, clock);
    await tab.send('Page.enable');
    await tab.send('DOM.enable');
    const { frameTree } = await tab.send<{ frameTree: { frame: { id: string; url: string; loaderId: string } } }>('Page.getFrameTree');
    tab.mainFrame = frameTree.frame.id;
    tab.url = frameTree.frame.url;
    tab.document = frameTree.frame.loaderId;
    return tab;
  }

  /** Fails at once, instead of waiting for an answer, while a dialog is open. */
  async send<T = Params>(method: Method, params: Params = {}): Promise<T> {
    if (method === 'Page.handleJavaScriptDialog') return this.connection.send<T>(method, params, this.sessionId);
    if (this.dialog) throw new DialogOpen(this.dialog.message);
    if (READINGS.has(method)) this.mayRead();
    const { promise, reject } = Promise.withResolvers<never>();
    this.inFlight.add(reject);
    try {
      return await Promise.race([this.connection.send<T>(method, params, this.sessionId), promise]);
    } finally {
      this.inFlight.delete(reject);
    }
  }

  secretsOf(document: string): Set<number> {
    const known = this.secrets.get(document) ?? new Set();
    this.secrets.set(document, known);
    return known;
  }

  once(event: string, listener: (params: Params) => void): void {
    this.onceListeners.set(event, listener);
  }

  /** Marks the page as changed by something Chrome does not report, such as the value of a field. */
  touch(): void {
    this.contentVersion += 1;
    this.decorate();
  }

  private decorate(): void {
    this.version += 1;
    this.changedAt = this.clock.now();
  }

  /** Stops receiving anything about the tab, which stays as it is. */
  async leave(): Promise<void> {
    this.closed = true;
    await this.connection.send('Target.detachFromTarget', { sessionId: this.sessionId });
  }

  async dismissDialog(): Promise<void> {
    const { dialog } = this;
    if (!dialog) return;
    // Leaving the page is the only question that is answered with a yes.
    await this.send('Page.handleJavaScriptDialog', { accept: dialog.type === 'beforeunload' });
    this.dialog = null;
  }

  private receive(method: string, params: Params): void {
    const once = this.onceListeners.get(method);
    if (once) {
      this.onceListeners.delete(method);
      once(params);
    }
    if (method === 'Page.frameNavigated') {
      const { frame } = params as { frame: { id: string; parentId?: string; url: string; urlFragment?: string; loaderId: string } };
      if (!frame.parentId) {
        this.mainFrame = frame.id;
        this.url = frame.url + (frame.urlFragment ?? '');
        this.document = frame.loaderId;
        this.root = null;
        if (frame.url !== 'about:blank') this.pages += 1;
      }
      this.touch();
    } else if (method === 'Page.navigatedWithinDocument') {
      const { frameId, url } = params as { frameId: string; url: string };
      if (frameId === this.mainFrame) {
        if (withoutHash(url) !== withoutHash(this.url)) this.pages += 1;
        this.url = url;
      }
      this.touch();
    } else if (method === 'Page.frameStartedLoading' || method === 'Page.frameStoppedLoading') {
      if (params.frameId === this.mainFrame) this.loading = method === 'Page.frameStartedLoading';
      this.touch();
    } else if (method === 'Page.javascriptDialogOpening') {
      this.dialog = { type: String(params.type), message: String(params.message) };
      this.interrupt(new DialogOpen(this.dialog.message));
    } else if (method === 'Page.windowOpen') {
      this.popupUrl = String(params.url);
    } else if (method === 'Page.javascriptDialogClosed') {
      this.dialog = null;
    } else if (method === 'DOM.documentUpdated') {
      this.root = null;
      this.touch();
    } else if (method === 'DOM.inlineStyleInvalidated' || (method === 'DOM.attributeModified' && params.name === 'style')) {
      this.decorate();
    } else if (method === 'DOM.childNodeInserted' || method === 'DOM.childNodeCountUpdated' || method === 'DOM.shadowRootPushed') {
      this.root = null;
      this.touch();
    } else if (method.startsWith('DOM.') && method !== 'DOM.setChildNodes') {
      this.touch();
    } else if (method === 'closed' || method === 'Inspector.targetCrashed' || method === 'Inspector.detached') {
      this.lose(method === 'Inspector.targetCrashed');
    }
  }

  /** The tab does not exist any more. Only the browser reports it when the tab was closed. */
  lose(crashed = false): void {
    if (this.closed) return;
    this.closed = true;
    this.interrupt(new ConnectionLost('the tab is gone'));
    this.onLost(crashed);
  }

  private interrupt(error: Error): void {
    for (const reject of this.inFlight) reject(error);
  }
}

export function withoutHash(url: string): string {
  return url.split('#', 1)[0]!;
}
