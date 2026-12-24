import { createHmac } from 'node:crypto';

/**
 * Shows that whoever listens at a port has the key, without sending it: the file that announces the service may be
 * older than the process that is there now. The port is part of it, so an answer cannot be passed on from another one.
 */
export const proofOf = (key: string, port: number, nonce: string): string => createHmac('sha256', key).update(`virtual-web-user at ${port}: ${nonce}`).digest('hex');
