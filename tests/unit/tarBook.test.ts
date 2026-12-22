// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { Header } from 'tar'
import { expect, it, vi } from 'vitest'
import { openCatalog } from '../../src/main/services/catalog'
import { openInventory } from '../../src/main/services/inventory'
import { indexManifest } from '../../src/main/services/manifestIndex'
import { resolveBookCandidates } from '../../src/main/services/bookResolver'
import { retrieveBook } from '../../src/main/services/bookTransfer'
import { extractTarBook } from '../../src/main/services/tarBook'

const content = Buffer.from('A locally generated TAR book.\n')
const member = 'books/book.txt'

function entry(path: string, data: Buffer, type: 'File' | 'SymbolicLink' = 'File'): Buffer {
  const header = new Header({ path, size: data.length, type, ...(type === 'SymbolicLink' ? { linkpath: 'other.txt' } : {}) })
  const bytes = Buffer.alloc(512 + Math.ceil(data.length / 512) * 512)
  header.encode(bytes)
  data.copy(bytes, 512)
  return bytes
}

it('resolves a scoped TAR wrapper and publishes only the exact verified member', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bh-tar-book-'))
  const catalog = openCatalog(':memory:'), inventory = openInventory(':memory:')
  try {
    const archive = Buffer.concat([entry('books/other.txt', Buffer.from('other')), entry(`./${member}`, content), Buffer.alloc(1024)])
    const info = Buffer.concat([Buffer.from(`d6:lengthi${archive.length}e4:name11:fixture.tar12:piece lengthi16384e6:pieces20:`), createHash('sha1').update(archive).digest(), Buffer.from('e')])
    const btih = createHash('sha1').update(info).digest('hex'), source = join(root, 'source.torrent')
    await writeFile(source, Buffer.concat([Buffer.from('d4:info'), info, Buffer.from('e')]))
    inventory.prepare('INSERT INTO releases VALUES (?, ?, ?, 0, ?)').run(btih, 'fixture.torrent', 'test', archive.length)
    indexManifest(inventory, btih, source)
    const md5 = createHash('md5').update(content).digest('hex'), id = `md5:${md5}`
    const mapping = [{ torrent_path: 'fixture.torrent', collection: 'test', btih, file_level1: 'fixture.tar', file_level2: member }]
    catalog.prepare('INSERT INTO books VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, 'Book', '', '', '', 'txt', '', JSON.stringify(mapping))
    const { candidates } = resolveBookCandidates(catalog, inventory, id)
    expect(candidates).toMatchObject([{ btih, group: 'test', index: 1, archivePath: 'fixture.tar', member }])
    const out = join(root, 'books'), name = `${md5}.txt`
    const run = vi.fn(async (_manifest: string, stage: string, index: number) => {
      expect(index).toBe(1)
      await writeFile(join(stage, 'payload'), archive)
    })
    await expect(retrieveBook(source, out, name, { ...candidates[0], md5, member: 'books/other.txt' }, AbortSignal.timeout(5000), run)).rejects.toThrow('checksum')
    await retrieveBook(source, out, name, { ...candidates[0], md5 }, AbortSignal.timeout(5000), run)
    expect(await readdir(out)).toEqual([name])
    expect(await readFile(join(out, name))).toEqual(content)
  } finally { catalog.close(); inventory.close(); await rm(root, { recursive: true, force: true }) }
})

it('rejects TAR duplicates, links, compressed wrappers and truncated archives', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bh-tar-reject-'))
  try {
    const good = entry(member, content), end = Buffer.alloc(1024)
    for (const [i, [bytes, error]] of [
      [Buffer.concat([good, entry(`./${member}`, content), end]), /More than one TAR entry/],
      [Buffer.concat([entry(member, Buffer.alloc(0), 'SymbolicLink'), end]), /Unsupported TAR entry/],
      [gzipSync(Buffer.concat([good, end])), /uncompressed TAR|size limits/],
      [good, /end marker/],
      [good.subarray(0, 513), /truncated/i]
    ].entries()) {
      const archive = join(root, `wrapper-${i}.tar`), out = join(root, `out-${i}`)
      await writeFile(archive, bytes as Buffer)
      await expect(extractTarBook(archive, member, out, AbortSignal.timeout(5000))).rejects.toThrow(error as RegExp)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})
