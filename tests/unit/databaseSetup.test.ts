// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { expect, it, vi } from 'vitest'
import { DatabaseSetup } from '../../src/main/services/databaseSetup'
import { openCatalog, searchCatalogPage } from '../../src/main/services/catalog'
import { openInventory } from '../../src/main/services/inventory'
import { importLibgenTable } from '../../src/main/services/libgenImport'
import { metadataShardFileName } from '../../src/main/services/metadataTransfer'
import { STARTER_INPUTS } from '../../src/main/services/starter'
import { parseTorrentProgress } from '../../src/main/services/bookTransfer'
import type { SetupProgress } from '../../src/shared/databaseSetup'

const btih = 'a'.repeat(40)
const release = 'aa_derived_mirror_metadata_20260708.torrent'
const name = 'aarecords__0.json.gz'

it('uses local inventory, imports only the selected shard, and skips completed work', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'book-haven-setup-'))
  const catalog = openCatalog(':memory:'), inventory = openInventory(':memory:')
  try {
    const payload = gzipSync(JSON.stringify({ _source: { id: 'fixture', file_unified_data: { title_best: 'Fixture book' } } }) + '\n')
    const inventoryPath = join(directory, 'torrents.json')
    await writeFile(inventoryPath, JSON.stringify([{ btih, display_name: release, group_name: 'aa_derived_mirror_metadata', data_size: payload.length, is_metadata: false }]))
    const fetchInventory = vi.fn(async (_directory: string, _signal: AbortSignal, progress?: (bytes: number, total: number | null) => void) => {
      progress?.(100, 100)
      return inventoryPath
    })
    const fetchManifest = vi.fn(async () => { throw new Error('No network allowed in fixture.') })
    const download = vi.fn(async (shard, root: string) => {
      const fileName = metadataShardFileName(shard)
      await writeFile(join(root, fileName), payload)
      return { fileName }
    })
    const updates: (SetupProgress | null)[] = []
    const deps = { inventory, catalog, directory, rates: () => ({ downloadKiBps: 0, uploadKiBps: 0 }), fetchInventory, fetchManifest, download, importReserve: 0n }
    const setup = new DatabaseSetup(deps, (update) => updates.push(update))
    expect(await setup.fetchInventory()).toEqual({ count: 1 })
    expect(updates).toContainEqual(expect.objectContaining({ phase: 'inventory', bytes: 100, totalBytes: 100 }))
    // Simulate a verified current manifest index without a production-sized corpus.
    inventory.exec(`CREATE TABLE manifest_metadata (btih, file_index, name);
      CREATE TABLE manifest_files (btih, file_index, size);
      CREATE TABLE manifest_locations (btih TEXT PRIMARY KEY, path TEXT NOT NULL)`)
    inventory.prepare('INSERT INTO manifest_locations VALUES (?, ?)').run(btih, inventoryPath)
    for (const [index, base] of [[27, name], [10, 'cover.jpg'], [136, 'aarecords_journals__0.json.gz']] as const) {
      inventory.prepare('INSERT INTO manifest_metadata VALUES (?,?,?)').run(btih, index, base)
      inventory.prepare('INSERT INTO manifest_files VALUES (?,?,?)').run(btih, index, payload.length)
    }
    expect(setup.overview().shards.map(({ index }) => index)).toEqual([27])
    await expect(setup.build([{ btih, index: 136 }])).rejects.toThrow('Prepare the metadata sources')
    expect(download).not.toHaveBeenCalled()
    expect(await setup.build([{ btih, index: 27 }])).toEqual({ completed: 1, skipped: 0, paused: false })
    expect(updates).toContainEqual(expect.objectContaining({ phase: 'import', records: 1 }))
    expect(searchCatalogPage(catalog, 'Fixture', 0).books).toMatchObject([{ id: 'fixture' }])
    const resumed = new DatabaseSetup(deps, () => undefined)
    expect(await resumed.build([{ btih, index: 27 }])).toEqual({ completed: 0, skipped: 1, paused: false })
    expect(download).toHaveBeenCalledTimes(1)
    expect(fetchManifest).not.toHaveBeenCalled()
  } finally { catalog.close(); inventory.close(); await rm(directory, { recursive: true, force: true }) }
})

