// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { retrieveBook, RetryableTransferError } from '../../src/main/services/bookTransfer'
import { openCatalog } from '../../src/main/services/catalog'
import { DownloadQueue } from '../../src/main/services/downloads'
import { openInventory } from '../../src/main/services/inventory'
import { getManifestLocation, indexManifest, prepareTransferManifest } from '../../src/main/services/manifestIndex'

const payload = Buffer.from('A small local test book.\n')
const md5 = createHash('md5').update(payload).digest('hex')
const str = (text: string): string => `${Buffer.byteLength(text)}:${text}`

function manifest(name = `${md5}.txt`, attrs = '') {
  const info = Buffer.concat([
    Buffer.from(`d${attrs}6:lengthi${payload.length}e4:name${str(name)}12:piece lengthi16384e6:pieces20:`),
    createHash('sha1').update(payload).digest(), Buffer.from('e')
  ])
  return {
    bytes: Buffer.concat([Buffer.from('d4:info'), info, Buffer.from('8:url-listl27:https://example.invalid/bk/ee')]),
    btih: createHash('sha1').update(info).digest('hex'), md5, size: payload.length, index: 1
  }
}

it('prepares exact info bytes and omits unrelated metainfo fields', () => {
  const source = manifest()
  const transfer = prepareTransferManifest(source.bytes, source.btih)
  expect(transfer.files).toEqual([{ index: 1, size: payload.length, md5, nativePath: `${md5}.txt` }])
  expect(transfer.bytes.includes('url-list')).toBe(false)
  expect(prepareTransferManifest(transfer.bytes, source.btih).files).toEqual(transfer.files)
  for (const unsafe of [manifest('NUL.txt'), manifest('book:stream'), manifest('book.txt', '4:attr1:l')]) {
    expect(() => prepareTransferManifest(unsafe.bytes, unsafe.btih)).toThrow()
  }
})

it('publishes only matching payloads and never overwrites an existing file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'book-transfer-'))
  const root = join(dir, 'books'), source = join(dir, 'source.torrent'), fileName = `${md5}.txt`
  const target = manifest()
  const signal = new AbortController().signal
  try {
    await writeFile(source, target.bytes)
    const run = vi.fn(async (_manifest: string, stage: string, index: number) => {
      expect(index).toBe(1)
      await writeFile(join(stage, 'payload'), Buffer.alloc(payload.length))
    })
    await expect(retrieveBook(source, root, fileName, target, signal, run)).rejects.toThrow('catalog checksum')
    expect(await readdir(root)).toEqual(['.partial'])
    run.mockImplementationOnce(async (_manifest, stage) => { await writeFile(join(stage, 'payload'), payload) })
    await retrieveBook(source, root, fileName, target, signal, run)
    expect(await readFile(join(root, fileName))).toEqual(payload)
    expect(await readdir(root)).toEqual([fileName])
    await retrieveBook(source, root, fileName, target, signal, run)
    expect(run).toHaveBeenCalledTimes(2)
    await writeFile(join(root, fileName), Buffer.alloc(payload.length))
    await expect(retrieveBook(source, root, fileName, target, signal, run)).rejects.toThrow('catalog checksum')
    expect(run).toHaveBeenCalledTimes(2)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

it('batches unique IDs, tracks skips, limits concurrency and preserves the original target directory', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'download-bulk-'))
  const catalog = openCatalog(':memory:'), inventory = openInventory(':memory:')
  const settings = { downloadDirectory: join(dir, 'first'), retryLimit: 0, concurrency: 2, downloadKiBps: 100, uploadKiBps: 50 }
  const transfer = vi.fn<typeof retrieveBook>(async (_source, _root, _fileName, _target, signal) => {
    signal.throwIfAborted()
    await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  })
  const queue = new DownloadQueue({ catalog, inventory, databasePath: ':memory:', directory: dir, settings: () => settings, transfer })
  try {
    const ids: string[] = []
    for (let i = 1; i <= 4; i++) {
      const hash = String(i).repeat(32), id = `md5:${hash}`
      const target = manifest(`${hash}.txt`), source = join(dir, `${target.btih}.torrent`)
      await writeFile(source, target.bytes)
      inventory.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, ?)').run(target.btih, id, 'test', 0, target.size)
      indexManifest(inventory, target.btih, source)
      catalog.prepare('INSERT INTO books VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, id, '', '', '', 'txt', '', '[]')
      ids.push(id)
    }
    expect(queue.enqueueMany([ids[0], ids[1], ids[2], ids[2], 'missing'])).toMatchObject({ queued: 3, existing: 0, skipped: [{ bookId: 'missing' }] })
    expect(queue.enqueueMany([ids[0]])).toEqual({ queued: 0, existing: 1, skipped: [] })
    await vi.waitFor(() => expect(transfer).toHaveBeenCalledTimes(2))
    const original = settings.downloadDirectory
    settings.downloadDirectory = join(dir, 'second')
    expect(queue.enqueueMany([ids[3]])).toMatchObject({ queued: 1 })
    await queue.pause(queue.list().find((item) => item.title === ids[0])!.id)
    await vi.waitFor(() => expect(transfer).toHaveBeenCalledTimes(3))
    expect(transfer.mock.calls[2][1]).toBe(original)
    await queue.pause(queue.list().find((item) => item.title === ids[1])!.id)
    await vi.waitFor(() => expect(transfer).toHaveBeenCalledTimes(4))
    expect(transfer.mock.calls[3][1]).toBe(settings.downloadDirectory)
  } finally { await queue.stop(); catalog.close(); inventory.close(); await rm(dir, { recursive: true, force: true }) }
})

