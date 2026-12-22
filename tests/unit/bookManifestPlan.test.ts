// @vitest-environment node
import type Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { catalogManifestScanPending, createBookManifestHintRecorder, planBookManifests, planCatalogManifests, recordBookManifestHints } from '../../src/main/services/bookManifestPlan'
import { openCatalog } from '../../src/main/services/catalog'
import { openInventory } from '../../src/main/services/inventory'

const ORIGIN = 'https://annas-archive.gl/dyn/small_file/torrents/'
const REPLAY = 'https://web.archive.org/web/20261210000000id_/'
const HASH = (n: number): string => n.toString(16).padStart(40, '0')
let catalog: Database.Database, inventory: Database.Database

beforeEach(() => {
  catalog = openCatalog(':memory:')
  inventory = openInventory(':memory:')
})
afterEach(() => { catalog.close(); inventory.close() })

function book(id: string, paths: unknown): void {
  catalog.prepare(`INSERT INTO books VALUES (?, '', '', '', '', '', '', ?)`).run(id, JSON.stringify(paths))
}
function release(n: number, name: string, { url = `${ORIGIN}external/group/${name}`, obsolete = false, metadata = false } = {}) {
  const btih = HASH(n)
  inventory.prepare(`INSERT INTO releases VALUES (?, ?, 'group', ?, 12)`).run(btih, name, Number(metadata))
  inventory.prepare(`INSERT INTO release_sources VALUES (?, ?, ?)`).run(btih, url, Number(obsolete))
  return { btih, name, url }
}

describe('book manifest source planning', () => {
  it('uses current, unindexed, allowlisted exact mappings in record order, with no collection guesses', () => {
    const chosen = release(1, 'target.torrent')
    const alternate = release(2, 'second.torrent')
    release(3, 'old.torrent', { obsolete: true })
    release(4, 'metadata.torrent', { metadata: true })
    release(5, 'bad.torrent', { url: 'https://example.com/bad.torrent' })
    release(6, 'indexed.torrent')
    release(7, 'unrelated.torrent')
    inventory.exec('CREATE TABLE manifest_files (btih TEXT, file_index INTEGER, PRIMARY KEY (btih, file_index))')
    inventory.prepare('INSERT INTO manifest_files VALUES (?, 1)').run(HASH(6))
    book('book', ['old.torrent', 'indexed.torrent', '../../unrelated.torrent', 'metadata.torrent', 'bad.torrent',
      { torrent_path: 'target.torrent', file_level1: 'thing.zip' }, 'target.torrent', 'second.torrent'])
    book('no-hints', [{ collection: 'LibGen.rs fiction' }])
    expect(planBookManifests(catalog, inventory, 'book')).toEqual([chosen, alternate])
    expect(planBookManifests(catalog, inventory, 'book', 1)).toEqual([chosen])
    expect(planBookManifests(catalog, inventory, 'no-hints')).toEqual([])
    expect(planBookManifests(catalog, inventory, 'missing')).toEqual([])
  })

  it('uses the exact original URL of qualified paths even when basenames collide', () => {
    const url = `${ORIGIN}managed_by_aa/zlib/shared.torrent`
    release(1, 'shared.torrent')
    const chosen = release(2, 'shared.torrent', { url: `${REPLAY}${url}` })
    book('mapped', ['shared.torrent', 'zlib/shared.torrent', 'managed_by_aa/zlib/shared.torrent'])
    book('ambiguous', ['shared.torrent', 'zlib/shared.torrent'])
    book('wrong', ['managed_by_aa/wrong/shared.torrent'])
    expect(planBookManifests(catalog, inventory, 'mapped')).toEqual([chosen])
    expect(planBookManifests(catalog, inventory, 'ambiguous')).toEqual([])
    expect(planBookManifests(catalog, inventory, 'wrong')).toEqual([])
    release(3, 'duplicate.torrent', { url })
    expect(planBookManifests(catalog, inventory, 'mapped')).toEqual([])
  })

  it('retains collection and hash scopes in both individual and bulk discovery', () => {
    const rs = release(1, 'shared.torrent', { url: `${ORIGIN}external/libgen_rs_fic/shared.torrent` })
    const li = release(2, 'shared.torrent', { url: `${ORIGIN}external/libgen_li_fic/shared.torrent` })
    const group = inventory.prepare('UPDATE releases SET group_name=? WHERE btih=?')
    group.run('libgen_rs_fic', rs.btih); group.run('libgen_li_fic', li.btih)
    const hints = [{ torrent_path: 'shared.torrent', collection: 'libgen_rs_fic', btih: rs.btih },
      { torrent_path: 'shared.torrent', collection: 'libgen_li_fic', btih: li.btih }]
    book('scoped', hints)
    recordBookManifestHints(catalog, JSON.stringify(hints))
    expect(planBookManifests(catalog, inventory, 'scoped')).toEqual([rs, li])
    expect(planCatalogManifests(catalog, inventory)).toEqual([rs, li])
    inventory.prepare('DELETE FROM releases WHERE btih=?').run(rs.btih)
    const replacement = release(3, 'shared.torrent', { url: rs.url })
    group.run('libgen_rs_fic', replacement.btih)
    expect(planBookManifests(catalog, inventory, 'scoped')).toEqual([li])
    expect(planCatalogManifests(catalog, inventory)).toEqual([li])
  })

  it('does not let large mappings exceed the small per-book cap', () => {
    const rows = Array.from({ length: 12 }, (_, i) => release(i, `release-${i}.torrent`))
    book('book', rows.map(({ name }) => name))
    expect(planBookManifests(catalog, inventory, 'book', 100)).toEqual(rows.slice(0, 8))
  })
})

describe('catalog manifest source planning', () => {
  it('records deduplicated exact hints and caps the batch at 100', () => {
    const rows = Array.from({ length: 104 }, (_, i) => release(i, `release-${i}.torrent`))
    const record = createBookManifestHintRecorder(catalog)
    record(JSON.stringify(rows.map(({ name }) => ({ torrent_path: name }))))
    recordBookManifestHints(catalog, JSON.stringify(rows.map(({ name }) => name)))
    release(106, 'unrelated.torrent')
    expect(catalogManifestScanPending(catalog)).toBe(true)
    expect(planCatalogManifests(catalog, inventory, 200)).toEqual(rows.slice(0, 100))
    expect(catalogManifestScanPending(catalog)).toBe(true)
    expect(planCatalogManifests(catalog, inventory)).toEqual(rows.slice(100))
    expect(catalogManifestScanPending(catalog)).toBe(false)
  })

  it('discovers legacy paths in bounded passes without requiring any new imports', () => {
    const chosen = release(1, 'target.torrent')
    const insertRows = catalog.transaction(() => {
      for (let i = 0; i < 270; i++) book(`${i}`, [])
      book('old-import', ['target.torrent'])
    })
    insertRows()
    expect(planCatalogManifests(catalog, inventory)).toEqual([])
    expect(catalogManifestScanPending(catalog)).toBe(true)
    expect(planCatalogManifests(catalog, inventory)).toEqual([chosen])
    expect(catalogManifestScanPending(catalog)).toBe(false)
  })
})
