import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // Unit tests never load the real `electron` module: its entry point downloads the Electron binary
    // on first use. See tests/vitest/electron-stub.ts.
    alias: { electron: fileURLToPath(new URL('./tests/vitest/electron-stub.ts', import.meta.url)) },
  },
  test: {
    include: ['packages/*/src/**/*.test.ts', 'apps/desktop/src/**/*.test.ts'],
    environment: 'node',
    // Installs the Electron binary once, before any worker, when it is missing (licenses.test.ts reads its license files).
    globalSetup: ['tests/vitest/global-setup.ts'],
  },
});
