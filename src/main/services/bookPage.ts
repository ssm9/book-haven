import type Database from 'better-sqlite3'
import { bookLanguages } from '../../shared/bookLanguages'
import { BOOK_PAGE_SIZE, type BookPage, type LibraryOptions } from '../../shared/inventory'

const columns = { title: 'b.title', author: 'b.author', isbn: 'b.isbn', language: 'b.language' } as const
export const languageFilter = `(@lang = '' OR EXISTS (
  SELECT 1 FROM json_each(@lang) WHERE instr(',' || lower(replace(b.language, ' ', '')) || ',', ',' || value || ',') > 0
))`

export function normalizeIsbnQuery(query: string): string {
  const isbn = query.replace(/^\s*ISBN(?:-1[03])?[:\s]+/i, '').replace(/[-\s]/g, '').toLowerCase()
  return /^(?:\d{9}[\dx]|\d{13})$/.test(isbn) ? isbn : ''
}

// Imported sources may store a comma-separated list of ISBNs, with or without hyphens.
export const isbnFilter = `(@isbn <> '' AND instr(',' || lower(replace(replace(b.isbn, '-', ''), ' ', '')) || ',', ',' || @isbn || ',') > 0)`

const languageNames = new Intl.DisplayNames(['en'], { type: 'language' })

function languageCodes(code: string): string[] {
  if (!Object.hasOwn(bookLanguages, code)) return [code]
  const name = languageNames.of(code)?.toLowerCase().replaceAll(' ', '')
  return [code, ...bookLanguages[code], ...(name ? [name] : [])]
}

export const collectionFilter = `(@collection = '' OR EXISTS (SELECT 1 FROM book_collections c WHERE c.collection = @collection AND c.book_id = b.id))`

export function parseBookQuery(query: unknown, page: unknown, options: unknown = {}): {
  query: string; page: number; lang: string; collection: string; order: string | null
} {
  if (typeof query !== 'string' || query.length > 200 || typeof page !== 'number' || !Number.isSafeInteger(page) || page < 0 || !options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Invalid book query')
  const { language = '', collection = '', sort = null } = options as LibraryOptions
  if (typeof collection !== 'string' || collection.length > 100) throw new Error('Invalid collection filter')
  if (typeof language !== 'string' || language.length > 100 || language.includes(',')) throw new Error('Invalid language filter')
  let order: string | null = null
  if (sort !== null) {
    if (typeof sort !== 'object' || typeof sort.field !== 'string' || !Object.hasOwn(columns, sort.field) || (sort.direction !== 'asc' && sort.direction !== 'desc')) throw new Error('Invalid book sort')
    order = `${columns[sort.field]} COLLATE NOCASE ${sort.direction === 'asc' ? 'ASC' : 'DESC'}, b.id`
  }
  const code = language.trim().toLowerCase()
  return { query, page, lang: code ? JSON.stringify(languageCodes(code)) : '', collection: collection.trim(), order }
}

/** SQL fragments are internal constants or constructed from the allowlisted sort. */
export function readBookPage(db: Database.Database, fromAndWhere: string, order: string, page: number, params: Record<string, string>): BookPage {
  const total = (db.prepare(`SELECT count(*) AS n ${fromAndWhere}`).get(params) as { n: number }).n
  const actualPage = Math.min(page, Math.max(0, Math.ceil(total / BOOK_PAGE_SIZE) - 1))
  const books = db.prepare(`SELECT b.id,b.title,b.author,b.year,b.language,b.format,b.isbn ${fromAndWhere}
    ORDER BY ${order} LIMIT @limit OFFSET @offset`).all({ ...params, limit: BOOK_PAGE_SIZE, offset: actualPage * BOOK_PAGE_SIZE }) as Omit<BookPage['books'][number], 'collections'>[]
  if (!books.length) return { books: [], total, page: actualPage }
  const collections = new Map<string, string[]>()
  const rows = db.prepare(`SELECT book_id, collection FROM book_collections
    WHERE book_id IN (${books.map(() => '?').join(',')}) ORDER BY collection`)
    .all(...books.map(({ id }) => id)) as { book_id: string; collection: string }[]
  for (const { book_id, collection } of rows) {
    const list = collections.get(book_id)
    if (list) list.push(collection)
    else collections.set(book_id, [collection])
  }
  return { books: books.map((book) => ({ ...book, collections: collections.get(book.id) ?? [] })), total, page: actualPage }
}