it('retries only transient errors up to the configured limit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'download-auto-retry-'))
  const catalog = openCatalog(':memory:'), inventory = openInventory(':memory:')
  let queue: DownloadQueue | undefined
  try {
    const target = manifest(), source = join(dir, 'source.torrent')
    await writeFile(source, target.bytes)
    inventory.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, ?)').run(target.btih, 'fixture', 'test', 0, target.size)
    indexManifest(inventory, target.btih, source)
    const id = `md5:${md5}`
    catalog.prepare('INSERT INTO books VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, 'Book', '', '', '', 'txt', '', '[]')
    const transfer = vi.fn<typeof retrieveBook>().mockRejectedValue(new RetryableTransferError('No peers.'))
    const settings = { downloadDirectory: dir, retryLimit: 1, concurrency: 1, downloadKiBps: 0, uploadKiBps: 0 }
    queue = new DownloadQueue({ catalog, inventory, databasePath: ':memory:', directory: dir, settings: () => settings, transfer })
    const job = queue.enqueue(id)
    await vi.waitFor(() => expect(queue!.list()[0].status).toBe('failed'), { timeout: 3000 })
    expect(transfer).toHaveBeenCalledTimes(2)
    transfer.mockRejectedValue(new Error('Wrong checksum.'))
    queue.resume(job.id)
    await vi.waitFor(() => expect(queue!.list()[0]).toMatchObject({ status: 'failed', error: 'Wrong checksum.' }))
    expect(transfer).toHaveBeenCalledTimes(3)
  } finally { await queue?.stop(); catalog.close(); inventory.close(); await rm(dir, { recursive: true, force: true }) }
})

it('refuses ambiguous matches and persists pause, retry and completion', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'download-queue-'))
  const inventory = openInventory(':memory:')
  const catalog = openCatalog(':memory:')
  const directory = join(dir, 'books'), databasePath = join(dir, 'downloads.db')
  const bookId = `md5:${md5}`
  let queue: DownloadQueue | undefined
  try {
    catalog.prepare('INSERT INTO books VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(bookId, 'Test book', '', '', '', 'txt', '', '[]')
    const release = inventory.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, ?)')
    async function addSource(name: string) {
      const target = manifest(name), source = join(dir, `${target.btih}.torrent`)
      release.run(target.btih, name, 'test', 0, target.size)
      await writeFile(source, target.bytes)
      indexManifest(inventory, target.btih, source)
      expect(getManifestLocation(inventory, target.btih)).toBe(source)
      return target.btih
    }
    await addSource(`${md5}.txt`)
    const extra = await addSource(`duplicate-${md5}.txt`)
    const stalled = vi.fn<typeof retrieveBook>(async (_source, _root, _fileName, _target, signal) => {
      signal.throwIfAborted()
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })
    queue = new DownloadQueue({ catalog, inventory, databasePath, directory, transfer: stalled })
    expect(() => queue!.enqueue(bookId)).toThrow('Multiple torrent files')
    inventory.prepare('DELETE FROM releases WHERE btih = ?').run(extra)
    const item = queue.enqueue(bookId)
    expect(queue.enqueue(bookId).id).toBe(item.id)
    await vi.waitFor(() => expect(stalled).toHaveBeenCalledTimes(1))
    expect(() => queue!.remove(item.id)).toThrow('Pause')
    await queue.pause(item.id)
    expect(queue.list()[0].status).toBe('paused')
    await queue.stop()
    const transfer = vi.fn<typeof retrieveBook>((source, root, fileName, target, signal) => retrieveBook(source, root, fileName, target, signal, async (_torrent, stage) => { await writeFile(join(stage, 'payload'), payload) }))
    transfer.mockRejectedValueOnce(new Error('No peers.'))
    queue = new DownloadQueue({ catalog, inventory, databasePath, directory, transfer })
    expect(queue.list()).toMatchObject([{ id: item.id, status: 'paused' }])
    queue.resume(item.id)
    await vi.waitFor(() => expect(queue!.list()[0]).toMatchObject({ status: 'failed', error: 'No peers.' }))
    queue.resume(item.id)
    await vi.waitFor(() => expect(queue!.list()[0].status).toBe('completed'))
    const path = await queue.completedFile(item.id)
    expect(await readFile(path)).toEqual(payload)
    queue.remove(item.id)
    expect(queue.list()).toEqual([])
    expect(await readFile(path)).toEqual(payload)
  } finally {
    await queue?.stop()
    catalog.close(); inventory.close()
    await rm(dir, { recursive: true, force: true })
  }
})
