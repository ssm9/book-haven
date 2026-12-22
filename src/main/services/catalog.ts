import Database from 'better-sqlite3'
import { createHash, type Hash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, type FileHandle } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { addAbortSignal, Readable } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { createGunzip } from 'node:zlib'
import { BOOK_SELECTION_LIMIT, type BookPage } from '../../shared/inventory'
import type { MetadataImportCounts, MetadataImportProgress, MetadataImportResult, MetadataImportUpdate } from '../../shared/metadataImport'
import { collectionFilter, isbnFilter, languageFilter, normalizeIsbnQuery, parseBookQuery, readBookPage } from './bookPage'
import { bookMd5 } from './bookResolver'
import { createBookManifestHintRecorder } from './bookManifestPlan'
import { mergeCatalogPaths, nativeCatalogSources, normalizePaths } from './catalogSources'
import type { BindRelease } from './releaseLookup'

const CHUNK_BYTES = 64 * 1024
const MAX_RECORD_BYTES = 8 * 1024 * 1024
const BATCH_BYTES = MAX_RECORD_BYTES + 2 // Allow one maximum-size record with CRLF.
const BATCH_RECORDS = 500
const activeImports = new WeakSet<Database.Database>()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export function openCatalog(path: string): Database.Database {
  const db = new Database(path)
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = FULL')
  db.exec(`CREATE TABLE IF NOT EXISTS books (id TEXT PRIMARY KEY, title TEXT NOT NULL, author TEXT NOT NULL, year TEXT NOT NULL, language TEXT NOT NULL, format TEXT NOT NULL, isbn TEXT NOT NULL, paths TEXT NOT NULL);
    CREATE VIRTUAL TABLE IF NOT EXISTS book_terms USING fts5(title, author, content='books', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2');
    CREATE INDEX IF NOT EXISTS books_id_nocase ON books(id COLLATE NOCASE);
    CREATE TABLE IF NOT EXISTS book_collections (
      book_id TEXT NOT NULL REFERENCES books(id), collection TEXT NOT NULL, PRIMARY KEY (collection, book_id)
    );
    CREATE INDEX IF NOT EXISTS book_collections_by_book ON book_collections(book_id, collection);
    CREATE INDEX IF NOT EXISTS books_with_isbn ON books(isbn) WHERE isbn <> '';
    CREATE TABLE IF NOT EXISTS metadata_import_checkpoints (
      path TEXT PRIMARY KEY, snapshot TEXT NOT NULL, digest TEXT NOT NULL, committedBytes INTEGER NOT NULL,
      inserted INTEGER NOT NULL, updated INTEGER NOT NULL, unchanged INTEGER NOT NULL,
      complete INTEGER NOT NULL, revision INTEGER NOT NULL
    );`)
  return db
}

export class MetadataImportChangedError extends Error {
  constructor() { super('The metadata file changed. Reselect the original file or explicitly restart with the changed file.') }
}

interface SelectedMetadata {
  path: string
  handle: FileHandle
  size: number
  snapshot: string
  gzip: boolean
}

function snapshot(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs].join(':')
}

async function checkSnapshot(file: SelectedMetadata): Promise<void> {
  const [opened, selected] = await Promise.all([
    file.handle.stat({ bigint: true }),
    lstat(file.path, { bigint: true }).catch(() => null)
  ])
  if (!opened.isFile() || !selected?.isFile() || snapshot(opened) !== file.snapshot || snapshot(selected) !== file.snapshot) {
    throw new MetadataImportChangedError()
  }
}

