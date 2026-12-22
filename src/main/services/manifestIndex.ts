import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { resolve } from 'node:path'
import { bookArchiveFormat } from './bookArchiveFormat'
import { classifyMetadataFile, isZlib3MapPart } from './metadataFormats'

const MAX_BYTES = 128 * 1024 * 1024
const MAX_NODES = 1_000_000
const MAX_FILES = 200_000
const MAX_DEPTH = 64

export function initializeManifestLocations(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS manifest_locations (btih TEXT PRIMARY KEY, path TEXT NOT NULL)`)
}

export function getManifestLocation(db: Database.Database, btih: string): string | undefined {
  initializeManifestLocations(db)
  return (db.prepare('SELECT path FROM manifest_locations WHERE btih = ?').get(btih) as { path: string } | undefined)?.path
}

type Value = Buffer | number | Value[] | Map<string, Value>
export interface ManifestFile { index: number; size: number; md5: string | null }
interface IndexedFile extends ManifestFile { archivePath?: string; metadataName?: string; nativePath?: string }
export interface ManifestMatch extends ManifestFile { btih: string; name: string; group: string; nativePath?: string }
export interface ArchiveMatch extends ManifestMatch { archivePath: string; member: string }

const get = (dict: Map<string, Value>, key: string): Value | undefined => dict.get(Buffer.from(key).toString('hex'))

/** Parse a bounded v1 manifest and hash the original encoded info dictionary. */
export function parseManifest(bytes: Buffer, expectedBtih: string): ManifestFile[] {
  return inspectManifest(bytes, expectedBtih, false).files.map(({ index, size, md5 }) => ({ index, size, md5 }))
}

/** Keep exact info bytes, but omit unneeded root fields such as web seeds. */
export function prepareTransferManifest(bytes: Buffer, expectedBtih: string): { files: IndexedFile[]; bytes: Buffer; pieceLength: number } {
  const { files, transferBytes, pieceLength } = inspectManifest(bytes, expectedBtih, true)
  if (!transferBytes) throw new Error('Could not prepare the torrent manifest.')
  return { files, bytes: transferBytes, pieceLength }
}

export function inspectLocalManifest(bytes: Buffer): { btih: string; name: string; files: ManifestFile[] } {
  return inspectManifest(bytes, undefined, false)
}

function inspectManifest(bytes: Buffer, expectedBtih: string | undefined, transfer: boolean): { btih: string; name: string; files: IndexedFile[]; transferBytes?: Buffer; pieceLength: number } {
  if (expectedBtih !== undefined && !/^[a-f0-9]{40}$/i.test(expectedBtih)) throw new Error('Invalid expected infohash.')
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > MAX_BYTES) throw new Error('Invalid manifest size.')
  let pos = 0
  let nodes = 0
  let infoStart = -1
  let infoEnd = -1
  const invalid = (): never => { throw new Error('Invalid torrent manifest.') }
  function parse(depth: number): Value {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH || pos >= bytes.length) return invalid()
    const c = bytes[pos]
    if (c >= 48 && c <= 57) {
      const start = pos
      while (pos < bytes.length && bytes[pos] >= 48 && bytes[pos] <= 57) pos++
      const digits = bytes.toString('ascii', start, pos)
      if (digits.length > 9 || (digits.length > 1 && digits[0] === '0') || bytes[pos++] !== 58) return invalid()
      const length = Number(digits)
      if (length > bytes.length - pos) return invalid()
      const result = bytes.subarray(pos, pos + length)
      pos += length
      return result
    }
    if (c === 105) {
      const start = ++pos
      while (pos < bytes.length && bytes[pos] !== 101) pos++
      if (pos === bytes.length || pos - start > 16) return invalid()
      const text = bytes.toString('latin1', start, pos++)
      if (!/^(0|-?[1-9][0-9]*)$/.test(text)) return invalid()
      const value = Number(text)
      if (!Number.isSafeInteger(value)) return invalid()
      return value
    }
    if (c === 108) {
      pos++
      const values: Value[] = []
      while (pos < bytes.length && bytes[pos] !== 101) values.push(parse(depth + 1))
      if (bytes[pos++] !== 101) return invalid()
      return values
    }
    if (c === 100) {
      pos++
      const values = new Map<string, Value>()
      while (pos < bytes.length && bytes[pos] !== 101) {
        const key = parse(depth + 1)
        if (!Buffer.isBuffer(key)) return invalid()
        const keyString = key.toString('hex')
        if (values.has(keyString)) return invalid()
        const start = pos
        const value = parse(depth + 1)
        if (depth === 0 && key.equals(Buffer.from('info'))) { infoStart = start; infoEnd = pos }
        values.set(keyString, value)
      }
      if (bytes[pos++] !== 101) return invalid()
      return values
    }
    return invalid()
  }
  const root = parse(0)
  if (pos !== bytes.length || !(root instanceof Map) || infoStart < 0) return invalid()
  const info = root.get(Buffer.from('info').toString('hex'))
  if (!(info instanceof Map)) return invalid()
  const btih = createHash('sha1').update(bytes.subarray(infoStart, infoEnd)).digest('hex')
  if (expectedBtih !== undefined && btih !== expectedBtih.toLowerCase()) throw new Error('Torrent infohash mismatch.')
  const name = get(info, 'name')
  if (transfer) {
    checkTransferComponent(name)
    const alternateName = get(info, 'name.utf-8')
    if (alternateName !== undefined) checkTransferComponent(alternateName)
    if (get(info, 'meta version') !== undefined || get(info, 'file tree') !== undefined) throw new Error('Only v1 torrents are supported for transfers.')
    checkTransferAttributes(info)
  }
  const pieces = get(info, 'pieces')
  const pieceLength = get(info, 'piece length')
  if (!Buffer.isBuffer(name) || !validComponent(name) || !Buffer.isBuffer(pieces) || pieces.length % 20 !== 0 || typeof pieceLength !== 'number' || pieceLength <= 0) return invalid()
  const files = get(info, 'files')
  const length = get(info, 'length')
  const result: IndexedFile[] = []
  let total = 0
  function add(size: Value | undefined, path: Buffer[]): void {
    if (typeof size !== 'number' || size < 0 || !Number.isSafeInteger(total + size)) return invalid()
    total += size
    const filename = path[path.length - 1]
    const matches = [...filename.toString('latin1').matchAll(/(?<![a-f0-9])([a-f0-9]{32})(?![a-f0-9])/gi)]
    const nativePath = path.every((part) => Buffer.from(part.toString('utf8')).equals(part)) ? path.map((part) => part.toString('utf8')).join('/') : undefined
    const archivePath = bookArchiveFormat(filename.toString('latin1')) ? nativePath : undefined
    const base = filename.toString('utf8')
    // Keep legacy manual AA shard browsing; guided selection uses the shared format classifier.
    const native = /^aarecords(?:__[a-z0-9_-]+)?\.jsonl?(?:\.gz)?$/i.test(base)
    const metadataName = native || classifyMetadataFile(base) || isZlib3MapPart(base) ? base : undefined
    result.push({ index: result.length + 1, size, md5: matches.length === 1 ? matches[0][1].toLowerCase() : null, ...(archivePath ? { archivePath } : {}), ...(metadataName ? { metadataName } : {}), ...(nativePath ? { nativePath } : {}) })
  }
  if (files !== undefined) {
    if (length !== undefined || !Array.isArray(files) || files.length === 0 || files.length > MAX_FILES) return invalid()
    for (const file of files) {
      if (!(file instanceof Map)) return invalid()
      const path = get(file, 'path')
      if (!Array.isArray(path) || path.length === 0 || !path.every((part) => Buffer.isBuffer(part) && validComponent(part))) return invalid()
      if (transfer) {
        checkTransferAttributes(file)
        path.forEach(checkTransferComponent)
        const alternate = get(file, 'path.utf-8')
        if (alternate !== undefined) {
          if (!Array.isArray(alternate) || !alternate.length) return invalid()
          alternate.forEach(checkTransferComponent)
        }
      }
      add(get(file, 'length'), path as Buffer[])
    }
  } else {
    add(length, [name])
  }
  if (Math.ceil(total / pieceLength) !== pieces.length / 20) return invalid()
  return { btih, name: name.toString('utf8'), files: result, pieceLength, transferBytes: transfer ? transferEnvelope(root, bytes.subarray(infoStart, infoEnd)) : undefined }
}

function checkTransferComponent(value: Value | undefined): void {
  if (!Buffer.isBuffer(value) || !validComponent(value)) throw new Error('Unsafe torrent path.')
  const text = value.toString('utf8')
  if (!Buffer.from(text).equals(value) || /[:<>"|?*\x01-\x1f\x7f]|[. ]$/u.test(text) || /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(text)) throw new Error('Unsupported torrent path.')
}

function checkTransferAttributes(dict: Map<string, Value>): void {
  const attr = get(dict, 'attr')
  if (get(dict, 'symlink path') !== undefined || (attr !== undefined && (!Buffer.isBuffer(attr) || attr.includes(108)))) throw new Error('Torrent links are not supported.')
}

function transferEnvelope(root: Map<string, Value>, info: Buffer): Buffer {
  const tracker = (value: Value | undefined): Buffer | null => {
    if (!Buffer.isBuffer(value) || value.length > 2048) return null
    const text = value.toString('utf8')
    if (!Buffer.from(text).equals(value) || /\s|[\x00-\x1f\x7f]/u.test(text)) return null
    try {
      const url = new URL(text)
      return ['http:', 'https:', 'udp:'].includes(url.protocol) && url.hostname && !url.username && !url.password ? value : null
    } catch { return null }
  }
  const str = (value: Buffer): Buffer => Buffer.concat([Buffer.from(`${value.length}:`), value])
  const parts: Buffer[] = [Buffer.from('d')]
  const announce = tracker(get(root, 'announce'))
  if (announce) parts.push(Buffer.from('8:announce'), str(announce))
  const tiers = get(root, 'announce-list')
  if (Array.isArray(tiers)) {
    const trackers = tiers.slice(0, 32).flatMap((tier) => Array.isArray(tier) ? [tier.slice(0, 32).map(tracker).filter((url): url is Buffer => url !== null)] : []).filter((tier) => tier.length)
    if (trackers.length) {
      parts.push(Buffer.from('13:announce-listl'))
      for (const tier of trackers) parts.push(Buffer.from('l'), ...tier.map(str), Buffer.from('e'))
      parts.push(Buffer.from('e'))
    }
  }
  return Buffer.concat([...parts, Buffer.from('4:info'), info, Buffer.from('e')])
}

function validComponent(value: Buffer): boolean {
  return value.length > 0 && !value.includes(0) && !value.includes(47) && !value.includes(92) && !value.equals(Buffer.from('.')) && !value.equals(Buffer.from('..'))
}

/** Read at most 128 MiB from a local regular file, even if it grows while reading. */
export function readLocalManifest(path: string): Buffer {
  const before = lstatSync(path, { bigint: true })
  if (!before.isFile() || before.size === 0n || before.size > BigInt(MAX_BYTES)) throw new Error('Invalid manifest file size or type.')
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  const same = (stat: typeof before): boolean => stat.isFile() && stat.ino === before.ino && stat.dev === before.dev && stat.size === before.size && stat.mtimeNs === before.mtimeNs && stat.ctimeNs === before.ctimeNs
  try {
    if (!same(fstatSync(fd, { bigint: true }))) throw new Error('The manifest changed while opening it.')
    const bytes = Buffer.allocUnsafe(Number(before.size))
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, Math.min(1024 * 1024, bytes.length - offset), offset)
      if (!count) throw new Error('The manifest changed while reading it.')
      offset += count
    }
    if (!same(fstatSync(fd, { bigint: true })) || !same(lstatSync(path, { bigint: true }))) throw new Error('The manifest changed while reading it.')
    return bytes
  } finally { closeSync(fd) }
}

/** Atomically replace one release's index after complete verification. */
export function indexManifest(db: Database.Database, expectedBtih: string, path: string): number {
  const files = inspectManifest(readLocalManifest(path), expectedBtih, false).files
  const hash = expectedBtih.toLowerCase()
  return db.transaction(() => {
    db.exec('CREATE INDEX IF NOT EXISTS releases_btih_nocase ON releases(btih COLLATE NOCASE)')
    const releases = db.prepare('SELECT btih FROM releases WHERE btih = ? COLLATE NOCASE LIMIT 2').all(hash)
    if (releases.length !== 1) throw new Error('Release absent or ambiguous in inventory.')
    db.exec(`CREATE TABLE IF NOT EXISTS manifest_files (
      btih TEXT NOT NULL, file_index INTEGER NOT NULL, size INTEGER NOT NULL, md5 TEXT,
      PRIMARY KEY (btih, file_index)
    ); CREATE INDEX IF NOT EXISTS manifest_files_md5 ON manifest_files(md5)`)
    db.prepare('DELETE FROM manifest_files WHERE btih = ?').run(hash)
    const insert = db.prepare('INSERT INTO manifest_files (btih, file_index, size, md5) VALUES (?, ?, ?, ?)')
    db.exec(`CREATE TABLE IF NOT EXISTS manifest_archives (
      btih TEXT NOT NULL, file_index INTEGER NOT NULL, path TEXT NOT NULL,
      PRIMARY KEY (btih, file_index)
    ); CREATE INDEX IF NOT EXISTS manifest_archives_path ON manifest_archives(btih, path);
    CREATE TABLE IF NOT EXISTS manifest_paths (
      btih TEXT NOT NULL, file_index INTEGER NOT NULL, path TEXT NOT NULL, basename TEXT NOT NULL,
      PRIMARY KEY (btih, file_index)
    ); CREATE INDEX IF NOT EXISTS manifest_paths_path ON manifest_paths(btih, path);
    CREATE INDEX IF NOT EXISTS manifest_paths_basename ON manifest_paths(btih, basename);
    CREATE TABLE IF NOT EXISTS manifest_metadata (
      btih TEXT NOT NULL, file_index INTEGER NOT NULL, name TEXT NOT NULL,
      PRIMARY KEY (btih, file_index)
    );`)
    db.prepare('DELETE FROM manifest_archives WHERE btih = ?').run(hash)
    db.prepare('DELETE FROM manifest_metadata WHERE btih = ?').run(hash)
    const insertArchive = db.prepare('INSERT INTO manifest_archives VALUES (?, ?, ?)')
    db.prepare('DELETE FROM manifest_paths WHERE btih = ?').run(hash)
    const insertPath = db.prepare('INSERT INTO manifest_paths VALUES (?, ?, ?, ?)')
    const insertMetadata = db.prepare('INSERT INTO manifest_metadata VALUES (?, ?, ?)')
    for (const file of files) {
      insert.run(hash, file.index, file.size, file.md5)
      if (file.archivePath) insertArchive.run(hash, file.index, file.archivePath)
      if (file.nativePath) insertPath.run(hash, file.index, file.nativePath, file.nativePath.split('/').at(-1))
      if (file.metadataName) insertMetadata.run(hash, file.index, file.metadataName)
    }
    initializeManifestLocations(db)
    db.prepare('INSERT OR REPLACE INTO manifest_locations VALUES (?, ?)').run(hash, resolve(path))
    return files.length
  })()
}

/** MD5 is a filename candidate only, not a verification of file contents. */
export function lookupManifestMd5(db: Database.Database, md5: string): ManifestMatch[] {
  if (!/^[a-f0-9]{32}$/i.test(md5)) throw new Error('Invalid MD5.')
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'manifest_files'").get()
  if (!exists) return []
  const sourced = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'release_sources'").get()
  return db.prepare(`SELECT f.btih, r.name, r.group_name AS "group", f.file_index AS "index", f.size, f.md5
    FROM manifest_files f JOIN releases r ON r.btih = f.btih COLLATE NOCASE
    ${sourced ? 'LEFT JOIN release_sources s ON s.btih = f.btih' : ''}
    WHERE f.md5 = ? AND r.is_metadata = 0 ${sourced ? 'AND COALESCE(s.obsolete, 0) = 0' : ''} ORDER BY r.name, f.file_index`).all(md5.toLowerCase()) as ManifestMatch[]
}

export function lookupManifestArchive(db: Database.Database, btih: string, path: string): ManifestMatch[] {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='manifest_archives'").get()) return []
  return db.prepare(`SELECT f.btih, r.name, r.group_name AS "group", f.file_index AS "index", f.size, f.md5
    FROM releases r JOIN manifest_archives a ON a.btih = r.btih COLLATE NOCASE
    JOIN manifest_files f ON f.btih = a.btih AND f.file_index = a.file_index
    WHERE a.btih = ? AND a.path = ? LIMIT 2`).all(btih, path) as ManifestMatch[]
}

export function lookupManifestPath(db: Database.Database, btih: string, path: string, basenameOnly = false): ManifestMatch[] {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='manifest_paths'").get()) return []
  return db.prepare(`SELECT f.btih, r.name, r.group_name AS "group", f.file_index AS "index", f.size, f.md5, p.path AS nativePath
    FROM manifest_paths p JOIN manifest_files f USING(btih, file_index) JOIN releases r ON r.btih = p.btih COLLATE NOCASE
    WHERE p.btih = ? AND ${basenameOnly ? 'p.basename' : 'p.path'} = ? LIMIT 2`).all(btih, path) as ManifestMatch[]
}

export function lookupUniqueManifestBasename(db: Database.Database, btih: string, name: string): ManifestMatch[] {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='manifest_paths'").get()) return []
  return db.prepare(`SELECT f.btih, r.name, r.group_name AS "group", f.file_index AS "index", f.size, f.md5, p.path AS nativePath
    FROM manifest_paths p JOIN manifest_files f USING(btih, file_index) JOIN releases r ON r.btih = p.btih COLLATE NOCASE
    LEFT JOIN release_sources s ON s.btih = p.btih
    WHERE p.btih = ? AND p.basename = ? AND COALESCE(s.obsolete, 0) = 0 LIMIT 2`).all(btih, name) as ManifestMatch[]
}

export function lookupManifestReleaseMd5(db: Database.Database, btih: string, md5: string): ManifestMatch[] {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='manifest_files'").get()) return []
  return db.prepare(`SELECT f.btih, r.name, r.group_name AS "group", f.file_index AS "index", f.size, f.md5
    FROM manifest_files f JOIN releases r ON r.btih = f.btih COLLATE NOCASE WHERE f.btih = ? AND f.md5 = ? LIMIT 2`).all(btih, md5) as ManifestMatch[]
}
