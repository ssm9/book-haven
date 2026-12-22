import { defineConfig } from '@playwright/test'

// Separate from playwright.config.ts (which ignores this directory) because
// these specs need `npm run package` run first — a real, slow electron-builder
// pack. Run via `npm run test:e2e:packaged`.
export default defineConfig({
  testDir: 'tests/e2e/packaged',
  timeout: 30_000,
  retries: process.env['CI'] ? 1 : 0,
  reporter: process.env['CI'] ? 'github' : 'list',
  use: {
    trace: 'retain-on-failure'
  }
})
