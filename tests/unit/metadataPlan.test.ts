// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openInventory } from '../../src/main/services/inventory'
import { classifyMetadataFile, isZlib3MapPart } from '../../src/main/services/metadataFormats'
import { planMetadata } from '../../src/main/services/metadataPlan'

const hash = (n: number) => n.toString(16).padStart(40, '0')
const mixed = (date: string) => `aa_derived_mirror_metadata_${date}.torrent`
const dump = (stem: string, start = '20240101T000000Z', end = '20260228T000000Z', format = 'jsonl.seekable.zst') =>
  `annas_archive_meta__aacid__${stem}__${start}--${end}.${format}.torrent`

describe('metadata setup discovery', () => {
  let db: ReturnType<typeof openInventory>
  beforeEach(() => { db = openInventory(':memory:') })
  afterEach(() => { db.close() })

  const add = (id: number, name: string, group: string, isMetadata = 1, obsolete = false) => {
    db.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, ?)').run(hash(id), name, group, isMetadata, 1024)
    if (obsolete) db.prepare('INSERT INTO release_sources VALUES (?, NULL, 1)').run(hash(id))
  }

  it('discovers one current mixed export by family/date without assuming a manifest layout', () => {
    add(1, mixed('20240501'), 'aa_derived_mirror_metadata', 0)
    add(2, mixed('20261001'), 'aa_derived_mirror_metadata', 0)
    add(3, mixed('20261101'), 'aa_derived_mirror_metadata', 0, true)
    add(4, mixed('20261301'), 'aa_derived_mirror_metadata', 0)
    add(5, mixed('20260230'), 'aa_derived_mirror_metadata', 0)
    add(6, 'unrelated-book-payload.torrent', 'aa_derived_mirror_metadata', 0)
    expect(planMetadata(db)).toEqual([
      expect.objectContaining({ btih: hash(2), name: mixed('20261001'), collection: 'Anna’s Archive books', mode: 'native', role: 'mixed', group: 'aa_derived_mirror_metadata', size: 1024 })
    ])
  })

  it('recognizes local mixed exports and refuses ambiguous current copies without falling back', () => {
    add(1, mixed('20260101'), 'aa_derived_mirror_metadata', 0)
    add(2, mixed('20260201'), 'local', 0)
    expect(planMetadata(db)).toMatchObject([{ btih: hash(2), role: 'mixed' }])
    add(3, mixed('20260201'), 'aa_derived_mirror_metadata', 0)
    expect(planMetadata(db)).toMatchObject([
      { btih: hash(2), role: 'mixed', mode: 'review', reason: expect.stringContaining('Conflicting') },
      { btih: hash(3), role: 'mixed', mode: 'review', reason: expect.stringContaining('Conflicting') }
    ])
    db.prepare('INSERT INTO release_sources VALUES (?, NULL, 1)').run(hash(3))
    expect(planMetadata(db)).toMatchObject([{ btih: hash(2), role: 'mixed' }])
  })

  it('can discover standalone compatible metadata by exact basename and flags, including local imports', () => {
    const entries = [
      { id: 1, group: 'other_metadata', name: 'aarecords__17.json.gz.torrent', mode: 'native', role: 'records', collection: 'Anna’s Archive books' },
      { id: 2, group: 'local', name: 'allthethings.libgenrs_fiction.00002.dat.gz.torrent', mode: 'source-table', role: 'records', collection: 'LibGen.rs fiction' },
      { id: 3, group: 'local', name: 'allthethings.libgenrs_updated.00100.dat.gz.torrent', mode: 'source-table', role: 'records', collection: 'LibGen.rs nonfiction' },
      { id: 4, group: 'local', name: 'allthethings.annas_archive_meta__aacid__zlib3_files.00000.dat.gz.torrent', mode: 'source-table', role: 'file-map', collection: 'Z-Library 3 file links' }
    ]
    for (const { id, group, name } of entries) add(id, name, group, group === 'local' ? 0 : 1)
    add(5, 'aarecords__18.json.gz.torrent', 'libgen_rs_non_fic', 0)
    add(6, entries[0].name, 'local', 0, true)
    expect(planMetadata(db)).toMatchObject([...entries].sort((a, b) => a.name.localeCompare(b.name)).map(({ id, ...entry }) => ({ ...entry, btih: hash(id) })))
    add(7, entries[0].name, 'local', 0)
    expect(planMetadata(db).some(({ name }) => name === entries[0].name)).toBe(false)
  })

  it('discovers record and file-map families by name, preserving their different roles as review-only', () => {
    const entries = [
      { stem: 'duxiu_records', group: 'duxiu', collection: 'DuXiu', role: 'records' },
      { stem: 'duxiu_files', group: 'duxiu', collection: 'DuXiu', role: 'file-map' },
      { stem: 'hathitrust_files', group: 'hathitrust', collection: 'HathiTrust', role: 'file-map' },
      { stem: 'ia2_records', group: 'ia', collection: 'Internet Archive', role: 'records' },
      { stem: 'ia2_acsmpdf_files', group: 'ia', collection: 'Internet Archive', role: 'file-map' },
      { stem: 'zlib3_records', group: 'zlib', collection: 'Z-Library', role: 'records' },
      { stem: 'zlib3_files', group: 'zlib', collection: 'Z-Library', role: 'file-map' },
      { stem: 'upload_records', group: 'upload', collection: 'Uploads', role: 'records' },
      { stem: 'new_library_records', group: 'other_metadata', collection: 'new_library', role: 'records' },
      { stem: 'new_library_files', group: 'local', collection: 'new_library', role: 'file-map' }
    ].map(({ stem, ...item }, i) => ({ ...item, id: i + 1, name: dump(stem) }))
    for (const { id, group, name } of [...entries].reverse()) add(id, name, group, group === 'local' ? 0 : 1)
    add(99, dump('bookpayload_records'), 'zlib', 0)
    expect(planMetadata(db)).toMatchObject([...entries].sort((a, b) => a.name.localeCompare(b.name)).map(({ id, ...entry }) => ({ ...entry, btih: hash(id), mode: 'review' })))
    for (const item of planMetadata(db)) expect(item.reason).toMatch(/unavailable for automatic import/i)
  })

  it('suppresses obsolete, duplicate and superseded dated raw windows, preserving independent windows', () => {
    const start = '20240101T000000Z', older = '20250101T000000Z', current = '20260228T000000Z'
    add(1, dump('duxiu_records', start, older, 'jsonl.zst'), 'duxiu')
    add(2, dump('duxiu_records', start, current), 'duxiu')
    add(3, dump('duxiu_records', start, '20260301T000000Z'), 'duxiu', 1, true)
    add(4, dump('duxiu_records', '20260302T000000Z', '20260303T000000Z'), 'duxiu')
    add(5, dump('duxiu_files', start, current), 'duxiu')
    expect(new Set(planMetadata(db).map(({ btih }) => btih))).toEqual(new Set([2, 4, 5].map(hash)))
    add(6, dump('duxiu_records', start, current), 'local', 0)
    expect(new Set(planMetadata(db).map(({ btih }) => btih))).toEqual(new Set([4, 5].map(hash)))
  })

  it('does not offer unsupported formats as automatic selections', () => {
    expect(planMetadata(db)).toEqual([])
    add(1, dump('gbooks_records'), 'gbooks')
    add(2, dump('worldcat'), 'worldcat')
    add(3, dump('nexusstc_records'), 'nexusstc')
    add(4, 'covers-2022-12.torrent', 'other_metadata')
    add(5, 'aarecords_journals__0.json.gz.torrent', 'other_metadata')
    add(6, dump('goodreads_records'), 'other_metadata')
    add(7, dump('magzdb_records'), 'magzdb')
    add(8, 'x-raw-reports.tar.gz.torrent', 'elsewhere')
    add(9, 'aarecords_metadata__0.json.gz.torrent', 'other_metadata')
    add(10, 'allthethings.annas_archive_meta__aacid__zlib3_files.00001.dat.gz.torrent', 'other_metadata')
    add(11, 'unknown-book-file.torrent', 'local', 0)
    add(12, 'annas_archive_data__aacid__x_files__20240101T000000Z--20260228T000000Z.torrent', 'local', 0)
    add(13, 'allthethings.annas_archive_meta__aacid__zlib3_files.00002.dat.gz.torrent', 'local', 0)
    const entries = planMetadata(db)
    expect(new Set(entries.map(({ btih }) => btih))).toEqual(new Set([8, 9, 10, 13].map(hash)))
    for (const entry of entries) expect(entry.mode).toBe('review')
    expect(entries.find(({ btih }) => btih === hash(13))?.role).toBe('file-map')
  })
})

