// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync, zstdCompressSync } from 'node:zlib'
import { DuckDBInstance } from '@duckdb/node-api'
import { afterEach, describe, expect, it } from 'vitest'
import { openCatalog, searchCatalogPage } from '../../src/main/services/catalog'
import { importSourceFile, importSourceRecords, normalizeSourceRecord } from '../../src/main/services/sourceRecords'

const folders: string[] = []
const fixture = (name: string): string => {
  const folder = mkdtempSync(join(tmpdir(), 'book-haven-source-'))
  folders.push(folder)
  return join(folder, name)
}
const signal = (): AbortSignal => new AbortController().signal
const reported = 'c'.repeat(32)
const zlib3 = { aacid: 'aacid__zlib3_records__20230808T014342Z__42__test', metadata: {
  zlibrary_id: 42, title: ' A Fixture ', author: 'Ada', year: '1999', language: 'en', extension: 'PDF', md5_reported: reported, isbns: ['123', '456']
} }
const zlib3Map = { aacid: 'aacid__zlib3_files__20230808T051503Z__42__test', primary_id: '42', md5: reported, byte_offset: 0, byte_length: 100 }

afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }) })

describe('source-specific metadata', () => {
  it('normalizes Z-Library 3 only from its documented nested projection without trusting the reported MD5', async () => {
    expect(normalizeSourceRecord('zlib3-records', zlib3)).toEqual({ id: 'zlib3:42', title: 'A Fixture', author: 'Ada', year: '1999', language: 'en', format: 'pdf', isbn: '123, 456', reportedMd5: reported })
    expect(() => normalizeSourceRecord('zlib3-records', zlib3Map)).toThrow('file maps')
    expect(() => normalizeSourceRecord('zlib3-records', zlib3.metadata)).toThrow('file maps')
    const db = openCatalog(':memory:')
    try {
      const rows = async function* () { yield zlib3 }
      await expect(importSourceRecords(db, 'zlib3-records', rows(), signal())).resolves.toEqual({ records: 1, inserted: 1 })
      expect(db.prepare('SELECT id,paths FROM books').all()).toEqual([{ id: 'zlib3:42', paths: '[]' }])
      expect(db.prepare('SELECT collection FROM book_collections').pluck().all()).toEqual(['Z-Library 3'])
      expect(db.prepare('SELECT * FROM zlib3_reported_hashes').all()).toEqual([{ book_id: 'zlib3:42', md5: reported }])
    } finally { db.close() }
  })

  it('adapts only hash-bound DuXiu membership of a documented unified record', () => {
    const row = { _id: `md5:${reported}`, _source: {
      file_unified_data: { title_best: 'DuXiu title', author_best: 'Name', language_codes: ['zh'], identifiers_unified: { isbn: ['123'] } },
      source_records: [{ source_type: 'fixture', source_record: { requested_key: 'md5', requested_value: reported.toUpperCase(),
        duxiu_file: { data_folder: 'fixture/path', aacid: 'fixture', metadata: { md5: reported } } } }]
    } }
    expect(normalizeSourceRecord('duxiu-unified', row)).toMatchObject({ id: `md5:${reported}`, title: 'DuXiu title', language: 'zh', isbn: '123' })
    row._source.source_records[0].source_record.duxiu_file.metadata.md5 = 'd'.repeat(32)
    expect(normalizeSourceRecord('duxiu-unified', row)).toBeNull()
    expect(() => normalizeSourceRecord('duxiu-unified', zlib3Map)).toThrow('file maps')
  })

  it('adapts Internet Archive Metadata API texts but not their file digests or AA file maps', () => {
    const row = { metadata: { identifier: 'sample.A', mediatype: 'texts', title: 'Sample', creator: ['Ada', 'Grace'], date: '1985', language: ['eng'], isbn: '123' },
      files: [{ name: 'sample.pdf', md5: reported }] }
    expect(normalizeSourceRecord('ia-metadata', row)).toEqual({ id: 'ia:sample.A', title: 'Sample', author: 'Ada, Grace', year: '1985', language: 'eng', format: '', isbn: '123' })
    row.metadata.mediatype = 'audio'
    expect(normalizeSourceRecord('ia-metadata', row)).toBeNull()
    expect(() => normalizeSourceRecord('ia-metadata', zlib3Map)).toThrow('file maps')
  })

  it('adapts named HathiFiles bibliographic columns without inventing author, year or file identity', () => {
    const row = { htid: 'mdp.390150001', title: 'Sample', ht_bib_key: '1234', bib_fmt: 'BK', rights_date_used: '2000', lang: 'eng', isbn: '123' }
    expect(normalizeSourceRecord('hathifiles', row)).toEqual({ id: 'hathitrust:mdp.390150001', title: 'Sample', author: '', year: '', language: 'eng', format: '', isbn: '123' })
    row.bib_fmt = 'SE'
    expect(normalizeSourceRecord('hathifiles', row)).toBeNull()
    expect(() => normalizeSourceRecord('hathifiles', zlib3Map)).toThrow('file maps')
  })

  it.each(['jsonl', 'jsonl.gz', 'jsonl.seekable.zst'])('streams the documented Z-Library 3 projection from %s', async (extension) => {
    const path = fixture(`records.${extension}`)
    const first = '\uFEFF\n' + JSON.stringify(zlib3) + '\r\n'
    const second = JSON.stringify({ ...zlib3, metadata: { ...zlib3.metadata, zlibrary_id: 43, title: 'Last fixture' } })
    // A skippable frame after concatenated data frames represents the seek table at stream level.
    const frame = Buffer.from('5e2a4d1800000000', 'hex')
    writeFileSync(path, extension.endsWith('zst') ? Buffer.concat([zstdCompressSync(first), zstdCompressSync(second), frame])
      : extension.endsWith('gz') ? gzipSync(first + second) : first + second)
    const db = openCatalog(':memory:')
    try {
      await expect(importSourceFile(db, 'zlib3-records', path, signal())).resolves.toEqual({ records: 2, inserted: 2 })
      expect(searchCatalogPage(db, 'Last fixture', 0).books[0]?.id).toBe('zlib3:43')
    } finally { db.close() }
  })

  it('rejects a truncated Zstandard final frame, a file-map row and oversized JSONL', async () => {
    const db = openCatalog(':memory:')
    const path = fixture('records.jsonl.zst')
    const plain = fixture('records.jsonl')
    try {
      writeFileSync(path, zstdCompressSync(JSON.stringify(zlib3) + '\n').subarray(0, -1))
      await expect(importSourceFile(db, 'zlib3-records', path, signal())).rejects.toThrow('Invalid or truncated Zstandard')
      writeFileSync(plain, JSON.stringify(zlib3Map) + '\n')
      await expect(importSourceFile(db, 'zlib3-records', plain, signal())).rejects.toThrow('record 1')
      writeFileSync(plain, ' '.repeat(8 * 1024 ** 2 + 1))
      await expect(importSourceFile(db, 'zlib3-records', plain, signal())).rejects.toThrow('8 MiB')
      expect(db.prepare('SELECT count(*) FROM books').pluck().get()).toBe(0)
    } finally { db.close() }
  })

  it('streams a nested Z-Library 3 Parquet fixture with numeric IDs and a list of ISBNs', async () => {
    const path = fixture('records.parquet')
    const instance = await DuckDBInstance.create(':memory:')
    const conn = await instance.connect()
    try {
      await conn.run(`COPY (SELECT '${zlib3.aacid}' AS aacid, {'zlibrary_id': 42, 'title': 'Nested fixture', 'author': 'Ada', 'year': 2002,
        'language': 'en', 'extension': 'PDF', 'md5_reported': '${reported}', 'isbns': ['123','456']} AS metadata)
        TO '${path.replaceAll("'", "''")}' (FORMAT PARQUET, COMPRESSION ZSTD)`)
    } finally { conn.closeSync(); instance.closeSync() }
    const db = openCatalog(':memory:')
    try {
      await expect(importSourceFile(db, 'zlib3-parquet', path, signal())).resolves.toEqual({ records: 1, inserted: 1 })
      expect(searchCatalogPage(db, 'Nested fixture', 0).books[0]).toMatchObject({ id: 'zlib3:42', isbn: '123, 456', year: '2002' })
      expect(db.prepare('SELECT * FROM zlib3_reported_hashes').all()).toEqual([{ book_id: 'zlib3:42', md5: reported }])
    } finally { db.close() }
  })
})
