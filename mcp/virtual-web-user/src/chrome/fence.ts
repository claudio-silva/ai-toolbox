import { isStrict, needsFence, stops, type General } from '../general.ts';
import type { Connection, Params } from './connection.ts';

/**
 * Stops requests before they leave the browser, for sites with the general policy that cannot reach everything. The
 * check of an address before a click or an `open` is not enough: the site decides where a redirect, a script, a form,
 * or a new window goes. Chrome asks here about every request of every tab, frame, and worker, and waits for the
 * answer. WebSockets and connections opened in advance escape it; neither can be read or used by an agent. Pages loaded
 * in advance would escape it too, so they are turned off when Chrome starts.
 *
 * Closing the tabs of a general site does not end its service workers, and Chrome may start them again at any time. So
 * while no general site has the browser, only pages and the workers of strict sites reach the strict ones.
 *
 * Installations that need no fence, and those with only strict sites, never send a command of this domain.
 */
export class Fence {
  /** The policy of whoever has the browser, or null when that is not a general site. */
  policy: General | null = null;
  /** The last address that a tab was not allowed to open. */
  stopped: string | null = null;
  private readonly connection: Connection;
  private readonly tabs = new Set<string>();
  /** The address of each worker that has existed, since a request may arrive after its end. Dedicated workers ask in the name of their page. */
  private readonly workers = new Map<string, string>();
  private strict: readonly string[] = [];

  constructor(connection: Connection) {
    this.connection = connection;
  }

  async raise(policies: readonly General[]): Promise<void> {
    this.strict = policies.flatMap(({ strict }) => strict);
    if (policies.some(needsFence)) await this.connection.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  }

  /** For the user, who may go anywhere. */
  async lower(policies: readonly General[]): Promise<void> {
    if (policies.some(needsFence)) await this.connection.send('Fetch.disable');
  }

  /** The events of the browser. */
  receive(method: string, params: Params): void {
    if (method === 'Target.targetCreated') {
      const { targetInfo } = params as { targetInfo: { type: string; targetId: string; url: string } };
      if (targetInfo.type === 'page') this.tabs.add(targetInfo.targetId);
      if (['service_worker', 'shared_worker'].includes(targetInfo.type)) this.workers.set(targetInfo.targetId, targetInfo.url);
    } else if (method === 'Target.targetDestroyed') this.tabs.delete(String(params.targetId));
    else if (method === 'Fetch.requestPaused') this.answer(params as { requestId: string; request: { url: string }; resourceType: string; frameId?: string });
  }

  /** A request to a strict site from a worker of another one, or from nobody that is known. */
  private isForeign(url: string, frameId: string | undefined): boolean {
    const isGuarded = (address: string) => URL.canParse(address) && isStrict(this.strict, new URL(address));
    if (!isGuarded(url)) return false;
    // Chrome identifies a worker by its target, which it announces before any request.
    const worker = frameId === undefined ? '' : this.workers.get(frameId);
    // The address of a worker made from a blob contains the origin that made it.
    return worker !== undefined && !isGuarded(worker.replace(/^blob:/, ''));
  }

  private answer({ requestId, request: { url }, resourceType, frameId }: { requestId: string; request: { url: string }; resourceType: string; frameId?: string }): void {
    // The main frame of a tab has the identifier of the tab.
    const isPage = resourceType === 'Document' && (frameId === undefined || this.tabs.has(frameId));
    const isStopped = this.policy ? stops(this.policy, url, isPage) : this.isForeign(url, frameId);
    if (isStopped && isPage) this.stopped = url;
    const answer = isStopped ? this.connection.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }) : this.connection.send('Fetch.continueRequest', { requestId });
    // The page may have given up the request, and then nobody waits for the answer.
    answer.catch(() => {});
  }
}
