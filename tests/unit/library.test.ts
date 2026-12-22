// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openCatalog } from '../../src/main/services/catalog'
import { addBook, addBooks, initializeLibrary, listBooks, removeBook, removeBooks } from '../../src/main/services/library'

describe('library membership', () => {
  it('searches literal text and paginates beyond 200 books', () => {
    const db = openCatalog(':memory:')
    try {
      initializeLibrary(db)
      const insert = db.prepare('INSERT INTO books VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      db.transaction(() => { for (let i = 0; i < 230; i++) { const id = `id-${String(i).padStart(3, '0')}`; insert.run(id, `Title ${i}`, 'Writer', '', 'en', '', i === 229 ? 'special%123' : '', '[]'); addBook(db, id) } })()
      expect(listBooks(db, '', 8).total).toBe(230)
      expect(listBooks(db, '', 8).books).toHaveLength(25)
      expect(listBooks(db, '', 9).books).toHaveLength(5)
      expect(listBooks(db, 'special%123', 0).books[0]?.id).toBe('id-229')
      expect(listBooks(db, '%', 0).total).toBe(1)
      expect(listBooks(db, 'not present', 0).total).toBe(0)
      expect(listBooks(db, '', 999).page).toBe(9)
      expect(() => listBooks(db, '', -1)).toThrow()
    } finally { db.close() }
  })
  it('sorts, filters exact language tokens and removes selected memberships', () => {
    const db = openCatalog(':memory:')
    try {
      initializeLibrary(db)
      const insert = db.prepare('INSERT INTO books VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      insert.run('a', 'Zulu', 'B', '', 'en, fr', '', '2', '[]')
      insert.run('b', 'Alpha', 'A', '', 'eng', '', '1', '[]')
      expect(addBooks(db, ['a', 'a', 'missing'])).toBe(1)
      expect(addBooks(db, ['b'])).toBe(1)
      expect(() => addBooks(db, ['a', ''])).toThrow()
      expect(listBooks(db, '', 0, { language: 'en', sort: { field: 'title', direction: 'asc' } }).books.map((b) => b.id)).toEqual(['b', 'a'])
      expect(listBooks(db, '', 0, { language: 'e' }).total).toBe(0)
      expect(listBooks(db, '', 0, { language: 'fr' }).total).toBe(1)
      expect(listBooks(db, '', 0, { sort: { field: 'title', direction: 'asc' } }).books.map((b) => b.id)).toEqual(['b', 'a'])
      expect(listBooks(db, '', 0, { sort: { field: 'title', direction: 'desc' } }).books.map((b) => b.id)).toEqual(['a', 'b'])
      expect(() => listBooks(db, '', 0, { sort: { field: 'title; DROP TABLE books', direction: 'asc' } })).toThrow()
      expect(() => removeBooks(db, ['a', ''])).toThrow()
      expect(listBooks(db).total).toBe(2)
      expect(removeBooks(db, ['a', 'a', 'missing'])).toBe(1)
      expect(db.prepare('SELECT count(*) AS n FROM books').get()).toEqual({ n: 2 })
    } finally { db.close() }
  })
  it('persists catalog membership and never creates missing books', () => {
    const dir = mkdtempSync(join(tmpdir(), 'book-haven-library-'))
    const path = join(dir, 'catalog.db')
    let db = openCatalog(path)
    try {
      initializeLibrary(db)
      db.prepare('INSERT INTO books VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('book-1', 'Example', 'An Author', '2020', 'en', 'epub', '0-8044-2957-X', '[]')
      expect(addBook(db, 'missing')).toBe(false)
      expect(addBook(db, 'book-1')).toBe(true)
      expect(addBook(db, 'book-1')).toBe(false)
      db.close()
      db = openCatalog(path)
      initializeLibrary(db)
      expect(listBooks(db, '080442957x', 0).books).toMatchObject([{ id: 'book-1', title: 'Example', isbn: '0-8044-2957-X' }])
      expect(removeBook(db, 'book-1')).toBe(true)
      expect(removeBook(db, 'book-1')).toBe(false)
      expect(listBooks(db).books).toEqual([])
      expect(db.prepare('SELECT count(*) AS n FROM books').get()).toEqual({ n: 1 })
    } finally { if (db.open) db.close(); rmSync(dir, { recursive: true, force: true }) }
  })
})
