import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { link, lstat, mkdir, mkdtemp, rm, statfs } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { verifySourceDigest, withSourceInput, type SourceInputFile } from './sourceInputFile'
import { starterMaxBytes, type StarterInput } from './starterInputs'

export type StarterDownloadProgress = (bytes: number, totalBytes: number | null) => void
const REDIRECT = new Set([301, 302, 303, 307, 308])
const MAX_REDIRECTS = 5
const hasCode = (error: unknown, code: string): boolean => (error as NodeJS.ErrnoException | null)?.code === code

export async function verifyStarterInput(file: SourceInputFile, input: StarterInput, signal: AbortSignal): Promise<void> {
  if (input.sha256) return verifySourceDigest(file, input.sha256, signal)
  // Gutenberg is a fixed live feed (no stable digest). Import verifies gzip and CSV structure.
  const bytes = Buffer.alloc(3)
  const { bytesRead } = await file.handle.read(bytes, 0, bytes.length, 0)
  if (bytesRead !== 3 || !bytes.equals(Buffer.from([0x1f, 0x8b, 8]))) throw new Error('The Gutenberg input is not a gzip catalog.')
  await file.check()
}

function approvedRedirect(input: StarterInput, next: URL): boolean {
  if (next.protocol !== 'https:' || next.username || next.password || next.port || next.hash) return false
  if (!input.sha256) {
    return (next.hostname === 'www.gutenberg.org' || next.hostname === 'gutenberg.org')
      && next.pathname === new URL(input.url).pathname && !next.search
  }
  if (next.hostname === 'huggingface.co') return next.pathname === new URL(input.url).pathname
  // Hugging Face LFS and Xet signed data URLs. Do not follow arbitrary hosts even with a digest pin.
  return /^(?:cdn-lfs(?:-[a-z0-9]+)?\.(?:huggingface\.co|hf\.co)|cas-bridge\.xethub\.hf\.co|us\.aws\.cdn\.hf\.co)$/.test(next.hostname)
}

function discard(response: Response): void { void response.body?.cancel().catch(() => undefined) }

async function fetchStarterResponse(input: StarterInput, signal: AbortSignal): Promise<Response> {
  let url = input.url
  for (let redirects = 0; ; redirects++) {
    signal.throwIfAborted()
    const response = await fetch(url, { redirect: 'manual', credentials: 'omit', signal, headers: { 'accept-encoding': 'identity' } })
    if (signal.aborted || response.redirected || (response.url && response.url !== url)) {
      discard(response)
      signal.throwIfAborted()
      throw new Error('Unexpected starter download URL.')
    }
    if (response.status === 200) return response
    discard(response)
    if (!REDIRECT.has(response.status)) throw new Error(`Starter download failed (HTTP ${response.status}).`)
    if (redirects === MAX_REDIRECTS) throw new Error('Too many starter download redirects.')
    const location = response.headers.get('location')
    if (!location) throw new Error('Starter download redirect has no location.')
    const next = new URL(location, url)
    if (!approvedRedirect(input, next)) throw new Error('Unapproved starter download redirect.')
    url = next.href
  }
}

async function download(input: StarterInput, path: string, signal: AbortSignal, report: StarterDownloadProgress): Promise<void> {
  const response = await fetchStarterResponse(input, signal)
  try {
    const body = response.body
    const encoding = response.headers.get('content-encoding')
    if (!body || response.headers.has('content-range') || (encoding && encoding.toLowerCase() !== 'identity')) {
      throw new Error('Starter download must have a complete, untransformed body.')
    }
    const max = starterMaxBytes(input)
    const length = response.headers.get('content-length')
    const total = length === null ? null : /^\d+$/.test(length) ? Number(length) : NaN
    if (total !== null && (!Number.isSafeInteger(total) || total <= 0 || total > max)) throw new Error('Starter download has an invalid or excessive length.')
    let received = 0
    let lastReport = Date.now()
    const digest = input.sha256 ? createHash('sha256') : undefined
    const guard = new Transform({ transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length
      if (received > max || (total !== null && received > total)) return callback(new Error('Starter download exceeds its size limit or declared length.'))
      digest?.update(chunk)
      if (Date.now() - lastReport >= 250) {
        lastReport = Date.now()
        report(received, total)
      }
      callback(null, chunk)
    } })
    report(0, total)
    await pipeline(Readable.fromWeb(body as NodeReadableStream), guard, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal })
    if (!received || (total !== null && received !== total)) throw new Error('Empty or truncated starter download.')
    if (input.sha256 && digest?.digest('hex') !== input.sha256) throw new Error('Starter input SHA-256 mismatch.')
    report(received, total ?? received)
    signal.throwIfAborted()
  } finally { discard(response) }
}

async function cached(input: StarterInput, path: string, signal: AbortSignal, report: StarterDownloadProgress): Promise<boolean> {
  const exists = await lstat(path).catch((error: unknown) => { if (!hasCode(error, 'ENOENT')) throw error })
  if (!exists) return false
  await withSourceInput(path, starterMaxBytes(input), signal, async (file) => {
    await verifyStarterInput(file, input, signal)
    report(file.size, file.size)
  })
  return true
}

/** No caller-provided URL; only built-in input descriptors are exposed through starter.ts. */
export async function downloadFixedStarterInput(input: StarterInput, directory: string, caller: AbortSignal, onProgress?: StarterDownloadProgress): Promise<string> {
  caller.throwIfAborted()
  const report: StarterDownloadProgress = (bytes, total) => {
    try { onProgress?.(bytes, total) } catch { /* Progress callbacks cannot disrupt the stream. */ }
  }
  const signal = AbortSignal.any([caller, AbortSignal.timeout(420_000)])
  const root = resolve(directory)
  const target = join(root, input.name)
  try {
    await mkdir(root, { recursive: true, mode: 0o700 })
    if (!(await lstat(root)).isDirectory()) throw new Error('The starter cache is not a regular directory.')
    if (await cached(input, target, signal, report)) return target
    const disk = await statfs(root, { bigint: true })
    if (disk.bavail * disk.bsize < BigInt(starterMaxBytes(input)) + 6n * 1024n ** 3n) {
      throw new Error('Not enough free space for the starter input and SQLite working files.')
    }
    signal.throwIfAborted()
    const stage = await mkdtemp(join(root, '.starter-'))
    try {
      const temporary = join(stage, 'download')
      await download(input, temporary, signal, report)
      if (!input.sha256) await withSourceInput(temporary, starterMaxBytes(input), signal, (file) => verifyStarterInput(file, input, signal))
      signal.throwIfAborted()
      try { await link(temporary, target) }
      catch (error) {
        if (!hasCode(error, 'EEXIST')) throw error
        if (!await cached(input, target, signal, report)) throw new Error('Starter cache changed during publication.')
      }
      return target
    } finally { await rm(stage, { recursive: true, force: true, maxRetries: 2 }) }
  } catch (error) {
    signal.throwIfAborted()
    throw error
  }
}