async function withSelectedMetadata<T>(db: Database.Database, path: string, run: (file: SelectedMetadata) => Promise<T>): Promise<T> {
  if (activeImports.has(db) || db.inTransaction) throw new Error('A catalog operation is already in progress.')
  activeImports.add(db)
  try {
    const selectedPath = resolve(path)
    const stat = await lstat(selectedPath, { bigint: true }).catch(() => { throw new Error('Could not open the selected metadata file.') })
    if (!stat.isFile() || stat.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Select a regular metadata file of supported size.')
    // Open once so replacements of the selected path cannot redirect the read stream.
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
    const handle = await open(selectedPath, flags).catch(() => { throw new Error('Could not open the selected metadata file.') })
    try {
      const file = { path: selectedPath, handle, size: Number(stat.size), snapshot: snapshot(stat), gzip: selectedPath.toLowerCase().endsWith('.gz') }
      await checkSnapshot(file)
      return await run(file)
    } finally { await handle.close() }
  } finally { activeImports.delete(db) }
}

async function* readFileChunks(file: SelectedMetadata, signal?: AbortSignal): AsyncGenerator<Buffer> {
  for (let offset = 0; offset < file.size && !signal?.aborted;) {
    const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, file.size - offset))
    const { bytesRead } = await file.handle.read(chunk, 0, chunk.length, offset)
    if (!bytesRead) throw new MetadataImportChangedError()
    offset += bytesRead
    yield chunk.subarray(0, bytesRead)
  }
}

async function* metadataChunks(file: SelectedMetadata, signal?: AbortSignal): AsyncGenerator<Buffer> {
  const chunks = readFileChunks(file, signal)
  if (!file.gzip) { yield* chunks; return }
  if (signal?.aborted) return
  const source = Readable.from(chunks, { objectMode: false, highWaterMark: CHUNK_BYTES })
  const input = createGunzip({ chunkSize: CHUNK_BYTES })
  source.on('error', (error) => input.destroy(error))
  if (signal) addAbortSignal(signal, input)
  try {
    yield* source.pipe(input) as AsyncIterable<Buffer>
  } catch (error) {
    if (signal?.aborted && error instanceof Error && error.name === 'AbortError') return
    if (error instanceof Error && 'code' in error && typeof error.code === 'string' && error.code.startsWith('Z_')) {
      throw new Error('Invalid or truncated gzip metadata file.', { cause: error })
    }
    throw error
  } finally { source.destroy(); input.destroy() }
}

/** Split before decoding so an unterminated or compressed-overlong line cannot grow unbounded. */
async function* metadataLines(chunks: AsyncIterable<Buffer>, signal?: AbortSignal): AsyncGenerator<Buffer> {
  let carry = Buffer.alloc(0)
  let size = 0
  for await (const chunk of chunks) {
    for (let start = 0; start < chunk.length;) {
      if (signal?.aborted) return
      const newline = chunk.indexOf(10, start)
      const end = newline < 0 ? chunk.length : newline + 1
      const part = chunk.subarray(start, end)
      const length = size + part.length
      if (length > MAX_RECORD_BYTES + 2) throw new Error('Metadata record exceeds 8 MiB.')
      if (!size && newline >= 0) yield part
      else {
        if (length > carry.length) {
          const next = Buffer.allocUnsafe(Math.min(MAX_RECORD_BYTES + 2, Math.max(length, carry.length * 2)))
          carry.copy(next, 0, 0, size)
          carry = next
        }
        part.copy(carry, size)
        size = length
        if (newline >= 0) { yield carry.subarray(0, size); size = 0 }
      }
      start = end
    }
  }
  if (size && !signal?.aborted) yield carry.subarray(0, size)
}

interface CatalogRecord { id: string; title: string; author: string; year: string; language: string; format: string; isbn: string; paths: string; collections: string[] }

function text(value: unknown): string { return typeof value === 'string' ? value.slice(0, 10000) : typeof value === 'number' ? String(value) : '' }
function object(value: unknown): Record<string, unknown> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {} }

function textList(value: unknown): string {
  if (!Array.isArray(value)) return text(value)
  let result = ''
  for (const item of value) {
    const entry = text(item)
    if (entry) result += (result ? ', ' : '') + entry
    if (result.length >= 10000) break
  }
  return result.slice(0, 10000)
}

