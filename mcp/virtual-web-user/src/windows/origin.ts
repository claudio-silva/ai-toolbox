/**
 * The scan code of the Ctrl that Windows adds by itself before AltGr, without a mark. No physical key has it, and the
 * AltGr that caused it follows at once and is judged on its own, so ignoring it hides nothing of the user.
 */
const ALTGR_CTRL_SCAN = 0x21d;

/**
 * Whose an event is. Without the mark of the service it is the user's, however small: a pointer that crosses the screen
 * or a lone modifier key always came with something that the user was doing.
 */
export function originOf(event: { isKey: boolean; scan: number; mark: number }, own: number): 'own' | 'windows' | 'user' {
  if (event.mark === own) return 'own';
  return event.isKey && event.scan === ALTGR_CTRL_SCAN ? 'windows' : 'user';
}

/** Whether Windows made a mouse event from touch or from a pen, which it marks in this way. */
export const isFromTouch = (mark: number): boolean => ((mark & 0xffff_ff00) >>> 0) === 0xff51_5700;
