import { reaches, webOrigin, whyNot, type General, type OutOfReach } from '../general.ts';
import type { Params } from './connection.ts';

export interface TargetInfo {
  type: string;
  targetId: string;
  url: string;
  openerId?: string;
}

interface AgentPage {
  general: General;
  /** The last address that it was allowed to open, or the one of the page that opened it. */
  address: string | null;
}

/**
 * Every page that agents opened at the sites allowed for a time, and the windows that those pages opened, whether or
 * not a session still uses them. Such a page may go on by itself, so each one is closed when its site is no longer
 * allowed. The tabs that the user opened are never here.
 */
export class AgentPages {
  private readonly pages = new Map<string, AgentPage>();
  /** Where agents have been since the service started. The workers of these sites outlive the pages. */
  private readonly visited = new Set<string>();

  /** An empty tab, for a session. */
  add(targetId: string, general: General): void {
    if (typeof general.origins === 'function') this.pages.set(targetId, { general, address: null });
  }

  /** The events of the browser, while the service has it. */
  receive(method: string, params: Params): void {
    if (method === 'Target.targetDestroyed') this.pages.delete(String(params.targetId));
    if (method !== 'Target.targetCreated' && method !== 'Target.targetInfoChanged') return;
    const { type, targetId, openerId, url } = (params as { targetInfo: TargetInfo }).targetInfo;
    if (type !== 'page') return;
    const opener = openerId === undefined ? undefined : this.pages.get(openerId);
    // Until it has an address of its own, and for as long as it is empty, a window acts in the name of the page that opened it.
    if (method === 'Target.targetCreated' && opener && !this.pages.has(targetId)) this.pages.set(targetId, { ...opener });
    const page = this.pages.get(targetId);
    if (page) this.note(page, url);
  }

  /**
   * Chrome gives the address of a page that was stopped as if it had opened, and an empty page has none, although it
   * may have the rights of the one before it. So only an address that is allowed takes the place of another.
   */
  private note(page: AgentPage, url: string): void {
    const origin = webOrigin(url);
    if (origin === null || !reaches(page.general, origin)) return;
    page.address = origin;
    this.visited.add(origin);
  }

  /**
   * The user had the browser until now. A page that is at another site, which agents may not open, is one that the user took
   * there, and stays with them. The windows that appeared meanwhile are also theirs.
   */
  takeBack(open: readonly TargetInfo[]): void {
    const urls = new Map(open.map(({ targetId, url }) => [targetId, url]));
    for (const [targetId, page] of this.pages) {
      const url = urls.get(targetId);
      const origin = url === undefined ? null : webOrigin(url);
      const isTheirs = origin === null ? !/^(about:|blob:|$)/.test(url ?? 'gone:') : origin !== page.address && !reaches(page.general, origin);
      if (isTheirs) this.pages.delete(targetId);
      else this.note(page, url!);
    }
  }

  /** The pages whose site is no longer allowed, and why. */
  late(): Map<string, OutOfReach> {
    return new Map([...this.pages].flatMap(([targetId, { general, address }]) => {
      const denied = address === null ? null : whyNot(general, address);
      return denied?.reason === 'site_not_allowed' ? [[targetId, denied]] : [];
    }));
  }

  hasVisited(address: string): boolean {
    return this.visited.has(webOrigin(address) ?? '');
  }
}
