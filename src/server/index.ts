import Fastify, { type FastifyInstance } from 'fastify'
import fastifyWebsocket from '@fastify/websocket'
import fastifyStatic from '@fastify/static'
import type { WebSocket } from 'ws'
import { createReadStream, existsSync, mkdirSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { WorkClient } from '../main/workClient'
import { SettingsStore } from '../main/services/settings'
import { listDirectory } from './browse'
import { sourceFormats, type SetupShardId, type SourceFormat } from '../shared/databaseSetup'
import { BOOK_SELECTION_LIMIT } from '../shared/inventory'

const here = dirname(fileURLToPath(import.meta.url))

const contentTypes: Record<string, string> = {
  '.epub': 'application/epub+zip',
  '.pdf': 'application/pdf',
  '.mobi': 'application/x-mobipocket-ebook',
  '.azw': 'application/vnd.amazon.ebook',
  '.azw3': 'application/vnd.amazon.ebook',
  '.txt': 'text/plain; charset=utf-8',
  '.cbz': 'application/vnd.comicbook+zip',
  '.cbr': 'application/vnd.comicbook-rar',
  '.zip': 'application/zip',
  '.djvu': 'image/vnd.djvu',
  '.fb2': 'application/x-fictionbook+xml',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.rtf': 'application/rtf'
}

function contentTypeFor(path: string): string {
  return contentTypes[extname(path).toLowerCase()] ?? 'application/octet-stream'
}

function parseNumberQuery(value: unknown): number {
  return typeof value === 'string' ? Number(value) : NaN
}

function parseOptionsQuery(value: unknown): unknown {
  return typeof value === 'string' && value ? JSON.parse(value) : undefined
}

export async function buildServer(
  options: { configDir: string; browseRoots: string[]; dbDir?: string; downloadDir?: string }
): Promise<FastifyInstance> {
  const app = Fastify()
  await app.register(fastifyWebsocket)
  await app.register(fastifyStatic, { root: join(here, '../renderer'), prefix: '/' })

  const settings = new SettingsStore(options.configDir)
  // Seed first-run defaults onto the dedicated database/downloads volumes
  // (rather than SettingsStore's own fallback, which is the config directory
  // it was constructed with) before any settings.json exists. Once a user has
  // saved settings, their choices take over and this seeding is skipped.
  const settingsFile = join(options.configDir, 'settings.json')
  if (!existsSync(settingsFile)) {
    if (options.dbDir) {
      mkdirSync(options.dbDir, { recursive: true })
      settings.setDirectory('database', options.dbDir)
    }
    if (options.downloadDir) {
      mkdirSync(options.downloadDir, { recursive: true })
      settings.setDirectory('downloads', options.downloadDir)
    }
  }
  const initialSettings = settings.get()
  let closing = false
  // Guards setup/import single-flight only (held for the full duration of the
  // mutating work.call now that there's no confirmation dialog to bound the
  // window). Downloads enqueue/resume must NOT be gated by this — a setup job
  // can run for hours and must not starve unrelated download requests.
  let setupBusy = false
  const sockets = new Set<WebSocket>()
  const broadcast = (snapshot: unknown): void => {
    const payload = JSON.stringify(snapshot)
    for (const socket of sockets) socket.send(payload)
  }
  const work = new WorkClient(
    { settings: initialSettings, defaultDownloadDirectory: initialSettings.downloadDirectory },
    broadcast
  )

  const setupAvailable = (): void => {
    if (closing || setupBusy || work.snapshot().current) throw new Error('Wait for the current database operation to finish.')
  }

  async function exclusiveSetup<T>(action: () => Promise<T>): Promise<T> {
    setupAvailable()
    setupBusy = true
    try {
      return await action()
    } finally {
      setupBusy = false
    }
  }

  function guardDownload(): void {
    if (closing) throw new Error('Wait for the current operation to finish.')
  }

  const downloadId = (id: unknown): string => {
    if (typeof id !== 'string' || id.length !== 36 || !/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid download ID.')
    return id
  }

  app.addHook('onRequest', (request, reply, done) => {
    if (request.method !== 'GET' && request.headers['x-book-haven'] === undefined) {
      reply.code(403).send({ error: 'Missing Book Haven header.' })
      return
    }
    done()
  })

  app.setErrorHandler((error: Error & { statusCode?: number }, _request, reply) => {
    reply.code(typeof error.statusCode === 'number' ? error.statusCode : 400).send({ error: error.message })
  })

  app.addHook('onClose', async () => {
    closing = true
    await work.shutdown().catch((error: unknown) => app.log.error(error, 'Book Haven background shutdown'))
  })

  app.get('/api/activity/snapshot', () => work.snapshot())
  app.post('/api/activity/pause', (request) => {
    const { id } = request.body as { id?: unknown }
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) throw new Error('Invalid activity ID.')
    return work.call('pause', id)
  })

  app.get('/api/activity/stream', { websocket: true }, (socket) => {
    sockets.add(socket)
    socket.send(JSON.stringify(work.snapshot()))
    socket.on('close', () => sockets.delete(socket))
  })

  app.get('/api/setup/overview', () => work.call('setupOverview'))

  app.post('/api/setup/generate', (request) => {
    const { path } = request.body as { path?: unknown }
    if (typeof path !== 'string' || !path) throw new Error('Invalid path.')
    return exclusiveSetup(() => work.call('setupGenerate', path))
  })

  app.post('/api/setup/starter', async (request) => {
    const { profile, sync } = request.body as { profile?: unknown; sync?: unknown }
    if ((profile !== 'starter' && profile !== 'zlibrary3') || typeof sync !== 'boolean') throw new Error('Invalid catalog build option.')
    setupAvailable()
    const { completed, total } = await work.call('starterStatus', profile)
    if (completed === total && !sync) return { completed: 0, skipped: total, paused: false }
    return exclusiveSetup(() => work.call('setupStarter', profile, sync))
  })

  app.post('/api/setup/book-manifests', (request) => {
    const { id } = request.body as { id?: unknown }
    if (id !== undefined && (typeof id !== 'string' || !id || id.length > 10_000)) throw new Error('Invalid book ID.')
    return exclusiveSetup(() => work.call('setupBookManifests', id))
  })

  app.post('/api/setup/source', (request) => {
    const { format, path } = request.body as { format?: unknown; path?: unknown }
    if (typeof format !== 'string' || !Object.hasOwn(sourceFormats, format)) throw new Error('Invalid source format.')
    if (typeof path !== 'string' || !path) throw new Error('Invalid path.')
    return exclusiveSetup(() => work.call('setupSource', format as SourceFormat, path))
  })

  app.post('/api/setup/inventory', () => exclusiveSetup(() => work.call('setupInventory')))

  app.post('/api/setup/manifest', (request) => {
    const { hash } = request.body as { hash?: unknown }
    if (typeof hash !== 'string' || hash.length !== 40 || !/^[a-f0-9]{40}$/.test(hash)) throw new Error('Invalid release ID.')
    return exclusiveSetup(() => work.call('setupManifest', hash))
  })

  app.post('/api/setup/prepare', () => exclusiveSetup(() => work.call('setupPrepare')))

  app.post('/api/setup/build', async (request) => {
    setupAvailable()
    const { selection } = request.body as { selection?: unknown }
    if (!Array.isArray(selection) || !selection.length || selection.length > 32) throw new Error('Select between 1 and 32 metadata files.')
    const ids = new Map<string, SetupShardId>()
    for (const item of selection) {
      if (typeof item !== 'object' || item === null) throw new Error('Invalid metadata selection.')
      const { btih, index } = item as Record<string, unknown>
      if (typeof btih !== 'string' || btih.length !== 40 || !/^[a-f0-9]{40}$/.test(btih) || typeof index !== 'number' || !Number.isSafeInteger(index) || index < 1 || index > 200_000) throw new Error('Invalid metadata selection.')
      ids.set(`${btih}:${index}`, { btih, index })
    }
    const selected = [...ids.values()]
    const pending = (await work.call('selectedShards', selected)).filter((shard) => !shard.completed)
    if (!pending.length) return { completed: 0, skipped: ids.size, paused: false }
    return exclusiveSetup(() => work.call('setupBuild', selected))
  })

  app.get('/api/settings', () => settings.get())

  app.post('/api/settings', (request) => {
    const { values } = request.body as { values?: unknown }
    if (closing) throw new Error('Book Haven is shutting down.')
    const result = settings.update(values)
    void work.call('settingsChanged', result).catch(() => { /* Activity reports worker availability. */ })
    return result
  })

  app.post('/api/settings/directory', async (request) => {
    const { kind, path } = request.body as { kind?: unknown; path?: unknown }
    if (kind !== 'database' && kind !== 'downloads') throw new Error('Invalid folder type.')
    if (typeof path !== 'string' || !path) throw new Error('Invalid directory path.')
    if (closing) return null
    const directory = await realpath(path)
    if (!(await stat(directory)).isDirectory()) throw new Error('Choose an existing directory.')
    if (closing) return null
    const result = settings.setDirectory(kind, directory)
    void work.call('settingsChanged', result).catch(() => { /* Activity reports worker availability. */ })
    return result
  })

  app.get('/api/inventory/count', () => work.call('inventoryCount'))

  app.get('/api/inventory/search', (request) => {
    const { query } = request.query as { query?: unknown }
    if (typeof query !== 'string' || query.length > 200) throw new Error('Invalid query')
    return work.call('inventorySearch', query)
  })

  app.post('/api/inventory/import', (request) => {
    const { path } = request.body as { path?: unknown }
    if (typeof path !== 'string' || !path) throw new Error('Invalid path.')
    return exclusiveSetup(() => work.call('inventoryImport', path))
  })

  app.post('/api/inventory/manifest', (request) => {
    const { path } = request.body as { path?: unknown }
    if (typeof path !== 'string' || !path) throw new Error('Invalid path.')
    return exclusiveSetup(() => work.call('inventoryManifest', path))
  })

  app.post('/api/inventory/folder', (request) => {
    const { path } = request.body as { path?: unknown }
    if (typeof path !== 'string' || !path) throw new Error('Invalid path.')
    return exclusiveSetup(() => work.call('inventoryFolder', path))
  })

  app.post('/api/inventory/resume', () => {
    setupAvailable()
    return work.call('inventoryResume')
  })

  app.get('/api/library', (request) => {
    const { query, page, options } = request.query as Record<string, unknown>
    const pageNumber = parseNumberQuery(page)
    if (typeof query !== 'string' || !Number.isFinite(pageNumber)) throw new Error('Invalid library query')
    return work.call('libraryList', query, pageNumber, parseOptionsQuery(options))
  })

  app.post('/api/library/add', (request) => {
    const { id } = request.body as { id?: unknown }
    if (typeof id !== 'string' || !id || id.length > 10000) throw new Error('Invalid book ID')
    return work.call('libraryAdd', id)
  })

  app.post('/api/library/add-many', (request) => {
    const { ids } = request.body as { ids?: unknown }
    return work.call('libraryAddMany', ids)
  })

  app.post('/api/library/remove', (request) => {
    const { id } = request.body as { id?: unknown }
    if (typeof id !== 'string' || !id || id.length > 10000) throw new Error('Invalid book ID')
    return work.call('libraryRemove', id)
  })

  app.post('/api/library/remove-many', (request) => {
    const { ids } = request.body as { ids?: unknown }
    return work.call('libraryRemoveMany', ids)
  })

  app.get('/api/catalog/resolve', (request) => {
    const { id } = request.query as { id?: unknown }
    if (typeof id !== 'string' || id.length > 256) throw new Error('Invalid book ID')
    return work.call('catalogResolve', id)
  })

  app.get('/api/catalog/count', () => work.call('catalogCount'))
  app.get('/api/catalog/collections', () => work.call('catalogCollections'))

  app.get('/api/catalog/search', (request) => {
    const { query, page, options } = request.query as Record<string, unknown>
    return work.call('catalogSearch', query, parseNumberQuery(page), parseOptionsQuery(options))
  })

  app.post('/api/catalog/import', (request) => {
    const { path, restart } = request.body as { path?: unknown; restart?: unknown }
    if (restart !== undefined && typeof restart !== 'boolean') throw new Error('Invalid import mode.')
    if (typeof path !== 'string' || !path) throw new Error('Invalid path.')
    return exclusiveSetup(() => work.call('catalogImport', path, restart === true))
  })

  app.get('/api/catalog/metadata-shards', (request) => {
    const { query } = request.query as { query?: unknown }
    if (closing || typeof query !== 'string' || query.length > 200) throw new Error('Invalid metadata search.')
    return work.call('metadataShards', query)
  })

  app.post('/api/catalog/metadata-download', async (request) => {
    const { btih, index } = request.body as { btih?: unknown; index?: unknown }
    if (typeof btih !== 'string' || btih.length !== 40 || !/^[a-f0-9]{40}$/.test(btih) || typeof index !== 'number' || !Number.isSafeInteger(index) || index < 1 || index > 200000) throw new Error('Invalid metadata shard.')
    setupAvailable()
    const shard = await work.call('metadataShard', btih, index)
    if (!shard) throw new Error('This shard is not indexed. Index its local torrent first.')
    return exclusiveSetup(() => work.call('metadataDownload', shard))
  })

  app.post('/api/downloads/enqueue', (request) => {
    const { bookId } = request.body as { bookId?: unknown }
    if (typeof bookId !== 'string' || !bookId || bookId.length > 10000) throw new Error('Invalid book ID.')
    guardDownload()
    return work.call('downloadsEnqueue', bookId)
  })

  app.post('/api/downloads/enqueue-many', (request) => {
    const { ids } = request.body as { ids?: unknown }
    if (!Array.isArray(ids) || !ids.length || ids.length > BOOK_SELECTION_LIMIT) throw new Error('Invalid download selection.')
    const unique = new Set<string>()
    for (const id of ids) {
      if (typeof id !== 'string' || !id || id.length > 10000) throw new Error('Invalid book ID.')
      unique.add(id)
    }
    guardDownload()
    return work.call('downloadsEnqueueMany', [...unique])
  })

  app.post('/api/downloads/enqueue-matching', async (request) => {
    const { query, options } = request.body as { query?: unknown; options?: unknown }
    if (closing) throw new Error('Wait for the current operation to finish.')
    const ids = await work.call('downloadMatchingIds', query, options)
    if (!ids.length) return { queued: 0, existing: 0, skipped: [] }
    guardDownload()
    return work.call('downloadsEnqueueMany', ids)
  })

  app.get('/api/downloads', () => work.call('downloadsList'))

  app.post('/api/downloads/:id/pause', (request) => {
    const { id } = request.params as { id: string }
    return work.call('downloadsPause', downloadId(id))
  })

  app.post('/api/downloads/:id/resume', (request) => {
    const { id } = request.params as { id: string }
    const jobId = downloadId(id)
    if (closing) throw new Error('Book Haven is shutting down.')
    return work.call('downloadsResume', jobId)
  })

  app.post('/api/downloads/:id/remove', (request) => {
    const { id } = request.params as { id: string }
    return work.call('downloadsRemove', downloadId(id))
  })

  app.get('/api/downloads/:id/file', async (request, reply) => {
    const { id } = request.params as { id: string }
    const path = await work.call('downloadsFile', downloadId(id))
    const info = await stat(path)
    reply.header('Content-Length', String(info.size))
    reply.type(contentTypeFor(path))
    return reply.send(createReadStream(path))
  })

  app.get('/api/browse', (request) => {
    const { path } = request.query as { path?: unknown }
    return listDirectory(options.browseRoots, typeof path === 'string' ? path : undefined)
  })

  return app
}

async function main(): Promise<void> {
  const port = Number(process.env['PORT'] ?? 8080)
  const configDir = process.env['CONFIG_DIR'] ?? '/data/config'
  const dbDir = process.env['DB_DIR'] ?? '/data/db'
  const downloadDir = process.env['DOWNLOAD_DIR'] ?? '/data/downloads'
  const browseRoots = (process.env['BROWSE_ROOTS'] ?? '/data').split(',').map((root) => root.trim()).filter(Boolean)
  const app = await buildServer({ configDir, browseRoots, dbDir, downloadDir })
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      void app.close().then(
        () => process.exit(0),
        (error: unknown) => { app.log.error(error, 'Book Haven shutdown'); process.exit(1) }
      )
    })
  }
  await app.listen({ port, host: '0.0.0.0' })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main()
}
