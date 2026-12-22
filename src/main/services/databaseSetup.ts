import type Database from 'better-sqlite3'
import { lstat, mkdir, statfs } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import type { LocalInventoryResult, ManifestSyncResult, SetupBuildResult, SetupOverview, SetupProfile, SetupProgress, SetupShard, SetupShardId, SourceFormat, StarterResult } from '../../shared/databaseSetup'
import { runAriaTorrent, type TransferRates } from './bookTransfer'
import { importCatalogResumable } from './catalog'
import { importInventory } from './inventory'
import { importLibgenTable } from './libgenImport'
import { getManifestLocation, indexManifest } from './manifestIndex'
import { planMetadata } from './metadataPlan'
import { classifyMetadataFile, isZlib3MapPart } from './metadataFormats'
import { getZlib3FileMapping, importZlib3FileMap } from './zlib3Mapping'
import { downloadMetadataShard, metadataShard, metadataShardFileName, metadataShardsForRelease } from './metadataTransfer'
import { fetchSetupInventory, fetchSetupManifest } from './setupFetch'
import { generateLocalInventory } from './localInventory'
import { catalogManifestScanPending, planBookManifests, planCatalogManifests } from './bookManifestPlan'
import { downloadStarterInput, importStarterInput, STARTER_INPUTS, ZLIB3_INPUTS } from './starter'
import { importSourceFile } from './sourceRecords'
import { createReleaseBinder } from './releaseLookup'

const importReserve = 15n * 1024n ** 3n // Working headroom, not an estimate of the final database.
interface Dependencies {
  inventory: Database.Database
  catalog: Database.Database
  directory: string
  rates: () => TransferRates
  fetchInventory?: typeof fetchSetupInventory
  fetchManifest?: typeof fetchSetupManifest
  download?: typeof downloadMetadataShard
  downloadStarter?: typeof downloadStarterInput
  importStarter?: typeof importStarterInput
  importReserve?: bigint
}

export class DatabaseSetup {
  private readonly cache: string
  private readonly payloads: string
  private controller: AbortController | undefined
  private state: SetupProgress | null = null
  private runningJob: Promise<unknown> | undefined

  constructor(private readonly deps: Dependencies, private readonly notify: (update: SetupProgress | null) => void) {
    this.cache = join(deps.directory, 'setup-cache')
    this.payloads = join(deps.directory, 'metadata', 'setup')
    deps.catalog.exec(`CREATE TABLE IF NOT EXISTS setup_shards (
      btih TEXT NOT NULL, file_index INTEGER NOT NULL, snapshot TEXT NOT NULL, complete INTEGER NOT NULL,
      PRIMARY KEY (btih, file_index)
    ); CREATE TABLE IF NOT EXISTS setup_starter (id TEXT PRIMARY KEY)`)
  }

  get running(): boolean { return !!this.controller }

  overview(): SetupOverview {
    const sources = planMetadata(this.deps.inventory)
    const eligible = sources.filter(({ mode }) => mode !== 'review')
    const imported = this.deps.catalog.prepare('SELECT btih, file_index FROM setup_shards WHERE complete = 1').all() as { btih: string; file_index: number }[]
    const done = new Set(imported.map((s) => key(s.btih, s.file_index)))
    const candidates: SetupShard[] = []
    const mapConflict = sources.some(({ name }) => isZlib3MapPart(name.replace(/\.torrent$/, '')) && !classifyMetadataFile(name.replace(/\.torrent$/, '')))
    for (const entry of eligible) {
      const files = metadataShardsForRelease(this.deps.inventory, entry.btih)
      const splitMap = mapConflict || files.filter(({ name }) => isZlib3MapPart(name)).length > 1
      const counts = new Map<string, number>()
      for (const { name } of files) counts.set(name, (counts.get(name) ?? 0) + 1)
      for (const shard of files) {
        const format = classifyMetadataFile(shard.name)
        if (!format || counts.get(shard.name) !== 1 || (format.kind === 'zlib3-map' && splitMap)) continue
        // Independent releases must contain the named payload, not arbitrary extra files.
        if (entry.role !== 'mixed' && entry.name !== `${shard.name}.torrent`) continue
        const id = key(entry.btih, shard.index)
        candidates.push({ ...shard, collection: format.collection, completed: done.has(id) })
      }
    }
    // The same logical part in two current manifests cannot be assumed identical.
    // Do not present both as automatic choices (even with a matching size).
    const duplicates = new Map<string, number>()
    for (const file of candidates) duplicates.set(file.name, (duplicates.get(file.name) ?? 0) + 1)
    const shards = candidates.filter((file) => duplicates.get(file.name) === 1)
    const usable = new Set(shards.map(({ btih }) => btih))
    const inspected = sources.map((source) => {
      const details = this.manifestSummary(source.btih)
      return { ...source, ...details,
        reason: details.inspected && source.mode !== 'review' && !usable.has(source.btih)
          ? 'Manifest inspected: no uniquely supported metadata file was found. Review the file list.' : source.reason }
    })
    return { sources: inspected, shards, running: this.running, progress: this.state,
      starter: this.starterStatus('starter'), zlibrary3: { ...this.starterStatus('zlibrary3'), mapReady: this.zlib3Ready() } }
  }

