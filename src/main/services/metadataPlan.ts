import type Database from 'better-sqlite3'
import type { SetupSource } from '../../shared/databaseSetup'
import { classifyMetadataFile, isZlib3MapPart, type MetadataRole } from './metadataFormats'

export { classifyMetadataFile } from './metadataFormats'

export type MetadataPlanEntry = SetupSource & {
  role: MetadataRole | 'mixed' | 'unknown'
  group: string
  size: number
}

interface Release {
  btih: string
  name: string
  group: string
  isMetadata: number
  size: number
}

const MIXED_GROUP = 'aa_derived_mirror_metadata'
const MIXED_RELEASE = /^aa_derived_mirror_metadata_([0-9]{8})\.torrent$/
const RAW_PREFIX = 'annas_archive_meta__aacid__'
const RAW_RELEASE = /^annas_archive_meta__aacid__([a-z0-9_]+)__([0-9]{8}T[0-9]{6}Z)--([a-zA-Z0-9]+)\.[a-z0-9.]+\.torrent$/

const excludedGroups = new Set(['gbooks', 'worldcat', 'magzdb', 'nexusstc', 'scihub', 'aa_magazines', 'libgen_li_magazines'])
// Recognized cover, periodical/article and bibliographic-only datasets. Other
// unfamiliar metadata is discoverable, but is never an automatic importer input.
const excludedName = /(?:^|[_.-])(?:covers?|thumbs?|journals?|articles?|magzdb|newsarch_magz|nexusstc|scihub|worldcat|gbooks|isbndb|isbngrp|cerlalc|goodreads)(?:[_.-]|$)/i

const rawCollections: Readonly<Record<string, string>> = {
  duxiu: 'DuXiu', hathitrust: 'HathiTrust', ia2: 'Internet Archive', zlib3: 'Z-Library', upload: 'Uploads'
}

