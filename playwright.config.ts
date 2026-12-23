import { defineConfig } from '@playwright/test'

// Each spec spawns its own `dist/server/index.js` process against a per-test
// temp CONFIG_DIR/BROWSE_ROOTS (see tests/e2e/server.ts), mirroring how the
// Electron specs used to pass a per-test `--user-data-dir`. There is no
// shared `webServer`/base URL here because tests need isolated data, not a
// single shared instance.
export default defineConfig({
  testDir: 'tests/e2e',
  // Packaged-app specs live in tests/e2e/packaged and need `npm run package`
  // first; run them via `npm run test:e2e:packaged`.
  testIgnore: 'tests/e2e/packaged/**',
  timeout: 30_000,
  retries: process.env['CI'] ? 1 : 0,
  reporter: process.env['CI'] ? 'github' : 'list',
  use: {
    trace: 'retain-on-failure'
  }
})
