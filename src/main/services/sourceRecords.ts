import type Database from 'better-sqlite3'
import { decimalId, field, listField, md5Id, recordObject, type SourceBook, type SourceImportResult, writeSourceBooks } from './sourceCatalog'
import { type SourceInputFile, withSourceInput } from './sourceInputFile'
import { readSourceJsonl } from './sourceJsonl'
import { readSourceParquet } from './sourceParquet'

export type SourceRecordFormat = 'zlib3-records' | 'duxiu-unified' | 'ia-metadata' | 'hathifiles'
export type SourceFileFormat = SourceRecordFormat | 'zlib3-parquet'

const COLLECTIONS: Readonly<Record<SourceRecordFormat, string>> = {
  'zlib3-records': 'Z-Library 3', 'duxiu-unified': 'DuXiu',
  'ia-metadata': 'Internet Archive', hathifiles: 'HathiTrust'
}

const has = (value: object, key: string): boolean => Object.hasOwn(value, key)
const identifier = (value: unknown, pattern: RegExp): string | undefined => typeof value === 'string' && pattern.test(value) ? value : undefined
const aacid = (value: unknown): string | undefined => identifier(value, /^aacid__zlib3_records__[A-Za-z0-9_]{1,230}$/)

function zlib3Record(row: Record<string, unknown>): SourceBook | undefined {
  const meta = recordObject(row.metadata)
  if (!aacid(row.aacid) || !meta || !has(meta, 'title') || !has(meta, 'author')) return undefined
  const sourceId = decimalId(meta.zlibrary_id)
  if (!sourceId || sourceId === '0') return undefined
  // See zlib3.py: md5_reported is not a verified file identity, even if 32 hex digits.
  return { id: `zlib3:${sourceId}`, title: field(meta.title).trim(), author: field(meta.author).trim(), year: field(meta.year),
    language: field(meta.language), format: field(meta.extension).toLowerCase(), isbn: listField(meta.isbns),
    reportedMd5: md5Id(meta.md5_reported)?.slice(4) }
}

function duxiuUnified(row: Record<string, unknown>): SourceBook | null | undefined {
  // native_aa.py::source_links documents this already-unified source link, not a raw _records row.
  const source = recordObject(row._source ?? row)
  const merged = recordObject(source?.file_unified_data)
  if (!source || !merged || typeof (source.id ?? row._id) !== 'string') return undefined
  const rawId = (source.id ?? row._id) as string
  const id = md5Id(rawId.replace(/^md5:/i, ''))
  if (!id || !Array.isArray(source.source_records)) return null
  const digest = id.slice(4)
  const matched = source.source_records.some((item: unknown) => {
    const parent = recordObject(recordObject(item)?.source_record)
    const child = recordObject(parent?.duxiu_file)
    if (!parent || !child || typeof child.data_folder !== 'string' || !child.data_folder
      || typeof child.aacid !== 'string' || !child.aacid) return false
    const parentHash = parent.md5 || (parent.requested_key === 'md5' ? parent.requested_value : undefined)
    const childHash = child.md5 || recordObject(child.metadata)?.md5
    return md5Id(parentHash) === id && (!childHash || (typeof childHash === 'string' && childHash.toLowerCase() === digest))
  })
  if (!matched) return null
  return { id, title: field(merged.title_best), author: field(merged.author_best), year: field(merged.year_best),
    language: listField(merged.most_likely_language_codes || merged.language_codes), format: field(merged.extension_best).toLowerCase(),
    isbn: listField(recordObject(merged.identifiers_unified)?.isbn) }
}

function iaMetadata(row: Record<string, unknown>): SourceBook | null | undefined {
  // Internet Archive Metadata API (/metadata/{identifier}); do not read the separate files[] array.
  const meta = recordObject(row.metadata)
  const id = identifier(meta?.identifier, /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/)
  if (!meta || !id || typeof meta.mediatype !== 'string') return undefined
  if (meta.mediatype !== 'texts') return null
  return { id: `ia:${id}`, title: field(meta.title), author: listField(meta.creator), year: field(meta.date),
    language: listField(meta.language), format: '', isbn: listField(meta.isbn) }
}