it('fetches the verified local manifest when prepared against an inventory-provided URL', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'book-haven-prepare-'))
  const catalog = openCatalog(':memory:'), inventory = openInventory(':memory:')
  try {
    const info = `d6:lengthi1e4:name${name.length}:${name}12:piece lengthi16384e6:pieces20:${'p'.repeat(20)}e`
    const id = createHash('sha1').update(info).digest('hex')
    const path = join(directory, `${id}.torrent`)
    await writeFile(path, `d4:info${info}e`)
    const url = 'https://annas-archive.gl/dyn/small_file/torrents/other_aa/test/fixture.torrent'
    inventory.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, ?)').run(id, 'fixture.torrent', 'test', 0, 1)
    inventory.prepare('INSERT INTO release_sources VALUES (?, ?, ?)').run(id, url, 0)
    const fetchManifest = vi.fn(async () => path)
    const setup = new DatabaseSetup({ inventory, catalog, directory, rates: () => ({ uploadKiBps: 0, downloadKiBps: 0 }), fetchManifest }, () => undefined)
    expect(await setup.fetchManifest(id)).toEqual({ count: 1 })
    expect(fetchManifest).toHaveBeenCalledWith(id, expect.any(String), expect.any(AbortSignal), expect.any(Function), url)
    expect(await setup.fetchManifest(id)).toEqual({ count: 1 })
    expect(fetchManifest).toHaveBeenCalledTimes(1)
    inventory.prepare('UPDATE release_sources SET obsolete=1').run()
    await expect(setup.fetchManifest(id)).rejects.toThrow('obsolete')
  } finally { catalog.close(); inventory.close(); await rm(directory, { recursive: true, force: true }) }
})

it('prepares a newly advertised mixed manifest and imports its actual source table index', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'book-haven-dynamic-'))
  const catalog = openCatalog(':memory:'), inventory = openInventory(':memory:')
  try {
    const table = 'allthethings.libgenrs_fiction.00002.dat.gz'
    const payload = gzipSync(`MD5,Title,Author,ID,Language,Extension,Year\n${'b'.repeat(32)},New collection fixture,Writer,123,en,epub,2026\n`)
    const root = 'aa_derived_mirror_metadata_20261105'
    const part = (name: string, size: number): string => `d6:lengthi${size}e4:pathl${name.length}:${name}ee`
    const info = `d5:filesl${part('covers.jpg', 4)}${part(table, payload.length)}e4:name${root.length}:${root}12:piece lengthi16384e6:pieces20:${'p'.repeat(20)}e`
    const id = createHash('sha1').update(info).digest('hex')
    const path = join(directory, 'new.torrent')
    await writeFile(path, `d4:info${info}e`)
    const url = 'https://annas-archive.gl/dyn/small_file/torrents/other_aa/aa_derived_mirror_metadata/new.torrent'
    inventory.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, ?)').run(id, `${root}.torrent`, 'aa_derived_mirror_metadata', 0, payload.length + 4)
    inventory.prepare('INSERT INTO release_sources VALUES (?, ?, ?)').run(id, url, 0)
    const unknown = 'c'.repeat(40)
    inventory.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, ?)').run(unknown, 'unverified-collection.torrent', 'new-collection', 1, 100)
    const bookGroup = 'libgen_rs_fic', bookHash = 'd'.repeat(40)
    inventory.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, ?)').run(bookHash, 'f_0.torrent', bookGroup, 0, 100)
    inventory.prepare('INSERT INTO release_sources VALUES (?, ?, ?)').run(bookHash,
      `https://annas-archive.gl/dyn/small_file/torrents/external/${bookGroup}/f_0.torrent`, 0)
    const fetchManifest = vi.fn(async () => path)
    const download = vi.fn(async (shard, folder: string) => {
      expect(shard).toMatchObject({ btih: id, index: 2, name: table, size: payload.length })
      const fileName = metadataShardFileName(shard)
      await writeFile(join(folder, fileName), payload)
      return { fileName }
    })
    const setup = new DatabaseSetup({ inventory, catalog, directory, rates: () => ({ uploadKiBps: 0, downloadKiBps: 0 }), importReserve: 0n, fetchManifest, download }, () => undefined)
    expect(setup.overview().shards).toEqual([])
    const result = await setup.prepare()
    expect(fetchManifest).toHaveBeenCalledExactlyOnceWith(id, expect.any(String), expect.any(AbortSignal), expect.any(Function), url)
    expect(result?.sources).toContainEqual(expect.objectContaining({ btih: unknown, mode: 'review', inspected: false }))
    expect(result?.sources).toContainEqual(expect.objectContaining({ btih: id, inspected: true, fileCount: 2 }))
    expect(result?.shards).toMatchObject([{ btih: id, index: 2, collection: 'LibGen.rs fiction', size: payload.length }])
    expect(result?.shards).toHaveLength(1)
    expect(download).not.toHaveBeenCalled()
    await expect(setup.build([{ btih: id, index: 1 }])).rejects.toThrow('Prepare the metadata sources')
    expect(await setup.build([{ btih: id, index: 2 }])).toEqual({ completed: 1, skipped: 0, paused: false })
    expect(searchCatalogPage(catalog, 'New collection fixture', 0).books).toMatchObject([{ id: `md5:${'b'.repeat(32)}` }])
    const stored = catalog.prepare('SELECT paths FROM books').pluck().get() as string
    expect(JSON.parse(stored)).toMatchObject([{ btih: bookHash, collection: bookGroup }])
  } finally { catalog.close(); inventory.close(); await rm(directory, { recursive: true, force: true }) }
})

