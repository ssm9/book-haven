import type Database from 'better-sqlite3'
import { BOOK_SELECTION_LIMIT, type BookPage } from '../../shared/inventory'
import { collectionFilter, isbnFilter, languageFilter, normalizeIsbnQuery, parseBookQuery, readBookPage } from './bookPage'

/** Library membership refers to catalog records; it does not imply a downloaded file. */
export function initializeLibrary(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS library_books (
    book_id TEXT PRIMARY KEY,
    added_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    FOREIGN KEY(book_id) REFERENCES books(id)
  )`)
}

const addMembership = 'INSERT OR IGNORE INTO library_books(book_id) SELECT id FROM books WHERE id = ?'
const removeMembership = 'DELETE FROM library_books WHERE book_id = ?'

export function addBook(db: Database.Database, id: string): boolean {
  return db.prepare(addMembership).run(id).changes > 0
}

export function removeBook(db: Database.Database, id: string): boolean {
  return db.prepare(removeMembership).run(id).changes > 0
}

function changeBooks(db: Database.Database, ids: unknown, sql: string): number {
  if (!Array.isArray(ids) || ids.length > BOOK_SELECTION_LIMIT) throw new Error('Invalid book IDs')
  const unique = new Set<string>()
  for (const id of ids) {
    if (typeof id !== 'string' || !id || id.length > 10000) throw new Error('Invalid book ID')
    unique.add(id)
  }
  const change = db.prepare(sql)
  return db.transaction(() => {
    let count = 0
    for (const id of unique) count += change.run(id).changes
    return count
  })()
}

export function addBooks(db: Database.Database, ids: unknown): number {
  return changeBooks(db, ids, addMembership)
}

export function removeBooks(db: Database.Database, ids: unknown): number {
  return changeBooks(db, ids, removeMembership)
}

export function listBooks(db: Database.Database, input: unknown = '', requestedPage: unknown = 0, options?: unknown): BookPage {
  const { query, page, lang, collection, order } = parseBookQuery(input, requestedPage, options)
  const term = `%${query.trim().replace(/[\\%_]/g, '\\$&')}%`
  const fromAndWhere = `FROM library_books l JOIN books b ON b.id=l.book_id
    WHERE (b.title LIKE @term ESCAPE '\\' OR b.author LIKE @term ESCAPE '\\' OR b.isbn LIKE @term ESCAPE '\\' OR ${isbnFilter}) AND ${languageFilter} AND ${collectionFilter}`
  return readBookPage(db, fromAndWhere, order ?? 'l.added_at DESC, b.id', page, { term, isbn: normalizeIsbnQuery(query), lang, collection })
}
