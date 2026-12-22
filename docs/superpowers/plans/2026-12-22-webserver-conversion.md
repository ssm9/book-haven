# Book Haven: Electron → LAN webserver Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace Book Haven's Electron shell with a Node HTTP+WebSocket server and a plain browser SPA, packaged as a Docker image for TrueNAS Scale Apps, with full feature parity.

**Architecture:** Keep `src/main/workClient.ts`, `workThread.ts`, `workService.ts`, and every file under `src/main/services/` unchanged — they have no Electron dependency. Replace `src/main/index.ts` (IPC + native dialogs) with a Fastify server exposing the same operations over HTTP/WebSocket, and replace `src/preload/index.ts` (contextBridge) with a browser-side `fetch`/WebSocket shim that defines the same `window.*` globals the renderer already calls, so `src/renderer/src` ports unchanged except for a new confirm/file-picker dialog host.

**Tech Stack:** Fastify (HTTP + `@fastify/websocket` + `@fastify/static`), existing React 19 / Vite / Tailwind renderer, Docker (single multi-stage image), `aria2` installed via apt in the image.

**Spec:** `docs/specs/2026-12-22-webserver-conversion-design.md`

## Global Constraints

- LAN-only: no authentication, no HTTPS (design doc, Non-goals).
- Mutating HTTP routes must require a custom header (e.g. `X-Book-Haven: 1`) that a cross-site form/image submission cannot set; the browser shim adds it automatically on every non-GET request (design doc, CSRF decision).
- `aria2c` is expected on `PATH` in the container (`apt-get install aria2`), not bundled (design doc, Constraints; `src/main/services/aria2.ts` already falls back to `PATH`).
- Settings/database/downloads directories default to `/data/config`, `/data/db`, `/data/downloads` inside the container; the scoped directory browser's only root is `/data` (design doc, Volumes section).
- `downloads:open`'s web equivalent serves the file with its real `Content-Type` and no forced `Content-Disposition: attachment` (design doc, What's left to the builder).
- Every current `ipcMain.handle` channel in `src/main/index.ts` must have exactly one HTTP (or WS) equivalent — no silently dropped channel (design doc, Anti-goals).
- The directory-browse default starting path must be recomputed from current settings per request, never cached at server start (design doc).
- `index.ts`'s `closing`/`confirmationOpen` single-flight guards must be carried over as server-process state (design doc).

## Review Focus

- Path traversal / symlink escape through the new `/api/browse` endpoint (e.g. `../../etc`, an absolute path outside `/data`, a symlink inside `/data` pointing outside it) must be rejected, not listed. (Task 1)
- A mutating request missing the CSRF header (e.g. a plain `fetch` from another site, or a stale cached page after a server restart) must get `403`, not execute. (Task 2)
- A dropped WebSocket connection (container restart, LAN hiccup) must cause the activity shim to resync via a fresh snapshot fetch, not leave the UI showing stale or blank activity forever. (Task 3)
- Downloading a multi-GB completed book via `/api/downloads/:id/file` must stream from disk, not buffer the whole file in server memory. (Task 2)
- Two browser tabs (or two LAN devices) hitting a mutating setup/download endpoint at the same time must still be serialized by the single-flight guard — the guard can no longer assume "one `BrowserWindow`". (Task 2)

---

## File Structure

- Create `src/server/browse.ts` — scoped directory listing, pure + testable.
- Create `src/server/index.ts` — Fastify bootstrap + every route, replaces `src/main/index.ts`.
- Create `src/web/api.ts` — browser-side `window.*` shim, replaces `src/preload/index.ts`.
- Create `src/renderer/src/lib/dialogHost.ts` — imperative confirm/pick store (same shape as existing `lib/activity.ts`).
- Create `src/renderer/src/components/DialogHost.tsx` — renders the active confirm/pick modal; mounted once in `App.tsx`.
- Modify `src/renderer/src/App.tsx` — mount `<DialogHost />`.
- Modify (repurpose) root `vite.config.ts` — becomes the real SPA build config (drop its "not part of the real build" comment).
- Create `Dockerfile`, `docker-compose.yml`, `DEPLOY.md`.
- Modify `package.json` — remove `electron`/`electron-builder`/`electron-vite`, add `fastify`/`@fastify/websocket`/`@fastify/static`, new scripts.
- Delete `src/main/index.ts`, `src/preload/`, `electron.vite.config.ts`, `electron-builder.yml`.
- Modify `playwright.config.ts`, `tests/e2e/smoke.spec.ts`, `tests/e2e/activity.spec.ts` — browser-driven instead of `_electron`.

