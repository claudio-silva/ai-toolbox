/**
 * Mouse and keyboard of Windows (`SendInput`), the only input allowed on real sites. Not implemented yet: it
 * has to be developed against the real machine. It will implement `InputDriver`, with these duties that input
 * through CDP does not have:
 *
 * - convert coordinates of the visible area to the screen (scale, zoom, window frame), with a calibration;
 * - in `confirm`, check that the Chrome window is in the foreground and that the pointer is where it was left;
 * - put in every event the mark received from the gate, so that whatever watches the user ignores them;
 * - type each character with the physical keys of the layout in use, or as Unicode input when it has none, never through
 *   the clipboard; the rhythm comes from the caller, which measures it from key to key, so `type` adds no pause;
 * - in `chooseFiles`, check that the file window opened, belongs to Chrome and closed.
 */
export function createWindowsInput(): never {
  throw new Error('input through Windows is not implemented yet');
}
