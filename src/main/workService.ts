import { basename, join } from 'node:path'
import { DownloadQueue } from './services/downloads'
import { DatabaseSetup } from './services/databaseSetup'
import { downloadMetadataShard, listMetadataShards, metadataShard } from './services/metadataTransfer'
import { runAriaTorrent } from './services/bookTransfer'
import { setBundledAria2Directory } from './services/aria2'
import { openInventory, importInventory, searchInventory } from './services/inventory'
import { catalogCollections, catalogDownloadIds, importCatalogResumable, MetadataImportChangedError, openCatalog, searchCatalogPage } from './services/catalog'
import { indexManifest } from './services/manifestIndex'
import { createReleaseBinder } from './services/releaseLookup'
import { indexManifestDirectory } from './services/manifestBatch'
import { resolveBookCandidates } from './services/bookResolver'
import { initializeLibrary, addBook, addBooks, removeBook, removeBooks, listBooks } from './services/library'
import { JobActivity } from './jobActivity'
import type { ActivitySnapshot, JobProgress } from '../shared/activity'
import type { AppSettings } from '../shared/settings'
import type { SetupProfile, SetupShardId, SourceFormat } from '../shared/databaseSetup'

export interface WorkOptions {
  settings: AppSettings
  defaultDownloadDirectory: string
  bundledAria2Directory?: string
}