---

### Task 1: Scoped directory browser

**Files:**
- Create: `src/server/browse.ts`
- Test: `tests/unit/browse.test.ts`

**Interfaces:**
- Produces: `listDirectory(roots: string[], requestedPath: string | undefined): { path: string; entries: { name: string; path: string; kind: 'file' | 'directory' }[] }` — throws `Error` for any path outside every root, a nonexistent path, or a path that isn't a directory. Resolves symlinks before the root check (so a symlink that escapes a root is rejected, not followed).
- Consumes: nothing from other tasks.

- [ ] **Step 1: Write failing tests covering the Review Focus path-traversal case**

```ts
test('rejects a path outside every configured root', () => {
  expect(() => listDirectory(['/data'], '/etc')).toThrow()
})
test('rejects dot-dot segments that resolve outside the root', () => {
  expect(() => listDirectory(['/data'], '/data/../etc')).toThrow()
})
test('rejects a symlink that resolves outside the root', () => {
  // create a real tmp dir as the root, a symlink inside it pointing outside, assert throw
})
test('lists files and directories under the root, defaulting to the first root', () => {
  // real tmp dir with one file and one subdirectory; listDirectory(roots, undefined) returns both, correctly kinded
})
```

- [ ] **Step 2: Run tests, verify they fail with "listDirectory is not defined" or similar**

Run: `npx vitest run tests/unit/browse.test.ts`

- [ ] **Step 3: Implement `listDirectory` in `src/server/browse.ts`**

Use `node:fs/promises` `realpath` on both each configured root and the requested path (defaulting to `roots[0]` when `requestedPath` is undefined) before comparing; a path qualifies only if its resolved form equals a root or starts with `root + path.sep`. List entries with `readdir(path, { withFileTypes: true })`, classify by `dirent.isDirectory()`.

- [ ] **Step 4: Run tests, verify they pass**

Run: `npx vitest run tests/unit/browse.test.ts`

- [ ] **Step 5: Commit**

```bash
git add src/server/browse.ts tests/unit/browse.test.ts
git commit -m "feat: add scoped server-side directory browser"
```

---

### Task 2: HTTP/WebSocket server core and full route surface

**Files:**
- Create: `src/server/index.ts`
- Delete: `src/main/index.ts`
- Test: `tests/unit/server/routes.test.ts`

**Interfaces:**
- Consumes: `createWorkService`/`WorkClient` from `src/main/workClient.ts` (unchanged: `new WorkClient(options, publish)`, `.call(method, ...args)`, `.snapshot()`, `.shutdown()`); `SettingsStore` from `src/main/services/settings.ts` (unchanged); `listDirectory` from Task 1 (`src/server/browse.ts`).
- Produces: a Fastify `app` built by an exported `buildServer(options: { configDir: string; browseRoots: string[] })` function, so the test task can `app.inject(...)` without binding a real port; `src/server/index.ts`'s `main()`/top-level call still binds and listens when run directly (`node src/server/index.js`), reading `PORT`, `CONFIG_DIR`, `BROWSE_ROOTS` from `process.env` with the defaults from Global Constraints.

This task is a mechanical 1:1 port of every `ipcMain.handle` channel in the current `src/main/index.ts` to an HTTP route (GET for pure reads, POST otherwise), keeping every existing validation check verbatim. Route list (channel → method + path):

