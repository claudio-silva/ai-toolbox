import jpeg from 'jpeg-js';
import type { Rect } from '../protocol.ts';

/** Around a zone, for its borders and for what compression spreads over its neighbours. In pixels of the picture. */
const MARGIN = 2;

const clamp = (value: number, max: number) => Math.min(max, Math.max(0, value));

/** Paints zones of a picture black. `area` is what the picture shows, in the coordinates of the zones. */
export function cover(data: string, area: Rect, zones: readonly Rect[]): string {
  const image = jpeg.decode(Buffer.from(data, 'base64'));
  const [across, down] = [image.width / area.width, image.height / area.height];
  for (const zone of zones) {
    const left = clamp(Math.floor((zone.x - area.x) * across) - MARGIN, image.width);
    const right = clamp(Math.ceil((zone.x + zone.width - area.x) * across) + MARGIN, image.width);
    const top = clamp(Math.floor((zone.y - area.y) * down) - MARGIN, image.height);
    const bottom = clamp(Math.ceil((zone.y + zone.height - area.y) * down) + MARGIN, image.height);
    for (let y = top; y < bottom; y += 1) image.data.fill(0, (y * image.width + left) * 4, (y * image.width + right) * 4);
  }
  return jpeg.encode(image, 70).data.toString('base64');
}
