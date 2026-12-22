// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateLocalInventory } from '../../src/main/services/localInventory'
import { importInventory, openInventory, searchInventory } from '../../src/main/services/inventory'

const ROOT_NAME = 'actual-release'
const INFO = `d4:name${ROOT_NAME.length}:${ROOT_NAME}6:lengthi3e12:piece lengthi16e6:pieces20:${'x'.repeat(20)}e`
const MANIFEST = `d4:info${INFO}e`
const HASH = createHash('sha1').update(INFO).digest('hex')
let root: string, source: string, cache: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'book-haven-local-'))
  source = join(root, 'selected')
  cache = join(root, 'cache')
  await mkdir(source)
})
afterEach(async () => { await rm(root, { recursive: true, force: true, maxRetries: 2 }) })

describe('local inventory generation', () => {
  it('derives identity from a valid v1 manifest, deduplicates hashes, and skips invalid .torrent entries', async () => {
    const manifest = join(source, 'a-renamed.ToRrEnT')
    await writeFile(manifest, MANIFEST)
    await writeFile(join(source, 'b-copy.torrent'), MANIFEST)
    await writeFile(join(source, 'not-valid.torrent'), 'invalid')
    await writeFile(join(source, `${'f'.repeat(40)}.torrent`), MANIFEST)
    await writeFile(join(source, 'ignore.txt'), MANIFEST)
    await mkdir(join(source, 'directory.torrent'))
    await writeFile(join(source, 'directory.torrent', 'nested.torrent'), MANIFEST)
    const progress = vi.fn()
    const result = await generateLocalInventory(source, cache, new AbortController().signal, progress)
    expect(result).toEqual({ path: join(cache, 'torrents.local.json'), count: 1, skipped: 4, manifests: [{ btih: HASH, path: manifest }] })
    expect(progress.mock.calls).toEqual([[0, 5], [1, 5], [2, 5], [3, 5], [4, 5], [5, 5]])
    expect(await readdir(cache)).toEqual(['torrents.local.json'])
    const db = openInventory(':memory:')
    try {
      expect(importInventory(db, result.path, { merge: true })).toBe(1)
      expect(searchInventory(db, ROOT_NAME)).toEqual([{ btih: HASH, name: `${ROOT_NAME}.torrent`, group: 'local', isMetadata: false, dataSize: 3 }])
      expect(db.prepare('SELECT url FROM release_sources').get()).toEqual({ url: null })
    } finally { db.close() }
  })

  it('does not publish a cache when paused during scanning', async () => {
    await writeFile(join(source, 'a.torrent'), MANIFEST)
    const caller = new AbortController()
    const pause = new Error('pause')
    await expect(generateLocalInventory(source, cache, caller.signal, (scanned) => {
      if (scanned === 1) caller.abort(pause)
    })).rejects.toBe(pause)
    expect(await readdir(root)).toEqual(['selected'])
  })

  it('does not publish an empty inventory', async () => {
    await writeFile(join(source, 'invalid.torrent'), 'bad manifest')
    await expect(generateLocalInventory(source, cache, new AbortController().signal)).rejects.toThrow(/no valid v1/i)
    expect(await readdir(root)).toEqual(['selected'])
  })
})
