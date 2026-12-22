import { confirmAction, pickPath } from '../renderer/src/lib/dialogHost'
import type { ActivityApi, ActivitySnapshot } from '../shared/activity'
import type { CatalogApi, InventoryApi, LibraryApi } from '../shared/inventory'
import type { DownloadsApi } from '../shared/downloads'
import type { AppSettings, SettingsApi } from '../shared/settings'
import { sourceFormats, type DatabaseSetupApi, type SetupOverview } from '../shared/databaseSetup'

async function parseBody<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string } | null
    throw new Error(body?.error || `Request failed with status ${response.status}`)
  }
  const text = await response.text()
  return (text ? JSON.parse(text) : undefined) as T
}

function qs(params: Record<string, unknown>): string {
  const params2 = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue
    params2.set(key, typeof value === 'string' ? value : JSON.stringify(value))
  }
  const text = params2.toString()
  return text ? `?${text}` : ''
}

function get<T>(path: string): Promise<T> {
  return fetch(path).then((response) => parseBody<T>(response))
}

function post<T>(path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { 'X-Book-Haven': '1' }
  const init: RequestInit = { method: 'POST', headers }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  return fetch(path, init).then((response) => parseBody<T>(response))
}

const downloadWarning = 'Trackers and peers can see your IP address, and aria2 may upload pieces while downloading. Books stored inside ZIP or TAR bundles require downloading the containing archive. Only download files you have permission to access.'

const inventory: InventoryApi = {
  chooseAndImport: async () => {
    const path = await pickPath('file', 'Choose a JSON inventory file')
    if (path === null) return null
    return post('/api/inventory/import', { path })
  },
  indexManifest: async () => {
    const path = await pickPath('file', 'Choose a torrent file')
    if (path === null) return null
    return post('/api/inventory/manifest', { path })
  },
  indexFolder: async () => {
    const path = await pickPath('directory', 'Choose a folder of book files')
    if (path === null) return null
    return post('/api/inventory/folder', { path })
  },
  resumeFolder: () => post('/api/inventory/resume'),
  count: () => get('/api/inventory/count'),
  search: (query) => get(`/api/inventory/search${qs({ query })}`)
}

const catalog: CatalogApi = {
  listShards: (query) => get(`/api/catalog/metadata-shards${qs({ query })}`),
  downloadShard: async (btih, index) => {
    const ok = await confirmAction(
      'Download this metadata file?',
      `Torrent boundary pieces may use extra space, and importing requires additional disk space. ${downloadWarning}`,
      'Download shard'
    )
    if (!ok) return null
    return post('/api/catalog/metadata-download', { btih, index })
  },
  chooseAndImport: async (restart) => {
    const path = await pickPath('file', 'Choose metadata to import or resume')
    if (path === null) return null
    if (restart) {
      const ok = await confirmAction(
        'Restart the selected metadata file from the beginning?',
        'Already imported records are kept and may be updated by this file.',
        'Restart import'
      )
      if (!ok) return null
    }
    return post('/api/catalog/import', { path, restart: restart === true })
  },
  count: () => get('/api/catalog/count'),
  collections: () => get('/api/catalog/collections'),
  search: (query, page, options) => get(`/api/catalog/search${qs({ query, page, options })}`),
  resolve: (id) => get(`/api/catalog/resolve${qs({ id })}`)
}

const library: LibraryApi = {
  list: (query, page, options) => get(`/api/library${qs({ query, page, options })}`),
  add: (id) => post('/api/library/add', { id }),
  addMany: (ids) => post('/api/library/add-many', { ids }),
  remove: (id) => post('/api/library/remove', { id }),
  removeMany: (ids) => post('/api/library/remove-many', { ids })
}

