import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The version that was tested. */
export const KOFFI = 'koffi@3.5.1';

/** The program, which is a single CommonJS file when it is installed, and modules in the repository. */
export const PROGRAM = typeof __filename === 'string' ? __filename : fileURLToPath(import.meta.url);

/**
 * The package that calls the functions of Windows. It has machine code, so it cannot be inside the file of the program:
 * whoever wants this input installs it next to that file.
 */
export function loadKoffi(): typeof import('koffi').default {
  try {
    return createRequire(PROGRAM)('koffi') as typeof import('koffi').default;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw cause;
    throw new Error(`the input of Windows needs the package koffi. Install it with: npm install --prefix "${dirname(PROGRAM)}" --ignore-scripts ${KOFFI}`, { cause });
  }
}
