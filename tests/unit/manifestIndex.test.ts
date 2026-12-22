import { describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { indexManifest, lookupManifestMd5, parseManifest } from '../../src/main/services/manifestIndex'

const md5 = 'abcdef0123456789abcdef0123456789'
const str = (s: string): string => `${Buffer.byteLength(s)}:${s}`
const hash = (s: string): string => createHash('sha1').update(s).digest('hex')
const wrap = (info: string): Buffer => Buffer.from(`d4:info${info}e`)
const single = (name: string, size = 3): string => `d4:name${str(name)}6:lengthi${size}e12:piece lengthi16e6:pieces20:${'x'.repeat(20)}e`
const multi = (): string => `d5:filesld6:lengthi3e4:pathl${str(`${md5}.epub`)}eed6:lengthi2e4:pathl${str('no-hash')}eee4:name4:root12:piece lengthi16e6:pieces20:${'x'.repeat(20)}e`

function setup() {
  const db = new Database(':memory:')
  db.exec('CREATE TABLE releases (btih TEXT PRIMARY KEY, name TEXT NOT NULL, group_name TEXT NOT NULL, is_metadata INTEGER NOT NULL, data_size INTEGER NOT NULL)')
  const dir = mkdtempSync(join(tmpdir(), 'manifest-test-'))
  const path = join(dir, 'test.torrent')
  return { db, path, cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }) } }
}

describe('local torrent manifest index', () => {
  it('hashes the original info bytes and indexes single-file names', () => {
    const info = single(`${md5.toUpperCase()}.pdf`)
    expect(parseManifest(wrap(info), hash(info))).toEqual([{ index: 1, size: 3, md5 }])
    expect(() => parseManifest(wrap(info), '0'.repeat(40))).toThrow(/infohash mismatch/)
  })
  it('preserves file order and excludes ambiguous or embedded hashes', () => {
    const info = multi()
    expect(parseManifest(wrap(info), hash(info))).toEqual([
      { index: 1, size: 3, md5 }, { index: 2, size: 2, md5: null }
    ])
    for (const name of [`${md5}-${md5}`, `f${md5}a`]) {
      const content = single(name)
      expect(parseManifest(wrap(content), hash(content))[0].md5).toBeNull()
    }
  })
  it('rejects malformed bencode, duplicate keys, bad paths and inconsistent pieces', () => {
    const bad = [
      'd4:infoi1ee', 'd4:infode4:infodee', 'd4:infod4:name1:xeejunk',
      `d4:infod4:name1:x6:lengthi03e12:piece lengthi16e6:pieces20:${'x'.repeat(20)}ee`,
    ]
    for (const content of bad) expect(() => parseManifest(Buffer.from(content), '0'.repeat(40))).toThrow()
    const unsafe = single('../x')
    expect(() => parseManifest(wrap(unsafe), hash(unsafe))).toThrow()
    const wrongPieces = single('x', 17)
    expect(() => parseManifest(wrap(wrongPieces), hash(wrongPieces))).toThrow()
  })
  it('rejects oversized input, excessive nesting, and malformed integer bytes', () => {
    expect(() => parseManifest(Buffer.alloc(128 * 1024 * 1024 + 1), '0'.repeat(40))).toThrow(/size/)
    expect(() => parseManifest(Buffer.from(`${'l'.repeat(66)}${'e'.repeat(66)}`), '0'.repeat(40))).toThrow()
    const info = Buffer.from(single('x'))
    const digit = info.indexOf(Buffer.from('i3e')) + 1
    info[digit] = 0xb3
    const bytes = Buffer.concat([Buffer.from('d4:info'), info, Buffer.from('e')])
    expect(() => parseManifest(bytes, createHash('sha1').update(info).digest('hex'))).toThrow()
  })
  it('indexes transactionally, is idempotent, and looks up only current inventory releases', () => {
    const { db, path, cleanup } = setup()
    try {
      const info = multi(); const btih = hash(info)
      writeFileSync(path, wrap(info))
      expect(() => indexManifest(db, btih, path)).toThrow(/absent/)
      db.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, ?)').run(btih, 'release', 'group', 0, 5)
      expect(indexManifest(db, btih.toUpperCase(), path)).toBe(2)
      expect(indexManifest(db, btih, path)).toBe(2)
      expect(lookupManifestMd5(db, md5.toUpperCase())).toEqual([{ btih, name: 'release', group: 'group', index: 1, size: 3, md5 }])
      writeFileSync(path, Buffer.from('invalid'))
      expect(() => indexManifest(db, btih, path)).toThrow()
      expect(lookupManifestMd5(db, md5)).toHaveLength(1)
      db.exec('DELETE FROM releases')
      expect(lookupManifestMd5(db, md5)).toEqual([])
    } finally { cleanup() }
  })
  it('rolls back a failed replacement and rejects ambiguous releases', () => {
    const { db, path, cleanup } = setup()
    try {
      const info = multi(); const btih = hash(info)
      writeFileSync(path, wrap(info))
      db.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, ?)').run(btih, 'a', 'g', 0, 5)
      indexManifest(db, btih, path)
      db.exec("CREATE TRIGGER fail_insert BEFORE INSERT ON manifest_files BEGIN SELECT RAISE(ABORT, 'failed'); END")
      expect(() => indexManifest(db, btih, path)).toThrow()
      expect(lookupManifestMd5(db, md5)).toHaveLength(1)
      db.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, ?)').run(btih.toUpperCase(), 'b', 'g', 0, 5)
      expect(() => indexManifest(db, btih, path)).toThrow(/ambiguous/)
    } finally { cleanup() }
  })
})
