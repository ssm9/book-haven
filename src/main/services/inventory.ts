import Database from 'better-sqlite3'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import type { BigIntStats } from 'node:fs'

export const MAX_INVENTORY_BYTES = 64 * 1024 * 1024
export const MAX_INVENTORY_RELEASES = 200_000
// The fixed raw-replay prefix (including the timestamp/id_) is 46 characters.
const REPLAY_TIMESTAMP_GLOB = '[0-9]'.repeat(14)
export const RELEASE_ORIGINAL_URL_SQL = `CASE WHEN url GLOB 'https://web.archive.org/web/${REPLAY_TIMESTAMP_GLOB}id_/https://*' THEN substr(url, 47) ELSE url END`
const decoder = new TextDecoder('utf-8', { fatal: true })
export interface Release { btih: string; name: string; group: string; isMetadata: boolean; dataSize: number }
export interface InventoryRecord {
  btih: string
  display_name: string
  group_name: string
  is_metadata: boolean
  data_size: number
  url?: string | null
  obsolete?: boolean
  partially_broken?: boolean
}

export function openInventory(path: string): Database.Database {
  const db = new Database(path)
  db.pragma('journal_mode = WAL')
  db.exec(`CREATE TABLE IF NOT EXISTS releases (
    btih TEXT PRIMARY KEY, name TEXT NOT NULL, group_name TEXT NOT NULL,
    is_metadata INTEGER NOT NULL, data_size INTEGER NOT NULL
  ); CREATE TABLE IF NOT EXISTS release_sources (
    btih TEXT PRIMARY KEY, url TEXT, obsolete INTEGER NOT NULL
  ); CREATE TABLE IF NOT EXISTS local_inventory_releases (btih TEXT PRIMARY KEY NOT NULL);
  CREATE INDEX IF NOT EXISTS releases_name ON releases(name);
  CREATE INDEX IF NOT EXISTS release_sources_original_url ON release_sources(${RELEASE_ORIGINAL_URL_SQL});`)
  return db
}

// Guard breadth and nesting before JSON.parse allocates objects for untrusted input.
function checkJsonStructure(bytes: Buffer): void {
  let quoted = false, depth = 0, tokens = 0, rows = 1
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i]
    if (quoted) {
      if (byte === 92) i++
      else if (byte === 34) quoted = false
    } else if (byte === 34) quoted = true
    else if (byte === 91 || byte === 123) {
      if (++depth > 32) throw new Error('Inventory JSON is nested too deeply.')
      tokens++
    } else if (byte === 93 || byte === 125) {
      if (--depth < 0) throw new Error('Invalid inventory JSON.')
    } else if (byte === 44 || byte === 58) {
      tokens++
      if (byte === 44 && depth === 1 && ++rows > MAX_INVENTORY_RELEASES) {
        throw new Error('Inventory exceeds 200,000 releases.')
      }
    }
    if (tokens > 8_000_000) throw new Error('Inventory JSON is too complex.')
  }
}

/** Apply the same validation before accepting a downloaded or manually selected inventory. */
export function parseInventory(bytes: Buffer): InventoryRecord[] {
  if (!bytes.length || bytes.length > MAX_INVENTORY_BYTES) throw new Error('Inventory is empty or exceeds 64 MiB limit.')
  checkJsonStructure(bytes)
  let records: unknown
  try { records = JSON.parse(decoder.decode(bytes)) }
  catch { throw new Error('Invalid inventory JSON or UTF-8.') }
  if (!Array.isArray(records) || records.length === 0 || records.length > MAX_INVENTORY_RELEASES) throw new Error('Inventory must be a non-empty array of at most 200,000 releases.')
  const seen = new Set<string>()
  return records.map((item: unknown): InventoryRecord => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid inventory record.')
    const r = item as Record<string, unknown>
    if (typeof r.btih !== 'string' || r.btih.length !== 40 || !/^[a-f0-9]{40}$/i.test(r.btih) ||
      typeof r.display_name !== 'string' || !r.display_name.trim() || r.display_name.length > 1024 || r.display_name.includes('\0') ||
      typeof r.group_name !== 'string' || r.group_name.length > 256 || r.group_name.includes('\0') ||
      typeof r.is_metadata !== 'boolean' || typeof r.data_size !== 'number' || !Number.isSafeInteger(r.data_size) || r.data_size < 0 ||
      (r.obsolete !== undefined && typeof r.obsolete !== 'boolean') ||
      (r.partially_broken !== undefined && typeof r.partially_broken !== 'boolean')) {
      throw new Error('Inventory contains an invalid release.')
    }
    const hash = r.btih.toLowerCase()
    if (seen.has(hash)) throw new Error('Inventory contains duplicate infohashes.')
    seen.add(hash)
    const url = typeof r.url === 'string' && r.url.length <= 4096 ? r.url : null
    return { btih: hash, display_name: r.display_name, group_name: r.group_name, is_metadata: r.is_metadata,
      data_size: r.data_size, url, obsolete: r.obsolete === true, partially_broken: r.partially_broken === true }
  })
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return b.isFile() && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