function parseRecord(bytes: Buffer, offset: number): CatalogRecord | null {
  let length = bytes.length
  if (bytes[length - 1] === 10) length--
  if (bytes[length - 1] === 13) length--
  if (length > MAX_RECORD_BYTES) throw new Error('Metadata record exceeds 8 MiB.')
  let value: unknown
  try {
    let line = decoder.decode(bytes.subarray(0, length))
    if (offset === 0 && line.startsWith('\uFEFF')) line = line.slice(1)
    if (!line.trim()) return null
    value = JSON.parse(line)
  } catch { throw new Error(`Invalid metadata JSON or UTF-8 at uncompressed byte ${offset}.`) }
  const raw = object(value)
  const src = object(raw._source ?? raw)
  const data = object(src.file_unified_data)
  const id = text(src.id || raw._id)
  if (!id || !Object.keys(data).length) throw new Error(`Unsupported metadata record at uncompressed byte ${offset}: missing ID or file_unified_data.`)
  const provenance = nativeCatalogSources(src, data, bookMd5(id))
  return {
    id, title: text(data.title_best), author: text(data.author_best), year: text(data.year_best),
    language: textList(data.most_likely_language_codes || data.language_codes), format: text(data.extension_best),
    isbn: textList(object(data.identifiers_unified).isbn), ...provenance
  }
}

function catalogInserts(db: Database.Database) {
  const source = db.prepare('INSERT OR IGNORE INTO book_collections (book_id,collection) VALUES (?,?)')
  const existing = db.prepare('SELECT id FROM books WHERE id = ? COLLATE NOCASE')
  const recordHints = createBookManifestHintRecorder(db)
  return {
    identity(record: CatalogRecord): CatalogRecord {
      const md5 = bookMd5(record.id)
      if (!md5) return record
      const preferred = `md5:${md5}`
      const prior = (existing.get(preferred) ?? existing.get(md5)) as { id: string } | undefined
      return { ...record, id: prior?.id ?? preferred }
    },
    provenance(record: CatalogRecord): void {
      for (const collection of record.collections) source.run(record.id, collection)
      if (record.paths !== '[]') recordHints(record.paths)
    },
    insert: db.prepare('INSERT INTO books VALUES (@id, @title, @author, @year, @language, @format, @isbn, @paths) ON CONFLICT(id) DO NOTHING'),
    index: db.prepare('INSERT INTO book_terms(rowid, title, author) VALUES (?, ?, ?)')
  }
}

/** Legacy all-or-nothing import. Existing IDs are retained. */
export function importCatalog(db: Database.Database, path: string): Promise<number> {
  return withSelectedMetadata(db, path, async (file) => {
    const { insert, index, identity, provenance } = catalogInserts(db)
    let count = 0, processed = 0, offset = 0
    db.exec('BEGIN IMMEDIATE')
    try {
      for await (const bytes of metadataLines(metadataChunks(file))) {
        const parsed = parseRecord(bytes, offset)
        offset += bytes.length
        if (!parsed) continue
        const record = identity(parsed)
        const result = insert.run(record)
        provenance(record)
        if (result.changes) { index.run(result.lastInsertRowid, record.title, record.author); count++ }
        processed++
      }
      if (!processed) throw new Error('Metadata file contains no records.')
      await checkSnapshot(file)
      db.exec('COMMIT')
      return count
    } catch (error) {
      if (db.inTransaction) db.exec('ROLLBACK')
      throw error
    }
  })
}

interface MetadataCheckpoint extends MetadataImportCounts {
  snapshot: string
  digest: string
  committedBytes: number
  complete: 0 | 1
  revision: number
}

export interface MetadataImportOptions {
  bindRelease?: BindRelease
  signal?: AbortSignal
  onProgress?: (progress: MetadataImportUpdate) => void
  /** Start the selected file from byte zero. Does not remove any catalog books. */
  restart?: boolean
}

/** Replay and verify only the committed decoded prefix, without parsing or rewriting its records. */
async function* resumeChunks(file: SelectedMetadata, checkpoint: MetadataCheckpoint, hash: Hash, options: MetadataImportOptions, onVerified: () => void): AsyncGenerator<Buffer> {
  let remaining = checkpoint.committedBytes
  for await (const chunk of metadataChunks(file, options.signal)) {
    if (options.signal?.aborted) return
    const replayed = Math.min(remaining, chunk.length)
    if (replayed) {
      hash.update(chunk.subarray(0, replayed))
      remaining -= replayed
      if (!remaining) {
        if (hash.copy().digest('hex') !== checkpoint.digest) throw new MetadataImportChangedError()
        if (!checkpoint.complete) onVerified()
      }
    }
    if (replayed < chunk.length) {
      if (checkpoint.complete) throw new MetadataImportChangedError()
      yield chunk.subarray(replayed)
    }
  }
  if (remaining && !options.signal?.aborted) throw new MetadataImportChangedError()
}