| channel | method + path |
|---|---|
| `activity:snapshot` | `GET /api/activity/snapshot` |
| `activity:pause` | `POST /api/activity/pause` `{id}` |
| *(new)* activity push | `GET /api/activity/stream` (WebSocket) |
| `setup:overview` | `GET /api/setup/overview` |
| `setup:generate` | `POST /api/setup/generate` `{path}` |
| `setup:starter` | `POST /api/setup/starter` `{profile, sync}` |
| `setup:book-manifests` | `POST /api/setup/book-manifests` `{id?}` |
| `setup:source-file` | `POST /api/setup/source` `{format, path}` |
| `setup:inventory` | `POST /api/setup/inventory` |
| `setup:manifest` | `POST /api/setup/manifest` `{hash}` |
| `setup:prepare` | `POST /api/setup/prepare` |
| `setup:build` | `POST /api/setup/build` `{selection}` |
| `settings:get` | `GET /api/settings` |
| `settings:update` | `POST /api/settings` `{values}` |
| `settings:choose-directory` | `POST /api/settings/directory` `{kind, path}` |
| `inventory:count` | `GET /api/inventory/count` |
| `inventory:search` | `GET /api/inventory/search?query=` |
| `inventory:import` | `POST /api/inventory/import` `{path}` |
| `inventory:manifest` | `POST /api/inventory/manifest` `{path}` |
| `inventory:folder` | `POST /api/inventory/folder` `{path}` |
| `inventory:resume` | `POST /api/inventory/resume` |
| `library:list` | `GET /api/library?query=&page=&options=` |
| `library:add` | `POST /api/library/add` `{id}` |
| `library:add-many` | `POST /api/library/add-many` `{ids}` |
| `library:remove` | `POST /api/library/remove` `{id}` |
| `library:remove-many` | `POST /api/library/remove-many` `{ids}` |
| `catalog:resolve` | `GET /api/catalog/resolve?id=` |
| `catalog:count` | `GET /api/catalog/count` |
| `catalog:collections` | `GET /api/catalog/collections` |
| `catalog:search` | `GET /api/catalog/search?query=&page=&options=` |
| `catalog:import` | `POST /api/catalog/import` `{path, restart?}` |
| `catalog:metadata-shards` | `GET /api/catalog/metadata-shards?query=` |
| `catalog:metadata-download` | `POST /api/catalog/metadata-download` `{btih, index}` |
| `downloads:enqueue` | `POST /api/downloads/enqueue` `{bookId}` |
| `downloads:enqueue-many` | `POST /api/downloads/enqueue-many` `{ids}` |
| `downloads:enqueue-matching` | `POST /api/downloads/enqueue-matching` `{query, options}` |
| `downloads:list` | `GET /api/downloads` |
| `downloads:pause` | `POST /api/downloads/:id/pause` |
| `downloads:resume` | `POST /api/downloads/:id/resume` |
| `downloads:remove` | `POST /api/downloads/:id/remove` |
| `downloads:open` | `GET /api/downloads/:id/file` (streams the file; real `Content-Type`, no forced attachment) |
| *(new)* | `GET /api/browse?path=` → `listDirectory` from Task 1 |

Dropped entirely (no web equivalent needed — see design doc "Dialog replacements"): the `dialog.showMessageBox`/`showOpenDialog` calls inside `confirmSetup`, `confirmDownloads`, `pickForJob`, and the inline dialog in `downloads:resume`. Every route this task ports performs its action unconditionally when called — confirmation becomes a client-side-only step built in Task 3.

- [ ] **Step 1: Write failing integration tests for a representative slice, using `app.inject()`**

```ts
test('GET /api/settings returns the current settings', async () => { /* buildServer against a temp CONFIG_DIR, inject GET /api/settings, expect 200 + AppSettings shape */ })
test('POST /api/library/add without the CSRF header is rejected with 403', async () => { /* inject POST without header, expect 403, and that the book was NOT added (inject GET /api/library after, confirm absent) */ })
test('POST /api/library/add with the CSRF header succeeds', async () => { /* inject POST with header X-Book-Haven: 1, expect 200 */ })
test('a second mutating setup request while one is in flight is rejected', async () => { /* start a slow setup call, immediately inject a second one, expect the second to reject the way setupAvailable() does today */ })
test('GET /api/downloads/:id/file streams without reading the whole file into one buffer', async () => { /* seed a completed download row + a file on disk, inject the route, assert the response is readable as a stream / Content-Length matches without asserting memory directly — at minimum assert correct Content-Type and body bytes match the file */ })
```

- [ ] **Step 2: Run tests, verify they fail**

Run: `npx vitest run tests/unit/server/routes.test.ts`

- [ ] **Step 3: Implement `src/server/index.ts`**

