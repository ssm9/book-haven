import { createWriteStream } from 'node:fs'
import { open } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { Parser, type ReadEntry } from 'tar'
import { MAX_ARCHIVE_BOOK_BYTES, MAX_BOOK_ARCHIVE_BYTES } from './bookArchiveFormat'

/** Read an uncompressed TAR. Never unpack paths or follow links; only stream one regular member. */
export async function extractTarBook(archive: string, member: string, destination: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  const handle = await open(archive, 'r')
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size < 512 || stat.size > MAX_BOOK_ARCHIVE_BYTES) throw new Error('The TAR exceeds the supported size limits.')
    const magic = Buffer.alloc(4)
    if ((await handle.read(magic, 0, 4, 0)).bytesRead !== 4 || magic.subarray(0, 2).equals(Buffer.from([0x1f, 0x8b])) || magic.equals(Buffer.from([0x28, 0xb5, 0x2f, 0xfd]))) {
      throw new Error('Only uncompressed TAR wrappers are supported.')
    }
    const input = handle.createReadStream({ autoClose: false, start: 0, end: stat.size - 1, highWaterMark: 64 * 1024 })
    const ownAbort = new AbortController()
    const combined = AbortSignal.any([signal, ownAbort.signal])
    const parser = new Parser({ strict: true, maxMetaEntrySize: 64 * 1024 })
    let entries = 0, sawEnd = false, matched = false
    let extraction: Promise<void> | undefined
    let active: ReadEntry | undefined
    try {
      await new Promise<void>((resolve, reject) => {
        const fail = (error: unknown): void => { ownAbort.abort(error); reject(error) }
        const visit = (entry: ReadEntry, ignored = false): void => {
          if (combined.aborted) { entry.resume(); return }
          if (++entries > 100_000) { fail(new Error('The TAR contains too many entries.')); entry.resume(); return }
          if (entry.path !== member && entry.path !== `./${member}`) { entry.resume(); return }
          if (matched) { fail(new Error('More than one TAR entry has the requested name.')); entry.resume(); return }
          matched = true
          if (ignored || (entry.type !== 'File' && entry.type !== 'OldFile') || entry.linkpath) {
            fail(new Error('Unsupported TAR entry type.')); entry.resume(); return
          }
          if (!Number.isSafeInteger(entry.size) || entry.size <= 0 || entry.size > MAX_ARCHIVE_BOOK_BYTES) {
            fail(new Error('The TAR entry exceeds the supported size limits.')); entry.resume(); return
          }
          active = entry
          let bytes = 0
          const exact = async function* (): AsyncGenerator<Buffer> {
            for await (const chunk of entry) {
              bytes += chunk.length
              if (bytes > entry.size) throw new Error('The TAR entry exceeds its declared size.')
              yield chunk
            }
            if (bytes !== entry.size) throw new Error('The TAR entry is truncated.')
          }
          extraction = pipeline(Readable.from(exact(), { objectMode: false }), createWriteStream(destination, { flags: 'wx', mode: 0o600 }), { signal: combined })
          void extraction.catch(fail)
        }
        input.on('error', fail)
        parser.on('error', fail).on('eof', () => { sawEnd = true }).on('end', resolve)
          .on('entry', visit).on('ignoredEntry', (entry: ReadEntry) => visit(entry, true))
        combined.addEventListener('abort', () => reject(combined.reason), { once: true })
        if (combined.aborted) reject(combined.reason)
        else input.pipe(parser)
      })
      if (!sawEnd) throw new Error('The TAR is missing its end marker.')
      if (!extraction) throw new Error('The mapped book was not found in the TAR.')
      await extraction
      combined.throwIfAborted()
    } finally {
      ownAbort.abort()
      input.unpipe(parser).destroy()
      if (active && !active.emittedEnd) active.end()
      await extraction?.catch(() => undefined)
    }
  } finally { await handle.close() }
}
