import { findProhibition, ownsAddress, type Denial } from './classify.ts';
import type { SiteConfig } from './config.ts';
import type { Grant } from './grant.ts';
import { linkUrl, type Page } from './page/model.ts';
import { cssOf, parseSelector, type References, type Target } from './page/target.ts';

/** What the service knows about the work in progress: the grant, the site and what was seen in it. */
export class Session {
  readonly grant: Grant;
  readonly site: SiteConfig;
  readonly references: References;
  readonly challenges: { type: SiteConfig['challenges'][number]['type']; page: string | undefined; visible: Target | undefined }[];
  /** Selectors that every reading has to evaluate. */
  readonly css: string[];
  /**
   * Addresses shown in the pages read so far, without their fragments, with the `seq` of the action after which each
   * one was first seen and the prohibition of any link to it: opening it is following that link.
   */
  readonly seen = new Map<string, { after: number; denied: Denial | null }>();
  /** The same addresses with their fragments, which in some sites are other pages. */
  readonly fragments = new Set<string>();
  /** `seq` of the last action, or 0. */
  lastAction = 0;
  lastPage: { page: Page; version: number } | null = null;
  /** Files that the page tried to download since the last answer. */
  readonly refusedDownloads: string[] = [];
  /** Runs when the session ends, such as deleting copies of files that a form of the page may still send. */
  readonly cleanups: (() => void)[] = [];
  nextMotionAt: number | null = null;
  /** Why it was closed, when that was not an interruption. */
  closedAs: string | null = null;
  /** Resolves when the browser has been let go. */
  over: Promise<void> = Promise.resolve();

  constructor(grant: Grant, site: SiteConfig, references: References) {
    this.grant = grant;
    this.site = site;
    this.references = references;
    this.challenges = site.challenges.map(({ type, page, visible }) => ({
      type,
      page,
      visible: visible === undefined ? undefined : [parseSelector(visible)],
    }));
    this.css = this.challenges.flatMap(({ visible }) => (visible ? cssOf(visible) : []));
  }

  get id(): string {
    return this.grant.info.session;
  }

  /** Whether an address belongs to the site. */
  owns(url: string): boolean {
    return ownsAddress(this.site, url);
  }

  end(): void {
    for (const cleanup of this.cleanups.splice(0)) cleanup();
  }

  notice(page: Page): void {
    this.see(page.url, null);
    for (const node of page.nodes) {
      const url = linkUrl(node);
      if (url) this.see(url, findProhibition(this.site, page, node));
    }
  }

  private see(address: string, denied: Denial | null): void {
    const url = withoutHash(address);
    if (!this.owns(url)) return;
    this.fragments.add(address);
    const known = this.seen.get(url);
    this.seen.set(url, { after: known?.after ?? this.lastAction, denied: known?.denied ?? denied });
  }
}

export const withoutHash = (url: string): string => url.split('#', 1)[0]!;