Mirror `src/main/index.ts`'s existing validation inline per route (copy the type/range checks verbatim — e.g. the `btih`/`hash` regex checks, `BOOK_SELECTION_LIMIT`, `transferSettingLimits`). Build `SettingsStore(configDir)` and `WorkClient` exactly as `index.ts` does today, with `defaultDownloadDirectory: join(configDir, 'books')` and no `bundledAria2Directory`. A `preHandler` hook on the Fastify app rejects any non-GET request missing the `x-book-haven` header with `403`. Serve the built renderer (Task 4's `dist/renderer`) as static files via `@fastify/static`, and the WebSocket route via `@fastify/websocket`, sending the current snapshot on connect and on every `WorkClient` publish callback. Reuse the existing `closing`/`confirmationOpen`-style booleans as module-level state inside `buildServer`'s closure, exactly as `index.ts` uses them today, so the single-flight behavior is unchanged.

- [ ] **Step 4: Run tests, verify they pass**

Run: `npx vitest run tests/unit/server/routes.test.ts`

- [ ] **Step 5: Delete `src/main/index.ts`**

- [ ] **Step 6: Commit**

```bash
git add src/server/index.ts tests/unit/server/routes.test.ts
git rm src/main/index.ts
git commit -m "feat: add HTTP/WebSocket server replacing Electron main process"
```

---

### Task 3: Browser-side API shim and confirm/pick dialog host

**Files:**
- Create: `src/web/api.ts`
- Create: `src/renderer/src/lib/dialogHost.ts`
- Create: `src/renderer/src/components/DialogHost.tsx`
- Modify: `src/renderer/src/App.tsx`
- Modify: `src/renderer/src/lib/activity.ts` (WebSocket reconnect/resync)
- Delete: `src/preload/index.ts`

**Interfaces:**
- Consumes: every route from Task 2 (exact paths/methods from its table); the `window.inventory`/`catalog`/`library`/`downloads`/`settings`/`databaseSetup`/`activity` interfaces already declared in `src/main/workClient.ts`'s `declare global` block (unchanged — `src/web/api.ts` must satisfy those exact types).
- Produces: `src/renderer/src/lib/dialogHost.ts` exports `confirmAction(message: string, detail: string, actionLabel: string): Promise<boolean>` and `pickPath(kind: 'file' | 'directory', title: string): Promise<string | null>`, both called from `src/web/api.ts`; and a React external-store hook `useDialogRequest()` that `DialogHost.tsx` uses to render whichever request is pending (mirrors the existing `subscribe`/`publish` shape in `src/renderer/src/lib/activity.ts`).

- [ ] **Step 1: Implement `dialogHost.ts`'s imperative store**

One pending request at a time (`{ kind: 'confirm'; message; detail; actionLabel; resolve } | { kind: 'pick'; pickKind; title; resolve } | null`), published the same way `lib/activity.ts` publishes `ActivitySnapshot`. `confirmAction`/`pickPath` set the pending request and return a promise that resolves when `DialogHost` calls back with the user's choice.

- [ ] **Step 2: Implement `DialogHost.tsx`**

Subscribes via `useDialogRequest()`; renders nothing when there's no pending request; otherwise renders a modal — for `'confirm'`, the message/detail/actionLabel and Cancel/action buttons (replicates the Electron `dialog.showMessageBox` call sites' copy, carried over from `src/main/index.ts`'s current strings); for `'pick'`, calls `GET /api/browse?path=` (adding the CSRF header is unnecessary here, it's a GET) to list the current directory, lets the user navigate into subdirectories and either pick the current directory (`kind: 'directory'`) or a listed file (`kind: 'file'`), resolving the pending promise with the chosen path or `null` on Cancel.

- [ ] **Step 3: Implement `src/web/api.ts`**

One function per `window.*` method, matching `workClient.ts`'s declared types exactly. Every function that today triggers a main-process confirm dialog first calls `confirmAction(...)` (or `pickPath(...)` for the picker-backed ones) and returns `null` immediately if the user cancels, matching today's `null`-on-cancel contract; otherwise it `fetch()`s the Task 2 route, JSON-encoding the body and adding `headers: { 'X-Book-Haven': '1' }` on every non-GET call, and throws `new Error(...)` with the response body's message on a non-2xx response (matching the `Error` shape components already catch). `window.activity.onChange`/`snapshot` are backed by a `WebSocket` to `/api/activity/stream` that reconnects with a short backoff on close/error and re-fetches `GET /api/activity/snapshot` immediately after reconnecting (Review Focus: resync after a dropped socket, not stale data).

