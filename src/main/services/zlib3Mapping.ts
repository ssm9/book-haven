import type Database from 'better-sqlite3'
import { createReadStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { setImmediate } from 'node:timers/promises'
import { createGunzip } from 'node:zlib'
import { parse } from 'csv-parse'
import { createBookManifestHintRecorder } from './bookManifestPlan'

const releasePattern = /^annas_archive_data__aacid__zlib3_files__(\d{8}T\d{6}Z)--\d{8}T\d{6}Z\.torrent$/
const filePattern = /^aacid__zlib3_files__(\d{8}T\d{6}Z)__(\d{1,18})__[a-zA-Z0-9]{1,128}$/
const header = ['aacid', 'primary_id', 'md5', 'byte_offset', 'byte_length']
const category = 'managed_by_aa/annas_archive_data__aacid/'

export interface Zlib3FileMapping { md5: string; filename: string; name: string; btih: string }
interface MappedRow extends Zlib3FileMapping { id: string }

function releases(inventory: Database.Database): Map<string, { name: string; btih: string } | null> {
  const result = new Map<string, { name: string; btih: string } | null>()
  const rows = inventory.prepare(`SELECT r.name, r.btih FROM releases r LEFT JOIN release_sources s USING(btih)
    WHERE r.name GLOB 'annas_archive_data__aacid__zlib3_files__*' AND r.is_metadata = 0 AND COALESCE(s.obsolete, 0) = 0`).iterate() as Iterable<{ name: string; btih: string }>
  for (const row of rows) {
    const stamp = releasePattern.exec(row.name)?.[1]
    if (stamp && /^[0-9a-f]{40}$/.test(row.btih)) result.set(stamp, result.has(stamp) ? null : row)
  }
  return result
}

/** Read the reference Z-Library 3 MariaDB export. Only exact ID, release and digest agreements become links. */
export async function importZlib3FileMap(catalog: Database.Database, inventory: Database.Database, path: string, signal: AbortSignal, progress: (rows: number) => void): Promise<void> {
  signal.throwIfAborted()
  const releaseTable = releases(inventory)
  if (![...releaseTable.values()].some(Boolean)) throw new Error('The inventory has no unique Z-Library 3 book releases.')
  if (!catalog.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='zlib3_reported_hashes'").get() ||
      !catalog.prepare('SELECT 1 FROM zlib3_reported_hashes LIMIT 1').get()) throw new Error('Import the Z-Library 3 expansion before linking its books.')
  catalog.exec(`CREATE TABLE IF NOT EXISTS zlib3_file_links (
    book_id TEXT PRIMARY KEY, md5 TEXT NOT NULL, filename TEXT NOT NULL, name TEXT NOT NULL, btih TEXT NOT NULL
  ); CREATE TABLE IF NOT EXISTS zlib3_file_work (
    book_id TEXT PRIMARY KEY, md5 TEXT NOT NULL, filename TEXT NOT NULL, name TEXT NOT NULL, btih TEXT NOT NULL, ambiguous INTEGER NOT NULL
  ); DELETE FROM zlib3_file_work;`)
  const hasBook = catalog.prepare('SELECT 1 FROM zlib3_reported_hashes WHERE book_id = ? LIMIT 1')
  const insert = catalog.prepare(`INSERT INTO zlib3_file_work VALUES (@id,@md5,@filename,@name,@btih,0)
    ON CONFLICT(book_id) DO UPDATE SET ambiguous = 1
    WHERE md5 != excluded.md5 OR filename != excluded.filename OR btih != excluded.btih`)
  const commit = catalog.transaction((batch: MappedRow[]) => {
    for (const row of batch) if (hasBook.get(row.id)) insert.run(row)
  })
  let processed = 0, batch: MappedRow[] = [], first = true
  try {
    await pipeline(createReadStream(path), createGunzip(), parse({ bom: true, skip_empty_lines: true, max_record_size: 128 * 1024 }), async (input) => {
      for await (const row of input as AsyncIterable<string[]>) {
        signal.throwIfAborted()
        if (first) {
          first = false
          if (row.length !== header.length || header.some((name, i) => name !== row[i])) throw new Error('The Z-Library 3 file map header is unsupported.')
          continue
        }
        processed++
        const [filename, id, hash] = row
        const match = filePattern.exec(filename)
        const release = match && match[2] === id ? releaseTable.get(match[1]) : undefined
        if (release && /^[0-9a-f]{32}$/i.test(hash)) batch.push({ ...release, id: `zlib3:${id}`, filename, md5: hash.toLowerCase() })
        if (processed % 500 === 0) {
          commit.immediate(batch)
          batch = []
          progress(processed)
          await setImmediate(undefined, { signal })
        }
      }
    }, { signal })
    commit.immediate(batch)
    signal.throwIfAborted()
    const recordHint = createBookManifestHintRecorder(catalog)
    catalog.transaction(() => {
      catalog.exec(`DELETE FROM zlib3_file_links;
        INSERT INTO zlib3_file_links SELECT w.book_id,w.md5,w.filename,w.name,w.btih FROM zlib3_file_work w
        WHERE w.ambiguous = 0 AND EXISTS (SELECT 1 FROM zlib3_reported_hashes h WHERE h.book_id=w.book_id AND h.md5=w.md5)
          AND NOT EXISTS (SELECT 1 FROM zlib3_reported_hashes h WHERE h.book_id=w.book_id AND h.md5!=w.md5);`)
      if (!catalog.prepare('SELECT 1 FROM zlib3_file_links LIMIT 1').get()) throw new Error('No Z-Library 3 file map rows agreed with the catalog.')
      const linked = catalog.prepare('SELECT DISTINCT name,btih FROM zlib3_file_links').all() as { name: string; btih: string }[]
      for (const { name, btih } of linked) recordHint(JSON.stringify([{ torrent_path: `${category}${name}`, btih }]))
      catalog.exec('DELETE FROM zlib3_file_work')
    }).immediate()
    progress(processed)
  } finally { catalog.exec('DELETE FROM zlib3_file_work') }
}

export function getZlib3FileMapping(catalog: Database.Database, id: string): Zlib3FileMapping | undefined {
  if (!/^zlib3:\d{1,18}$/.test(id) || !catalog.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='zlib3_file_links'").get()) return undefined
  return catalog.prepare(`SELECT l.md5,l.filename,l.name,l.btih FROM zlib3_file_links l WHERE l.book_id = ?
    AND NOT EXISTS (SELECT 1 FROM zlib3_reported_hashes h WHERE h.book_id=l.book_id AND h.md5!=l.md5)`).get(id) as Zlib3FileMapping | undefined
}