/** Import one selected AA JSONL or .gz file; each committed batch includes its FTS and checkpoint changes. */
export function importCatalogResumable(db: Database.Database, path: string, options: MetadataImportOptions = {}): Promise<MetadataImportResult> {
  return withSelectedMetadata(db, path, async (file) => {
    const load = db.prepare<[string], MetadataCheckpoint>('SELECT * FROM metadata_import_checkpoints WHERE path = ?')
    const prior = load.get(file.path)
    if (prior && !options.restart && prior.snapshot !== file.snapshot) throw new MetadataImportChangedError()
    let checkpoint: MetadataCheckpoint = prior && !options.restart ? prior : {
      snapshot: file.snapshot, digest: '', committedBytes: 0, inserted: 0, updated: 0, unchanged: 0, complete: 0, revision: prior?.revision ?? 0
    }
    const save = db.prepare(`INSERT INTO metadata_import_checkpoints VALUES (@path, @snapshot, @digest, @committedBytes, @inserted, @updated, @unchanged, @complete, @revision)
      ON CONFLICT(path) DO UPDATE SET snapshot=excluded.snapshot, digest=excluded.digest, committedBytes=excluded.committedBytes,
      inserted=excluded.inserted, updated=excluded.updated, unchanged=excluded.unchanged, complete=excluded.complete, revision=excluded.revision`)
    const { insert, index, identity, provenance } = catalogInserts(db)
    const oldTerms = db.prepare<[string], { rowid: bigint; title: string; author: string; paths: string }>('SELECT rowid, title, author, paths FROM books WHERE id = ?').safeIntegers()
    const update = db.prepare(`UPDATE books SET title=@title, author=@author, year=@year, language=@language, format=@format, isbn=@isbn, paths=@paths
      WHERE id=@id AND (title!=@title OR author!=@author OR year!=@year OR language!=@language OR format!=@format OR isbn!=@isbn OR paths!=@paths)`)
    const unindex = db.prepare("INSERT INTO book_terms(book_terms, rowid, title, author) VALUES ('delete', ?, ?, ?)")
    const hash = createHash('sha256')
    let offset = checkpoint.committedBytes
    let batch: CatalogRecord[] = []
    const commit = db.transaction((complete: 0 | 1): MetadataCheckpoint => {
      // Prevent two connections from overwriting the same file's checkpoint with stale offsets/counters.
      if ((load.get(file.path)?.revision ?? 0) !== checkpoint.revision) throw new Error('This metadata import checkpoint was changed by another import.')
      const next = { ...checkpoint, digest: hash.copy().digest('hex'), committedBytes: offset, complete, revision: checkpoint.revision + 1 }
      for (const raw of batch) {
        const record = identity(raw)
        if (options.bindRelease && record.paths !== '[]') {
          const bind = options.bindRelease
          record.paths = JSON.stringify(normalizePaths(JSON.parse(record.paths)).map((path) => ({ ...path, ...bind(path) })))
        }
        const result = insert.run(record)
        provenance(record)
        if (result.changes) {
          index.run(result.lastInsertRowid, record.title, record.author)
          next.inserted++
        } else {
          const previous = oldTerms.get(record.id)
          if (!previous) throw new Error('Catalog book disappeared during import.')
          if (!update.run({ ...record, paths: mergeCatalogPaths(previous.paths, record.paths) }).changes) { next.unchanged++; continue }
          if (previous.title !== record.title || previous.author !== record.author) {
            unindex.run(previous.rowid, previous.title, previous.author)
            index.run(previous.rowid, record.title, record.author)
          }
          next.updated++
        }
      }
      save.run({ path: file.path, ...next })
      return next
    })
    const progress = (): MetadataImportProgress => {
      const { committedBytes, inserted, updated, unchanged } = checkpoint
      return { fileName: basename(file.path), totalBytes: file.gzip ? null : file.size, committedBytes, inserted, updated, unchanged }
    }
    const report = (phase: MetadataImportUpdate['phase']): void => options.onProgress?.({ ...progress(), phase })
    const flush = async (complete: 0 | 1): Promise<void> => {
      await checkSnapshot(file)
      checkpoint = commit.immediate(complete)
      batch = []
      report('importing')
      if (!complete) await setImmediate()
    }

    report(offset ? 'replaying' : 'importing')
    for await (const bytes of metadataLines(resumeChunks(file, checkpoint, hash, options, () => report('importing')), options.signal)) {
      if (offset - checkpoint.committedBytes + bytes.length > BATCH_BYTES) await flush(0)
      if (options.signal?.aborted) break
      if (!Number.isSafeInteger(offset + bytes.length)) throw new Error('Metadata input exceeds the supported size.')
      const record = parseRecord(bytes, offset)
      if (record) batch.push(record)
      hash.update(bytes)
      offset += bytes.length
      if (batch.length >= BATCH_RECORDS || offset - checkpoint.committedBytes >= BATCH_BYTES) await flush(0)
    }
    if (options.signal?.aborted) {
      if (offset > checkpoint.committedBytes) await flush(0)
      else await checkSnapshot(file)
      return { ...progress(), status: 'paused' }
    }
    if (checkpoint.complete) {
      await checkSnapshot(file)
    } else {
      if (!batch.length && !(checkpoint.inserted + checkpoint.updated + checkpoint.unchanged)) throw new Error('Metadata file contains no records.')
      await flush(1)
    }
    return { ...progress(), status: 'complete' }
  })
}

