// @vitest-environment node
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { lstat, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer as createTracker } from 'node:http'
import { createServer as createPeer, type AddressInfo, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { checkAria2, setBundledAria2Directory } from '../../src/main/services/aria2'
import { retrieveBook, runAriaTorrent } from '../../src/main/services/bookTransfer'
import { DatabaseSetup } from '../../src/main/services/databaseSetup'
import { openInventory, importInventory } from '../../src/main/services/inventory'
import { openCatalog, searchCatalogPage } from '../../src/main/services/catalog'
import { downloadMetadataShard } from '../../src/main/services/metadataTransfer'
import { indexManifest } from '../../src/main/services/manifestIndex'
import { resolveBookCandidates } from '../../src/main/services/bookResolver'

const pieceSize = 16384
const other = Buffer.alloc(pieceSize, 1)
const book = Buffer.from('A locally generated public test fixture.\n')
const sha1 = (bytes: Buffer) => createHash('sha1').update(bytes).digest()
const md5 = createHash('md5').update(book).digest('hex')
const str = (text: string) => `${Buffer.byteLength(text)}:${text}`
const protocol = Buffer.from('\x13BitTorrent protocol')
const bundled = process.env['BOOK_HAVEN_BUNDLED_ARIA2_TEST_DIR']
beforeAll(async () => {
  if (!bundled) return
  setBundledAria2Directory(resolve(bundled))
  if (!(await checkAria2()).bittorrent) throw new Error('The built-in download engine must be available for CI transfer tests.')
})
afterAll(() => setBundledAria2Directory(undefined))

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
  })
}

