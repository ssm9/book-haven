// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { DuckDBInstance } from '@duckdb/node-api'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openCatalog, searchCatalogPage } from '../../src/main/services/catalog'
import { writeSourceBooks } from '../../src/main/services/sourceCatalog'
import { withSourceInput } from '../../src/main/services/sourceInputFile'
import { downloadStarterInput, importStarterInput, readStarterParquetBooks, STARTER_INPUTS, ZLIB3_INPUTS } from '../../src/main/services/starter'
import { downloadFixedStarterInput } from '../../src/main/services/starterDownload'

const fixtures: string[] = []
const dir = (): string => { const path = mkdtempSync(join(tmpdir(), 'book-haven-starter-')); fixtures.push(path); return path }
const signal = (): AbortSignal => new AbortController().signal
const gutenberg = STARTER_INPUTS[0]
const catalog = (records: string): Buffer => gzipSync('\uFEFFText#,Type,Title,Authors,Language\r\n' + records)
const wrap = (bytes: Buffer, headers?: HeadersInit): Response => new Response(new Uint8Array(bytes), { headers })

afterEach(() => {
  vi.unstubAllGlobals()
  for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe('starter HTTPS inputs', () => {
  it('separates 18 pinned shards and Gutenberg from the five optional Z-Library 3 shards', () => {
    expect(STARTER_INPUTS).toHaveLength(19)
    expect(ZLIB3_INPUTS).toHaveLength(5)
    expect(STARTER_INPUTS[1]).toMatchObject({ id: 'zlibrary-00', name: 'train-00000-of-00018-0de08d15f83d5a95.parquet',
      url: expect.stringContaining('/resolve/fee9c9df9b41f0a2f3730a6863f3ce3ffd24bc46/') })
    expect(ZLIB3_INPUTS[4]).toMatchObject({ id: 'zlib3-04', name: 'train-00004-of-00005-9f57636ca249d4d4.parquet',
      url: expect.stringContaining('/resolve/5ce4ab3cf5a57eb48b954f9e8c408ab8e4c764ba/') })
    for (const input of [...STARTER_INPUTS.slice(1), ...ZLIB3_INPUTS]) expect(input.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('streams fixed Gutenberg bytes, reports progress and uses only the cached regular file on retry', async () => {
    const bytes = catalog('7,Text,Sample,Ada,en\n')
    const fetched = vi.fn(() => wrap(bytes, { 'content-length': String(bytes.length) }))
    vi.stubGlobal('fetch', fetched)
    const downloadDir = dir()
    const progress = vi.fn()
    const path = await downloadStarterInput('gutenberg', downloadDir, signal(), progress)
    expect(fetched).toHaveBeenCalledExactlyOnceWith(gutenberg.url, expect.objectContaining({ redirect: 'manual', credentials: 'omit' }))
    expect(readFileSync(path)).toEqual(bytes)
    expect(readdirSync(downloadDir)).toEqual([gutenberg.name])
    expect(progress.mock.calls).toEqual([[0, bytes.length], [bytes.length, bytes.length]])
    expect(await downloadStarterInput('gutenberg', downloadDir, signal())).toBe(path)
    await expect(downloadStarterInput('../other', downloadDir, signal())).rejects.toThrow('Unknown starter input')
    expect(fetched).toHaveBeenCalledTimes(1)
  })

  it.each(['cas-bridge.xethub.hf.co', 'us.aws.cdn.hf.co'])('allows signed redirects from %s and verifies cached bytes', async (host) => {
    const bytes = Buffer.from('synthetic payload')
    const input = { ...STARTER_INPUTS[1], sha256: createHash('sha256').update(bytes).digest('hex') }
    const redirect = `https://${host}/xet-bridge-us/mock?signature=stub`
    const fetched = vi.fn().mockResolvedValueOnce(Response.redirect(redirect)).mockResolvedValueOnce(wrap(bytes))
    vi.stubGlobal('fetch', fetched)
    const downloadDir = dir()
    const path = await downloadFixedStarterInput(input, downloadDir, signal())
    expect(fetched.mock.calls.map((call) => call[0])).toEqual([input.url, redirect])
    writeFileSync(path, 'tampered')
    await expect(downloadFixedStarterInput(input, downloadDir, signal())).rejects.toThrow('SHA-256 mismatch')
    expect(fetched).toHaveBeenCalledTimes(2)
  })

  it.each(['http://cdn-lfs.hf.co/file', 'https://cdn-lfs.hf.co.example.net/file', 'https://user:secret@cdn-lfs.hf.co/file'])('rejects unapproved redirect %s', async (url) => {
    const fetched = vi.fn(() => new Response(null, { status: 302, headers: { location: url } }))
    vi.stubGlobal('fetch', fetched)
    const downloadDir = dir()
    await expect(downloadStarterInput('zlibrary-00', downloadDir, signal())).rejects.toThrow('Unapproved')
    expect(readdirSync(downloadDir)).toEqual([])
    expect(fetched).toHaveBeenCalledTimes(1)
  })

  it('does not publish mismatched, partial, encoded, oversized or cancelled downloads', async () => {
    const bytes = catalog('7,Text,Sample,Ada,en\n')
    const fetched = vi.fn()
      .mockResolvedValueOnce(wrap(bytes))
      .mockResolvedValueOnce(wrap(bytes, { 'content-range': 'bytes 0-1/1' }))
      .mockResolvedValueOnce(wrap(bytes, { 'content-encoding': 'gzip' }))
      .mockResolvedValueOnce(wrap(bytes, { 'content-length': '999999999' }))
      .mockResolvedValueOnce(wrap(bytes))
    vi.stubGlobal('fetch', fetched)
    const downloadDir = dir()
    await expect(downloadStarterInput('zlibrary-00', downloadDir, signal())).rejects.toThrow('SHA-256')
    await expect(downloadStarterInput('gutenberg', downloadDir, signal())).rejects.toThrow('complete, untransformed')
    await expect(downloadStarterInput('gutenberg', downloadDir, signal())).rejects.toThrow('complete, untransformed')
    await expect(downloadStarterInput('gutenberg', downloadDir, signal())).rejects.toThrow('excessive length')
    const control = new AbortController()
    await expect(downloadStarterInput('gutenberg', downloadDir, control.signal, (size) => { if (size > 0) control.abort() })).rejects.toHaveProperty('name', 'AbortError')
    expect(readdirSync(downloadDir)).toEqual([])
  })
})

describe('starter SQLite import', () => {
  it('streams Gutenberg CSV, filters non-text rows and writes searchable provenance idempotently', async () => {
    const path = join(dir(), 'pg_catalog.csv.gz')
    writeFileSync(path, catalog('007,Text,"A Tale, Volume 2\nSecond Line",Ada; Grace,en; fr\r\n8,Sound,Audio,Ada,en\r\nno,Text,Invalid,Ada,en\r\n'))
    const db = openCatalog(':memory:')
    try {
      const progress = vi.fn()
      await expect(importStarterInput(db, 'gutenberg', path, signal(), progress)).resolves.toEqual({ records: 1, inserted: 1 })
      await expect(importStarterInput(db, 'gutenberg', path, signal())).resolves.toEqual({ records: 1, inserted: 0 })
      expect(progress.mock.calls).toEqual([[1]])
      expect(searchCatalogPage(db, 'Second Line', 0).books[0]).toMatchObject({ id: 'gutenberg:7', title: 'A Tale, Volume 2\nSecond Line', author: 'Ada; Grace', language: 'en; fr' })
      expect(db.prepare('SELECT * FROM book_collections').all()).toEqual([{ book_id: 'gutenberg:7', collection: 'Project Gutenberg' }])
    } finally { db.close() }
  })

  it('keeps committed batches on cancellation and replays without duplicate FTS or provenance', async () => {
    const path = join(dir(), 'pg_catalog.csv.gz')
    writeFileSync(path, catalog(Array.from({ length: 503 }, (_, i) => `${i + 1},Text,Batch fixture ${i},Ada,en\n`).join('')))
    const db = openCatalog(':memory:')
    try {
      const controller = new AbortController()
      await expect(importStarterInput(db, 'gutenberg', path, controller.signal, () => controller.abort())).rejects.toHaveProperty('name', 'AbortError')
      expect(searchCatalogPage(db, 'Batch fixture', 0).total).toBe(500)
      await expect(importStarterInput(db, 'gutenberg', path, signal())).resolves.toEqual({ records: 503, inserted: 3 })
      expect(searchCatalogPage(db, 'Batch fixture', 0).total).toBe(503)
    } finally { db.close() }
  })

  it('streams a real synthetic Parquet file and preserves canonical or legacy MD5 identities and metadata', async () => {
    const path = join(dir(), 'fixture.parquet')
    const instance = await DuckDBInstance.create(':memory:')
    const connection = await instance.connect()
    try {
      await connection.run(`COPY (SELECT * FROM (VALUES
        (' Remote metadata ', ' Author ', 2001, 'en', 'PDF', repeat('A', 32), 8, 'pilimi-zlib-1-2.torrent'),
        (' Legacy metadata ', ' Author ', 2002, 'en', 'PDF', repeat('B', 32), 9, 'pilimi-legacy.torrent'),
        (' Trímmed fixture ', ' Author ', 2003, 'fr', 'EPUB', repeat('C', 32), 10, 'pilimi-zlib2-2-3.torrent'),
        (' Standalone ', ' Author ', NULL, NULL, NULL, 'invalid', 11, 'pilimi-zlib-3-4.torrent')
      ) t(title,author,year,language,extension,md5,zlibrary_id,pilimi_torrent)) TO '${path.replaceAll("'", "''")}' (FORMAT PARQUET, COMPRESSION ZSTD)`)
    } finally { connection.closeSync(); instance.closeSync() }
    const db = openCatalog(':memory:')
    try {
      const canonical = `md5:${'a'.repeat(32)}`
      const older = 'A'.repeat(32)
      const legacy = `MD5:${'B'.repeat(32)}`
      const insert = db.prepare('INSERT INTO books VALUES (?, \'Existing\', \'\', \'\', \'\', \'\', \'\', ?)')
      for (const id of [older, canonical, legacy]) {
        const { lastInsertRowid } = insert.run(id, '[{"torrent_path":"native.torrent","file_level1":"kept.pdf"}]')
        db.prepare("INSERT INTO book_terms(rowid,title,author) VALUES (?,'Existing','')").run(lastInsertRowid)
      }
      const token = signal()
      await expect(importStarterInput(db, 'zlibrary-00', path, token)).rejects.toThrow('SHA-256 mismatch')
      await expect(withSourceInput(path, 1024 ** 2, token, (file) => writeSourceBooks(db, 'Z-Library', readStarterParquetBooks(file, token), token)))
        .resolves.toEqual({ records: 4, inserted: 2 })
      expect(searchCatalogPage(db, 'Trimmed', 0).books[0]).toMatchObject({ id: `md5:${'c'.repeat(32)}`, title: 'Trímmed fixture', author: 'Author', format: 'epub', year: '2003' })
      expect(searchCatalogPage(db, 'Standalone', 0).books[0]).toMatchObject({ id: 'zlibrary:11', language: '', year: '' })
      expect(db.prepare('SELECT book_id FROM book_collections ORDER BY book_id').all()).toEqual([
        { book_id: legacy }, { book_id: canonical }, { book_id: `md5:${'c'.repeat(32)}` }, { book_id: 'zlibrary:11' }
      ])
      const existing = db.prepare('SELECT title,paths FROM books WHERE id=?').get(canonical) as { title: string; paths: string }
      expect(existing.title).toBe('Existing')
      expect(JSON.parse(existing.paths)).toEqual([{ torrent_path: 'native.torrent', file_level1: 'kept.pdf' }, { torrent_path: 'pilimi-zlib-1-2.torrent', collection: 'zlib', file_level1: '8' }])
      expect(JSON.parse(db.prepare('SELECT paths FROM books WHERE id=?').pluck().get(legacy) as string)).toEqual([
        { torrent_path: 'native.torrent', file_level1: 'kept.pdf' }, { torrent_path: 'pilimi-legacy.torrent', collection: 'zlib' }
      ])
      expect(JSON.parse(db.prepare('SELECT paths FROM books WHERE id=?').pluck().get(`md5:${'c'.repeat(32)}`) as string)).toEqual([
        { torrent_path: 'pilimi-zlib2-2-3.torrent', collection: 'zlib', file_level1: '10' }
      ])
      expect(db.prepare('SELECT name FROM book_scoped_manifest_hints ORDER BY name').pluck().all()).toEqual(['pilimi-legacy.torrent', 'pilimi-zlib-1-2.torrent', 'pilimi-zlib2-2-3.torrent'])
      expect(db.prepare('SELECT paths FROM books WHERE id=?').pluck().get('zlibrary:11')).toBe('[]')
      expect(searchCatalogPage(db, 'Remote Legacy', 0).total).toBe(0)
    } finally { db.close() }
  })
})
