import { createWriteStream } from 'node:fs'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { openPromise, type Entry } from 'yauzl'

import { MAX_ARCHIVE_BOOK_BYTES } from './bookArchiveFormat'

/** Never extract archive paths. Stream just the uniquely named regular member to a fixed file. */
export async function extractZipBook(archive: string, member: string, destination: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  const zip = await openPromise(archive, { autoClose: false, lazyEntries: true, strictFileNames: true, validateEntrySizes: true })
  try {
    if (zip.entryCount > 100_000) throw new Error('The ZIP contains too many entries.')
    let match: Entry | undefined
    for await (const entry of zip.eachEntry()) {
      signal.throwIfAborted()
      if (entry.fileName !== member) continue
      if (match) throw new Error('More than one ZIP entry has the requested name.')
      match = entry
    }
    if (!match || match.fileName.endsWith('/')) throw new Error('The mapped book was not found in the ZIP.')
    const kind = (match.externalFileAttributes >>> 16) & 0o170000
    if ((kind && kind !== 0o100000) || (match.externalFileAttributes & 0x10) || match.isEncrypted() || ![0, 8].includes(match.compressionMethod)) throw new Error('Unsupported ZIP entry type or compression.')
    if (match.uncompressedSize <= 0 || match.uncompressedSize > MAX_ARCHIVE_BOOK_BYTES) throw new Error('The ZIP entry exceeds the supported size limits.')
    let size = 0
    const guard = new Transform({ transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length
      if (size > match!.uncompressedSize || size > MAX_ARCHIVE_BOOK_BYTES) callback(new Error('The ZIP entry exceeds its declared size.'))
      else callback(null, chunk)
    } })
    const input = await zip.openReadStreamPromise(match)
    await pipeline(input, guard, createWriteStream(destination, { flags: 'wx', mode: 0o600 }), { signal })
    if (size !== match.uncompressedSize) throw new Error('The ZIP entry has an unexpected size.')
  } finally { zip.close() }
}