- [ ] **Step 4: Wire it up — mount `<DialogHost />` once in `App.tsx`, load `src/web/api.ts` before the React app mounts (so `window.*` exists before any component's effects run)**

- [ ] **Step 5: Delete `src/preload/index.ts`**

- [ ] **Step 6: Manual smoke check** (no existing renderer unit-test convention to extend — the project tests UI exclusively via e2e; Task 6 is the automated check for this task)

Run: `npm run dev` (once Task 4's dev scripts exist) and click through Database Setup, Settings → Choose downloads folder, and a download confirmation by hand, confirming each shows the new in-page dialog and completes.

- [ ] **Step 7: Commit**

```bash
git add src/web/api.ts src/renderer/src/lib/dialogHost.ts src/renderer/src/components/DialogHost.tsx src/renderer/src/App.tsx src/renderer/src/lib/activity.ts
git rm src/preload/index.ts
git commit -m "feat: add browser API shim and in-page confirm/file-picker dialogs"
```

---

### Task 4: Plain SPA build, Docker image, Electron removal

**Files:**
- Modify: `vite.config.ts` (repo root)
- Modify: `package.json`
- Create: `Dockerfile`, `docker-compose.yml`, `DEPLOY.md`
- Delete: `electron.vite.config.ts`, `electron-builder.yml`

**Interfaces:**
- Consumes: `src/server/index.ts` (Task 2) as the thing `node dist/server/index.js` runs; `src/renderer` (unchanged) + `src/web/api.ts` (Task 3) as the thing Vite builds to `dist/renderer`.
- Produces: `npm run build` → `dist/renderer` (static SPA) + `dist/server` (compiled server); `npm start` → `node dist/server/index.js`; a buildable `Dockerfile` producing one image that runs `npm start`.

- [ ] **Step 1: Update root `vite.config.ts`** to be the real SPA build config: set `build.outDir` to `dist/renderer`, add an entry script tag swap so `index.html` loads `src/web/api.ts` before `src/main.tsx` (or import it at the top of `src/main.tsx` — implementer's call, either satisfies Task 3 Step 4), remove the "NOTE: not part of the real build" comment.

- [ ] **Step 2: Update `package.json`**: remove `electron`, `electron-builder`, `electron-vite` from `devDependencies` and the `electron-builder.yml`/`electron.vite.config.ts`-era scripts (`dev`, `build`, `preview`, `package*`); add `fastify`, `@fastify/websocket`, `@fastify/static` to `dependencies`; add `build: "vite build && tsc -p tsconfig.server.json"` (or equivalent), `start: "node dist/server/index.js"`, `dev:web: "vite"`, `dev:server: "tsx watch src/server/index.ts"` (add `tsx` as a devDependency). Keep `typecheck`/`lint`/`test:unit` scripts; update `test:e2e` to depend on `build` as it does today.

- [ ] **Step 3: Verify the build**

Run: `npm run build`
Expected: `dist/renderer/index.html` and `dist/server/index.js` both exist.

- [ ] **Step 4: Write `Dockerfile`** — multi-stage: a build stage (`node:22-slim`, `npm ci`, `npm run build`), a runtime stage (`node:22-slim`, `apt-get install -y aria2`, copy `dist/`, `node_modules` production deps, `EXPOSE 8080`, `CMD ["node", "dist/server/index.js"]`).

- [ ] **Step 5: Write `docker-compose.yml`** — one service, `ports: ["8080:8080"]`, three bind/volume mounts to `/data/config`, `/data/db`, `/data/downloads`, `environment: PORT=8080, CONFIG_DIR=/data/config, BROWSE_ROOTS=/data`.

- [ ] **Step 6: Write `DEPLOY.md`** — how to build/push the image, and how to add it as a TrueNAS Scale "Custom App" (image name, port mapping, the three host-path volumes, env vars) — plain steps, no more than what Global Constraints already fixed.

- [ ] **Step 7: Delete `electron.vite.config.ts` and `electron-builder.yml`; verify nothing still references them**

Run: `grep -rl "electron-vite\|electron-builder" --include=*.json --include=*.ts . 2>/dev/null | grep -v node_modules`
Expected: no output.

- [ ] **Step 8: Build the Docker image and smoke-test it locally**

Run: `docker build -t book-haven . && docker run --rm -p 8080:8080 -v /tmp/bh-config:/data/config -v /tmp/bh-db:/data/db -v /tmp/bh-downloads:/data/downloads book-haven`
Expected: container starts without error; `curl -s localhost:8080/api/settings` returns a JSON settings object.

- [ ] **Step 9: Commit**

```bash
git add vite.config.ts package.json Dockerfile docker-compose.yml DEPLOY.md
git rm electron.vite.config.ts electron-builder.yml
git commit -m "build: replace Electron packaging with a Docker-deployed web server"
```

---

### Task 5: Port the e2e suite to a browser-driven server

**Files:**
- Modify: `playwright.config.ts`
- Modify: `tests/e2e/smoke.spec.ts`
- Modify: `tests/e2e/activity.spec.ts`

**Interfaces:**
- Consumes: `buildServer`/the built `dist/server` from Task 4, and the Task 3 `DialogHost` UI (confirm/pick flows are now real page interactions, not `app.evaluate(({dialog}) => ...)` stubs).

- [ ] **Step 1: Update `playwright.config.ts`**: remove the `_electron`-only comment; add a `webServer` entry that runs `PORT=<port> CONFIG_DIR=<temp dir> npm start` (Playwright's `webServer.url` health check against `/api/settings`), and `use.baseURL` pointing at it. Each spec still creates its own temp `CONFIG_DIR` per test (as today's specs create their own `--user-data-dir`), so `webServer` must be started per-test-file context rather than once globlly if specs need isolated data — simplest: keep the global `webServer` for serving the built static bundle and health, but have each test `request.newContext()`/navigate with a per-test `CONFIG_DIR` query/header override... **flagged for the builder:** the cleanest approach is for each spec to spawn its own server process (like today's `electron.launch({ args: ['.', '--user-data-dir=dir] })`) via `child_process.spawn('node', ['dist/server/index.js'], { env: { ...process.env, CONFIG_DIR: dir, PORT: freePort } })`, polling until it answers, then `page.goto` to it — this mirrors today's per-test isolation most directly and avoids `playwright.config.ts` needing per-test server config. Use that pattern, not a single shared `webServer`.

- [ ] **Step 2: Port `tests/e2e/smoke.spec.ts` test by test**, replacing:
  - `electron.launch({ args: ['.', '--user-data-dir=dir'] })` / `app.firstWindow()` → spawn the server against `dir` as above, `await page.goto('http://localhost:<port>')`.
  - `app.evaluate(({ dialog }) => { dialog.showMessageBox = ... })` confirm stubs → real UI: `await page.getByRole('button', { name: '<actionLabel>' }).click()` on the `DialogHost` confirm modal that now appears (strings carried over from `src/main/index.ts` per Task 3 Step 2).
  - `app.evaluate(({ dialog }) => { dialog.showOpenDialog = async () => ({ filePaths: [path] }) })` picker stubs → real UI: navigate the `DialogHost` picker to `path` (seed the fixture file/folder under the per-test temp dir, which is also the sole `BROWSE_ROOTS` entry for that spawned server) and click the file/"choose this folder" control.
  - `window.evaluate(() => globalThis.window.downloads.list())` and similar → unchanged, `window.*` exists in the browser the same way.
  - the final `require` check in `'opens the application shell with isolated renderer'` → drop it (no Electron `require` to assert the absence of; replace with an assertion that `window.require` is `undefined`, which is true in any browser, or remove the assertion as no longer meaningful).

- [ ] **Step 3: Port `tests/e2e/activity.spec.ts`** the same way (read it first to find its own `_electron`/`dialog` usage, which it has by the file's existing structure — apply the same replacements as Step 2).

- [ ] **Step 4: Run the full e2e suite**

Run: `npm run test:e2e`
Expected: all specs pass.

- [ ] **Step 5: Run the full test command**

Run: `npm test`
Expected: typecheck, lint, unit, and e2e all pass.

- [ ] **Step 6: Commit**

```bash
git add playwright.config.ts tests/e2e/smoke.spec.ts tests/e2e/activity.spec.ts
git commit -m "test: port e2e suite from Electron to the browser-driven server"
```
