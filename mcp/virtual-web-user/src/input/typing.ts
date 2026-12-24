/**
 * The rhythm at which every text is typed, whatever the input driver: between 5 and 8 characters per second, from one
 * key to the next.
 */
export const KEY_INTERVAL_MS = [125, 200] as const;

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** What each press writes: a character as people see it, such as an accented letter or an emoji, or `\n`. */
export function pressesOf(text: string): string[] {
  return [...segmenter.segment(withPlainBreaks(text))].map(({ segment }) => segment);
}

/** The form in which fields hold line breaks. */
export function withPlainBreaks(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/** The longest that typing a text may take. */
export function typingMs(text: string): number {
  return pressesOf(text).length * KEY_INTERVAL_MS[1];
}
