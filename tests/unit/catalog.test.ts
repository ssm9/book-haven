// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { mkdtempSync, renameSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { openCatalog, importCatalog, importCatalogResumable, MetadataImportChangedError, searchCatalogPage, catalogDownloadIds } from '../../src/main/services/catalog'
import type { MetadataImportUpdate } from '../../src/shared/metadataImport'

const record = (id: string, title: string): string => JSON.stringify({
  _source: { id, file_unified_data: { title_best: title, author_best: 'Writer' } }
})
const firstBatch = Array.from({ length: 500 }, (_, i) => record(`id-${i}`, `Fixture ${i}`)).join('\r\n') + '\r\n'

async function withCatalog(run: (db: ReturnType<typeof openCatalog>, dir: string, databasePath: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'book-catalog-'))
  const databasePath = join(dir, 'catalog.db')
  const db = openCatalog(databasePath)
  try { await run(db, dir, databasePath) }
  finally { if (db.open) db.close(); rmSync(dir, { recursive: true, force: true }) }
}

describe('catalog import', () => {
  it('paginates matching records and applies validated sort and language filters', () => {
    const db = openCatalog(':memory:')
    try {
      const insert = db.prepare('INSERT INTO books VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      const index = db.prepare('INSERT INTO book_terms(rowid, title, author) VALUES (?, ?, ?)')
      db.transaction(() => { for (let i = 0; i < 60; i++) { const id = `id-${String(i).padStart(2, '0')}`; const title = `Match ${String(i).padStart(2, '0')}`; const row = insert.run(id, title, 'Writer', '', i === 59 ? 'fr, en' : 'eng', '', '', '[]'); index.run(row.lastInsertRowid, title, 'Writer') } })()
      expect(searchCatalogPage(db, 'Match', 2).books).toHaveLength(10)
      expect(searchCatalogPage(db, 'Match', 99).page).toBe(2)
      expect(searchCatalogPage(db, 'Match', 0, { language: 'en' }).total).toBe(60)
      expect(searchCatalogPage(db, 'Match', 0, { language: 'fr' }).books.map((book) => book.id)).toEqual(['id-59'])
      expect(searchCatalogPage(db, 'Match', 0, { sort: { field: 'title', direction: 'desc' } }).books[0].id).toBe('id-59')
      expect(searchCatalogPage(db, '!!!', 0).total).toBe(0)
      expect(() => searchCatalogPage(db, 'Match', -1)).toThrow()
      expect(() => searchCatalogPage(db, 'Match', 0, { sort: { field: 'bad', direction: 'asc' } })).toThrow()
    } finally { db.close() }
  })
  it('finds formatted ISBNs in both search and bulk download and returns collections', () => {
    const db = openCatalog(':memory:')
    try {
      db.prepare('INSERT INTO books VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('isbn-book', 'Field Guide', 'Writer', '', 'eng', 'epub', '978-0-14-032872-1, 080442957X', '[]')
      db.prepare('INSERT INTO book_collections VALUES (?, ?)').run('isbn-book', 'Test collection')
      const options = { language: 'en', collection: 'Test collection' }
      for (const query of ['9780140328721', 'ISBN-13: 978-0-14-032872-1', '0-8044-2957-x']) {
        expect(searchCatalogPage(db, query, 0, options).books).toMatchObject([{ id: 'isbn-book', format: 'epub', collections: ['Test collection'] }])
        expect(catalogDownloadIds(db, query, options)).toEqual(['isbn-book'])
      }
      expect(searchCatalogPage(db, '9780140328721', 0, { language: 'fr' }).total).toBe(0)
    } finally { db.close() }
  })
  it('imports gzip JSONL and searches FTS, rolling back malformed files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'book-catalog-'))
    const path = join(dir, 'records.json.gz')
    const db = openCatalog(':memory:')
    try {
      const record = { _source: { id: 'md5:abc', file_unified_data: { title_best: 'A Wizard of Earthsea', author_best: 'Ursula Le Guin', year_best: 1968, identifiers_unified: { isbn: ['1234'] } } } }
      writeFileSync(path, gzipSync(JSON.stringify(record) + '\n'))
      expect(await importCatalog(db, path)).toBe(1)
      expect(searchCatalogPage(db, 'Earthsea Le', 0).books[0]?.isbn).toBe('1234')
      expect(await importCatalog(db, path)).toBe(0)
      writeFileSync(path, gzipSync(JSON.stringify({ ...record, _source: { ...record._source, id: 'second' } }) + '\nnot json\n'))
      await expect(importCatalog(db, path)).rejects.toThrow()
      expect(searchCatalogPage(db, 'Earthsea', 0).books).toHaveLength(1)
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }) }
  })

  it.each(['jsonl', 'json.gz'])('pauses and durably resumes a %s export with cumulative counts', async (extension) => {
    await withCatalog(async (db, dir, databasePath) => {
      const path = join(dir, `records.${extension}`)
      const prefix = '\uFEFF\r\n' + firstBatch
      const contents = Buffer.from(prefix + '\n' + record('last', 'Résumé 末尾'))
      const gzip = extension.endsWith('.gz')
      writeFileSync(path, gzip ? gzipSync(contents) : contents)
      const controller = new AbortController()
      const updates: MetadataImportUpdate[] = []
      const paused = await importCatalogResumable(db, path, {
        signal: controller.signal,
        onProgress: (update) => {
          updates.push(update)
          if (update.inserted === 500) controller.abort()
        }
      })
      expect(paused).toEqual({
        status: 'paused', fileName: `records.${extension}`, inserted: 500, updated: 0, unchanged: 0,
        committedBytes: Buffer.byteLength(prefix), totalBytes: gzip ? null : contents.length
      })
      expect(updates.map((update) => update.inserted)).toEqual([0, 500])
      expect(searchCatalogPage(db, 'Fixture', 0).total).toBe(500)
      expect(searchCatalogPage(db, 'Résumé', 0).total).toBe(0)
      db.close()

      const reopened = openCatalog(databasePath)
      try {
        const phases: string[] = []
        const completion = await importCatalogResumable(reopened, path, { onProgress: (update) => phases.push(update.phase) })
        expect(completion).toEqual({ ...paused, status: 'complete', inserted: 501, committedBytes: contents.length })
        expect(phases).toEqual(['replaying', 'importing', 'importing'])
        expect(searchCatalogPage(reopened, 'Résumé 末尾', 0).books.map((book) => book.id)).toEqual(['last'])
        expect(await importCatalogResumable(reopened, path)).toEqual(completion)
      } finally { reopened.close() }
    })
  })

  it('refuses changed completed input unless restarted, and updates duplicate IDs and FTS in place', async () => {
    await withCatalog(async (db, dir) => {
      const path = join(dir, 'records.jsonl')
      writeFileSync(path, record('same', 'Old title'))
      expect(await importCatalogResumable(db, path)).toMatchObject({ status: 'complete', inserted: 1 })
      const row = db.prepare('SELECT rowid FROM books WHERE id = ?').get('same')

      writeFileSync(path, [record('same', 'New title'), record('same', 'New title'), record('other', 'Another new title')].join('\n'))
      await expect(importCatalogResumable(db, path)).rejects.toBeInstanceOf(MetadataImportChangedError)
      expect(searchCatalogPage(db, 'Old title', 0).total).toBe(1)
      expect(await importCatalogResumable(db, path, { restart: true })).toMatchObject({ status: 'complete', inserted: 1, updated: 1, unchanged: 1 })
      expect(searchCatalogPage(db, 'Old title', 0).total).toBe(0)
      expect(searchCatalogPage(db, 'New title', 0).total).toBe(2)
      expect(db.prepare('SELECT rowid FROM books WHERE id = ?').get('same')).toEqual(row)
    })
  })

  it('rejects a replaced file at the next commit, retaining the prior durable batch', async () => {
    await withCatalog(async (db, dir) => {
      const path = join(dir, 'records.jsonl')
      const contents = firstBatch + record('last', 'Next record')
      writeFileSync(path, contents)
      await expect(importCatalogResumable(db, path, {
        onProgress: ({ inserted }) => {
          if (inserted === 500) {
            renameSync(path, join(dir, 'original.jsonl'))
            writeFileSync(path, contents)
          }
        }
      })).rejects.toBeInstanceOf(MetadataImportChangedError)
      expect(searchCatalogPage(db, 'Fixture', 0).total).toBe(500)
      expect(searchCatalogPage(db, 'Next record', 0).total).toBe(0)
      await expect(importCatalogResumable(db, path)).rejects.toBeInstanceOf(MetadataImportChangedError)
    })
  })

  it('verifies the committed prefix before applying a resumed batch', async () => {
    await withCatalog(async (db, dir) => {
      const path = join(dir, 'records.jsonl')
      writeFileSync(path, firstBatch + record('last', 'Next record'))
      const controller = new AbortController()
      await importCatalogResumable(db, path, {
        signal: controller.signal,
        onProgress: ({ inserted }) => { if (inserted === 500) controller.abort() }
      })
      // Simulate a matching stat snapshot with a different stored prefix fingerprint.
      db.exec("UPDATE metadata_import_checkpoints SET digest = 'mismatch'")
      await expect(importCatalogResumable(db, path)).rejects.toBeInstanceOf(MetadataImportChangedError)
      expect(searchCatalogPage(db, 'Next record', 0).total).toBe(0)
    })
  })

  it('rejects malformed JSON, retains the earlier checkpoint, and never commits its partial batch', async () => {
    await withCatalog(async (db, dir, databasePath) => {
      const path = join(dir, 'records.jsonl')
      writeFileSync(path, firstBatch + record('pending', 'Pending record') + '\nnot json\n')
      await expect(importCatalogResumable(db, path)).rejects.toThrow('Invalid metadata JSON')
      expect(searchCatalogPage(db, 'Fixture', 0).total).toBe(500)
      expect(searchCatalogPage(db, 'Pending record', 0).total).toBe(0)
      db.close()
      const reopened = openCatalog(databasePath)
      try {
        const updates: MetadataImportUpdate[] = []
        await expect(importCatalogResumable(reopened, path, { onProgress: (update) => updates.push(update) })).rejects.toThrow('Invalid metadata JSON')
        expect(updates[0]).toMatchObject({ phase: 'replaying', inserted: 500, committedBytes: Buffer.byteLength(firstBatch) })
        expect(searchCatalogPage(reopened, 'Pending record', 0).total).toBe(0)
      } finally { reopened.close() }
    })
  })

  it('commits by decoded byte budget even with fewer than 500 records', async () => {
    await withCatalog(async (db, dir) => {
      const path = join(dir, 'large.jsonl')
      const large = (id: string): string => JSON.stringify({
        id, file_unified_data: { title_best: 'Large fixture', ignored: 'x'.repeat(5 * 1024 * 1024) }
      }) + '\n'
      const first = large('first')
      writeFileSync(path, first + large('second'))
      const controller = new AbortController()
      const paused = await importCatalogResumable(db, path, {
        signal: controller.signal,
        onProgress: ({ inserted }) => { if (inserted) controller.abort() }
      })
      expect(paused).toMatchObject({ status: 'paused', inserted: 1, committedBytes: Buffer.byteLength(first) })
      expect(await importCatalogResumable(db, path)).toMatchObject({ status: 'complete', inserted: 2 })
    })
  })

  it('rolls back books and FTS if the checkpoint write fails', async () => {
    await withCatalog(async (db, dir) => {
      const path = join(dir, 'records.jsonl')
      writeFileSync(path, firstBatch)
      db.exec(`CREATE TRIGGER fail_checkpoint BEFORE INSERT ON metadata_import_checkpoints
        BEGIN SELECT raise(ABORT, 'checkpoint write failed'); END`)
      await expect(importCatalogResumable(db, path)).rejects.toThrow('checkpoint write failed')
      expect(searchCatalogPage(db, 'Fixture', 0).total).toBe(0)
      expect(db.prepare('SELECT count(*) AS count FROM books').get()).toEqual({ count: 0 })
      db.exec('DROP TRIGGER fail_checkpoint')
      expect(await importCatalogResumable(db, path)).toMatchObject({ inserted: 500, unchanged: 0 })
    })
  })

  it.each([
    ['truncated gzip', 'invalid.gz', gzipSync(record('first', 'Test title')).subarray(0, -4), 'Invalid or truncated gzip'],
    ['oversized gzip line', 'invalid.gz', gzipSync(Buffer.alloc(8 * 1024 * 1024 + 3, 97)), 'Metadata record exceeds 8 MiB'],
    ['invalid UTF-8', 'invalid.jsonl', Buffer.from([0xff, 10]), 'Invalid metadata JSON or UTF-8'],
    ['unsupported row', 'invalid.jsonl', Buffer.from('{"id":"bad"}\n'), 'Unsupported metadata record'],
    ['blank export', 'invalid.jsonl', Buffer.from(' \r\n\n'), 'Metadata file contains no records']
  ] as const)('rejects %s without committing any records', async (_label, fileName, contents, message) => {
    await withCatalog(async (db, dir) => {
      const path = join(dir, fileName)
      writeFileSync(path, contents)
      await expect(importCatalogResumable(db, path)).rejects.toThrow(message)
      expect(db.prepare('SELECT count(*) AS count FROM books').get()).toEqual({ count: 0 })
      expect(db.prepare('SELECT count(*) AS count FROM metadata_import_checkpoints').get()).toEqual({ count: 0 })
    })
  })
})
