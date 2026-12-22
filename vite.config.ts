// NOTE: This file is NOT part of Book Haven's real build. `electron.vite.config.ts`
// (repo root) is the actual build config for main/preload/renderer — do not wire
// this into any npm script.
//
// It exists solely so the shadcn/ui CLI's framework detection (`npx shadcn add
// ...`) can find a Vite + React project at the repo root and resolve
// src/renderer's path aliases the same way electron.vite.config.ts's renderer
// block does. Kept intentionally minimal and mirrored by hand if those aliases
// ever change.
import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  root: resolve('src/renderer'),
  plugins: [react()],
  resolve: {
    alias: {
      '@': resolve('src/renderer/src'),
      '@renderer': resolve('src/renderer/src'),
      '@shared': resolve('src/shared')
    }
  }
})