function hathifiles(row: Record<string, unknown>): SourceBook | null | undefined {
  // Named columns from the public HathiFiles bibliographic TSV, not the AAC file-map payload.
  // HathiFiles doesn't have an author or publication-year field; rights_date_used isn't a year.
  const id = identifier(row.htid, /^[A-Za-z0-9][A-Za-z0-9._:$,+-]{0,255}$/)
  if (!id || typeof row.title !== 'string' || !has(row, 'ht_bib_key') || typeof row.bib_fmt !== 'string') return undefined
  if (row.bib_fmt !== 'BK') return null
  return { id: `hathitrust:${id}`, title: field(row.title), author: '', year: '', language: field(row.lang),
    format: '', isbn: listField(row.isbn) }
}

const NORMALIZERS = {
  'zlib3-records': zlib3Record, 'duxiu-unified': duxiuUnified, 'ia-metadata': iaMetadata, hathifiles
} as const

/** Null means a recognized non-book/non-member, while a schema mismatch is an error. */
export function normalizeSourceRecord(format: SourceRecordFormat, row: unknown): SourceBook | null {
  if (!Object.hasOwn(NORMALIZERS, format)) throw new Error('Unsupported source record format.')
  const object = recordObject(row)
  const book = object && NORMALIZERS[format](object)
  if (book === undefined) throw new Error(`Unsupported ${format} record layout; file maps are not catalog records.`)
  return book
}

async function* normalizeRows(format: SourceRecordFormat, rows: AsyncIterable<unknown>, signal: AbortSignal): AsyncGenerator<SourceBook> {
  let position = 0
  for await (const row of rows) {
    signal.throwIfAborted()
    position++
    let book: SourceBook | null
    try { book = normalizeSourceRecord(format, row) }
    catch (error) { throw new Error(`Unsupported ${format} input at record ${position}; select the documented bibliographic format, not a file map.`, { cause: error }) }
    if (book) yield book
  }
}

export function importSourceRecords(db: Database.Database, format: SourceRecordFormat, rows: AsyncIterable<unknown>,
  signal: AbortSignal, onProgress?: (records: number) => void): Promise<SourceImportResult> {
  if (!Object.hasOwn(COLLECTIONS, format)) return Promise.reject(new Error('Unsupported source record format.'))
  return writeSourceBooks(db, COLLECTIONS[format], normalizeRows(format, rows, signal), signal, onProgress)
}

async function* zlib3ParquetRows(source: SourceInputFile, signal: AbortSignal): AsyncGenerator<SourceBook> {
  for await (const [aacid, zlibrary_id, title, author, year, language, extension, md5_reported, isbnJson] of readSourceParquet(source, 'zlib3', signal)) {
    let isbns: unknown = null
    if (typeof isbnJson === 'string' && isbnJson.length < 10_000) isbns = JSON.parse(isbnJson)
    const book = normalizeSourceRecord('zlib3-records', { aacid, metadata: { zlibrary_id, title, author, year, language, extension, md5_reported, isbns } })
    if (book) yield book
  }
}

export function importZlib3Parquet(db: Database.Database, file: SourceInputFile, signal: AbortSignal, onProgress?: (records: number) => void): Promise<SourceImportResult> {
  return writeSourceBooks(db, COLLECTIONS['zlib3-records'], zlib3ParquetRows(file, signal), signal, onProgress, file.check)
}

/** Import a local documented projection. Never fetch a source or infer a format from a torrent. */
export async function importSourceFile(db: Database.Database, format: SourceFileFormat, path: string,
  signal: AbortSignal, onProgress?: (records: number) => void): Promise<SourceImportResult> {
  if (format !== 'zlib3-parquet' && !Object.hasOwn(COLLECTIONS, format)) throw new Error('Unsupported source record format.')
  return withSourceInput(path, Number.MAX_SAFE_INTEGER, signal, (file) => format === 'zlib3-parquet'
    ? importZlib3Parquet(db, file, signal, onProgress)
    : writeSourceBooks(db, COLLECTIONS[format], normalizeRows(format, readSourceJsonl(file, signal), signal), signal, onProgress, file.check))
}
