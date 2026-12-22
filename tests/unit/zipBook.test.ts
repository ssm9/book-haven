// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import { expect, it } from 'vitest'
import { openCatalog } from '../../src/main/services/catalog'
import { openInventory } from '../../src/main/services/inventory'
import { resolveBookCandidates } from '../../src/main/services/bookResolver'
import { retrieveBook } from '../../src/main/services/bookTransfer'
import { indexManifest } from '../../src/main/services/manifestIndex'
import { extractZipBook } from '../../src/main/services/zipBook'

const book = Buffer.from('An archived book fixture.\n')
const md5 = createHash('md5').update(book).digest('hex')

function zip(entries: { name: string; data: Buffer; mode?: number }[]): Buffer {
  const local: Buffer[] = [], central: Buffer[] = []
  let offset = 0
  for (const { name, data, mode = 0o100644 } of entries) {
    const filename = Buffer.from(name), compressed = deflateRawSync(data)
    const header = Buffer.alloc(30), directory = Buffer.alloc(46)
    header.writeUInt32LE(0x04034b50)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(8, 8)
    header.writeUInt32LE(crc32(data), 14)
    header.writeUInt32LE(compressed.length, 18)
    header.writeUInt32LE(data.length, 22)
    header.writeUInt16LE(filename.length, 26)
    directory.writeUInt32LE(0x02014b50)
    directory.writeUInt16LE(0x0314, 4)
    header.copy(directory, 6, 4)
    directory.writeUInt32LE((mode << 16) >>> 0, 38)
    directory.writeUInt32LE(offset, 42)
    offset += header.length + filename.length + compressed.length
    local.push(header, filename, compressed)
    central.push(directory, filename)
  }
  const listing = Buffer.concat(central), end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(listing.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, listing, end])
}

it('resolves an exact ZIP mapping and publishes only its checksum-matching book', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bh-zip-book-'))
  const catalog = openCatalog(':memory:'), inventory = openInventory(':memory:')
  try {
    const archive = zip([{ name: 'books/other.txt', data: Buffer.from('other') }, { name: 'books/book.txt', data: book }])
    const info = Buffer.concat([Buffer.from(`d6:lengthi${archive.length}e4:name11:fixture.zip12:piece lengthi16384e6:pieces20:`), createHash('sha1').update(archive).digest(), Buffer.from('e')])
    const btih = createHash('sha1').update(info).digest('hex'), source = join(root, 'source.torrent')
    await writeFile(source, Buffer.concat([Buffer.from('d4:info'), info, Buffer.from('e')]))
    inventory.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, ?)').run(btih, 'fixture.torrent', 'test', 0, archive.length)
    indexManifest(inventory, btih, source)
    const id = `md5:${md5}`, mapping = { torrent_path: 'fixture.torrent', file_level1: 'fixture.zip', file_level2: 'books/book.txt' }
    catalog.prepare('INSERT INTO books VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, 'Book', '', '', '', 'txt', '', JSON.stringify([mapping]))
    const resolved = resolveBookCandidates(catalog, inventory, id)
    expect(resolved).toMatchObject({ ambiguous: false, candidates: [{ btih, index: 1, archivePath: 'fixture.zip', member: 'books/book.txt' }] })
    const candidate = resolved.candidates[0]
    const fileName = `${md5}.txt`, output = join(root, 'books')
    const run = async (_manifest: string, stage: string, index: number) => {
      expect(index).toBe(1)
      await writeFile(join(stage, 'payload'), archive)
    }
    await expect(retrieveBook(source, output, fileName, { ...candidate, md5, archivePath: 'fixture.zip', member: 'books/other.txt' }, new AbortController().signal, run)).rejects.toThrow(/checksum/)
    expect(await readdir(output)).toEqual(['.partial'])
    await retrieveBook(source, output, fileName, { ...candidate, md5 }, new AbortController().signal, run)
    expect(await readdir(output)).toEqual([fileName])
    expect(await readFile(join(output, fileName))).toEqual(book)
    catalog.prepare('UPDATE books SET paths = ?').run(JSON.stringify([{ ...mapping, file_level1: 'wrong/fixture.zip' }]))
    expect(resolveBookCandidates(catalog, inventory, id).candidates).toEqual([])
  } finally { catalog.close(); inventory.close(); await rm(root, { recursive: true, force: true }) }
})

it('rejects duplicate members and links without writing any output', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bh-zip-reject-'))
  try {
    const member = { name: 'book.txt', data: book }
    const source = join(root, 'archive.zip'), destination = join(root, 'output')
    for (const [entries, error] of [
      [[member, member], /More than one/],
      [[{ ...member, mode: 0o120777 }], /Unsupported ZIP entry/]
    ] as const) {
      await writeFile(source, zip([...entries]))
      await expect(extractZipBook(source, member.name, destination, new AbortController().signal)).rejects.toThrow(error)
      expect(await readdir(root)).toEqual(['archive.zip'])
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})
