import { PassThrough, Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { constants, createGunzip, createZstdDecompress } from 'node:zlib'
import { type SourceInputFile, sourceFileChunks } from './sourceInputFile'

const CHUNK = 64 * 1024
const MAX_RECORD = 8 * 1024 * 1024
const ZSTD_MAGIC = 0xfd2fb528
const SKIPPABLE_FIRST = 0x184d2a50
const SKIPPABLE_LAST = 0x184d2a5f

// Node's streaming Zstd decoder can silently accept truncated frames, and can drop the next
// frame when both share one input chunk. Validate boundaries and stream one frame at a time.
async function* zstdFrames(file: SourceInputFile, signal: AbortSignal): AsyncGenerator<Buffer> {
  const buffer = Buffer.allocUnsafe(CHUNK)
  let start = 0, end = 0, offset = 0, frames = 0, blocks = 0
  const fail = (): never => { throw new Error('Invalid or truncated Zstandard metadata input.') }
  const ensure = async (length: number): Promise<number> => {
    if (offset + length > file.size) fail()
    if (offset + length > end) {
      signal.throwIfAborted()
      const { bytesRead } = await file.handle.read(buffer, 0, CHUNK, offset)
      start = offset
      end = start + bytesRead
      if (offset + length > end) fail()
    }
    return offset - start
  }
  const skip = (length: number): void => {
    offset += length
    if (offset > file.size) fail()
  }
  while (offset < file.size) {
    signal.throwIfAborted()
    const frameStart = offset
    const magic = buffer.readUInt32LE(await ensure(4))
    offset += 4
    if (magic >= SKIPPABLE_FIRST && magic <= SKIPPABLE_LAST) {
      const length = buffer.readUInt32LE(await ensure(4))
      skip(4 + length)
      continue
    }
    if (magic !== ZSTD_MAGIC) fail()
    frames++
    const flags = buffer[await ensure(1)]
    if (flags & 8) fail() // Reserved descriptor bit.
    const singleSegment = !!(flags & 32)
    const checksum = !!(flags & 4)
    const sizeFlag = flags >> 6
    const contentSizeLength = sizeFlag === 0 ? Number(singleSegment) : 2 ** sizeFlag
    skip(1 + Number(!singleSegment) + [0, 1, 2, 4][flags & 3] + contentSizeLength)
    let last: boolean
    do {
      const header = buffer.readUIntLE(await ensure(3), 3)
      const type = (header >> 1) & 3
      const length = header >> 3
      if (type === 3 || length > 128 * 1024) fail()
      skip(3 + (type === 1 ? 1 : length))
      last = !!(header & 1)
      if (++blocks % 1024 === 0) signal.throwIfAborted()
    } while (!last)
    if (checksum) skip(4)
    yield* sourceFileChunks(file, signal, frameStart, offset)
  }
  if (!frames) fail()
  await file.check()
}

/** Read one bounded UTF-8 JSONL record at a time; no seek-table data is treated as JSON. */
export async function* readSourceJsonl(file: SourceInputFile, signal: AbortSignal): AsyncGenerator<unknown> {
  const path = file.path.toLowerCase()
  const zstd = path.endsWith('.zst')
  if (!zstd && !path.endsWith('.gz') && !path.endsWith('.jsonl')) throw new Error('Select a .jsonl, .jsonl.gz or .jsonl.zst metadata file.')
  const chunks = zstd ? zstdFrames(file, signal) : sourceFileChunks(file, signal)
  const input = Readable.from(chunks, { objectMode: false, highWaterMark: CHUNK })
  const decoderStream = zstd ? createZstdDecompress({ chunkSize: CHUNK, params: { [constants.ZSTD_d_windowLogMax]: 27 } })
    : path.endsWith('.gz') ? createGunzip({ chunkSize: CHUNK }) : undefined
  const stream = new PassThrough({ highWaterMark: CHUNK })
  const done = decoderStream ? pipeline(input, decoderStream, stream, { signal }) : pipeline(input, stream, { signal })
  void done.catch(() => undefined) // Iteration receives the pipeline error; also settle it on early return.
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let line = 0
  let carry = Buffer.alloc(0)
  let used = 0
  function parse(bytes: Buffer): { value: unknown } | undefined {
    line++
    try {
      let text = decoder.decode(bytes)
      if (line === 1 && text.startsWith('\uFEFF')) text = text.slice(1)
      return text.trim() ? { value: JSON.parse(text) } : undefined
    } catch (error) { throw new Error(`Invalid JSON or UTF-8 at source line ${line}.`, { cause: error }) }
  }
  const reserve = (size: number): void => {
    if (size > MAX_RECORD) throw new Error(`Source line ${line + 1} exceeds 8 MiB.`)
    if (size > carry.length) {
      const next = Buffer.allocUnsafe(Math.max(size, Math.min(carry.length * 2, MAX_RECORD)))
      carry.copy(next, 0, 0, used)
      carry = next
    }
  }
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      for (let offset = 0; offset < chunk.length;) {
        signal.throwIfAborted()
        const lf = chunk.indexOf(10, offset)
        const end = lf < 0 ? chunk.length : lf
        const part = chunk.subarray(offset, end)
        if (!used && lf >= 0) {
          if (part.length > MAX_RECORD) throw new Error(`Source line ${line + 1} exceeds 8 MiB.`)
          const record = parse(part)
          if (record) yield record.value
        } else {
          reserve(used + part.length)
          part.copy(carry, used)
          used += part.length
          if (lf >= 0) {
            const record = parse(carry.subarray(0, used))
            used = 0
            if (record) yield record.value
          }
        }
        offset = lf < 0 ? end : end + 1
      }
    }
    if (used) {
      const record = parse(carry.subarray(0, used))
      if (record) yield record.value
    }
    await done
    signal.throwIfAborted()
  } finally { stream.destroy(); await done.catch(() => undefined) }
}