it('imports the MariaDB CSV headers and quoted fields, idempotently adding source labels', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'book-haven-libgen-'))
  const catalog = openCatalog(':memory:')
  try {
    const path = join(directory, 'libgen.dat.gz'), hash = 'a'.repeat(32)
    await writeFile(path, gzipSync(`\uFEFF\u0060MD5\u0060,Title,Author,ID,Language,Extension,Year,Other\n${hash},"A \\"quoted\\"\nbook","Writer, Sr.",1,English,EPUB,2005,foo\n\\N,No hash,Writer,2,en,PDF,2010,bar\n`))
    const report = vi.fn()
    await importLibgenTable(catalog, path, 'fiction', new AbortController().signal, report)
    await importLibgenTable(catalog, path, 'fiction', new AbortController().signal, report)
    expect(report).toHaveBeenLastCalledWith(2)
    expect(searchCatalogPage(catalog, 'quoted book', 0, { language: 'en' }).books).toMatchObject([{ id: `md5:${hash}`, author: 'Writer, Sr.', format: 'epub' }])
    expect(searchCatalogPage(catalog, 'No hash', 0).books).toMatchObject([{ id: 'libgenrs:fiction:2' }])
    expect(catalog.prepare('SELECT count(*) AS count FROM book_collections').get()).toEqual({ count: 2 })
  } finally { catalog.close(); await rm(directory, { recursive: true, force: true }) }
})

it('checkpoints the starter profile by input and syncs only exact catalog manifests', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'book-haven-starter-setup-'))
  const catalog = openCatalog(':memory:'), inventory = openInventory(':memory:')
  const paths = JSON.stringify([{ torrent_path: 'starter-fixture.torrent' }])
  try {
    const info = `d6:lengthi1e4:name4:book12:piece lengthi16384e6:pieces20:${'p'.repeat(20)}e`
    const id = createHash('sha1').update(info).digest('hex')
    const torrent = join(directory, 'fixture.torrent')
    const inventoryPath = join(directory, 'torrents.json')
    const url = 'https://annas-archive.gl/dyn/small_file/torrents/managed_by_aa/zlib/starter-fixture.torrent'
    await writeFile(torrent, `d4:info${info}e`)
    await writeFile(inventoryPath, JSON.stringify([{ btih: id, display_name: 'starter-fixture.torrent', group_name: 'zlib', is_metadata: false, data_size: 1, url }]))
    let pauseOnce = true
    const downloadStarter = vi.fn(async (fileId: string, _folder: string, downloadSignal: AbortSignal) => {
      if (pauseOnce && fileId === STARTER_INPUTS[1].id) {
        pauseOnce = false
        queueMicrotask(() => { void setup.pause() })
        await new Promise<void>((resolve) => downloadSignal.addEventListener('abort', () => resolve(), { once: true }))
      }
      return 'fixture'
    })
    const importStarter = vi.fn(async () => {
      catalog.prepare('INSERT OR IGNORE INTO books VALUES (?,?,?,?,?,?,?,?)').run('fixture', 'Fixture', '', '', '', 'txt', '', paths)
      return { records: 1, inserted: 1 }
    })
    const fetchInventory = vi.fn(async () => inventoryPath), fetchManifest = vi.fn(async () => torrent)
    const deps = { catalog, inventory, directory, rates: () => ({ uploadKiBps: 0, downloadKiBps: 0 }), importReserve: 0n, downloadStarter, importStarter, fetchInventory, fetchManifest }
    const report = vi.fn()
    const setup = new DatabaseSetup(deps, report)
    expect(await setup.buildStarter('starter', false)).toEqual({ completed: 1, skipped: 0, paused: true })
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ profile: 'starter', phase: 'download', completed: 1, total: 19 }))
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ profile: 'starter', phase: 'import', completed: 0, total: 19 }))
    expect(fetchInventory).not.toHaveBeenCalled()
    const reopened = new DatabaseSetup(deps, () => undefined)
    expect(reopened.overview().starter).toEqual({ completed: 1, total: 19 })
    const result = await reopened.buildStarter('starter', true)
    expect(result).toMatchObject({ completed: 18, skipped: 1, paused: false, manifests: { indexed: 1, failed: 0 } })
    expect(fetchManifest).toHaveBeenCalledOnce()
    expect(fetchManifest).toHaveBeenCalledWith(id, expect.any(String), expect.any(AbortSignal), expect.any(Function), url)
    expect(importStarter).toHaveBeenCalledTimes(19)
    expect(STARTER_INPUTS.map(({ id }) => id)).toEqual(downloadStarter.mock.calls.filter((_call, i) => i !== 1).map(([id]) => id))
  } finally { catalog.close(); inventory.close(); await rm(directory, { recursive: true, force: true }) }
})