const downloads: DownloadsApi = {
  enqueue: async (bookId) => {
    const ok = await confirmAction('Queue 1 book for BitTorrent download?', downloadWarning, 'Download')
    if (!ok) return null
    return post('/api/downloads/enqueue', { bookId })
  },
  enqueueMany: async (bookIds) => {
    const count = new Set(bookIds).size
    const ok = await confirmAction(`Queue ${count} ${count === 1 ? 'book' : 'books'} for BitTorrent download?`, downloadWarning, 'Download')
    if (!ok) return null
    return post('/api/downloads/enqueue-many', { ids: bookIds })
  },
  enqueueMatching: async (query, options) => {
    const ok = await confirmAction('Download the matching books via BitTorrent?', downloadWarning, 'Download')
    if (!ok) return null
    return post('/api/downloads/enqueue-matching', { query, options })
  },
  list: () => get('/api/downloads'),
  pause: (id) => post(`/api/downloads/${id}/pause`),
  resume: async (id) => {
    const ok = await confirmAction(
      'Continue the selected download?',
      'Book Haven checks previously saved parts and may download some again. Trackers and peers can see your IP address, and the app may upload parts while downloading.',
      'Continue'
    )
    if (!ok) return
    await post(`/api/downloads/${id}/resume`)
  },
  remove: (id) => post(`/api/downloads/${id}/remove`),
  open: async (id) => {
    const response = await fetch(`/api/downloads/${id}/file`)
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: string } | null
      throw new Error(body?.error || 'Your operating system could not open this file.')
    }
    void response.body?.cancel()
    const win = window.open(`/api/downloads/${id}/file`, '_blank')
    if (!win) throw new Error('Your browser blocked opening this file. Allow pop-ups for this site and try again.')
  }
}

const settings: SettingsApi = {
  get: () => get('/api/settings'),
  update: (values) => post('/api/settings', { values }),
  chooseDirectory: async (kind) => {
    const title = kind === 'database' ? 'Choose database folder for the next launch' : 'Choose a folder for new downloads'
    const path = await pickPath('directory', title)
    if (path === null) return null
    if (kind === 'database') {
      const current = await get<AppSettings>('/api/settings')
      if (path !== current.databaseDirectory) {
        const ok = await confirmAction(
          'Use the selected database folder the next time Book Haven opens?',
          'Your existing catalog, library, and download queue remain in the current folder. Book Haven will not move or copy them.',
          'Use folder'
        )
        if (!ok) return null
      }
    }
    return post('/api/settings/directory', { kind, path })
  }
}

const databaseSetup: DatabaseSetupApi = {
  overview: () => get('/api/setup/overview'),
  fetchInventory: async () => {
    const ok = await confirmAction(
      'Download the current torrent inventory?',
      'Book Haven tries the live public inventory over HTTPS, then a pinned archived copy if needed. It refreshes remote release entries and keeps releases generated only from local manifests. Your catalog and library are not deleted.',
      'Download inventory'
    )
    if (!ok) return null
    return post('/api/setup/inventory')
  },
  fetchManifest: async (btih) => {
    const ok = await confirmAction(
      'Get the selected torrent manifest?',
      'Book Haven uses a verified local manifest if available, or fetches the .torrent file over HTTPS. This does not download its contents or contact peers.',
      'Get manifest'
    )
    if (!ok) return null
    return post('/api/setup/manifest', { hash: btih })
  },
  prepare: async () => {
    const ok = await confirmAction(
      'Prepare the book metadata sources?',
      'Book Haven uses your current inventory and indexed manifests where possible. If needed, it downloads the inventory and supported .torrent manifests over HTTPS. No book metadata or covers are downloaded in this step.',
      'Prepare sources'
    )
    if (!ok) return null
    return post('/api/setup/prepare')
  },
  generateInventory: async () => {
    const path = await pickPath('directory', 'Choose a folder of torrent manifests')
    if (path === null) return null
    return post('/api/setup/generate', { path })
  },
  buildStarter: async (profile, syncManifests) => {
    const overview = await get<SetupOverview>('/api/setup/overview')
    const { completed, total } = overview[profile]
    if (completed !== total || syncManifests) {
      const label = profile === 'starter' ? 'starter catalog' : 'Z-Library 3 expansion'
      const estimate = profile === 'starter'
        ? 'The reference starter downloads about 4.5 GB and recommends 11 GiB of working space.'
        : 'Allow at least 11 GiB of working space for the five additional Parquet files and SQLite.'
      const extra = syncManifests ? ' Book Haven may also fetch the torrent inventory and up to 100 exact catalog-mapped .torrent manifests over HTTPS. This does not contact BitTorrent peers.' : ''
      const ok = await confirmAction(
        `Build the ${label}?`,
        `${total - completed} metadata inputs remain. Book Haven uses HTTPS and keeps completed imports. ${estimate}${extra}`,
        'Build catalog'
      )
      if (!ok) return null
    }
    return post('/api/setup/starter', { profile, sync: syncManifests })
  },
  syncBookManifests: async (bookId) => {
    const selected = bookId !== undefined ? 'this catalog record' : 'the catalog'
    const ok = await confirmAction(
      `Get missing torrent manifests for ${selected}?`,
      `Book Haven fetches the inventory if needed and up to ${bookId !== undefined ? 8 : 100} exact matching .torrent files from approved HTTPS sources. It does not contact peers or download books.`,
      'Get manifests'
    )
    if (!ok) return null
    return post('/api/setup/book-manifests', { id: bookId })
  },
  importSource: async (format) => {
    const path = await pickPath('file', `Import ${sourceFormats[format]}`)
    if (path === null) return null
    return post('/api/setup/source', { format, path })
  },
  build: async (shards) => {
    const overview = await get<SetupOverview>('/api/setup/overview')
    const selectedKeys = new Set(shards.map(({ btih, index }) => `${btih}:${index}`))
    const pending = overview.shards.filter((shard) => selectedKeys.has(`${shard.btih}:${shard.index}`) && !shard.completed)
    if (pending.length) {
      const bytes = pending.reduce((total, shard) => total + shard.size, 0)
      const ok = await confirmAction(
        `Download and import ${pending.length} selected metadata file(s)?`,
        `The selected compressed files total ${(bytes / 1e9).toFixed(2)} GB before reuse of downloaded files. SQLite needs extra disk space. BitTorrent trackers and peers can see your IP address and aria2 may upload pieces. Book files and covers are not selected.`,
        'Build database'
      )
      if (!ok) return null
    }
    return post('/api/setup/build', { selection: shards })
  }
}