it('downloads selected metadata, builds SQLite and retrieves only the mapped book via loopback', async (context) => {
  if (!(await checkAria2()).bittorrent) return context.skip('aria2c with BitTorrent support is not installed')
  const dir = await mkdtemp(join(tmpdir(), 'book-loopback-'))
  const catalog = openCatalog(':memory:'), inventory = openInventory(':memory:')
  const group = 'libgen_rs_fic', bookRelease = 'f_1000.torrent'
  const table = 'allthethings.libgenrs_fiction.00000.dat.gz'
  const metadata = gzipSync(`MD5,Title,Author,ID,Language,Extension,Year\n${md5},Loopback catalog title,Fixture,1234,en,txt,1900\n`)
  const makeInfo = (root: string, name: string, data: Buffer) => Buffer.concat([
    Buffer.from(`d5:filesld6:lengthi${other.length}e4:pathl9:other.bineed6:lengthi${data.length}e4:pathl${str(name)}eee4:name${str(root)}12:piece lengthi${pieceSize}e6:pieces40:`),
    sha1(other), sha1(data), Buffer.from('e')
  ])
  const metadataRoot = 'aa_derived_mirror_metadata_20261105'
  const metaInfo = makeInfo(metadataRoot, table, metadata)
  const info = makeInfo('fixture', `${md5}.txt`, book)
  const hash = sha1(info), metaHash = sha1(metaInfo)
  const requests: { hash: string; index: number }[] = []
  const sockets = new Set<Socket>()
  const peer = createPeer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    let input: Buffer = Buffer.alloc(0)
    let requestedHash: Buffer | undefined
    socket.on('data', (data) => {
      input = Buffer.concat([input, data])
      if (!requestedHash) {
        if (input.length < 68) return
        const handshakeHash = input.subarray(28, 48)
        if (!input.subarray(0, 20).equals(protocol) || !(handshakeHash.equals(hash) || handshakeHash.equals(metaHash))) { socket.destroy(); return }
        requestedHash = handshakeHash
        input = input.subarray(68)
        socket.write(Buffer.concat([protocol, Buffer.alloc(8), requestedHash, Buffer.from('-TEST00-012345678901'), Buffer.from([0, 0, 0, 2, 5, 0xc0, 0, 0, 0, 1, 1])]))
      }
      while (input.length >= 4) {
        const length = input.readUInt32BE()
        if (input.length < length + 4) return
        const message = input.subarray(4, length + 4)
        input = input.subarray(length + 4)
        if (length !== 13 || message[0] !== 6) continue
        const index = message.readUInt32BE(1)
        const start = message.readUInt32BE(5)
        const bytes = message.readUInt32BE(9)
        requests.push({ hash: requestedHash.toString('hex'), index })
        const piece = [other, requestedHash.equals(metaHash) ? metadata : book][index]
        if (!piece || start + bytes > piece.length) { socket.destroy(); return }
        const header = Buffer.alloc(13)
        header.writeUInt32BE(9 + bytes); header[4] = 7
        header.writeUInt32BE(index, 5); header.writeUInt32BE(start, 9)
        socket.write(Buffer.concat([header, piece.subarray(start, start + bytes)]))
      }
    })
  })
  let downloads = 0
  let peerPort = 0
  const tracker = createTracker((_request, response) => {
    downloads++
    const compact = Buffer.from([127, 0, 0, 1, peerPort >> 8, peerPort & 255])
    response.end(Buffer.concat([Buffer.from('d8:intervali60e5:peers6:'), compact, Buffer.from('e')]))
  })
  try {
    peerPort = await listen(peer)
    const trackerPort = await listen(tracker)
    const source = join(dir, 'source.torrent'), metadataSource = join(dir, 'metadata.torrent')
    const root = join(dir, 'books'), fileName = `${md5}.txt`
    const announce = Buffer.from(`d8:announce${str(`http://127.0.0.1:${trackerPort}/announce`)}4:info`)
    await writeFile(source, Buffer.concat([announce, info, Buffer.from('e')]))
    await writeFile(metadataSource, Buffer.concat([announce, metaInfo, Buffer.from('e')]))
    const btih = hash.toString('hex'), metadataBtih = metaHash.toString('hex')
    const inventoryPath = join(dir, 'torrents.json')
    await writeFile(inventoryPath, JSON.stringify([
      { btih, display_name: bookRelease, group_name: group, is_metadata: false, data_size: other.length + book.length,
        url: `https://annas-archive.gl/dyn/small_file/torrents/external/${group}/${bookRelease}` },
      { btih: metadataBtih, display_name: `${metadataRoot}.torrent`, group_name: 'aa_derived_mirror_metadata', is_metadata: false, data_size: other.length + metadata.length }
    ]))
    const run = (manifest: string, stage: string, index: number, signal: AbortSignal) => runAriaTorrent(manifest, stage, index, signal, true)
    const deadline = AbortSignal.timeout(16_000)
    const setup = new DatabaseSetup({ inventory, catalog, directory: dir, importReserve: 0n,
      rates: () => ({ downloadKiBps: 0, uploadKiBps: 0 }),
      download: (shard, folder, signal, _run, options) => downloadMetadataShard(shard, folder, AbortSignal.any([signal, deadline]), run, options)
    }, () => undefined)
    expect(importInventory(inventory, inventoryPath)).toBe(2)
    indexManifest(inventory, metadataBtih, metadataSource)
    expect(await setup.build([{ btih: metadataBtih, index: 2 }])).toMatchObject({ completed: 1 })
    const id = `md5:${md5}`
    expect(searchCatalogPage(catalog, 'Loopback catalog title', 0).books).toMatchObject([{ id }])
    indexManifest(inventory, btih, source)
    const { candidates } = resolveBookCandidates(catalog, inventory, id)
    expect(candidates).toMatchObject([{ btih, group, index: 2 }])
    await retrieveBook(source, root, fileName, { ...candidates[0], md5 }, deadline, run)
    expect(downloads).toBeGreaterThanOrEqual(2)
    expect(new Set(requests.map((request) => `${request.hash}:${request.index}`))).toEqual(new Set([`${metadataBtih}:1`, `${btih}:1`]))
    expect(await readFile(join(root, fileName))).toEqual(book)
    expect(await readdir(root)).toEqual([fileName])
  } finally {
    catalog.close(); inventory.close()
    for (const socket of sockets) socket.destroy()
    await Promise.all([peer, tracker].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
    await rm(dir, { recursive: true, force: true })
  }
}, 22_000)

