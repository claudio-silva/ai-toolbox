import { describe, expect, it } from 'vitest';
import { Hand, type Eyes } from '../../src/hand.ts';
import type { InputContext, InputDriver } from '../../src/input/driver.ts';
import type { Page, PageNode } from '../../src/page/model.ts';
import type { Point } from '../../src/protocol.ts';
import { seeded } from '../support/clock.ts';

const ID = 1;
/** A round button of 16 pixels that does not start at a whole one. */
const BOX = { x: 100.4, y: 200.3, width: 16, height: 16 };
const button = { id: ID, role: 'button', name: 'Go' } as unknown as PageNode;
const page = { dom: new Map() } as unknown as Page;

const nothing = async () => {};

/** Clicks once; `isFree` is asked about every point that is looked at. */
async function click(seed: number, isFree: (point: Point) => boolean, start: Point | null = null, onMove: (point: Point) => void = () => {}): Promise<Point[]> {
  let at = start;
  const pressed: Point[] = [];
  const driver = { position: async () => at, move: async (_: InputContext, path: Point[]) => { path.forEach(onMove); at = path.at(-1)!; }, confirm: nothing, press: async () => void pressed.push(at!), release: nothing } as unknown as InputDriver;
  const context: InputContext = { guard: () => {}, pause: nothing, wait: nothing, until: (work) => work, now: () => 0, random: seeded(seed) };
  const eyes: Eyes = {
    box: async () => BOX,
    // Chrome only answers about whole pixels.
    hit: async ({ x, y }) => (isFree({ x: Math.round(x), y: Math.round(y) }) ? ID : null),
    element: async () => ({ role: 'button', name: 'Go', disabled: false, focused: false, expanded: false }),
    subtree: async () => new Map([[ID, { tag: 'BUTTON', role: null, parent: null }]]),
    viewport: async () => ({ pageX: 0, pageY: 0, width: 1280, height: 400, contentHeight: 400 }),
  };
  await new Hand(driver, context, context, eyes, () => {}).click(button, page, async () => () => true);
  return pressed;
}
const isInCircle = ({ x, y }: Point) => Math.hypot(x - (BOX.x + BOX.width / 2), y - (BOX.y + BOX.height / 2)) <= BOX.width / 2;

const isIn = (left: number, right: number, bottom: number) => ({ x, y }: Point) => x >= left && x <= right && y >= 190 && y <= bottom;

describe('a click on a small round button', () => {
  it('is never refused when nothing covers it', async () => {
    const refused: number[] = [];
    for (let seed = 1; seed <= 1000; seed += 1) await click(seed, isInCircle).catch(() => refused.push(seed));
    expect(refused).toEqual([]);
  });

  it('tries another point before saying that it is covered', async () => {
    let looks = 0;
    const isFree = () => (looks += 1) > 1;
    expect(await click(1, isFree)).toHaveLength(1);
    looks = -10;
    await expect(click(1, isFree)).rejects.toMatchObject({ reason: 'covered' });
  });

  it('leaves a menu that opened on the way and covers it', async () => {
    const [isInTrigger, isInMenu] = [isIn(20, 95, 225), isIn(20, 200, 300)];
    const refused: number[] = [];
    for (let seed = 1; seed <= 200; seed += 1) {
      let isOpen = true;
      const onMove = (point: Point) => void (isOpen = isOpen ? isInMenu(point) : isInTrigger(point));
      await click(seed, (point) => !isOpen && isInCircle(point), { x: 50, y: 208 }, onMove).catch(() => refused.push(seed));
    }
    expect(refused).toEqual([]);
  });
});

it('types one character at a time, at 5 to 8 per second from key to key, whatever the browser takes', async () => {
  let now = 0;
  const keys: { at: number; key: string }[] = [];
  const press = async (_: InputContext, key: string) => {
    keys.push({ at: now, key });
    now += 25;
  };
  const driver = { key: press, type: press } as unknown as InputDriver;
  const context: InputContext = { guard: () => {}, pause: async (ms) => void (now += ms), wait: nothing, until: (work) => work, now: () => now, random: seeded(1) };
  // Each confirmation of the focus takes a different time.
  const eyes = {
    element: async () => {
      now += (now * 7) % 50;
      return { role: 'textbox', name: 'Text', disabled: false, focused: true, expanded: false };
    },
  } as unknown as Eyes;
  const field = { id: ID, role: 'textbox', name: 'Text' } as unknown as PageNode;
  const text = 'Olá, 45 € 👨‍👩‍👧 e cafe\u0301\r\n'.repeat(20);
  await new Hand(driver, context, context, eyes, () => {}).replaceText(field, text, (press) => press());

  const line = ['O', 'l', 'á', ',', ' ', '4', '5', ' ', '€', ' ', '👨‍👩‍👧', ' ', 'e', ' ', 'c', 'a', 'f', 'e\u0301', 'ShiftEnter'];
  expect(keys.map(({ key }) => key)).toEqual(['SelectAll', ...Array.from({ length: 20 }, () => line).flat()]);
  const intervals = keys.slice(1).map(({ at }, index) => at - keys[index]!.at);
  expect(Math.min(...intervals)).toBeGreaterThanOrEqual(125);
  expect(Math.max(...intervals)).toBeLessThanOrEqual(200);
  // Drawn again each time, over the whole range.
  expect(new Set(intervals.map(Math.round)).size).toBeGreaterThan(50);
});
