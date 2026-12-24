/**
 * Every Chrome DevTools Protocol method the service can send. Nothing outside these lists leaves the process.
 * The `Runtime` and `Network` domains are absent on purpose: pages can detect the first, and neither is needed.
 */
export const READ_METHODS = [
  'Accessibility.getFullAXTree',
  'Accessibility.getPartialAXTree',
  'DOM.describeNode',
  'DOM.enable',
  'DOM.getContentQuads',
  'DOM.getDocument',
  'DOM.getFrameOwner',
  'DOM.getNodeForLocation',
  'DOM.pushNodesByBackendIdsToFrontend',
  'DOM.querySelectorAll',
  'DOMSnapshot.captureSnapshot',
  'Page.captureScreenshot',
  'Page.enable',
  'Page.getFrameTree',
  'Page.getLayoutMetrics',
  'Page.getNavigationHistory',
] as const;

/** Only sent while an action or a reading motion is open. */
export const INPUT_METHODS = [
  'DOM.setFileInputFiles',
  'Input.dispatchKeyEvent',
  'Input.dispatchMouseEvent',
  'Input.insertText',
  'Page.bringToFront',
  'Page.navigate',
  'Page.navigateToHistoryEntry',
  'Page.setInterceptFileChooserDialog',
] as const;

/** Tabs and dialogs, when the browser changes hands. */
export const CONTROL_METHODS = [
  'Browser.close',
  'Browser.getVersion',
  'Browser.getWindowForTarget',
  'Browser.setDownloadBehavior',
  'Page.handleJavaScriptDialog',
  'SystemInfo.getProcessInfo',
  'Target.attachToTarget',
  'Target.closeTarget',
  'Target.createTarget',
  'Target.detachFromTarget',
  'Target.getTargets',
  'Target.setDiscoverTargets',
] as const;

/** Sent only by the fence, in installations whose general policy does not reach every site. */
export const FENCE_METHODS = ['Fetch.continueRequest', 'Fetch.disable', 'Fetch.enable', 'Fetch.failRequest'] as const;

export type ReadMethod = (typeof READ_METHODS)[number];
export type InputMethod = (typeof INPUT_METHODS)[number];
export type ControlMethod = (typeof CONTROL_METHODS)[number];
export type FenceMethod = (typeof FENCE_METHODS)[number];
export type Method = ReadMethod | InputMethod | ControlMethod | FenceMethod;

export const ALLOWED_METHODS: ReadonlySet<string> = new Set([...READ_METHODS, ...INPUT_METHODS, ...CONTROL_METHODS, ...FENCE_METHODS]);
