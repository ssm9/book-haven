import * as esbuild from 'esbuild'

// WorkClient does `new Worker(new URL('./work-thread.js', import.meta.url))` —
// a sibling file, kebab-case, next to wherever the server entry lands. esbuild
// bundles each entry point flat into dist/server, so both end up side by side
// and import.meta.url resolution just works, the same way electron.vite.config.ts's
// two-entry Rollup build used to for the Electron main process. better-sqlite3
// and @duckdb/node-api ship native .node binaries, so `packages: 'external'`
// keeps them as real node_modules requires instead of bundling them as JS text.
await esbuild.build({
  entryPoints: [
    { in: 'src/server/index.ts', out: 'index' },
    { in: 'src/main/workThread.ts', out: 'work-thread' }
  ],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  outdir: 'dist/server'
})
