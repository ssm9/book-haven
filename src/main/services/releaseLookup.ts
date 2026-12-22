import type Database from 'better-sqlite3'
import { RELEASE_ORIGINAL_URL_SQL } from './inventory'
import { SETUP_MANIFEST_ORIGIN, setupManifestOriginalUrl } from './setupFetch'

export interface ReleaseHint { torrent_path: string; collection?: string; btih?: string }
interface ReleaseRow { btih: string; name: string; group: string; url: string | null; obsolete: number; isMetadata: number }
const hashPattern = /^[a-f0-9]{40}$/
const sourceStarts = new Set(['managed_by_aa', 'other_aa', 'external'])

export function validReleasePath(path: string): boolean {
  return path.length <= 1024 && path.endsWith('.torrent') && !/[\\:?#%\x00-\x1f\x7f]/u.test(path) &&
    path.split('/').every((part) => part && part !== '.' && part !== '..')
}

export type BindRelease = (hint: ReleaseHint) => ReleaseHint

/** Persist a source's collection and hash at import when the current inventory agrees. */
export function createReleaseBinder(db: Database.Database): BindRelease {
  const lookup = createReleaseLookup(db)
  const cache = new Map<string, ReleaseRow | undefined>()
  return (hint) => {
    const key = JSON.stringify([hint.torrent_path, hint.collection, hint.btih])
    if (!cache.has(key)) {
      if (cache.size >= 4096) cache.clear()
      cache.set(key, lookup(hint))
    }
    const release = cache.get(key)
    return release ? { ...hint, collection: release.group || hint.collection, btih: release.btih } : hint
  }
}

/** Resolve the same release for manifest retrieval and file lookup. Never broaden a scoped hint. */
export function createReleaseLookup(db: Database.Database): (hint: ReleaseHint) => ReleaseRow | undefined {
  const sql = `SELECT r.btih,r.name,r.group_name AS "group",s.url,COALESCE(s.obsolete,0) AS obsolete,r.is_metadata AS isMetadata
    FROM releases r LEFT JOIN release_sources s USING(btih) WHERE `
  const byHash = db.prepare(`${sql}r.btih=? LIMIT 2`)
  const byName = db.prepare(`${sql}r.name=? LIMIT 2`)
  const byGroup = db.prepare(`${sql}r.name=? AND r.group_name=? LIMIT 2`)
  const byUrl = db.prepare(`${sql}${RELEASE_ORIGINAL_URL_SQL}=? LIMIT 2`)
  const exactUrl = db.prepare(`${sql}r.btih=? AND ${RELEASE_ORIGINAL_URL_SQL}=? LIMIT 2`)
  const unique = (rows: ReleaseRow[], hint: ReleaseHint): ReleaseRow | undefined => {
    const row = rows[0]
    return rows.length === 1 && !row.obsolete && !row.isMetadata && hashPattern.test(row.btih) &&
      (!hint.collection || row.group === hint.collection) && (!hint.btih || row.btih === hint.btih) ? row : undefined
  }
  return (hint) => {
    const { torrent_path: path, collection, btih } = hint
    if (!validReleasePath(path) || collection === '' || (btih !== undefined && !hashPattern.test(btih))) return undefined
    const parts = path.split('/')
    const name = parts.at(-1)!
    if (parts.length === 3 && sourceStarts.has(parts[0])) {
      const url = SETUP_MANIFEST_ORIGIN + path
      if (!setupManifestOriginalUrl(url)) return undefined
      if (btih) {
        const row = unique(byHash.all(btih) as ReleaseRow[], hint)
        if (!row) return undefined
        return exactUrl.get(btih, url) || (!row.url && row.name === name && row.group === parts[1]) ? row : undefined
      }
      const rows = byUrl.all(url) as ReleaseRow[]
      if (rows.length) return unique(rows, hint)
      if (collection === parts[1]) {
        const row = unique(byGroup.all(name, collection) as ReleaseRow[], hint)
        return row && !row.url ? row : undefined
      }
      return undefined
    }
    if (parts.length === 2 && (!collection || collection === parts[0])) {
      const scoped = { ...hint, collection: parts[0] }
      if (btih) {
        const row = unique(byHash.all(btih) as ReleaseRow[], scoped)
        return row?.name === name ? row : undefined
      }
      return unique(byGroup.all(name, parts[0]) as ReleaseRow[], scoped)
    }
    if (parts.length !== 1) return undefined
    if (btih) {
      const row = unique(byHash.all(btih) as ReleaseRow[], hint)
      return row?.name === name ? row : undefined
    }
    return unique((collection ? byGroup.all(name, collection) : byName.all(name)) as ReleaseRow[], hint)
  }
}
