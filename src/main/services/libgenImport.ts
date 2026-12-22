import type Database from 'better-sqlite3'
import { createReadStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { setImmediate } from 'node:timers/promises'
import { createGunzip } from 'node:zlib'
import { parse } from 'csv-parse'
import { createBookManifestHintRecorder } from './bookManifestPlan'
import { mergeCatalogPaths } from './catalogSources'
import type { BindRelease } from './releaseLookup'

const required = ['id', 'md5', 'title', 'author', 'year', 'language', 'extension'] as const
const maxFieldLength = 10_000
export type LibgenFamily = 'fiction' | 'nonfiction'

/** Import a supported MariaDB export. Re-running a partial import skips existing book IDs. */
export async function importLibgenTable(db: Database.Database, path: string, family: LibgenFamily, signal: AbortSignal, onProgress: (rows: number) => void, bind?: BindRelease): Promise<void> {
  signal.throwIfAborted()
  const insert = db.prepare(`INSERT INTO books (id,title,author,year,language,format,isbn,paths)
    VALUES (@id,@title,@author,@year,@language,@format,'',@paths) ON CONFLICT(id) DO NOTHING`)
  const index = db.prepare('INSERT INTO book_terms(rowid,title,author) VALUES (?,?,?)')
  db.exec(`CREATE TABLE IF NOT EXISTS book_collections (
    book_id TEXT NOT NULL REFERENCES books(id), collection TEXT NOT NULL, PRIMARY KEY (collection, book_id)
  )`)
  const findBook = db.prepare('SELECT id, paths FROM books WHERE id = ? COLLATE NOCASE')
  const updatePaths = db.prepare('UPDATE books SET paths = ? WHERE id = ? AND paths != ?')
  const recordHints = createBookManifestHintRecorder(db)
  const source = db.prepare('INSERT OR IGNORE INTO book_collections VALUES (?, ?)')
  const collection = `LibGen.rs ${family}`
  type Record = { id: string; title: string; author: string; year: string; language: string; format: string; paths: string }
  let rows = 0
  let batch: Record[] = []
  const commit = db.transaction((records: Record[]) => {
    for (const row of records) {
      const existing = /^md5:/.test(row.id) ? (findBook.get(row.id) ?? findBook.get(row.id.slice(4))) as { id: string; paths: string } | undefined : undefined
      const record = existing ? { ...row, id: existing.id } : row
      const result = insert.run(record)
      if (result.changes) index.run(result.lastInsertRowid, record.title, record.author)
      else if (existing && record.paths !== '[]') {
        const merged = mergeCatalogPaths(existing.paths, record.paths)
        updatePaths.run(merged, existing.id, merged)
      }
      if (record.paths !== '[]') recordHints(record.paths)
      source.run(record.id, collection)
    }
  })
  const csv = parse({ bom: true, escape: '\\', max_record_size: 1024 * 1024 })
  await pipeline(createReadStream(path), createGunzip(), csv, async (entries) => {
    let header: string[] | undefined
    let columns: number[] = []
    for await (const row of entries as AsyncIterable<string[]>) {
      signal.throwIfAborted()
      if (!header) {
        header = row.map((field) => field.trim().replace(/^`|`$/g, '').toLowerCase())
        columns = required.map((field) => header!.indexOf(field))
        if (columns.includes(-1) || new Set(header).size !== header.length) throw new Error('The LibGen table does not have the expected columns.')
        continue
      }
      const [sourceId, md5, title, author, year, language, format] = columns.map((column) => row[column])
      if (row.length !== header.length || !/^\d{1,14}$/.test(sourceId) || (!/^[a-f0-9]{32}$/i.test(md5) && !['', 'N', 'NULL', '\\N'].includes(md5))) throw new Error(`Invalid LibGen record at row ${rows + 2}.`)
      const id = /^[a-f0-9]{32}$/i.test(md5) ? `md5:${md5.toLowerCase()}` : `libgenrs:${family}:${Number(sourceId)}`
      const start = Math.floor(Number(sourceId) / 1000) * 1000
      const group = family === 'fiction' ? 'libgen_rs_fic' : 'libgen_rs_non_fic'
      const name = family === 'fiction' ? `f_${start}.torrent` : `r_${String(start).padStart(3, '0')}.torrent`
      const hint = { torrent_path: `external/${group}/${name}`, collection: group }
      const paths = id.startsWith('md5:') ? JSON.stringify([bind?.(hint) ?? hint]) : '[]'
      batch.push({ id, paths, title: title.slice(0, maxFieldLength), author: author.slice(0, maxFieldLength), year: year.slice(0, maxFieldLength), language: language.slice(0, maxFieldLength), format: format.toLowerCase().slice(0, maxFieldLength) })
      rows++
      if (batch.length >= 500) {
        commit.immediate(batch)
        batch = []
        onProgress(rows)
        await setImmediate()
      }
    }
    signal.throwIfAborted()
    if (!rows) throw new Error('The LibGen table contains no book records.')
    if (batch.length) commit.immediate(batch)
    onProgress(rows)
  }, { signal })
}
