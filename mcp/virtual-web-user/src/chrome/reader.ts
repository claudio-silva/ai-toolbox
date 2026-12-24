import { StopError } from '../errors.ts';
import type { AxNode, Point, RawPage, Rect, Snapshot, Viewport } from '../protocol.ts';
import { SNAPSHOT_STYLES } from '../protocol.ts';
import { CommandFailed } from './connection.ts';
import type { Tab } from './tab.ts';

interface FrameTree {
  frame: { id: string; url: string };
  childFrames?: FrameTree[];
}

interface DescribedNode {
  backendNodeId: number;
  nodeName: string;
  attributes?: string[];
  children?: DescribedNode[];
  contentDocument?: DescribedNode;
  shadowRoots?: DescribedNode[];
  pseudoElements?: DescribedNode[];
}

/** An element as it is at this moment, for the last check before an input. */
export interface LiveElement {
  role: string;
  name: string;
  disabled: boolean;
  focused: boolean;
  /** Its list or menu is open. */
  expanded: boolean;
}

/** Commands about an element that has just been removed fail; that is an answer, not an error. */
async function orNull<T>(work: Promise<T>): Promise<T | null> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof CommandFailed) return null;
    throw error;
  }
}

export async function readViewport(tab: Tab): Promise<Viewport> {
  const { cssVisualViewport: visual, cssContentSize: content } = await tab.send<{
    cssVisualViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number };
    cssContentSize: { height: number };
  }>('Page.getLayoutMetrics');
  return { pageX: visual.pageX, pageY: visual.pageY, width: visual.clientWidth, height: visual.clientHeight, contentHeight: content.height };
}

/** An animation does not stop, and moves things without changing what they are; positions are confirmed again before pressing. */
const TOLERATES_STYLE_AFTER = 4;
const MAX_ATTEMPTS = 20;

/**
 * Reads the whole page. If it changes meanwhile, reads it again, so that all the parts describe the same moment.
 * `isRead` chooses the frames that are read, among those of the same origin as the page.
 */
export async function readPage(tab: Tab, selectors: readonly string[], isRead: (url: string) => boolean): Promise<RawPage> {
  for (let attempt = 1; ; attempt += 1) {
    const { document } = tab;
    try {
      // Asking for the whole tree once makes Chrome report every later change of it.
      tab.root ??= (await tab.send<{ root: { nodeId: number } }>('DOM.getDocument', { depth: -1, pierce: true })).root.nodeId;
      const { version, contentVersion, url } = tab;
      const [page, css] = await Promise.all([readFrames(tab, isRead), readSelectors(tab, tab.root, selectors)]);
      for (const { owner } of page.frames) if (owner !== null && selectors.length > 0) await readSelectorsInFrame(tab, owner, selectors, css);
      const isSteady = tab.version === version || (attempt >= TOLERATES_STYLE_AFTER && tab.contentVersion === contentVersion);
      if (tab.document === document && isSteady) {
        const title = page.snapshot.strings[(page.snapshot.documents[0] as unknown as { title: number }).title] ?? '';
        return { ...page, url, document, title, css };
      }
    } catch (error) {
      // Chrome does not write an answer with so many levels, however many times it is asked.
      if (error instanceof CommandFailed && error.message.includes('stack limit')) throw new RangeError(error.message, { cause: error });
      if (!(error instanceof CommandFailed) || attempt >= MAX_ATTEMPTS) throw error;
      tab.root = null;
    }
    // Parts of different moments could join a label with the button of something else.
    if (attempt >= MAX_ATTEMPTS) throw new StopError('unsupported', 'the page keeps changing, and cannot be read in one piece');
  }
}

async function readFrames(tab: Tab, isRead: (url: string) => boolean) {
  const [main, snapshot, viewport, { frameTree }] = await Promise.all([
    tab.send<{ nodes: AxNode[] }>('Accessibility.getFullAXTree'),
    tab.send<Snapshot>('DOMSnapshot.captureSnapshot', { computedStyles: SNAPSHOT_STYLES, includeDOMRects: true }),
    readViewport(tab),
    tab.send<{ frameTree: FrameTree }>('Page.getFrameTree'),
  ]);
  const frames: RawPage['frames'] = [{ frameId: frameTree.frame.id, owner: null, ax: main.nodes }];
  const { origin } = new URL(frameTree.frame.url);
  const visit = async (children: FrameTree[] = []): Promise<void> => {
    for (const { frame, childFrames } of children) {
      // An empty frame belongs to the page that made it.
      const isSame = frame.url.startsWith('about:') || (URL.canParse(frame.url) && new URL(frame.url).origin === origin && isRead(frame.url));
      const parts = isSame ? await orNull(readFrame(tab, frame.id)) : null;
      if (!parts) continue;
      frames.push({ frameId: frame.id, owner: parts.owner, ax: parts.ax });
      await visit(childFrames);
    }
  };
  await visit(frameTree.childFrames);
  return { frames, snapshot, viewport };
}

async function readFrame(tab: Tab, frameId: string) {
  const [{ nodes }, { backendNodeId }] = await Promise.all([
    tab.send<{ nodes: AxNode[] }>('Accessibility.getFullAXTree', { frameId }),
    tab.send<{ backendNodeId: number }>('DOM.getFrameOwner', { frameId }),
  ]);
  return { ax: nodes, owner: backendNodeId };
}

