import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { expect, it } from 'vitest';
import { prepareUpload } from '../../src/files.ts';

it('every file is copied, in order and with its own name', () => {
  const folder = mkdtempSync(join(tmpdir(), 'virtual-web-user-files-'));
  try {
    mkdirSync(join(folder, 'in', 'a'), { recursive: true });
    const names = ['3-x.png', 'x.png', 'a/x.png', 'x.png'];
    for (const name of new Set(names)) writeFileSync(join(folder, 'in', name), name);
    const { paths, cleanup } = prepareUpload(join(folder, 'in'), names, join(folder, 'work'));
    expect(new Set(paths).size).toBe(names.length);
    expect(paths.map((path) => readFileSync(path, 'utf8'))).toEqual(names);
    expect(paths.map((path) => basename(path))).toEqual(['3-x.png', 'x.png', 'x.png', 'x.png']);
    cleanup();
    expect(() => readFileSync(paths[0]!)).toThrow();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