const catalogMatches = (isbn: string): string => `FROM books b WHERE b.rowid IN (
  SELECT rowid FROM book_terms WHERE book_terms MATCH @expression
  ${isbn ? `UNION SELECT b.rowid FROM books b WHERE b.isbn <> '' AND ${isbnFilter}` : ''}
) AND ${languageFilter} AND ${collectionFilter}`
const catalogOrder = 'b.title COLLATE NOCASE ASC, b.id'

function catalogExpression(query: string): string {
  return (query.match(/[\p{L}\p{N}]+/gu)?.slice(0, 20) ?? []).map((token) => `"${token}"`).join(' AND ')
}

export function catalogCollections(db: Database.Database): string[] {
  return (db.prepare(`WITH RECURSIVE names(collection) AS (
    SELECT min(collection) FROM book_collections
    UNION ALL SELECT (SELECT min(c.collection) FROM book_collections c WHERE c.collection > names.collection)
    FROM names WHERE collection IS NOT NULL
  ) SELECT collection FROM names WHERE collection IS NOT NULL LIMIT 100`).all() as { collection: string }[]).map(({ collection }) => collection)
}

function catalogSearchParams(query: string, lang: string, collection: string): Record<string, string> {
  const isbn = normalizeIsbnQuery(query)
  return { expression: catalogExpression(query), lang, collection, ...(isbn ? { isbn } : {}) }
}

export function searchCatalogPage(db: Database.Database, input: unknown, requestedPage: unknown, options?: unknown): BookPage {
  const { query, page, lang, collection, order } = parseBookQuery(input, requestedPage, options)
  const params = catalogSearchParams(query, lang, collection)
  if (!params.expression) return { books: [], total: 0, page: 0 }
  return readBookPage(db, catalogMatches(params.isbn ?? ''), order ?? catalogOrder, page, params)
}

export function catalogDownloadIds(db: Database.Database, input: unknown, options?: unknown): string[] {
  const { query, lang, collection, order } = parseBookQuery(input, 0, options)
  const params = catalogSearchParams(query, lang, collection)
  if (!params.expression) return []
  const rows = db.prepare(`SELECT b.id ${catalogMatches(params.isbn ?? '')} ORDER BY ${order ?? catalogOrder} LIMIT @limit`)
    .all({ ...params, limit: BOOK_SELECTION_LIMIT + 1 }) as { id: string }[]
  if (rows.length > BOOK_SELECTION_LIMIT) throw new Error('Too many matching books. Refine the search or select a smaller batch.')
  return rows.map(({ id }) => id)
}
