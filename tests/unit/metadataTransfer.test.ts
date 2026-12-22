// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { expect, it, vi } from 'vitest'
import { openInventory } from '../../src/main/services/inventory'
import { indexManifest } from '../../src/main/services/manifestIndex'
import { downloadMetadataShard, listMetadataShards, metadataShard } from '../../src/main/services/metadataTransfer'
import { importCatalogResumable, openCatalog, searchCatalogPage } from '../../src/main/services/catalog'

it('stages only a selected indexed metadata shard and makes it importable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'book-haven-shard-'))
  const db = openInventory(':memory:'), catalog = openCatalog(':memory:')
  try {
    const name = 'aarecords__1.json.gz'
    const bytes = gzipSync(JSON.stringify({ _source: { id: 'fixture', file_unified_data: { title_best: 'Metadata fixture' } } }) + '\n')
    const info = Buffer.concat([Buffer.from(`d6:lengthi${bytes.length}e4:name${name.length}:${name}12:piece lengthi16384e6:pieces20:`), createHash('sha1').update(bytes).digest(), Buffer.from('e')])
    const hash = createHash('sha1').update(info).digest('hex'), source = join(root, 'source.torrent')
    await writeFile(source, Buffer.concat([Buffer.from('d4:info'), info, Buffer.from('e')]))
    db.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, ?)').run(hash, 'processed-metadata', 'test', 0, bytes.length)
    indexManifest(db, hash, source)
    expect(listMetadataShards(db, 'processed')).toMatchObject([{ btih: hash, index: 1, name, size: bytes.length }])
    expect(listMetadataShards(db, '%')).toEqual([])
    const shard = metadataShard(db, hash, 1)!
    const folder = join(root, 'metadata')
    const runner = vi.fn(async (_torrent: string, stage: string, index: number) => {
      expect(index).toBe(1)
      await writeFile(join(stage, 'payload'), bytes)
    })
    await expect(downloadMetadataShard({ ...shard, size: 1 }, folder, new AbortController().signal, runner)).rejects.toThrow('no longer matches')
    expect(runner).not.toHaveBeenCalled()
    const { fileName } = await downloadMetadataShard(shard, folder, new AbortController().signal, runner)
    expect(fileName).toMatch(/\.jsonl\.gz$/)
    expect(await readFile(join(folder, fileName))).toEqual(bytes)
    expect(await readdir(folder)).toEqual([fileName])
    expect(await importCatalogResumable(catalog, join(folder, fileName))).toMatchObject({ status: 'complete', inserted: 1 })
    expect(searchCatalogPage(catalog, 'fixture', 0).books[0].title).toBe('Metadata fixture')
  } finally { db.close(); catalog.close(); await rm(root, { recursive: true, force: true }) }
})

it('keeps source tables out of the manual picker and refuses split maps at transfer time', async () => {
  const root = await mkdtemp(join(tmpdir(), 'book-haven-map-'))
  const db = openInventory(':memory:')
  try {
    const map = 'allthethings.annas_archive_meta__aacid__zlib3_files'
    const first = `${map}.00000.dat.gz`, second = `${map}.00001.dat.gz`
    const part = (name: string): string => `d6:lengthi1e4:pathl${name.length}:${name}ee`
    const info = `d5:filesl${part(first)}${part(second)}e4:name4:test12:piece lengthi16384e6:pieces20:${'x'.repeat(20)}e`
    const hash = createHash('sha1').update(info).digest('hex'), source = join(root, 'source.torrent')
    await writeFile(source, `d4:info${info}e`)
    db.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, ?)').run(hash, 'test', 'test', 1, 2)
    indexManifest(db, hash, source)
    expect(listMetadataShards(db, '')).toEqual([])
    expect(metadataShard(db, hash, 1)).toBeUndefined()
    const shard = metadataShard(db, hash, 1, true)!
    expect(shard.name).toBe(first)
    const runner = vi.fn()
    await expect(downloadMetadataShard(shard, join(root, 'metadata'), new AbortController().signal, runner)).rejects.toThrow('multiple Z-Library 3 map parts')
    expect(runner).not.toHaveBeenCalled()
  } finally { db.close(); await rm(root, { recursive: true, force: true }) }
})
