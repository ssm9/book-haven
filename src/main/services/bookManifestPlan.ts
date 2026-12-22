import type Database from 'better-sqlite3'
import { setupManifestOriginalUrl } from './setupFetch'
import { normalizePaths } from './catalogSources'
import { createReleaseLookup, validReleasePath, type ReleaseHint } from './releaseLookup'

const MAX_PATH_BYTES = 1024 * 1024
const MAX_HINT_BYTES = 32 * 1024
const MAX_PATHS = 128
const MAX_BOOK_BATCH = 8
const MAX_CATALOG_BATCH = 100
const BACKFILL_BOOKS = 256
const HINT_CHECKS = 1024

export interface BookManifestSource { btih: string; name: string; url: string }
const SCOPED_HINTS = 'book_scoped_manifest_hints'

const hasTable = (db: Database.Database, name: string): boolean => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
const bounded = (limit: number, maximum: number): number => Number.isSafeInteger(limit) ? Math.max(0, Math.min(limit, maximum)) : 0

function readHints(raw: string): ReleaseHint[] {
  if (!raw || raw.length > MAX_PATH_BYTES) return []
  let paths: unknown
  try { paths = JSON.parse(raw) } catch { return [] }
  if (typeof paths === 'string') paths = [paths]
  if (!Array.isArray(paths) || paths.length > MAX_PATHS) return []
  return normalizePaths(paths).filter(({ torrent_path }) => validReleasePath(torrent_path))
    .map(({ torrent_path, collection, btih }) => ({ torrent_path, collection, btih }))
}

function candidateLookup(inventory: Database.Database) {
  const lookup = createReleaseLookup(inventory)
  const indexed = hasTable(inventory, 'manifest_files') ? inventory.prepare('SELECT 1 FROM manifest_files WHERE btih = ? LIMIT 1') : undefined
  return (hint: ReleaseHint): BookManifestSource | undefined => {
    const row = lookup(hint)
    if (!row?.url || !setupManifestOriginalUrl(row.url) || indexed?.get(row.btih)) return undefined
    return { btih: row.btih, name: row.name, url: row.url }
  }
}

/** Plan a bounded batch from a book's exact mapped release names, never from a whole collection. */
export function planBookManifests(
  catalog: Database.Database, inventory: Database.Database, bookId: string, limit = MAX_BOOK_BATCH
): BookManifestSource[] {
  const max = bounded(limit, MAX_BOOK_BATCH)
  if (!max || !bookId || bookId.length > 10_000) return []
  const book = catalog.prepare(`SELECT CASE WHEN length(paths) <= ${MAX_PATH_BYTES} THEN paths ELSE '' END AS paths FROM books WHERE id = ?`)
    .get(bookId) as { paths: string } | undefined
  if (!book) return []
  const releases = readHints(book.paths)
  if (!releases.length) return []
  const lookup = candidateLookup(inventory)
  const candidates = new Map<string, BookManifestSource>()
  for (const release of releases) {
    const source = lookup(release)
    if (source) candidates.set(source.btih, source)
    if (candidates.size === max) break
  }
  return [...candidates.values()]
}

function initializeHints(catalog: Database.Database): void {
  // Rebuild hints once from stored book mappings; the old cache discarded scope.
  catalog.exec(`CREATE TABLE IF NOT EXISTS ${SCOPED_HINTS} (name TEXT NOT NULL, collection TEXT NOT NULL, btih TEXT NOT NULL, UNIQUE(name, collection, btih));
    CREATE TABLE IF NOT EXISTS book_manifest_scan_v2 (
      id INTEGER PRIMARY KEY CHECK(id = 1), book_row INTEGER NOT NULL, hint_row INTEGER NOT NULL, legacy_end INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO book_manifest_scan_v2 SELECT 1, 0, 0, COALESCE(max(rowid), 0) FROM books;`)
}

/** Prepare once outside an importer batch, then record within the book's existing transaction. */
export function createBookManifestHintRecorder(catalog: Database.Database): (paths: string) => void {
  initializeHints(catalog)
  const store = catalog.prepare(`INSERT OR IGNORE INTO ${SCOPED_HINTS} VALUES (?, ?, ?)`)
  return (paths) => {
    if (!paths || paths === '[]') return
    for (const { torrent_path, collection, btih } of readHints(paths)) {
      if (collection !== '' && btih !== '') store.run(torrent_path, collection ?? '', btih ?? '')
    }
  }
}

export function recordBookManifestHints(catalog: Database.Database, paths: string): void {
  createBookManifestHintRecorder(catalog)(paths)
}

interface ScanState { book_row: number; hint_row: number; legacy_end: number }
const scanState = (catalog: Database.Database): ScanState => catalog.prepare('SELECT book_row, hint_row, legacy_end FROM book_manifest_scan_v2 WHERE id = 1').get() as ScanState

/** True when another explicit batch can discover a not-yet-scanned legacy book or release hint. */
export function catalogManifestScanPending(catalog: Database.Database): boolean {
  initializeHints(catalog)
  const { book_row, hint_row, legacy_end } = scanState(catalog)
  return !!(catalog.prepare('SELECT 1 FROM books WHERE rowid > ? AND rowid <= ? LIMIT 1').get(book_row, legacy_end) ||
    catalog.prepare(`SELECT 1 FROM ${SCOPED_HINTS} WHERE rowid > ? LIMIT 1`).get(hint_row))
}

/** Explicit batch sync: incremental bounded backfill and exact, deduplicated release hints only. */
export function planCatalogManifests(catalog: Database.Database, inventory: Database.Database, limit = MAX_CATALOG_BATCH): BookManifestSource[] {
  const max = bounded(limit, MAX_CATALOG_BATCH)
  if (!max) return []
  const store = createBookManifestHintRecorder(catalog)
  const lookup = candidateLookup(inventory)
  return catalog.transaction(() => {
    const { book_row, hint_row, legacy_end } = scanState(catalog)
    // The first use records the existing high-water mark; new imports use the hint recorder.
    const books = book_row < legacy_end
      ? catalog.prepare(`SELECT rowid, CASE WHEN length(CAST(paths AS BLOB)) <= ${MAX_HINT_BYTES} THEN paths ELSE '' END AS paths
        FROM books WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ${BACKFILL_BOOKS}`).all(book_row, legacy_end) as { rowid: number; paths: string }[]
      : []
    for (const { paths } of books) store(paths)
    const page = catalog.prepare(`SELECT rowid, name, collection, btih FROM ${SCOPED_HINTS} WHERE rowid > ? ORDER BY rowid LIMIT ${HINT_CHECKS}`)
    // Cycle only after reaching the end so a later explicit pass can retry after pause/failure or an inventory refresh.
    let hints = page.all(hint_row) as { rowid: number; name: string; collection: string; btih: string }[]
    if (!hints.length && hint_row) hints = page.all(0) as typeof hints
    const candidates = new Map<string, BookManifestSource>()
    let scanned = hint_row
    for (const hint of hints) {
      scanned = hint.rowid
      const source = lookup({ torrent_path: hint.name, collection: hint.collection || undefined, btih: hint.btih || undefined })
      if (source) candidates.set(source.btih, source)
      if (candidates.size === max) break
    }
    catalog.prepare('UPDATE book_manifest_scan_v2 SET book_row = ?, hint_row = ? WHERE id = 1')
      .run(books.at(-1)?.rowid ?? legacy_end, scanned)
    return [...candidates.values()]
  })()
}