function readInventory(path: string): Buffer {
  const selected = lstatSync(path, { bigint: true })
  if (!selected.isFile()) throw new Error('Select a regular inventory file.')
  if (selected.size <= 0n || selected.size > BigInt(MAX_INVENTORY_BYTES)) throw new Error('Inventory is empty or exceeds 64 MiB limit.')
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    if (!sameFile(selected, fstatSync(fd, { bigint: true }))) throw new Error('Inventory file changed while reading.')
    const bytes = Buffer.allocUnsafe(Number(selected.size))
    for (let offset = 0; offset < bytes.length;) {
      const read = readSync(fd, bytes, offset, Math.min(bytes.length - offset, 1024 * 1024), offset)
      if (!read) throw new Error('Inventory file changed while reading.')
      offset += read
    }
    if (!sameFile(selected, fstatSync(fd, { bigint: true })) || !sameFile(selected, lstatSync(path, { bigint: true }))) {
      throw new Error('Inventory file changed while reading.')
    }
    return bytes
  } finally { closeSync(fd) }
}

interface InventoryImportOptions {
  /** Generated local inventory: add only hashes absent from the current inventory. */
  merge?: boolean
  /** Guided refresh: retain explicitly local-only hashes absent from the new remote snapshot. */
  retainLocalOnly?: boolean
  onProgress?: (completed: number, total?: number) => void
}

export function importInventory(db: Database.Database, path: string, { merge = false, retainLocalOnly = false, onProgress }: InventoryImportOptions = {}): number {
  if (merge && retainLocalOnly) throw new Error('Select either inventory merge or guided refresh.')
  onProgress?.(0)
  const records = parseInventory(readInventory(path))
  onProgress?.(0, records.length)
  const conflict = merge ? 'ON CONFLICT(btih) DO NOTHING'
    : retainLocalOnly ? `ON CONFLICT(btih) DO UPDATE SET name = excluded.name,
      group_name = excluded.group_name, is_metadata = excluded.is_metadata, data_size = excluded.data_size` : ''
  const insert = db.prepare(`INSERT INTO releases VALUES (?, ?, ?, ?, ?) ${conflict}`)
  const saveSource = db.prepare('INSERT INTO release_sources VALUES (?, ?, ?) ON CONFLICT(btih) DO UPDATE SET url = excluded.url, obsolete = excluded.obsolete')
  const markLocal = merge ? db.prepare('INSERT OR IGNORE INTO local_inventory_releases VALUES (?)') : undefined
  const unmarkLocal = retainLocalOnly ? db.prepare('DELETE FROM local_inventory_releases WHERE btih = ?') : undefined
  return db.transaction(() => {
    if (retainLocalOnly) {
      db.exec(`DELETE FROM releases WHERE btih NOT IN (SELECT btih FROM local_inventory_releases);
        DELETE FROM release_sources WHERE btih NOT IN (SELECT btih FROM local_inventory_releases);`)
    } else if (!merge) {
      db.exec('DELETE FROM releases; DELETE FROM release_sources; DELETE FROM local_inventory_releases')
    }
    let count = 0
    let processed = 0
    for (const r of records) {
      if (insert.run(r.btih, r.display_name, r.group_name, Number(r.is_metadata), r.data_size).changes) {
        saveSource.run(r.btih, r.url, Number(r.obsolete || r.partially_broken))
        markLocal?.run(r.btih)
        unmarkLocal?.run(r.btih)
        count++
      }
      if (++processed % 1000 === 0 || processed === records.length) onProgress?.(processed, records.length)
    }
    return count
  })()
}

export function searchInventory(db: Database.Database, query: string): Release[] {
  const term = query.trim().slice(0, 200).replace(/[\\%_]/g, '\\$&')
  return (db.prepare(`SELECT btih, name, group_name AS "group", is_metadata AS isMetadata, data_size AS dataSize
    FROM releases WHERE name LIKE ? ESCAPE '\\' OR group_name LIKE ? ESCAPE '\\' ORDER BY name LIMIT 50`)
    .all(`%${term}%`, `%${term}%`) as Array<Omit<Release, 'isMetadata'> & { isMetadata: number }>)
    .map((row) => ({ ...row, isMetadata: Boolean(row.isMetadata) }))
}