it('resumes a paused selected file without requesting its completed piece again', async (context) => {
  if (!(await checkAria2()).bittorrent) return context.skip('aria2c with BitTorrent support is not installed')
  const dir = await mkdtemp(join(tmpdir(), 'book-resume-loopback-'))
  const content = [Buffer.alloc(pieceSize, 77), Buffer.alloc(pieceSize, 121)]
  const digest = createHash('md5').update(Buffer.concat(content)).digest('hex')
  const filename = `${digest}.txt`
  const info = Buffer.concat([Buffer.from(`d6:lengthi${2 * pieceSize}e4:name${str(filename)}12:piece lengthi${pieceSize}e6:pieces40:`), ...content.map(sha1), Buffer.from('e')])
  const hash = sha1(info)
  const requests: number[] = []
  const sockets = new Set<Socket>()
  let resumed = false
  const peer = createPeer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    let input: Buffer = Buffer.alloc(0)
    let handshook = false
    socket.on('data', (data) => {
      input = Buffer.concat([input, data])
      if (!handshook) {
        if (input.length < 68) return
        if (!input.subarray(28, 48).equals(hash)) { socket.destroy(); return }
        handshook = true
        input = input.subarray(68)
        socket.write(Buffer.concat([protocol, Buffer.alloc(8), hash, Buffer.from('-TEST00-012345678901'), Buffer.from([0, 0, 0, 2, 5, 0xc0, 0, 0, 0, 1, 1])]))
      }
      while (input.length >= 4) {
        const len = input.readUInt32BE()
        if (input.length < len + 4) return
        const message = input.subarray(4, len + 4)
        input = input.subarray(len + 4)
        if (len !== 13 || message[0] !== 6) continue
        const index = message.readUInt32BE(1), start = message.readUInt32BE(5), size = message.readUInt32BE(9)
        if (!content[index] || start + size > pieceSize) { socket.destroy(); return }
        if (resumed) requests.push(index)
        else if (index !== 0) continue
        const header = Buffer.alloc(13)
        header.writeUInt32BE(9 + size); header[4] = 7
        header.writeUInt32BE(index, 5); header.writeUInt32BE(start, 9)
        socket.write(Buffer.concat([header, content[index].subarray(start, start + size)]))
      }
    })
  })
  let peerPort = 0
  const tracker = createTracker((_request, response) => {
    const compact = Buffer.from([127, 0, 0, 1, peerPort >> 8, peerPort & 255])
    response.end(Buffer.concat([Buffer.from('d8:intervali10e5:peers6:'), compact, Buffer.from('e')]))
  })
  const first = new AbortController()
  try {
    peerPort = await listen(peer)
    const trackerPort = await listen(tracker)
    const source = join(dir, 'source.torrent'), root = join(dir, 'books')
    const btih = hash.toString('hex')
    const target = { btih, md5: digest, size: 2 * pieceSize, index: 1 }
    await writeFile(source, Buffer.concat([Buffer.from(`d8:announce${str(`http://127.0.0.1:${trackerPort}/announce`)}4:info`), info, Buffer.from('e')]))
    const run = (manifest: string, stage: string, index: number, signal: AbortSignal) => runAriaTorrent(manifest, stage, index, signal, true)
    const partial = join(root, '.partial', `${btih}-1-${digest}`, 'data', 'payload')
    const started = retrieveBook(source, root, filename, target, AbortSignal.any([first.signal, AbortSignal.timeout(12_000)]), run)
    const interrupted = expect(started).rejects.toHaveProperty('name', 'AbortError')
    for (let i = 0; i < 80; i++) {
      const bytes = await readFile(partial).catch(() => Buffer.alloc(0))
      const control = await lstat(`${partial}.aria2`).catch(() => null)
      if (control?.isFile() && bytes.subarray(0, pieceSize).equals(content[0])) break
      await delay(100)
    }
    expect((await readFile(partial)).subarray(0, pieceSize)).toEqual(content[0])
    // Let aria2 persist its piece bitmap before forceful Windows process termination.
    await delay(1_250)
    first.abort()
    await interrupted
    resumed = true
    await retrieveBook(source, root, filename, target, AbortSignal.timeout(12_000), run)
    expect(requests.length).toBeGreaterThan(0)
    expect(new Set(requests)).toEqual(new Set([1]))
    expect(await readFile(join(root, filename))).toEqual(Buffer.concat(content))
    expect(await readdir(root)).toEqual([filename])
  } finally {
    first.abort()
    for (const socket of sockets) socket.destroy()
    await Promise.all([peer, tracker].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
    await rm(dir, { recursive: true, force: true })
  }
}, 30_000)
