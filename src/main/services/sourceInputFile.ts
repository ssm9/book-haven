import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, type FileHandle } from 'node:fs/promises'
import { resolve } from 'node:path'

export interface SourceInputFile {
  path: string
  size: number
  handle: FileHandle
  check(): Promise<void>
}

const snapshot = (stat: BigIntStats): string => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs].join(':')

/** Open a regular file once; stream readers use the handle and Parquet uses the checked local path. */
export async function withSourceInput<T>(
  input: string, maxBytes: number, signal: AbortSignal, read: (file: SourceInputFile) => Promise<T>
): Promise<T> {
  signal.throwIfAborted()
  const path = resolve(input)
  const initial = await lstat(path, { bigint: true })
  if (!initial.isFile() || initial.size <= 0 || initial.size > BigInt(maxBytes)) throw new Error('The source is not a regular file of supported size.')
  const expected = snapshot(initial)
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  const check = async (): Promise<void> => {
    signal.throwIfAborted()
    const [opened, selected] = await Promise.all([handle.stat({ bigint: true }), lstat(path, { bigint: true })])
    if (!opened.isFile() || !selected.isFile() || snapshot(opened) !== expected || snapshot(selected) !== expected) {
      throw new Error('The source file changed during verification or import.')
    }
    signal.throwIfAborted()
  }
  try {
    await check()
    const result = await read({ path, size: Number(initial.size), handle, check })
    await check()
    return result
  } finally { await handle.close() }
}

/** Positional reads leave handle ownership with withSourceInput, including on cancellation. */
export async function* sourceFileChunks(file: SourceInputFile, signal: AbortSignal, offset = 0, end = file.size): AsyncGenerator<Buffer> {
  while (offset < end) {
    signal.throwIfAborted()
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, end - offset))
    const { bytesRead } = await file.handle.read(buffer, 0, buffer.length, offset)
    if (!bytesRead) throw new Error('The source file ended early.')
    offset += bytesRead
    yield buffer.subarray(0, bytesRead)
  }
}

export async function verifySourceDigest(file: SourceInputFile, expected: string, signal: AbortSignal): Promise<void> {
  const hash = createHash('sha256')
  for await (const chunk of sourceFileChunks(file, signal)) hash.update(chunk)
  if (hash.digest('hex') !== expected) throw new Error('Starter input SHA-256 mismatch.')
  await file.check()
}
