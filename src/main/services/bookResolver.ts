import type Database from 'better-sqlite3'
import { normalizePaths } from './catalogSources'
import { lookupManifestArchive, lookupManifestMd5, lookupManifestPath, lookupManifestReleaseMd5, lookupUniqueManifestBasename, type ArchiveMatch, type ManifestMatch } from './manifestIndex'
import { getZlib3FileMapping } from './zlib3Mapping'
import { createReleaseLookup } from './releaseLookup'
import { bookArchiveFormat } from './bookArchiveFormat'

function safePath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 1024 && value.length > 0 && !/[:\\\x00-\x1f\x7f]/u.test(value) && value.split('/').every((part) => part && part !== '.' && part !== '..')
}

function mappedFiles(inventory: Database.Database, paths: ReturnType<typeof normalizePaths>, md5: string): (ManifestMatch | ArchiveMatch)[] {
  const matches = new Map<string, ManifestMatch | ArchiveMatch>()
  const lookup = createReleaseLookup(inventory)
  for (const hint of paths) {
    const { file_level1: path, file_level2: member } = hint
    const release = lookup(hint)
    if (!release) continue
    if (path === undefined && member === undefined) {
      for (const match of lookupManifestReleaseMd5(inventory, release.btih, md5)) matches.set(`${match.btih}:${match.index}`, match)
    } else if (typeof path === 'string' && member === undefined && safePath(path.replace(/^\.\//, ''))) {
      const normalized = path.replace(/^\.\//, '')
      for (const match of lookupManifestPath(inventory, release.btih, normalized, !normalized.includes('/'))) {
        if (!match.md5 || match.md5 === md5) matches.set(`${match.btih}:${match.index}`, match)
      }
    } else if (safePath(path) && bookArchiveFormat(path) && safePath(member)) {
      for (const match of lookupManifestArchive(inventory, release.btih, path)) {
        matches.set(JSON.stringify([match.btih, match.index, member]), { ...match, archivePath: path, member })
      }
    }
  }
  return [...matches.values()]
}

export interface BookResolution {
  /** Exact mapped files or hash-named files; payload bytes are not yet verified. */
  candidates: (ManifestMatch | ArchiveMatch)[]
  /** More than one current inventory file matched; no candidate is selected. */
  ambiguous: boolean
}

export function resolveBookCandidates(catalog: Database.Database, inventory: Database.Database, bookId: string): BookResolution {
  const book = catalog.prepare('SELECT id, paths FROM books WHERE id = ?').get(bookId) as { id: string; paths: string } | undefined
  if (!book) return { candidates: [], ambiguous: false }
  const zlib = getZlib3FileMapping(catalog, book.id)
  if (zlib) {
    const candidates = lookupUniqueManifestBasename(inventory, zlib.btih, zlib.filename)
    return { candidates, ambiguous: candidates.length > 1 }
  }
  const md5 = bookMd5(book.id)
  if (!md5) return { candidates: [], ambiguous: false }
  if (book.paths.length > 1024 * 1024) return { candidates: [], ambiguous: false }
  let raw: unknown
  try { raw = JSON.parse(book.paths || '[]') } catch { return { candidates: [], ambiguous: false } }
  if (typeof raw === 'string') raw = [raw]
  if (!Array.isArray(raw) || raw.length > 128) return { candidates: [], ambiguous: false }
  const hints = normalizePaths(raw)
  // A declared mapping must resolve inside its release; it is not permission
  // to select a same-digest filename in another, unrelated torrent.
  const candidates = raw.length ? mappedFiles(inventory, hints, md5) : lookupManifestMd5(inventory, md5)
  return { candidates, ambiguous: candidates.length > 1 }
}

export function bookMd5(id: string): string | null {
  const match = /^(?:md5:)?([a-f0-9]{32})$/i.exec(id)
  return match?.[0] === id ? match[1].toLowerCase() : null
}
