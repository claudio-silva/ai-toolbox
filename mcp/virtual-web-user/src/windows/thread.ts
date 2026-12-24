import { isMainThread, workerData } from 'node:worker_threads';
import { showNotices } from './notice-thread.ts';
import { FAILED, Slot, type ThreadData } from './shared.ts';
import { watch } from './watch-thread.ts';

/**
 * Both threads start from here, because the installed program is a single file: it runs again in each thread, and only
 * this part of it does anything there.
 */
const { virtualWebUser: role, shared } = (isMainThread ? {} : (workerData ?? {})) as Partial<ThreadData>;
if (role !== undefined && shared !== undefined) {
  const slot = role === 'watch' ? Slot.Watch : Slot.Notice;
  try {
    (role === 'watch' ? watch : showNotices)(shared);
  } finally {
    // Whoever is waiting for it to start learns that it did not.
    Atomics.store(shared.slots, slot, FAILED);
    Atomics.notify(shared.slots, slot);
  }
}