function validDate(value: string): boolean {
  if (!/^[0-9]{8}$/.test(value)) return false
  const iso = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`
  const ms = Date.parse(iso)
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === iso
}

function validStamp(value: string): boolean {
  return /^[0-9]{8}T(?:[01][0-9]|2[0-3])[0-5][0-9][0-5][0-9]Z$/.test(value) && validDate(value.slice(0, 8))
}

function candidates(db: Database.Database): Release[] {
  return db.prepare(`SELECT r.btih, r.name, r.group_name AS "group", r.is_metadata AS isMetadata, r.data_size AS size
    FROM releases r LEFT JOIN release_sources s USING(btih)
    WHERE (r.is_metadata = 1 OR r.group_name IN (?, 'local')) AND COALESCE(s.obsolete, 0) = 0
    ORDER BY r.name, r.btih`).all(MIXED_GROUP) as Release[]
}

function entry(release: Release, classification: Pick<MetadataPlanEntry, 'collection' | 'mode' | 'role' | 'reason'>): MetadataPlanEntry {
  const { btih, name, group, size } = release
  return { btih, name, group, size, ...classification }
}

function excluded({ name, group }: Release): boolean {
  return excludedGroups.has(group.toLowerCase()) || excludedName.test(name)
}

interface RawDescriptor {
  stem: string
  start: string
  end: string
}

function rawDescriptor(name: string): RawDescriptor | undefined {
  const match = RAW_RELEASE.exec(name)
  if (!match) return undefined
  const [, stem, start, end] = match
  return { stem, start, end }
}

function rawEntry(release: Release, descriptor: RawDescriptor): MetadataPlanEntry {
  const stem = descriptor.stem
  const role = stem.endsWith('_records') ? 'records' : stem.endsWith('_files') ? 'file-map' : 'unknown'
  const family = stem.replace(/_(?:acsmpdf_)?(?:records|files)$/, '')
  const collection = Object.hasOwn(rawCollections, family) ? rawCollections[family] : family
  return entry(release, {
    collection, mode: 'review', role,
    reason: role === 'file-map' ? `File mapping (${stem}), not a catalog record import. Raw layout unverified; unavailable for automatic import.`
      : role === 'records' ? `Raw ${stem} records; no verified parser for this release layout. Unavailable for automatic import.`
        : `Unverified metadata collection (${stem}); unavailable for automatic import.`
  })
}

interface DatedRaw { release: Release; descriptor: RawDescriptor }

/** Suppress a dated dump if another current dump of that same kind covers its entire time range.
 * Distinct disjoint windows may be independent releases. Duplicate live windows are ambiguous,
 * regardless of compression or group, so do not pick an arbitrary hash. */
function currentRaw(rows: DatedRaw[]): DatedRaw[] {
  const windows = new Map<string, DatedRaw[]>()
  for (const row of rows) {
    const { start, end, stem } = row.descriptor
    if (!validStamp(start) || !validStamp(end) || end < start) continue
    const family = windows.get(stem) ?? []
    family.push(row)
    windows.set(stem, family)
  }
  const suppressed = new Set<DatedRaw>()
  for (const family of windows.values()) {
    family.sort((a, b) => b.descriptor.end.localeCompare(a.descriptor.end) || a.descriptor.start.localeCompare(b.descriptor.start))
    let earliestStart: string | undefined
    for (let i = 0; i < family.length; i++) {
      const row = family[i]
      const { start, end } = row.descriptor
      const covered = earliestStart !== undefined && start >= earliestStart
      // Do not select either copy of an identical interval (the first would
      // otherwise be selected before seeing the others).
      const next = family[i + 1]?.descriptor
      if (covered || (next?.start === start && next.end === end)) suppressed.add(row)
      if (earliestStart === undefined || start < earliestStart) earliestStart = start
    }
  }
  return rows.filter((row) => !suppressed.has(row))
}

/** Discover metadata descriptors only; the inventory does not prove the manifest's
 * contents or the payload's schema. Review entries are never automatic inputs. */
export function planMetadata(db: Database.Database): MetadataPlanEntry[] {
  const rows = candidates(db).filter((release) => !excluded(release) && /^[a-f0-9]{40}$/i.test(release.btih))
  const counts = new Map<string, number>()
  for (const { name } of rows) counts.set(name, (counts.get(name) ?? 0) + 1)

  const native: MetadataPlanEntry[] = []
  const review: MetadataPlanEntry[] = []
  const raw: DatedRaw[] = []
  let latestMixed: Release | undefined
  for (const release of rows) {
    const { name, group, isMetadata } = release
    // The inventory marks the mixed export as non-metadata; its exact family
    // and dated name distinguish it from book payload releases.
    const mixedDate = name.endsWith('.torrent') && MIXED_RELEASE.exec(name)?.[1]
    if (mixedDate && validDate(mixedDate)) {
      if (!latestMixed || name > latestMixed.name) latestMixed = release
      continue
    }
    if (!isMetadata && group !== 'local') continue
    const basename = name.endsWith('.torrent') ? name.slice(0, -'.torrent'.length) : ''
    const file = classifyMetadataFile(basename)
    if (file) {
      if (counts.get(name) === 1) native.push(entry(release, {
        collection: file.collection, mode: file.mode, role: file.role,
        reason: file.role === 'file-map' ? 'Gzip CSV file map; links existing catalog records, does not import books.'
          : 'Known metadata basename; verify the manifest and parser layout before importing records.'
      }))
      continue
    }
    if (isZlib3MapPart(basename)) {
      review.push(entry(release, {
        collection: 'Z-Library 3 file links', mode: 'review', role: 'file-map',
        reason: 'Z-Library 3 file-map fragment; the importer does not merge multiple parts.'
      }))
      continue
    }
    const descriptor = rawDescriptor(name)
    if (descriptor) {
      raw.push({ release, descriptor })
    } else if (isMetadata && counts.get(name) === 1) {
      review.push(entry(release, {
        collection: group || 'Unclassified metadata', mode: 'review', role: 'unknown',
        reason: 'Inventory marks this as metadata, but no supported format is recognized; unavailable for automatic import.'
      }))
    } else if (group === 'local' && name.startsWith(RAW_PREFIX) && counts.get(name) === 1) {
      review.push(entry(release, {
        collection: 'Unclassified metadata', mode: 'review', role: 'unknown', reason: 'Raw metadata filename; unrecognized release layout.'
      }))
    }
  }

  for (const { release, descriptor } of currentRaw(raw)) {
    if (counts.get(release.name) === 1) review.push(rawEntry(release, descriptor))
  }

  // The newest live date may be conflicting. Fail closed instead of choosing a
  // random copy or falling back to an older, superseded snapshot.
  if (latestMixed) {
    const { name: currentName } = latestMixed
    if (counts.get(currentName) === 1) {
      native.unshift(entry(latestMixed, {
        collection: 'Anna’s Archive books', mode: 'native', role: 'mixed',
        reason: 'Current mixed metadata release; inspect its manifest and select only supported record shards or file maps, never the entire torrent.'
      }))
    } else {
      for (const release of rows.filter(({ name }) => name === currentName)) {
        review.push(entry(release, {
          collection: 'Anna’s Archive books', mode: 'review', role: 'mixed',
          reason: 'Conflicting current mixed release hashes; unavailable for automatic import.'
        }))
      }
    }
  }
  review.sort((a, b) => a.name.localeCompare(b.name) || a.btih.localeCompare(b.btih))
  return [...native, ...review]
}
