# Book Haven: Electron → LAN webserver conversion

## Intent

Book Haven is currently an Electron desktop app. The owner wants to run it
instead as a Docker container on a TrueNAS Scale box, reachable from any
browser on the home LAN, with no desktop app involved. TrueNAS Scale's
"Apps" feature runs an arbitrary Docker image/compose spec, so the target
shape is: one container that serves a web UI and an HTTP+WebSocket API,
backed by persistent volumes for the catalog database and downloaded books.

## Goals

- Full feature parity with the current Electron app: catalog browsing,
  library management, database setup/import flows, BitTorrent downloads
  via aria2, settings, live activity feed.
- Runs as a single Docker image, buildable and runnable on TrueNAS Scale
  Apps (Custom App / compose import), with volumes for data persistence.
- Reuses the existing `WorkThread`/`WorkService` business logic and the
  existing React renderer components unchanged wherever possible.

## Non-goals

- Authentication/login, HTTPS, or any internet-facing hardening — LAN-only,
  explicitly out of scope per the owner.
- Multi-user support, concurrent sessions with conflicting state, or
  per-user libraries. One shared library/catalog, like today.
- Keeping the Electron/desktop packaging around. It's being removed.

## Anti-goals (would make this a failure even if "working")

- A rewrite that silently drops one of the setup/import flows (shard
  download, starter catalog build, manual source import, etc.) because it
  was awkward to port.
- A design that assumes the browser can pick files/folders from the NAS's
  filesystem the way Electron's native dialog did — it can't, and treating
  that as solved without a real replacement breaks every setup flow.

## Constraints

- Native deps (`better-sqlite3`, `@duckdb/node-api`) must compile inside
  the Docker image for the container's platform (linux/amd64, almost
  certainly). Handled by the Dockerfile running `npm install` at build time
  on a matching base image — no manual cross-compilation.
- `aria2c` is currently either bundled (packaged Electron app) or expected
  on `PATH` (dev mode, see `src/main/services/aria2.ts`). In Docker we use
  the `PATH` path: install `aria2` via the base image's package manager.
- The app does real, large, disk-bound setup operations (multi-GB catalog
  builds, torrent-backed downloads). These must keep working against
  volumes mounted into the container, not against ephemeral container
  storage.
- Current `SettingsStore` (`src/main/services/settings.ts`) requires
  `databaseDirectory`/`downloadDirectory` to be absolute, existing,
  real directories, validated with `lstatSync`. That validation logic is
  reused as-is; only how a path gets chosen changes.

## Approach chosen

**Reuse the renderer UI and worker logic; replace only the Electron-specific
seams** (vs. a full UI rewrite, or keeping Electron as a second target —
see conversation history for the comparison). Concretely:

- Every renderer component talks to `window.inventory`/`catalog`/`library`/
  `downloads`/`settings`/`databaseSetup`/`activity` — never to `ipcRenderer`
  directly (confirmed via `src/preload/index.ts` and `grep` over
  `src/renderer/src`). So the entire `src/renderer/src` tree — all ~10
  components, `App.tsx`, `lib/activity.ts` — ports with no changes beyond
  build tooling, because the thing they call is an interface, not Electron.
- `src/main/workClient.ts`, `workThread.ts`, `workService.ts`, and every
  file in `src/main/services/` are pure Node.js business logic with no
  Electron import. They port unchanged.
- What's actually Electron-specific and must be replaced: `src/main/index.ts`
  (IPC routing + native dialogs) and `src/preload/index.ts` (contextBridge).
  That's it.

## The new architecture

```
┌─────────────────────────────┐        ┌──────────────────────────────┐
│ Browser (any LAN device)    │        │ Docker container              │
│  React SPA (ported renderer)│  HTTP  │  Node HTTP server (Fastify)    │
│  window.catalog etc. = a    │◄──────►│   - same routes as old         │
│  thin fetch()/WS shim       │  WS    │     ipcMain.handle() calls     │
│  (new file, browser build)  │◄──────►│   - WorkClient (unchanged)     │
└─────────────────────────────┘        │   - WorkThread (unchanged)     │
                                        │   - aria2c (apt-installed)     │
                                        └──────────────────────────────┘
                                             │                │
                                     /data/db (volume)   /data/downloads (volume)
```

### Server (`src/server/index.ts`, replaces `src/main/index.ts`)

- Fastify app (or equivalent minimal framework) that:
  - Serves the built renderer SPA as static files.
  - Exposes one HTTP route per current `ipcMain.handle` channel, with the
    exact same validation logic copy-pasted from `index.ts` (it's already
    framework-agnostic: type checks + `work.call(...)`).
  - Exposes a WebSocket endpoint that replaces `webContents.send('activity:change', ...)`:
    on connect, send the current snapshot; on every `WorkClient` publish
    callback, broadcast to all connected sockets.
  - `trusted()`'s original Electron purpose (verifying the request comes
    from the app's own window) doesn't carry over, but dropping it
    outright would open a real CSRF hole: any webpage open in a browser on
    the LAN could silently trigger mutating requests (queue downloads,
    remove library entries) against Book Haven's address, with no login to
    stop it. Owner's call: keep a lightweight guard — every mutating route
    requires a custom header (e.g. `X-Book-Haven: 1`) that a cross-site
    `<form>`/`<img>` submission cannot set; the browser-side fetch shim
    adds it automatically. Read-only `GET` routes don't need it.