/** This service owns the writable SQLite handles. Never call it from Electron's main thread. */
export function createWorkService(options: WorkOptions, publish: (snapshot: ActivitySnapshot) => void) {
  const directory = options.settings.databaseDirectory
  const activity = new JobActivity(publish)
  let settings = options.settings
  let closing = false
  let lastDirectory: string | undefined
  let current: { id: number; category: 'setup' | 'folder' | 'import' | 'transfer' | 'file'; done: Promise<unknown> } | undefined
  setBundledAria2Directory(options.bundledAria2Directory)
  const inventory = openInventory(join(directory, 'inventory.db'))
  const catalog = openCatalog(join(directory, 'catalog.db'))
  initializeLibrary(catalog)

  const percentages = new Map<string, number>()
  let downloadRevision = 0
  let downloadSummary = { active: 0, queued: 0, transfers: [] as { id: string; title: string }[] }
  function publishDownloads(): void {
    activity.setDownloads({ ...downloadSummary, revision: downloadRevision,
      transfers: downloadSummary.transfers.map((transfer) => ({ ...transfer, percent: percentages.get(transfer.id) })) })
  }
  const downloads = new DownloadQueue({
    inventory, catalog, databasePath: join(directory, 'downloads.db'), directory: options.defaultDownloadDirectory,
    settings: () => settings,
    onChanged: (revision) => { downloadRevision = revision; downloadSummary = downloads.summary(); publishDownloads() },
    onProgress: (id, percent) => {
      if (percent === undefined) { percentages.delete(id); return }
      if (percent === percentages.get(id)) return
      percentages.set(id, percent)
      publishDownloads()
    }
  })
  downloadSummary = downloads.summary()
  publishDownloads()
  const setup = new DatabaseSetup({ inventory, catalog, directory, rates: () => settings }, (value) => {
    if (value && current?.category === 'setup') activity.progress(current.id, { kind: 'setup', value })
  })

  function start<T>(category: NonNullable<typeof current>['category'], title: string, work: (progress: (value: JobProgress) => void) => T | Promise<T>, pause?: () => void | Promise<void>): Promise<T> {
    if (closing) throw new Error('Book Haven is shutting down.')
    const id = activity.start(title, pause)
    const done = Promise.resolve().then(() => work((value) => activity.progress(id, value))).then((result) => {
      const outcome = result && typeof result === 'object' ? result : undefined
      if (outcome && 'status' in outcome && outcome.status === 'changed') activity.finish(id, 'failed', 'The file changed. Select the original file or restart the import.')
      else if ((result === null && pause) || (outcome && (('paused' in outcome && outcome.paused) || ('status' in outcome && outcome.status === 'paused')))) activity.finish(id, 'paused')
      else activity.finish(id, 'complete')
      return result
    }, (error: unknown) => {
      activity.finish(id, 'failed', error instanceof Error ? error.message.slice(0, 500) : 'This job could not finish.')
      throw error
    }).finally(() => { current = undefined })
    current = { id, category, done }
    return done
  }

  const guided = <T>(title: string, work: () => Promise<T>): Promise<T> => start('setup', title, work, () => setup.pause())
  function scan(folder: string) {
    const control = { pauseRequested: false }
    return start('folder', 'Index local torrent files', (progress) => {
      return indexManifestDirectory(inventory, folder, (value) => progress({ kind: 'folder', value }), control).then((result) => {
        lastDirectory = result.paused ? folder : undefined
        progress({ kind: 'folder', value: result })
        return result
      })
    }, () => { control.pauseRequested = true })
  }

  return {
    pause: (id: number) => activity.pause(id),
    settingsChanged: (next: AppSettings) => { settings = next; downloads.pump() },
    setupOverview: () => setup.overview(),
    starterStatus: (profile: SetupProfile) => setup.starterStatus(profile),
    selectedShards: (ids: SetupShardId[]) => setup.selectedShards(ids),
    setupGenerate: (path: string) => guided('Generate inventory from manifests', () => setup.generateInventory(path)),
    setupStarter: (profile: SetupProfile, sync: boolean) => guided(profile === 'starter' ? 'Build Starter Index' : 'Add Z-Library 3 Shard', () => setup.buildStarter(profile, sync)),
    setupBookManifests: (id?: string) => guided('Sync catalog torrent manifests', () => setup.syncBookManifests(id)),
    setupSource: (format: SourceFormat, path: string) => guided('Import local source file', () => setup.importSource(format, path)),
    setupInventory: () => guided('Download inventory', () => setup.fetchInventory()),
    setupManifest: (hash: string) => guided('Check torrent file', () => setup.fetchManifest(hash)),
    setupPrepare: () => guided('Prepare metadata sources', () => setup.prepare()),
    setupBuild: (ids: SetupShardId[]) => guided('Download and import metadata', () => setup.build(ids)),
    inventoryCount: () => (inventory.prepare('SELECT count(*) AS count FROM releases').get() as { count: number }).count,
    inventorySearch: (query: string) => searchInventory(inventory, query),
    inventoryImport: (path: string) => start('file', 'Import torrent inventory', (progress) => ({ count: importInventory(inventory, path, {
      onProgress: (completed, total) => progress({ kind: 'inventory', phase: total === undefined ? 'Reading inventory' : 'Saving releases', completed, total })
    }) })),
    inventoryManifest: (path: string) => start('file', 'Index one torrent file', () => {
      const name = basename(path)
      const match = /^([a-f0-9]{40})\.torrent$/i.exec(name)
      const matches = match ? [{ btih: match[1] }] : inventory.prepare('SELECT btih FROM releases WHERE name = ? LIMIT 2').all(name) as { btih: string }[]
      if (matches.length !== 1) throw new Error('Choose an infohash-named torrent or one with a unique name in the inventory.')
      return { count: indexManifest(inventory, matches[0].btih, path) }
    }),
    inventoryFolder: scan,
    inventoryResume: () => {
      if (!lastDirectory) throw new Error('No paused scan available')
      return scan(lastDirectory)
    },
    libraryList: (query: string, page: number, opts: unknown) => listBooks(catalog, query, page, opts),
    libraryAdd: (id: string) => addBook(catalog, id),
    libraryAddMany: (ids: unknown) => addBooks(catalog, ids),
    libraryRemove: (id: string) => removeBook(catalog, id),
    libraryRemoveMany: (ids: unknown) => removeBooks(catalog, ids),
    catalogResolve: (id: string) => resolveBookCandidates(catalog, inventory, id),
    catalogCount: () => (catalog.prepare('SELECT count(*) AS total FROM books').get() as { total: number }).total,
    catalogCollections: () => catalogCollections(catalog),
    catalogSearch: (query: unknown, page: unknown, opts: unknown) => searchCatalogPage(catalog, query, page, opts),
    catalogImport: (path: string, restart: boolean) => {
      const controller = new AbortController()
      return start('import', 'Import book metadata', async (progress) => {
        try {
          return await importCatalogResumable(catalog, path, { restart, signal: controller.signal, bindRelease: createReleaseBinder(inventory),
            onProgress: (value) => progress({ kind: 'import', value }) })
        } catch (error) {
          if (error instanceof MetadataImportChangedError) return { status: 'changed' as const }
          throw new Error('Could not import this metadata file. Previously committed batches were kept.')
        }
      }, () => controller.abort())
    },
    metadataShards: (query: string) => listMetadataShards(inventory, query),
    metadataShard: (hash: string, index: number) => metadataShard(inventory, hash, index),
    metadataDownload: (shard: NonNullable<ReturnType<typeof metadataShard>>) => {
      const controller = new AbortController()
      return start('transfer', 'Download indexed metadata', async (progress) => {
        const current = metadataShard(inventory, shard.btih, shard.index)
        if (!current || current.name !== shard.name || current.size !== shard.size || current.source !== shard.source) throw new Error('The indexed shard changed. Refresh the shard list.')
        try {
          const rates = settings
          return await downloadMetadataShard(current, join(directory, 'metadata'), controller.signal,
            (manifest, stage, index, signal) => runAriaTorrent(manifest, stage, index, signal, false, rates, {
              longTransfer: true, resume: true, onProgress: ({ percent }) => progress({ kind: 'transfer', percent })
            }), { resume: true })
        } catch (error) { if (controller.signal.aborted) return null; throw error }
      }, () => controller.abort())
    },
    downloadMatchingIds: (query: unknown, opts: unknown) => catalogDownloadIds(catalog, query, opts),
    downloadsList: () => downloads.list(),
    downloadsEnqueue: (id: string) => downloads.enqueue(id),
    downloadsEnqueueMany: (ids: string[]) => downloads.enqueueMany(ids),
    downloadsPause: (id: string) => downloads.pause(id),
    downloadsResume: (id: string) => downloads.resume(id),
    downloadsRemove: (id: string) => downloads.remove(id),
    downloadsFile: (id: string) => downloads.completedFile(id),
    async shutdown(): Promise<void> {
      closing = true
      const job = current
      await Promise.allSettled([job && activity.pause(job.id), job?.done, downloads.stop()])
      catalog.close()
      inventory.close()
      activity.close()
    }
  }
}

export type WorkService = ReturnType<typeof createWorkService>
