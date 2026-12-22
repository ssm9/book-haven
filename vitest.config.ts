import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

// Vitest covers pure logic only — bencode parsing, FTS query building, torrent
// manifest indexing, piece-range math. No Electron/browser needed; jsdom is
// enough. Native modules (better-sqlite3) are tested via integration, not here.
export default defineConfig({
  resolve: {
    alias: {
      '@shared': resolve('src/shared'),
      '@': resolve('src/renderer/src'),
      '@renderer': resolve('src/renderer/src'),
      '@main': resolve('src/main')
    }
  },
  test: {
    environment: 'jsdom',
    include: ['tests/unit/**/*.test.ts', 'tests/unit/**/*.test.tsx'],
    globals: false
  }
})