describe('metadata file classification', () => {
  it('returns importer discriminants and collections for supported exact basenames', () => {
    for (const shard of [0, 1, 11, 17, 9999]) {
      for (const extension of ['json', 'json.gz', 'jsonl', 'jsonl.gz']) {
        expect(classifyMetadataFile(`aarecords__${shard}.${extension}`)).toEqual({ kind: 'aa', mode: 'native', role: 'records', collection: 'Anna’s Archive books' })
      }
    }
    for (const part of ['00000', '00003', '00109']) {
      expect(classifyMetadataFile(`allthethings.libgenrs_fiction.${part}.dat.gz`)).toEqual({ kind: 'libgen-fiction', mode: 'source-table', role: 'records', collection: 'LibGen.rs fiction' })
      expect(classifyMetadataFile(`allthethings.libgenrs_updated.${part}.dat.gz`)).toEqual({ kind: 'libgen-nonfiction', mode: 'source-table', role: 'records', collection: 'LibGen.rs nonfiction' })
    }
    expect(classifyMetadataFile('allthethings.annas_archive_meta__aacid__zlib3_files.00000.dat.gz')).toEqual({ kind: 'zlib3-map', mode: 'source-table', role: 'file-map', collection: 'Z-Library 3 file links' })
  })

  it('identifies unsupported map fragments without classifying them for import', () => {
    const base = 'allthethings.annas_archive_meta__aacid__zlib3_files.'
    for (const part of ['00000', '00001', '00100']) expect(isZlib3MapPart(`${base}${part}.dat.gz`)).toBe(true)
    for (const name of [`${base}0.dat.gz`, `${base}00000.dat.gz\n`, `${base}00000.schema.gz`, `mariadb/${base}00000.dat.gz`]) expect(isZlib3MapPart(name)).toBe(false)
    expect(classifyMetadataFile(`${base}00001.dat.gz`)).toBeUndefined()
  })

  it('does not normalize paths, arbitrary gzip, related table names, or unsupported parts', () => {
    for (const name of [
      '', 'aarecords__00.json.gz', 'aarecords__10000.json.gz', 'aarecords__-1.json.gz', 'aarecords__0.mapping.json.gz', 'aarecords__0.json.gz\n', 'aarecords__0.json.gz.torrent', 'elasticsearch/aarecords__0.json.gz', 'elasticsearch\\aarecords__0.json.gz', 'aarecords_journals__0.json.gz', 'aarecords_metadata__0.json.gz',
      'allthethings.libgenrs_fiction.00000.dat.gz.exe', 'allthethings.libgenrs_fiction.0.dat.gz', 'allthethings.libgenrs_updated.00000.schema.gz', 'allthethings.libgenrs_authors.00000.dat.gz', 'allthethings.annas_archive_meta__aacid__zlib3_files.00001.dat.gz', 'allthethings.annas_archive_meta__aacid__zlib3_records.00000.dat.gz', dump('duxiu_records')
    ]) expect(classifyMetadataFile(name), name).toBeUndefined()
  })
})