async function readSelectors(tab: Tab, root: number, selectors: readonly string[]): Promise<Map<string, number[]>> {
  const evaluate = async (selector: string): Promise<[string, number[]]> => {
    const { nodeIds } = await tab.send<{ nodeIds: number[] }>('DOM.querySelectorAll', { nodeId: root, selector }).catch((error: unknown) => {
      // Reading again would not help, unlike when the document has just been replaced.
      if (error instanceof CommandFailed && error.message.includes('while querying')) throw new StopError('unsupported', `invalid CSS selector: ${selector}`);
      throw error;
    });
    const nodes = await Promise.all(nodeIds.map((nodeId) => tab.send<{ node: DescribedNode }>('DOM.describeNode', { nodeId })));
    return [selector, nodes.map(({ node }) => node.backendNodeId)];
  };
  // Together, because an operation has more than ten.
  return new Map(await Promise.all([...new Set(selectors)].map(evaluate)));
}

/** A selector only looks inside one document, so each frame is asked too. */
async function readSelectorsInFrame(tab: Tab, owner: number, selectors: readonly string[], into: Map<string, number[]>): Promise<void> {
  const { node } = await tab.send<{ node: DescribedNode }>('DOM.describeNode', { backendNodeId: owner, depth: 1, pierce: true });
  if (!node.contentDocument) return;
  const { nodeIds } = await tab.send<{ nodeIds: number[] }>('DOM.pushNodesByBackendIdsToFrontend', { backendNodeIds: [node.contentDocument.backendNodeId] });
  for (const [selector, found] of await readSelectors(tab, nodeIds[0]!, selectors)) into.set(selector, [...(into.get(selector) ?? []), ...found]);
}

/** The largest visible box of an element, relative to the visible area. */
export async function readBox(tab: Tab, id: number): Promise<Rect | null> {
  const result = await orNull(tab.send<{ quads: number[][] }>('DOM.getContentQuads', { backendNodeId: id }));
  const boxes = (result?.quads ?? []).map((quad) => {
    const xs = quad.filter((_, i) => i % 2 === 0);
    const ys = quad.filter((_, i) => i % 2 === 1);
    const [x, y] = [Math.min(...xs), Math.min(...ys)];
    return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
  });
  return boxes.filter((box) => box.width > 0 && box.height > 0).toSorted((a, b) => b.width * b.height - a.width * a.height)[0] ?? null;
}

/**
 * The element that would receive a click at a point of the visible area. `DOM.getContentQuads` measures from
 * the visible area and `DOM.getNodeForLocation` from the start of the document, so the scroll is added here.
 */
export async function readHit(tab: Tab, point: Point): Promise<number | null> {
  const { pageX, pageY } = await readViewport(tab);
  const position = { x: Math.round(point.x + pageX), y: Math.round(point.y + pageY) };
  const hit = await orNull(tab.send<{ backendNodeId: number }>('DOM.getNodeForLocation', position));
  return hit?.backendNodeId ?? null;
}

export async function readElement(tab: Tab, id: number): Promise<LiveElement | null> {
  const result = await orNull(tab.send<{ nodes: AxNode[] }>('Accessibility.getPartialAXTree', { backendNodeId: id, fetchRelatives: false }));
  const node = result?.nodes[0];
  if (!node || node.ignored) return null;
  const state = (name: string) => node.properties?.find((p) => p.name === name)?.value.value === true;
  return { role: String(node.role?.value ?? ''), name: String(node.name?.value ?? ''), disabled: state('disabled'), focused: state('focused'), expanded: state('expanded') };
}

/** An element and everything inside it: each node with the path of elements that leads to it. */
export async function readSubtree(tab: Tab, id: number): Promise<Map<number, { tag: string; role: string | null; parent: number | null }> | null> {
  const result = await orNull(tab.send<{ node: DescribedNode }>('DOM.describeNode', { backendNodeId: id, depth: -1, pierce: true }));
  if (!result) return null;
  const nodes = new Map<number, { tag: string; role: string | null; parent: number | null }>();
  const visit = (node: DescribedNode, parent: number | null) => {
    const at = node.attributes?.findIndex((name, i) => i % 2 === 0 && name === 'role') ?? -1;
    nodes.set(node.backendNodeId, { tag: node.nodeName.toUpperCase(), role: at < 0 ? null : (node.attributes![at + 1] ?? null), parent });
    for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? []), ...(node.pseudoElements ?? [])]) visit(child, node.backendNodeId);
  };
  visit(result.node, null);
  return nodes;
}

export interface HistoryEntry {
  id: number;
  url: string;
}

export async function readPreviousEntry(tab: Tab): Promise<HistoryEntry | null> {
  const { currentIndex, entries } = await tab.send<{ currentIndex: number; entries: HistoryEntry[] }>('Page.getNavigationHistory');
  return entries[currentIndex - 1] ?? null;
}

/** A reduced JPEG, in base64, of the visible area or of a part of it. */
export async function readScreenshot(tab: Tab, box: Rect | null, maxWidth: number): Promise<string> {
  const viewport = await readViewport(tab);
  const area = box ?? { x: 0, y: 0, width: viewport.width, height: viewport.height };
  const clip = {
    x: area.x + viewport.pageX,
    y: area.y + viewport.pageY,
    width: area.width,
    height: area.height,
    scale: Math.min(1, maxWidth / area.width),
  };
  return (await tab.send<{ data: string }>('Page.captureScreenshot', { format: 'jpeg', quality: 60, clip })).data;
}
