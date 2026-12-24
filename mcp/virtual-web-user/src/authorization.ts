import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { OPERATIONS } from './config.ts';

/** What the client approved. It allows one operation, once. */
const authorizationSchema = z.strictObject({
  /** Unique within the client; written to the action log. */
  id: z.string().regex(/^[\w.-]{1,80}$/),
  client: z.string(),
  site: z.string(),
  account: z.string(),
  operation: z.enum(OPERATIONS),
  /** The version of the declaration of the operation, in the configuration of the site. */
  declaration: z.string(),
  /** The identifier on the site or, for an object that does not exist there yet, the client's own. */
  object: z.string().min(1).max(200),
  /** What every field of the form has to hold, including those that do not change. */
  values: z.record(z.string(), z.string()).default({}),
  /** In a publication: the SHA-256 of each photo, in order. */
  photos: z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(50).optional(),
  /** In an edit, which does not change photos: how many the listing has. */
  photoCount: z.int().nonnegative().optional(),
  /** In a message: the identifier of the last one that was read. If another one arrives, the answer is not sent. */
  lastMessage: z.string().min(1).max(200).optional(),
  /** The version of the content that was approved. */
  version: z.string(),
  expiresAt: z.iso.datetime(),
  /** When the message being answered was received. */
  receivedAt: z.iso.datetime().optional(),
  /** A message that answers nothing. */
  initiated: z.literal(true).optional(),
});
export type Authorization = z.output<typeof authorizationSchema>;

const mac = (payload: string, secret: string) => createHmac('sha256', secret).update(payload).digest();

/** The client's side: `<payload>.<signature>`, both in base64url. */
export function signAuthorization(authorization: Authorization, secret: string): string {
  const payload = Buffer.from(JSON.stringify(authorization)).toString('base64url');
  return `${payload}.${mac(payload, secret).toString('base64url')}`;
}

/** Returns null when the token was not issued by the holder of `secret`. */
export function verifyAuthorization(token: string, secret: string): Authorization | null {
  const [payload = '', signature = '', ...rest] = token.split('.');
  const expected = mac(payload, secret);
  const received = Buffer.from(signature, 'base64url');
  if (rest.length > 0 || received.length !== expected.length || !timingSafeEqual(received, expected)) return null;
  try {
    return authorizationSchema.parse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')));
  } catch {
    return null;
  }
}
