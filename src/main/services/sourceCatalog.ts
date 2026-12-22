import type Database from 'better-sqlite3'
import { setImmediate } from 'node:timers/promises'
import { createBookManifestHintRecorder } from './bookManifestPlan'
import { mergeCatalogPaths } from './catalogSources'

export interface SourceBook {
  id: string
  title: string
  author: string
  year: string
  language: string
  format: string
  isbn: string
  paths?: string
  reportedMd5?: string
}

export interface SourceImportResult { records: number; inserted: number }
const MAX_FIELD = 10_000
const BATCH_ROWS = 500
const BATCH_CHARS = 1024 * 1024
const active = new WeakSet<Database.Database>()

export function recordObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export function field(value: unknown): string {
  if (typeof value === 'string') return value.slice(0, MAX_FIELD)
  if (typeof value === 'bigint' || (typeof value === 'number' && Number.isFinite(value))) return String(value)
  return ''
}

export function listField(value: unknown): string {
  if (!Array.isArray(value)) return field(value)
  let joined = ''
  for (const item of value) {
    const part = field(item)
    if (part) joined += (joined ? ', ' : '') + part
    if (joined.length >= MAX_FIELD) break
  }
  return joined.slice(0, MAX_FIELD)
}

export function decimalId(value: unknown): string | undefined {
  const text = typeof value === 'bigint' || (typeof value === 'number' && Number.isSafeInteger(value)) ? String(value) : value
  if (typeof text !== 'string' || !/^\d{1,18}$/.test(text)) return undefined
  return text.replace(/^0+(?=\d)/, '')
}

export function md5Id(value: unknown): string | undefined {
  return typeof value === 'string' && /^[0-9a-f]{32}$/i.test(value) ? `md5:${value.toLowerCase()}` : undefined
}

// Bound transactions and maintain the existing FTS index. Never update an existing book or
// its metadata: source ingestion adds provenance and supplements, but never replaces, mapped paths.
export async function writeSourceBooks(
  db: Database.Database, collection: string, books: AsyncIterable<SourceBook>, signal: AbortSignal,
  onProgress?: (records: number) => void, beforeCommit?: () => Promise<void>
): Promise<SourceImportResult> {
  signal.throwIfAborted()
  if (active.has(db) || db.inTransaction) throw new Error('A catalog operation is already in progress.')
  active.add(db)
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS book_collections (
      book_id TEXT NOT NULL REFERENCES books(id), collection TEXT NOT NULL, PRIMARY KEY (collection, book_id)
    );
    CREATE INDEX IF NOT EXISTS book_legacy_digest ON books(id COLLATE NOCASE)
      WHERE length(id) = 32 OR (length(id) = 36 AND id != lower(id));`)
    if (collection === 'Z-Library 3') db.exec(`CREATE TABLE IF NOT EXISTS zlib3_reported_hashes (
      book_id TEXT NOT NULL REFERENCES books(id), md5 TEXT NOT NULL, PRIMARY KEY (book_id, md5)
    )`)
    const reported = collection === 'Z-Library 3' ? db.prepare('INSERT OR IGNORE INTO zlib3_reported_hashes (book_id, md5) VALUES (?, ?)') : undefined
    const recordHints = createBookManifestHintRecorder(db)
    const exact = db.prepare('SELECT id FROM books WHERE id = ?')
    const legacy = db.prepare(`SELECT id FROM books
      WHERE (length(id) = 32 OR (length(id) = 36 AND id != lower(id))) AND id COLLATE NOCASE IN (?, ?)
      ORDER BY id LIMIT 1`)
    const insert = db.prepare(`INSERT INTO books (id, title, author, year, language, format, isbn, paths)
      VALUES (@id, @title, @author, @year, @language, @format, @isbn, @paths)`)
    const getPaths = db.prepare('SELECT paths FROM books WHERE id = ?')
    const updatePaths = db.prepare('UPDATE books SET paths = ? WHERE id = ?')
    const index = db.prepare('INSERT INTO book_terms(rowid, title, author) VALUES (?, ?, ?)')
    const addCollection = db.prepare('INSERT OR IGNORE INTO book_collections (book_id, collection) VALUES (?, ?)')
    const commit = db.transaction((batch: SourceBook[]) => {
      let inserted = 0
      for (const book of batch) {
        let previous: { id: string } | undefined
        if (book.id.startsWith('md5:')) {
          previous = (exact.get(book.id) ?? legacy.get(book.id, book.id.slice(4))) as { id: string } | undefined
        } else {
          previous = exact.get(book.id) as { id: string } | undefined
        }
        const id = previous?.id ?? book.id
        const paths = book.paths ?? '[]'
        if (!previous) {
          const result = insert.run({ ...book, paths })
          index.run(result.lastInsertRowid, book.title, book.author)
          inserted++
          recordHints(paths)
        } else if (paths !== '[]') {
          const current = (getPaths.get(id) as { paths: string }).paths
          // Do not replace opaque/oversize legacy values. The independent hint is still retained.
          if (current.length <= 1024 * 1024) {
            try {
              if (Array.isArray(JSON.parse(current))) {
                const merged = mergeCatalogPaths(current, paths)
                if (merged !== current) updatePaths.run(merged, id)
              }
            } catch (error) { if (!(error instanceof SyntaxError)) throw error }
          }
          recordHints(paths)
        }
        if (reported && book.id.startsWith('zlib3:') && book.reportedMd5) reported.run(id, book.reportedMd5)
        addCollection.run(id, collection)
      }
      return inserted
    })
    const totals = { records: 0, inserted: 0 }
    let batch: SourceBook[] = []
    let chars = 0
    const flush = async (): Promise<void> => {
      await beforeCommit?.()
      signal.throwIfAborted()
      if (db.inTransaction) throw new Error('A catalog operation is already in progress.')
      totals.inserted += commit.immediate(batch)
      totals.records += batch.length
      batch = []
      chars = 0
      onProgress?.(totals.records)
      await setImmediate(undefined, { signal })
    }
    for await (const book of books) {
      signal.throwIfAborted()
      chars += book.id.length + book.title.length + book.author.length + book.year.length + book.language.length + book.format.length + book.isbn.length
        + (book.paths?.length ?? 0) + (book.reportedMd5?.length ?? 0)
      batch.push(book)
      if (batch.length >= BATCH_ROWS || chars >= BATCH_CHARS) await flush()
    }
    if (batch.length) await flush()
    signal.throwIfAborted()
    if (!totals.records) throw new Error('The source contains no supported book records.')
    return totals
  } finally { active.delete(db) }
}
