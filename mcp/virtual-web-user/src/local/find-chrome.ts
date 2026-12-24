import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

type Env = Record<string, string | undefined>;

export const NO_CHROME = 'Google Chrome was not found. Install it, or put the path of its executable in VIRTUAL_WEB_USER_CHROME.';

function candidates(env: Env, platform: NodeJS.Platform): string[] {
  if (platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter((root) => root !== undefined);
    return roots.map((root) => join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  }
  if (platform === 'darwin') {
    const inside = ['Google Chrome', 'Chromium'].map((name) => join('Applications', `${name}.app`, 'Contents', 'MacOS', name));
    return inside.flatMap((path) => [join('/', path), join(homedir(), path)]);
  }
  const folders = (env.PATH ?? '').split(delimiter).filter(Boolean);
  return ['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser'].flatMap((name) => folders.map((folder) => join(folder, name)));
}

function isProgram(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The Chrome of this machine. The variable wins, and is an error when it is wrong. */
export function findChrome(env: Env = process.env, platform: NodeJS.Platform = process.platform): string {
  const chosen = env.VIRTUAL_WEB_USER_CHROME;
  if (chosen && chosen !== '$VIRTUAL_WEB_USER_CHROME') {
    if (!isProgram(chosen)) throw new Error(`VIRTUAL_WEB_USER_CHROME is not an executable file: ${chosen}`);
    return chosen;
  }
  const found = candidates(env, platform).find(isProgram);
  if (found === undefined) throw new Error(NO_CHROME);
  return found;
}

/** Without a display, Chrome can only run without a window. */
export function hasDisplay(env: Env = process.env, platform: NodeJS.Platform = process.platform): boolean {
  return platform !== 'linux' || Boolean(env.DISPLAY ?? env.WAYLAND_DISPLAY);
}
