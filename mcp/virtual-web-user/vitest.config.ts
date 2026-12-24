import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Every file with a browser starts a Chromium of its own.
  test: { include: ['test/**/*.test.ts'], maxWorkers: 3 },
});