  async pause(): Promise<void> {
    this.controller?.abort()
    await this.runningJob?.catch(() => undefined)
  }

  fetchInventory(): Promise<{ count: number } | null> {
    return this.run(async (signal) => ({ count: await this.loadInventory(signal) }))
  }

  fetchManifest(btih: string): Promise<{ count: number } | null> {
    return this.run(async (signal) => ({ count: await this.loadManifest(btih, signal, 0, 1) }))
  }

  prepare(): Promise<(SetupOverview & { prepareFailures: number }) | null> {
    return this.run(async (signal) => {
      const { inventory } = this.deps
      // A generated local inventory is also an explicit input. Don't replace it
      // with a remote refresh merely because its manifests need re-indexing.
      if (!inventory.prepare('SELECT 1 FROM releases LIMIT 1').get()) await this.loadInventory(signal)
      const hashes = this.metadataReleaseIds(planMetadata(inventory))
      if (!hashes.length) return { ...this.overview(), running: false, prepareFailures: 0 }
      const failed: unknown[] = []
      for (const [i, btih] of hashes.entries()) {
        signal.throwIfAborted()
        try { await this.loadManifest(btih, signal, i, hashes.length) }
        catch (error) { signal.throwIfAborted(); failed.push(error) }
      }
      const result = this.overview()
      if (!result.shards.length) {
        if (failed.length) throw failed[0]
        throw new Error('The verified metadata manifest contains no supported book shards.')
      }
      return { ...result, running: false, prepareFailures: failed.length }
    })
  }

  private metadataReleaseIds(sources: SetupOverview['sources']): string[] {
    return [...new Set(sources.filter(({ mode }) => mode !== 'review').map(({ btih }) => btih))]
  }

