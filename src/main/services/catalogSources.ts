import type { ReleaseHint } from './releaseLookup'

const families: Record<string, string> = {
  zlib: 'Z-Library', zlib3: 'Z-Library', aac_zlib3: 'Z-Library',
  duxiu: 'DuXiu', aac_duxiu: 'DuXiu',
  ia: 'Internet Archive', ia2: 'Internet Archive', aac_ia2: 'Internet Archive',
  hathitrust: 'HathiTrust', aac_hathitrust: 'HathiTrust',
  libgen_rs_fic: 'LibGen.rs fiction', libgen_rs_non_fic: 'LibGen.rs nonfiction',
  libgenrs_fiction: 'LibGen.rs fiction', libgenrs_updated: 'LibGen.rs nonfiction', libgen_li: 'LibGen.li', libgen_li_fic: 'LibGen.li fiction', libgen_li_non_fic: 'LibGen.li nonfiction'
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function collectionFor(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 100) return undefined
  return Object.hasOwn(families, value.toLowerCase()) ? families[value.toLowerCase()] : undefined
}

function pathField(value: unknown): string | undefined {
  return value == null ? undefined : (bounded(value) ?? '')
}

interface BookPath extends ReleaseHint { file_level1?: string; file_level2?: string }

function bounded(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 ? value : undefined
}

export function normalizePaths(paths: unknown): BookPath[] {
  if (!Array.isArray(paths)) return []
  const result: BookPath[] = []
  for (const item of paths.slice(0, 128)) {
    const row = object(item)
    const torrent_path = bounded(typeof item === 'string' ? item : row.torrent_path)
    if (torrent_path) result.push({ torrent_path, file_level1: pathField(row.file_level1 === '' ? undefined : row.file_level1),
      file_level2: pathField(row.file_level2 === '' ? undefined : row.file_level2),
      collection: pathField(row.collection === '' ? undefined : row.collection), btih: pathField(row.btih)?.toLowerCase() })
  }
  return result
}

/** Supplement named releases with hash-bound file references, never infer a match from title or ISBN. */
export function nativeCatalogSources(src: Record<string, unknown>, data: Record<string, unknown>, md5: string | null): { paths: string; collections: string[] } {
  const groups = new Set(['Anna’s Archive books'])
  const raw = [object(src.additional_SLOW_DATA_IMPORTS_FOR_DUMPS).torrent_paths, object(src.additional_SLOW_DATA_IMPORTS).torrent_paths,
    object(src.additional).torrent_paths, src.torrent_paths, data.torrent_paths, object(data.classifications_unified).torrent]
  const paths = raw.map(normalizePaths).find((value) => value.length) ?? []
  for (const path of paths) {
    const collection = collectionFor(path.collection)
    if (collection) groups.add(collection)
  }
  if (md5 && Array.isArray(src.source_records)) {
    const fileRefs = new Map<string, Set<string>>()
    for (const item of src.source_records.slice(0, 128)) {
      const source = object(item), row = object(source.source_record)
      const hash = row.md5 ?? (row.requested_key === 'md5' ? row.requested_value : undefined)
      if (typeof hash !== 'string' || hash.toLowerCase() !== md5) continue
      const collection = collectionFor(source.source_type)
      if (collection) groups.add(collection)
      const children = [row.aac_file, row.aa_ia_file, row.duxiu_file, { aacid: row.file_aacid, data_folder: row.file_data_folder }]
      if (source.source_type === 'aac_upload' && Array.isArray(row.files)) children.push(...row.files.slice(0, 128))
      for (const item of children) {
        const child = object(item), filename = bounded(child.aacid), folder = bounded(child.data_folder)
        const hash = child.md5 ?? object(child.metadata).md5
        if (!filename || !folder || (hash !== undefined && hash !== null && hash !== '' && (typeof hash !== 'string' || hash.toLowerCase() !== md5))) continue
        const release = `${folder.replace(/\.torrent$/, '')}.torrent`
        const found = fileRefs.get(release) ?? new Set()
        found.add(filename)
        fileRefs.set(release, found)
      }
    }
    for (const entry of paths) {
      const candidates = fileRefs.get(entry.torrent_path)
      if (!entry.file_level1 && !entry.file_level2 && candidates?.size === 1) entry.file_level1 = [...candidates][0]
    }
  }
  return { paths: JSON.stringify(paths), collections: [...groups] }
}

export function mergeCatalogPaths(previous: string, incoming: string): string {
  if (previous === incoming || previous === '[]') return incoming
  if (incoming === '[]') return previous
  try {
    const paths = new Map<string, BookPath>()
    for (const path of [...normalizePaths(JSON.parse(previous)), ...normalizePaths(JSON.parse(incoming))]) {
      paths.set(JSON.stringify(path), path)
    }
    const merged = [...paths.values()]
    // Re-import can add a verified hash to an earlier name-only hint. Retain
    // other scopes, but don't let the old hint drift to a replacement torrent.
    const sameFile = (a: BookPath, b: BookPath): boolean => a.torrent_path === b.torrent_path && a.file_level1 === b.file_level1 && a.file_level2 === b.file_level2
    const bound = merged.filter(({ btih }) => !!btih && /^[a-f0-9]{40}$/.test(btih))
    return JSON.stringify(merged.filter((path) => path.btih || !bound.some((other) => sameFile(path, other) && (!path.collection || path.collection === other.collection))).slice(0, 128))
  } catch { return incoming }
}
