// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { importInventory, openInventory, parseInventory, searchInventory } from '../../src/main/services/inventory'

describe('inventory import', () => {
  it('imports and searches, and preserves previous data after invalid input', () => {
    const dir = mkdtempSync(join(tmpdir(), 'book-haven-test-'))
    const db = openInventory(':memory:')
    try {
      const path = join(dir, 'inventory.json')
      const row = { btih: 'a'.repeat(40), display_name: 'sample.torrent', group_name: 'books', is_metadata: false, data_size: 42 }
      writeFileSync(path, JSON.stringify([row]))
      expect(importInventory(db, path)).toBe(1)
      expect(searchInventory(db, 'sample')[0]?.btih).toBe(row.btih)
      expect(searchInventory(db, '%')).toHaveLength(0)
      writeFileSync(path, JSON.stringify([row, row]))
      expect(() => importInventory(db, path)).toThrow('duplicate')
      expect(searchInventory(db, 'sample')).toHaveLength(1)
      writeFileSync(path, Buffer.from([0x5b, 0xff, 0x5d]))
      expect(() => importInventory(db, path)).toThrow(/UTF-8/)
      expect(searchInventory(db, 'sample')).toHaveLength(1)
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('normalizes infohashes and retains both obsolete markers for source filtering', () => {
    const record = { display_name: 'release.torrent', group_name: 'group', is_metadata: false, data_size: 3 }
    const rows = [
      { ...record, btih: 'A'.repeat(40), obsolete: true },
      { ...record, btih: 'B'.repeat(40), partially_broken: true },
      { ...record, btih: 'C'.repeat(40), obsolete: false, partially_broken: false }
    ]
    const dir = mkdtempSync(join(tmpdir(), 'book-haven-test-'))
    const db = openInventory(':memory:')
    try {
      const path = join(dir, 'inventory.json')
      writeFileSync(path, JSON.stringify(rows))
      expect(importInventory(db, path)).toBe(3)
      expect(db.prepare('SELECT btih, obsolete FROM release_sources ORDER BY btih').all()).toEqual([
        { btih: 'a'.repeat(40), obsolete: 1 }, { btih: 'b'.repeat(40), obsolete: 1 }, { btih: 'c'.repeat(40), obsolete: 0 }
      ])
      writeFileSync(path, JSON.stringify([{ ...record, btih: 'a'.repeat(40), display_name: 'local.torrent' }, { ...record, btih: 'd'.repeat(40) }]))
      expect(importInventory(db, path, { merge: true })).toBe(1)
      expect(searchInventory(db, 'local')).toEqual([])
      expect(db.prepare('SELECT obsolete FROM release_sources WHERE btih = ?').get('a'.repeat(40))).toEqual({ obsolete: 1 })
      expect(db.prepare('SELECT obsolete FROM release_sources WHERE btih = ?').get('d'.repeat(40))).toEqual({ obsolete: 0 })
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('retains only explicitly local-only hashes across guided remote refreshes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'book-haven-test-'))
    const db = openInventory(':memory:')
    try {
      const path = join(dir, 'inventory.json')
      const release = (hash: string, display_name: string) => ({
        btih: hash.repeat(40), display_name, group_name: 'group', is_metadata: false, data_size: 3
      })
      const remoteMissingUrl = release('a', 'remote-without-url.torrent')
      const claimed = release('b', 'local-to-be-claimed.torrent')
      const localOnly = release('c', 'local-only.torrent')
      const replacement = { ...release('d', 'latest.torrent'), url: 'https://example.invalid/latest.torrent' }
      const refreshClaim = { ...claimed, display_name: 'remote-claimed.torrent', obsolete: true }
      writeFileSync(path, JSON.stringify([remoteMissingUrl]))
      importInventory(db, path)
      writeFileSync(path, JSON.stringify([remoteMissingUrl, claimed, localOnly]))
      expect(importInventory(db, path, { merge: true })).toBe(2)
      writeFileSync(path, JSON.stringify([replacement, refreshClaim]))
      expect(importInventory(db, path, { retainLocalOnly: true })).toBe(2)
      expect(searchInventory(db, '')).toHaveLength(3)
      expect(db.prepare('SELECT btih, obsolete FROM release_sources ORDER BY btih').all()).toEqual([
        { btih: claimed.btih, obsolete: 1 }, { btih: localOnly.btih, obsolete: 0 }, { btih: replacement.btih, obsolete: 0 }
      ])
      expect(searchInventory(db, 'remote-claimed')[0]?.btih).toBe(claimed.btih)
      writeFileSync(path, JSON.stringify([replacement]))
      importInventory(db, path, { retainLocalOnly: true })
      expect(searchInventory(db, '').map(({ btih }) => btih)).toEqual([replacement.btih, localOnly.btih])
      importInventory(db, path)
      expect(searchInventory(db, '').map(({ btih }) => btih)).toEqual([replacement.btih])
      expect(db.prepare('SELECT btih FROM local_inventory_releases').all()).toEqual([])
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('limits oversized and deeply nested inventory structures before parsing', () => {
    expect(() => parseInventory(Buffer.from('['.repeat(33) + ']'.repeat(33)))).toThrow(/nested too deeply/)
    expect(() => parseInventory(Buffer.from('[' + '0,'.repeat(200_000) + '0]'))).toThrow(/200,000/)
    expect(() => parseInventory(Buffer.from(JSON.stringify([{
      btih: 'a'.repeat(40), display_name: 'sample.torrent', group_name: 'books', is_metadata: false, data_size: 42, obsolete: 'true'
    }])))).toThrow(/invalid release/)
  })
})