  private manifestSummary(btih: string): { inspected: boolean; fileCount?: number; exampleFiles?: string[] } {
    const db = this.deps.inventory
    if (!getManifestLocation(db, btih) || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='manifest_files'").get()) return { inspected: false }
    const { count } = db.prepare('SELECT count(*) AS count FROM manifest_files WHERE btih=?').get(btih) as { count: number }
    const exampleFiles = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='manifest_paths'").get()
      ? (db.prepare('SELECT path FROM manifest_paths WHERE btih=? ORDER BY file_index LIMIT 5').all(btih) as { path: string }[]).map(({ path }) => path)
      : undefined
    return { inspected: count > 0, fileCount: count, exampleFiles }
  }

  generateInventory(directory: string): Promise<LocalInventoryResult | null> {
    return this.run(async (signal) => {
      this.report({ phase: 'scan', name: 'Local torrent manifests', completed: 0, total: 0 })
      const result = await generateLocalInventory(directory, this.cache, signal, (completed, total) => {
        this.report({ phase: 'scan', name: 'Local torrent manifests', completed, total })
      })
      signal.throwIfAborted()
      importInventory(this.deps.inventory, result.path, { merge: true })
      let indexed = 0, failed = 0
      for (const [i, entry] of result.manifests.entries()) {
        if (signal.aborted) break
        this.report({ phase: 'manifest', name: basename(entry.path), completed: i, total: result.manifests.length })
        try { indexManifest(this.deps.inventory, entry.btih, entry.path); indexed++ }
        catch { failed++ }
        await setImmediate()
      }
      return { count: result.count, skipped: result.skipped, indexed, failed, paused: signal.aborted }
    })
  }

  starterStatus(profile: SetupProfile): { completed: number; total: number } {
    const done = this.starterCompleted()
    const inputs = profile === 'starter' ? STARTER_INPUTS : ZLIB3_INPUTS
    return { completed: inputs.filter(({ id }) => done.has(id)).length, total: inputs.length }
  }

  private zlib3Ready(): boolean {
    const { catalog } = this.deps
    return !!catalog.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='zlib3_reported_hashes'").get() &&
      !!catalog.prepare('SELECT 1 FROM zlib3_reported_hashes LIMIT 1').get()
  }

  private starterCompleted(): Set<string> {
    return new Set((this.deps.catalog.prepare('SELECT id FROM setup_starter').all() as { id: string }[]).map(({ id }) => id))
  }

  buildStarter(profile: SetupProfile, syncManifests: boolean): Promise<StarterResult | null> {
    return this.run(async (signal) => {
      const { catalog } = this.deps
      const done = this.starterCompleted()
      const inputs = profile === 'starter' ? STARTER_INPUTS : ZLIB3_INPUTS
      const pending = inputs.filter(({ id }) => !done.has(id))
      const folder = join(this.cache, 'starter')
      let completed = 0
      let manifests: ManifestSyncResult | undefined
      let manifestError = false
      try {
        if (pending.length) await this.checkSpace(folder, this.deps.importReserve ?? 11n * 1024n ** 3n)
        const record = catalog.prepare('INSERT OR IGNORE INTO setup_starter VALUES (?)')
        const bind = createReleaseBinder(this.deps.inventory)
        for (const input of pending) {
          signal.throwIfAborted()
          const stage = { phase: 'download', profile, name: input.name, completed, total: pending.length } as const
          this.report(stage)
          const source = await (this.deps.downloadStarter ?? downloadStarterInput)(input.id, folder, signal,
            (bytes, totalBytes) => this.report({ ...stage, bytes, totalBytes: totalBytes ?? undefined }))
          signal.throwIfAborted()
          this.report({ ...stage, phase: 'import' })
          await (this.deps.importStarter ?? importStarterInput)(catalog, input.id, source, signal,
            (records) => this.report({ ...stage, phase: 'import', records }), bind)
          signal.throwIfAborted()
          record.run(input.id)
          completed++
        }
        if (syncManifests) {
          try { manifests = await this.syncManifests(signal, undefined, 4) }
          catch { if (!signal.aborted) manifestError = true }
        }
      } catch (error) { if (!signal.aborted) throw error }
      return { completed, skipped: inputs.length - pending.length, paused: signal.aborted,
        ...(manifests ? { manifests } : {}), ...(manifestError ? { manifestError } : {}) }
    })
  }

  syncBookManifests(bookId?: string): Promise<ManifestSyncResult | null> {
    return this.run((signal) => this.syncManifests(signal, bookId))
  }

  private async syncManifests(signal: AbortSignal, bookId?: string, maxPasses = 1): Promise<ManifestSyncResult> {
    const { catalog, inventory } = this.deps
    const present = inventory.prepare('SELECT 1 FROM release_sources WHERE obsolete = 0 AND url IS NOT NULL LIMIT 1').get()
    if (!present) await this.loadInventory(signal)
    let indexed = 0, failed = 0
    const attempted = new Set<string>()
    for (let pass = 0; pass < maxPasses && attempted.size < 100; pass++) {
      signal.throwIfAborted()
      const candidates = bookId === undefined ? planCatalogManifests(catalog, inventory, 100 - attempted.size) : planBookManifests(catalog, inventory, bookId)
      const zlib3 = bookId && getZlib3FileMapping(catalog, bookId)
      if (zlib3 && !getManifestLocation(inventory, zlib3.btih)) {
        const source = inventory.prepare(`SELECT r.btih,r.name,s.url FROM releases r JOIN release_sources s USING(btih)
          WHERE r.btih=? AND r.name=? AND s.obsolete=0 AND s.url IS NOT NULL`).get(zlib3.btih, zlib3.name) as typeof candidates[number] | undefined
        if (source && candidates.length < 8 && !candidates.some(({ btih }) => btih === source.btih)) candidates.push(source)
      }
      const choices = candidates.filter(({ btih }) => !attempted.has(btih))
      for (const [i, source] of choices.entries()) {
        if (signal.aborted) break
        attempted.add(source.btih)
        try { await this.loadManifest(source.btih, signal, i, choices.length); indexed++ }
        catch { if (!signal.aborted) failed++ }
      }
      if (signal.aborted || bookId !== undefined || !catalogManifestScanPending(catalog)) break
    }
    return { indexed, failed, paused: signal.aborted, discoveryPending: bookId === undefined && catalogManifestScanPending(catalog) }
  }

  importSource(format: SourceFormat, path: string): Promise<{ inserted: number; records: number } | null> {
    return this.run(async (signal) => {
      const stage = { phase: 'import', name: basename(path), completed: 0, total: 1 } as const
      this.report(stage)
      await this.checkSpace(this.deps.directory, this.deps.importReserve ?? 1024n ** 3n)
      return importSourceFile(this.deps.catalog, format, path, signal, (records) => this.report({ ...stage, records }))
    })
  }

  private async checkSpace(folder: string, bytes: bigint): Promise<void> {
    await mkdir(folder, { recursive: true, mode: 0o700 })
    if (!(await lstat(folder)).isDirectory()) throw new Error('The setup folder is not a regular directory.')
    const disk = await statfs(folder, { bigint: true })
    if (disk.bavail * disk.bsize < bytes) throw new Error(`Not enough free space for setup. Allow at least ${Number(bytes / 1024n ** 3n)} GiB.`)
  }

  selectedShards(ids: SetupShardId[]): SetupShard[] {
    const choices = new Map(this.overview().shards.map((shard) => [key(shard.btih, shard.index), shard]))
    const selected = ids.map((id) => choices.get(key(id.btih, id.index)))
    if (selected.some((item) => !item)) throw new Error('Prepare the metadata sources again before starting this selection.')
    if (selected.some((item) => item && classifyMetadataFile(item.name)?.kind === 'zlib3-map') && !this.zlib3Ready()) throw new Error('Import Z-Library 3 records before downloading their file map.')
    return selected.filter((item): item is SetupShard => item !== undefined)
  }

  build(ids: SetupShardId[]): Promise<SetupBuildResult | null> {
    return this.run(async (signal) => {
      const all = this.selectedShards(ids)
      const pending = all.filter((shard) => !shard.completed)
      let completed = 0
      try {
        for (const shard of pending) {
          signal.throwIfAborted()
          await this.buildShard(shard, signal, completed, pending.length)
          completed++
        }
      } catch (error) {
        if (!signal.aborted) throw error
      }
      return { completed, skipped: all.length - pending.length, paused: signal.aborted }
    })
  }

  private available(btih: string): boolean {
    return !!this.deps.inventory.prepare(`SELECT 1 FROM releases r LEFT JOIN release_sources s USING(btih)
      WHERE r.btih = ? AND COALESCE(s.obsolete, 0) = 0`).get(btih)
  }

  private run<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T | null> {
    if (this.controller) throw new Error('Database setup is already running.')
    const controller = new AbortController()
    this.controller = controller
    this.state = null
    const job = Promise.resolve().then(() => work(controller.signal)).catch((error: unknown) => {
      if (controller.signal.aborted) return null
      throw error
    }).finally(() => {
      this.controller = undefined
      this.runningJob = undefined
      this.state = null
      this.notify(null)
    })
    this.runningJob = job
    return job
  }

  private report(progress: SetupProgress): void {
    this.state = progress
    this.notify(progress)
  }

  private async loadInventory(signal: AbortSignal): Promise<number> {
    const stage = { phase: 'inventory', name: 'torrents.json', completed: 0, total: 1 } as const
    this.report(stage)
    const source = await (this.deps.fetchInventory ?? fetchSetupInventory)(this.cache, signal, (bytes, totalBytes) => {
      this.report({ ...stage, bytes, totalBytes: totalBytes ?? undefined })
    })
    signal.throwIfAborted()
    return importInventory(this.deps.inventory, source, {
      retainLocalOnly: true,
      onProgress: (completed, total) => this.report({ ...stage, inventoryRecords: { completed, total } })
    })
  }

  private async loadManifest(btih: string, signal: AbortSignal, completed: number, total: number): Promise<number> {
    const release = this.deps.inventory.prepare('SELECT r.name, s.url FROM releases r LEFT JOIN release_sources s USING(btih) WHERE r.btih = ?').get(btih) as { name: string; url: string | null } | undefined
    if (!release || !this.available(btih)) throw new Error('This release is missing or obsolete in your inventory.')
    const stage = { phase: 'manifest', name: release.name, completed, total } as const
    this.report(stage)
    const local = getManifestLocation(this.deps.inventory, btih)
    if (local && (await lstat(local).catch(() => null))?.isFile()) {
      signal.throwIfAborted()
      try { return indexManifest(this.deps.inventory, btih, local) }
      catch { /* A changed local manifest must be replaced by a verified cached/downloaded copy. */ }
    }
    const source = await (this.deps.fetchManifest ?? fetchSetupManifest)(btih, join(this.cache, 'manifests'), signal, (bytes, totalBytes) => {
      this.report({ ...stage, bytes, totalBytes: totalBytes ?? undefined })
    }, release.url ?? undefined)
    signal.throwIfAborted()
    return indexManifest(this.deps.inventory, btih, source)
  }

  private async buildShard(shard: SetupShard, signal: AbortSignal, completed: number, total: number): Promise<void> {
    const { catalog, inventory } = this.deps
    await mkdir(this.payloads, { recursive: true, mode: 0o700 })
    const root = await lstat(this.payloads)
    if (!root.isDirectory()) throw new Error('The setup metadata folder is not a regular directory.')
    const file = join(this.payloads, metadataShardFileName(shard))
    const prior = catalog.prepare('SELECT snapshot FROM setup_shards WHERE btih = ? AND file_index = ?').get(shard.btih, shard.index) as { snapshot: string } | undefined
    let identity = await this.checkPayload(file, shard.size)
    const recorded = identity !== null && (prior?.snapshot === identity || identity.startsWith(`${prior?.snapshot}:`))
    const disk = await statfs(this.payloads, { bigint: true })
    const reserve = this.deps.importReserve ?? importReserve
    if (disk.bavail * disk.bsize < reserve + (identity ? 0n : BigInt(shard.size)) + 160n * 1024n ** 2n) throw new Error('Not enough space for this shard and SQLite working files.')
    if (!recorded) {
      const source = metadataShard(inventory, shard.btih, shard.index, true)
      if (!source || source.name !== shard.name || source.size !== shard.size) throw new Error('The selected shard no longer matches its indexed manifest.')
      const progress = { phase: 'download', name: shard.name, completed, total } as const
      this.report(progress)
      const record = async (): Promise<void> => {
        identity = await this.checkPayload(file, shard.size)
        if (!identity) throw new Error('The downloaded shard is missing.')
        const stable = identity.split(':').slice(0, 4).join(':')
        catalog.prepare(`INSERT INTO setup_shards VALUES (?, ?, ?, 0) ON CONFLICT(btih, file_index) DO UPDATE SET snapshot = excluded.snapshot, complete = 0`).run(shard.btih, shard.index, stable)
      }
      await (this.deps.download ?? downloadMetadataShard)(source, this.payloads, signal, (manifest, stage, index, signal) =>
        runAriaTorrent(manifest, stage, index, signal, false, this.deps.rates(), { longTransfer: true, resume: true, onProgress: (transfer) => this.report({ ...progress, transfer }) }),
      { resume: true, onPublished: record })
      // Injected fixture downloaders may return without using the publication callback.
      if (this.deps.download) await record()
      identity = await this.checkPayload(file, shard.size)
      if (!identity) throw new Error('The downloaded shard is missing.')
    }
    signal.throwIfAborted()
    const progress = { phase: 'import', name: shard.name, completed, total } as const
    this.report(progress)
    const format = classifyMetadataFile(shard.name)
    if (!format) throw new Error('This metadata file does not match a supported import format.')
    if (format.kind === 'zlib3-map') {
      await importZlib3FileMap(catalog, inventory, file, signal, (records) => this.report({ ...progress, records }))
    } else if (format.kind === 'libgen-fiction' || format.kind === 'libgen-nonfiction') {
      await importLibgenTable(catalog, file, format.kind === 'libgen-fiction' ? 'fiction' : 'nonfiction', signal, (records) => this.report({ ...progress, records }), createReleaseBinder(inventory))
    } else {
      const result = await importCatalogResumable(catalog, file, { signal, bindRelease: createReleaseBinder(inventory), onProgress: (update) => this.report({ ...progress, bytes: update.committedBytes, totalBytes: update.totalBytes ?? undefined, records: update.inserted + update.updated + update.unchanged }) })
      if (result.status === 'paused') signal.throwIfAborted()
    }
    if ((await this.checkPayload(file, shard.size)) !== identity) throw new Error('The cached metadata changed during import.')
    catalog.prepare('UPDATE setup_shards SET complete = 1 WHERE btih = ? AND file_index = ?').run(shard.btih, shard.index)
  }

  private async checkPayload(path: string, size: number): Promise<string | null> {
    const stat = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (!stat) return null
    if (!stat.isFile() || stat.size !== BigInt(size)) throw new Error('The cached metadata is not the expected regular file.')
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
  }
}

function key(btih: string, index: number): string { return `${btih}:${index}` }
