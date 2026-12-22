// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { expect, it } from 'vitest'
import { openCatalog } from '../../src/main/services/catalog'
import { openInventory } from '../../src/main/services/inventory'
import { getZlib3FileMapping, importZlib3FileMap } from '../../src/main/services/zlib3Mapping'
import { resolveBookCandidates } from '../../src/main/services/bookResolver'
import { indexManifest } from '../../src/main/services/manifestIndex'
import { DownloadQueue } from '../../src/main/services/downloads'
import { planCatalogManifests } from '../../src/main/services/bookManifestPlan'

const header = '"aacid","primary_id","md5","byte_offset","byte_length"\n'
const stamp = '20230808T051503Z'
const name = `annas_archive_data__aacid__zlib3_files__${stamp}--20230808T051504Z.torrent`
const content = Buffer.from('Local Z-Library mapping test.\n')
const digest = createHash('md5').update(content).digest('hex')

it('requires a unique agreeing source record, file-map row and exact manifest file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'book-haven-zlib-map-'))
  const catalog = openCatalog(':memory:'), inventory = openInventory(':memory:')
  const file = join(directory, 'mapping.dat.gz'), filename = `aacid__zlib3_files__${stamp}__42__A1`
  const info = Buffer.concat([Buffer.from(`d6:lengthi${content.length}e4:name${filename.length}:${filename}12:piece lengthi16384e6:pieces20:`), createHash('sha1').update(content).digest(), Buffer.from('e')])
  const btih = createHash('sha1').update(info).digest('hex')
  const url = `https://annas-archive.gl/dyn/small_file/torrents/managed_by_aa/annas_archive_data__aacid/${name}`
  const line = (id: number, value = digest, tag = 'A1'): string => `"aacid__zlib3_files__${stamp}__${id}__${tag}","${id}","${value}","0","${content.length}"\n`
  const signal = new AbortController().signal
  const queue = new DownloadQueue({ databasePath: ':memory:', directory, catalog, inventory, transfer: async () => undefined })
  try {
    inventory.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, ?)').run(btih, name, 'zlib', 0, content.length)
    inventory.prepare('INSERT INTO release_sources VALUES (?,?,0)').run(btih, url)
    catalog.exec('CREATE TABLE zlib3_reported_hashes (book_id TEXT, md5 TEXT, PRIMARY KEY(book_id,md5))')
    const add = catalog.prepare('INSERT INTO books VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    const hash = catalog.prepare('INSERT INTO zlib3_reported_hashes VALUES (?, ?)')
    for (const id of [42, 43, 44, 45]) {
      add.run(`zlib3:${id}`, 'Mapped fixture', '', '', '', 'txt', '', '[]')
      hash.run(`zlib3:${id}`, digest)
    }
    hash.run('zlib3:45', 'b'.repeat(32))
    await writeFile(file, gzipSync(header + line(42) + line(42) + line(43, 'a'.repeat(32)) + line(44) + line(44, digest, 'B2') + line(45)))
    await importZlib3FileMap(catalog, inventory, file, signal, () => undefined)
    expect(getZlib3FileMapping(catalog, 'zlib3:42')).toEqual({ md5: digest, name, filename, btih })
    expect([43, 44, 45].map((id) => getZlib3FileMapping(catalog, `zlib3:${id}`))).toEqual([undefined, undefined, undefined])
    expect(planCatalogManifests(catalog, inventory)).toEqual([{ btih, name, url }])
    expect(resolveBookCandidates(catalog, inventory, 'zlib3:42').candidates).toEqual([])
    const torrent = join(directory, 'fixture.torrent')
    await writeFile(torrent, Buffer.concat([Buffer.from('d4:info'), info, Buffer.from('e')]))
    indexManifest(inventory, btih, torrent)
    expect(resolveBookCandidates(catalog, inventory, 'zlib3:42').candidates).toMatchObject([{ btih, nativePath: filename, index: 1 }])
    expect(queue.enqueue('zlib3:42').fileName).toBe(`${digest}.txt`)
    await writeFile(file, gzipSync(header + line(42, 'e'.repeat(32))))
    await expect(importZlib3FileMap(catalog, inventory, file, signal, () => undefined)).rejects.toThrow('No Z-Library 3 file map rows')
    expect(getZlib3FileMapping(catalog, 'zlib3:42')?.btih).toBe(btih)
    inventory.prepare('UPDATE release_sources SET obsolete=1 WHERE btih = ?').run(btih)
    expect(resolveBookCandidates(catalog, inventory, 'zlib3:42').candidates).toEqual([])
  } finally {
    await queue.stop()
    catalog.close(); inventory.close()
    await rm(directory, { recursive: true, force: true })
  }
})
