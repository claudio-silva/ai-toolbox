import { createRandom, pick } from './random.ts';

export const ACCEPTED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;

/** Identifies an image by its leading bytes; the declared content type is not trusted. */
export function sniffImageType(bytes: Uint8Array): string | null {
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes[0] === 0x89 && ascii(1, 4) === 'PNG') return 'image/png';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (ascii(0, 4) === 'GIF8') return 'image/gif';
  if (ascii(4, 8) === 'ftyp' && ['heic', 'heix', 'mif1'].includes(ascii(8, 12))) return 'image/heic';
  return null;
}

/** A stand-in product photograph: a lit object on a backdrop, varying with the seed. */
export function placeholderPhoto(seed: string): Uint8Array {
  const random = createRandom('photo', seed);
  const hue = Math.floor(random() * 360);
  const body = pick(random, ['#2b2d33', '#8d1f2d', '#c9ccd3', '#1f4e79', '#3d3a34']);
  const width = 200 + Math.floor(random() * 80);
  const height = 90 + Math.floor(random() * 90);
  const x = (400 - width) / 2;
  const y = 210 - height / 2;
  const knobs = Array.from({ length: 2 + Math.floor(random() * 4) }, (_, i) => {
    const cx = x + 34 + i * 38;
    return `<circle cx="${cx}" cy="${y + height / 2}" r="13" fill="#e8e6e0"/><path d="M${cx} ${y + height / 2}v-11" stroke="#333" stroke-width="3"/>`;
  }).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400" width="400" height="400">
<rect width="400" height="400" fill="hsl(${hue},24%,86%)"/><rect y="250" width="400" height="150" fill="hsl(${hue},18%,72%)"/>
<ellipse cx="200" cy="${y + height + 6}" rx="${width / 1.7}" ry="14" fill="#0003"/>
<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="14" fill="${body}"/>
<rect x="${x + 12}" y="${y + 12}" width="${width - 24}" height="10" rx="5" fill="#ffffff55"/>${knobs}</svg>`;
  return new TextEncoder().encode(svg);
}
