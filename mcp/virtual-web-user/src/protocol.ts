/** The parts of the Chrome DevTools Protocol responses that the service uses. */

export interface AxValue {
  value?: unknown;
}

export interface AxNode {
  nodeId: string;
  ignored: boolean;
  role?: AxValue;
  name?: AxValue;
  value?: AxValue;
  properties?: { name: string; value: AxValue }[];
  parentId?: string;
  childIds?: string[];
  backendDOMNodeId?: number;
}

export interface RareData<T> {
  index: number[];
  value: T[];
}

export interface DocumentSnapshot {
  documentURL: number;
  /** What its relative addresses start from, which a `<base>` changes. */
  baseURL: number;
  frameId: number;
  contentWidth?: number;
  contentHeight?: number;
  nodes: {
    parentIndex: number[];
    nodeType: number[];
    nodeName: number[];
    nodeValue: number[];
    backendNodeId: number[];
    attributes: number[][];
    textValue: RareData<number>;
    inputValue: RareData<number>;
    inputChecked: { index: number[] };
    optionSelected: { index: number[] };
  };
  layout: {
    nodeIndex: number[];
    styles: number[][];
    bounds: number[][];
    scrollRects?: number[][];
    clientRects?: number[][];
  };
}

export interface Snapshot {
  documents: DocumentSnapshot[];
  strings: string[];
}

export const SNAPSHOT_STYLES = ['visibility', 'overflow-y', 'opacity', 'display', 'white-space-collapse'] as const;

export interface Viewport {
  /** Offset of the visible area in the document, in CSS pixels. */
  pageX: number;
  pageY: number;
  width: number;
  height: number;
  contentHeight: number;
}

/** Everything read from the page at one moment. */
export interface RawPage {
  url: string;
  title: string;
  /** Identifies the document: it changes with every full navigation, and not with client-side navigation. */
  document: string;
  /** The main frame first, then the frames of its own origin; the others are not read. `owner` is the frame element. */
  frames: { frameId: string; owner: number | null; ax: AxNode[] }[];
  snapshot: Snapshot;
  /** Backend ids of the elements that match each requested selector. */
  css: Map<string, number[]>;
  viewport: Viewport;
}

export interface Point {
  x: number;
  y: number;
}

export interface Rect extends Point {
  width: number;
  height: number;
}
