// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type Database from 'better-sqlite3'
import { openCatalog } from '../../src/main/services/catalog'
import { openInventory } from '../../src/main/services/inventory'
import { resolveBookCandidates } from '../../src/main/services/bookResolver'

const md5 = 'abcdef0123456789abcdef0123456789'
const first = '1'.repeat(40)
const second = '2'.repeat(40)
let catalog: Database.Database
let inventory: Database.Database

function addBook(id: string): void {
  catalog.prepare('INSERT INTO books VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, 'title', 'author', '', '', '', '', '[]')
}

function addRelease(btih: string, name: string): void {
  inventory.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, ?)').run(btih, name, 'group', 0, 100)
}

function createIndex(): void {
  inventory.exec(`CREATE TABLE manifest_files (btih TEXT NOT NULL, file_index INTEGER NOT NULL,
    size INTEGER NOT NULL, md5 TEXT, PRIMARY KEY (btih, file_index));
    CREATE INDEX manifest_files_md5 ON manifest_files(md5)`)
}

beforeEach(() => {
  catalog = openCatalog(':memory:')
  inventory = openInventory(':memory:')
})
afterEach(() => { catalog.close(); inventory.close() })

describe('book manifest candidate resolution', () => {
  it('returns no candidates when the manifest index or catalog record is absent', () => {
    addBook(md5)
    expect(resolveBookCandidates(catalog, inventory, md5)).toEqual({ candidates: [], ambiguous: false })
    createIndex()
    addRelease(first, 'first')
    inventory.prepare('INSERT INTO manifest_files VALUES (?, ?, ?, ?)').run(first, 1, 12, md5)
    expect(resolveBookCandidates(catalog, inventory, `md5:${md5}`)).toEqual({ candidates: [], ambiguous: false })
  })

  it('matches exact raw or prefixed record IDs case-insensitively against indexed filename hashes', () => {
    const raw = md5.toUpperCase()
    const prefixed = `MD5:${md5}`
    addBook(raw); addBook(prefixed)
    addRelease(first.toUpperCase(), 'first')
    createIndex()
    inventory.prepare('INSERT INTO manifest_files VALUES (?, ?, ?, ?)').run(first, 3, 42, md5)
    const result = { candidates: [{ btih: first, name: 'first', group: 'group', index: 3, size: 42, md5 }], ambiguous: false }
    expect(resolveBookCandidates(catalog, inventory, raw)).toEqual(result)
    expect(resolveBookCandidates(catalog, inventory, prefixed)).toEqual(result)
    // The book lookup itself must be exact, not a case-insensitive or prefix search.
    expect(resolveBookCandidates(catalog, inventory, md5)).toEqual({ candidates: [], ambiguous: false })
  })

  it('keeps every match, including multiple files in one release, without selecting one', () => {
    addBook(md5); addRelease(first, 'first'); addRelease(second, 'second'); createIndex()
    const insert = inventory.prepare('INSERT INTO manifest_files VALUES (?, ?, ?, ?)')
    insert.run(first, 1, 10, md5); insert.run(first, 2, 20, md5); insert.run(second, 1, 30, md5)
    insert.run(second, 2, 40, '0'.repeat(32)); insert.run(second, 3, 50, null)
    expect(resolveBookCandidates(catalog, inventory, md5)).toEqual({
      candidates: [
        { btih: first, name: 'first', group: 'group', index: 1, size: 10, md5 },
        { btih: first, name: 'first', group: 'group', index: 2, size: 20, md5 },
        { btih: second, name: 'second', group: 'group', index: 1, size: 30, md5 }
      ],
      ambiguous: true
    })
  })

  it('rejects identifiers that are not exactly a supported MD5 record ID', () => {
    createIndex(); addRelease(first, 'first')
    inventory.prepare('INSERT INTO manifest_files VALUES (?, ?, ?, ?)').run(first, 1, 12, md5)
    for (const id of [` ${md5}`, `${md5}\n`, `${md5}0`, md5.slice(1), `sha1:${md5}`,
      `prefix${md5}`, `md5:${md5}:extra`, `md5:${'z'.repeat(32)}`, "' OR 1=1 --"]) {
      addBook(id)
      expect(resolveBookCandidates(catalog, inventory, id)).toEqual({ candidates: [], ambiguous: false })
    }
  })

  it('scopes identical release and file names by collection and pins the import to an infohash', () => {
    addBook(md5); createIndex()
    const add = inventory.prepare('INSERT INTO releases VALUES (?, ?, ?, 0, 100)')
    add.run(first, 'f_1000.torrent', 'libgen_rs_fic'); add.run(second, 'f_1000.torrent', 'libgen_li_fic')
    const files = inventory.prepare('INSERT INTO manifest_files VALUES (?, ?, 10, ?)')
    files.run(first, 5, md5); files.run(second, 1, md5)
    inventory.exec('CREATE TABLE manifest_paths (btih, file_index, path, basename)')
    const path = `${md5}.txt`
    const names = inventory.prepare('INSERT INTO manifest_paths VALUES (?,?,?,?)')
    names.run(first, 5, path, path); names.run(second, 1, path, path)
    const map = catalog.prepare('UPDATE books SET paths=? WHERE id=?')
    const hint = { torrent_path: 'f_1000.torrent', collection: 'libgen_rs_fic' }
    map.run(JSON.stringify([hint]), md5)
    expect(resolveBookCandidates(catalog, inventory, md5).candidates).toMatchObject([{ btih: first, index: 5 }])
    map.run(JSON.stringify([{ ...hint, file_level1: path, file_level2: '', btih: first }]), md5)
    expect(resolveBookCandidates(catalog, inventory, md5).candidates).toMatchObject([{ btih: first, index: 5, nativePath: path }])
    map.run(JSON.stringify([{ ...hint, btih: second }]), md5)
    expect(resolveBookCandidates(catalog, inventory, md5).candidates).toEqual([])
    inventory.prepare('INSERT INTO release_sources VALUES (?,NULL,1)').run(first)
    map.run(JSON.stringify([{ ...hint, btih: first }]), md5)
    expect(resolveBookCandidates(catalog, inventory, md5).candidates).toEqual([])
    map.run(JSON.stringify(['f_1000.torrent']), md5)
    expect(resolveBookCandidates(catalog, inventory, md5).candidates).toEqual([])
  })

  it('excludes stale index entries for removed releases', () => {
    addBook(md5); addRelease(first, 'first'); addRelease(second, 'second'); createIndex()
    const insert = inventory.prepare('INSERT INTO manifest_files VALUES (?, ?, ?, ?)')
    insert.run(first, 1, 10, md5); insert.run(second, 1, 20, md5)
    inventory.prepare('DELETE FROM releases WHERE btih = ?').run(first)
    expect(resolveBookCandidates(catalog, inventory, md5)).toEqual({
      candidates: [{ btih: second, name: 'second', group: 'group', index: 1, size: 20, md5 }], ambiguous: false
    })
    inventory.prepare('DELETE FROM releases WHERE btih = ?').run(second)
    expect(resolveBookCandidates(catalog, inventory, md5)).toEqual({ candidates: [], ambiguous: false })
  })
})