it('selects book shards and source tables from the current release, excluding duplicates and split maps', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'book-haven-snapshot-'))
  const catalog = openCatalog(':memory:'), inventory = openInventory(':memory:')
  try {
    const newer = 'f'.repeat(40)
    const add = inventory.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, ?)')
    add.run(btih, release, 'aa_derived_mirror_metadata', 0, 10)
    add.run(newer, 'aa_derived_mirror_metadata_20261001.torrent', 'aa_derived_mirror_metadata', 0, 10)
    inventory.exec(`CREATE TABLE manifest_metadata (btih, file_index, name);
      CREATE TABLE manifest_files (btih, file_index, size);
      CREATE TABLE manifest_locations (btih TEXT PRIMARY KEY, path TEXT NOT NULL)`)
    for (const hash of [btih, newer]) inventory.prepare('INSERT INTO manifest_locations VALUES (?,?)').run(hash, join(directory, `${hash}.torrent`))
    for (const [hash, index, name] of [
      [btih, 4, 'aarecords__0.json.gz'], [btih, 875, 'allthethings.libgenrs_fiction.00000.dat.gz'],
      [newer, 42, 'aarecords__1.json.gz'], [newer, 43, 'aarecords__2.json.gz'], [newer, 44, 'aarecords__2.json.gz'],
      [newer, 45, 'aarecords_journals__0.json.gz'],
      [newer, 50, 'allthethings.libgenrs_fiction.00000.dat.gz'],
      [newer, 52, 'allthethings.annas_archive_meta__aacid__zlib3_files.00000.dat.gz'],
      [newer, 53, 'allthethings.annas_archive_meta__aacid__zlib3_files.00001.dat.gz']
    ] as const) {
      inventory.prepare('INSERT INTO manifest_metadata VALUES (?,?,?)').run(hash, index, name)
      inventory.prepare('INSERT INTO manifest_files VALUES (?,?,?)').run(hash, index, 10)
    }
    const setup = new DatabaseSetup({ inventory, catalog, directory, rates: () => ({ downloadKiBps: 0, uploadKiBps: 0 }) }, () => undefined)
    expect(setup.overview().shards.map(({ btih, index }) => [btih, index])).toEqual([[newer, 42], [newer, 50]])
  } finally { catalog.close(); inventory.close(); await rm(directory, { recursive: true, force: true }) }
})

it('reads only the bounded numeric portion of aria2 progress', () => {
  expect(parseTorrentProgress('[#83ab20 2.5MiB/1GiB(0%) CN:2 DL:256KiB]')).toEqual({ bytes: 2621440, totalBytes: 1073741824, percent: 0 })
  expect(parseTorrentProgress('[#83ab20 4GiB/1GiB(111%) CN:2]')).toBeUndefined()
  expect(parseTorrentProgress('No connection.')).toBeUndefined()
})