type ActivityListener = (snapshot: ActivitySnapshot) => void
const activityListeners = new Set<ActivityListener>()
let socket: WebSocket | undefined
let reconnectDelay = 500
const maxReconnectDelay = 10_000
let reconnectTimer: ReturnType<typeof setTimeout> | undefined

function notifyActivity(snapshot: ActivitySnapshot): void {
  for (const listener of activityListeners) listener(snapshot)
}

function resyncActivity(): void {
  void get<ActivitySnapshot>('/api/activity/snapshot').then(notifyActivity).catch(() => { /* next reconnect attempt will retry */ })
}

function connectActivitySocket(): void {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
  const ws = new WebSocket(`${protocol}//${location.host}/api/activity/stream`)
  socket = ws
  ws.addEventListener('open', () => {
    reconnectDelay = 500
    resyncActivity()
  })
  ws.addEventListener('message', (event) => {
    try { notifyActivity(JSON.parse(event.data as string) as ActivitySnapshot) }
    catch { /* ignore a malformed frame, the next one will still arrive */ }
  })
  ws.addEventListener('close', () => {
    if (socket !== ws) return
    socket = undefined
    if (!activityListeners.size) return
    reconnectTimer = setTimeout(connectActivitySocket, reconnectDelay)
    reconnectDelay = Math.min(reconnectDelay * 2, maxReconnectDelay)
  })
  ws.addEventListener('error', () => ws.close())
}

function ensureActivitySocket(): void {
  if (socket || reconnectTimer) return
  connectActivitySocket()
}

const activity: ActivityApi = {
  snapshot: () => get('/api/activity/snapshot'),
  onChange: (callback) => {
    ensureActivitySocket()
    activityListeners.add(callback)
    return () => {
      activityListeners.delete(callback)
      if (!activityListeners.size) {
        clearTimeout(reconnectTimer)
        reconnectTimer = undefined
        socket?.close()
        socket = undefined
      }
    }
  },
  pause: (id) => post('/api/activity/pause', { id })
}

window.inventory = inventory
window.catalog = catalog
window.library = library
window.downloads = downloads
window.settings = settings
window.databaseSetup = databaseSetup
window.activity = activity