- `SettingsStore`'s `userData` directory becomes a configured container
  path, e.g. `/data/config`, with `databaseDirectory`/`downloadDirectory`
  defaulting to `/data/db` and `/data/downloads`. These map to two (or
  three, see below) TrueNAS host-path volume mounts.

### Dialog replacements

Two Electron-native interaction patterns need real replacements, not
hand-waving:

1. **Confirmation dialogs** (`confirmSetup`, `confirmDownloads`, and the
   inline dialog inside `downloads:resume` — three call sites in
   `index.ts`, e.g. "Download via BitTorrent?", "Build the starter
   catalog?", "Continue BitTorrent download?"). These become a reusable
   `<ConfirmDialog>` React component.
   The browser-side API shim shows it before calling the action endpoint;
   the server performs the action unconditionally once called (the
   confirmation is a UX step, not a security boundary — consistent with
   the no-auth, LAN-only decision). This is a strict simplification of the
   current code, not a new mechanism.
2. **File/folder pickers** (`pickForJob`, `settings:choose-directory`) —
   used for: choosing the database/downloads directory, choosing a
   metadata file to import, choosing a folder of torrent manifests,
   choosing a `.torrent` file, choosing a JSON inventory file, choosing a
   folder to index. None of these can use a native OS dialog, because the
   relevant filesystem is the container's, not the browser's. Replacement:
   a new **scoped server-side directory browser** — one new endpoint
   (`GET /api/browse?path=...`) that lists entries under one or more
   configured root directories (`/data` and subpaths), and a `<FilePicker>`
   / `<FolderPicker>` React component that calls it. This matches how the
   owner will actually use it: these are bulk, GB-scale files that already
   live on a NAS dataset mounted into the container — not something to
   upload through a browser `<input type=file>`. The browse endpoint's
  default starting path (today's `metadataDirectory`, derived from
  `databaseDirectory`) must be recomputed from current settings on every
  request, not cached at server startup — the directory can change later
  via the settings UI, and caching it would reintroduce a staleness bug.

### Volumes / TrueNAS Scale Apps

Three host-path mounts, configured as TrueNAS Scale "Custom App" host path
volumes:
- `/data/config` — settings.json, small.
- `/data/db` — catalog/library SQLite + DuckDB files.
- `/data/downloads` — downloaded books.
(The directory browser's configured roots are exactly these three, so the
owner never has to free-type a container path they can't verify.)

A `docker-compose.yml` is provided as the reference deployment (TrueNAS
Scale Apps can import a compose file directly), exposing one port (default
8080) with no other published ports.

### Removed

- `electron`, `electron-builder`, `electron-vite` deps, `electron-builder.yml`,
  `electron.vite.config.ts`, `src/main/index.ts`, `src/preload/`.
- Replaced by: plain Vite config for the SPA build, a `Dockerfile`, a
  `docker-compose.yml`, `src/server/`.

## What's left to the builder

- Exact Fastify route list (1:1 mirror of the current `ipcMain.handle`
  table in `src/main/index.ts` — direct mechanical translation, including
  keeping every existing input-validation check verbatim).
- WebSocket message shape for activity push (trivial: reuse
  `ActivitySnapshot` as-is, JSON-serialized).
- `<ConfirmDialog>` and `<FilePicker>`/`<FolderPicker>` component design —
  functional parity with today's native dialogs is the bar, visual design
  is the builder's call.
- Exact Dockerfile base image and multi-stage build layout (build renderer
  + server in one stage, slim runtime image in the next).
- `downloads:open` (currently `shell.openPath`, which opens the file in
  the OS's default reader): serve it with its real `Content-Type` and no
  forced `Content-Disposition: attachment`, so the browser previews it
  in-tab when it can (e.g. PDF/EPUB) and otherwise downloads it — closer
  to the old "just open it" behavior than a forced download would be. A
  forced-download-only approach is a known regression and should be
  avoided.
- Port number, default host-path mount locations, and the exact
  `docker-compose.yml` — pick sensible defaults (e.g. port 8080) and state
  them; the owner can override at deploy time.
- `index.ts`'s process-global `closing`/`confirmationOpen` single-flight
  guards (used by `setupAvailable()` and the confirmation flows to block
  overlapping setup/download operations) have no home in `WorkClient` —
  they must be carried over as server-process state in `src/server/index.ts`,
  not dropped.
