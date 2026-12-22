import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { link, lstat, mkdir, rm, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { aria2Executable, aria2StartupError, isBundledAria2 } from './aria2'
import { prepareTransferManifest, readLocalManifest } from './manifestIndex'
import { extractZipBook } from './zipBook'
import { extractTarBook } from './tarBook'
import { bookArchiveFormat, MAX_ARCHIVE_BOOK_BYTES, MAX_BOOK_ARCHIVE_BYTES } from './bookArchiveFormat'
import { verifyTorrentWorkFiles, withTorrentStage } from './torrentStage'

export class RetryableTransferError extends Error {}

export interface TransferRates { downloadKiBps: number; uploadKiBps: number }
export interface TorrentProgress { bytes: number; totalBytes: number; percent: number }
export interface TorrentRunOptions { onProgress?: (progress: TorrentProgress) => void; longTransfer?: boolean; resume?: boolean }

/** aria2's console reports piece-level progress, including overlap with neighboring files. */
export function parseTorrentProgress(text: string): TorrentProgress | undefined {
  const units: Record<string, number> = { B: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4 }
  const match = /\[#\w+\s+(\d+(?:\.\d+)?)([KMGT]iB|B)\/(\d+(?:\.\d+)?)([KMGT]iB|B)\((\d{1,3})%\)/.exec(text)
  if (!match) return undefined
  const bytes = Math.round(Number(match[1]) * units[match[2]])
  const totalBytes = Math.round(Number(match[3]) * units[match[4]])
  const percent = Number(match[5])
  if (!Number.isSafeInteger(bytes) || !Number.isSafeInteger(totalBytes) || !totalBytes || bytes > totalBytes || percent > 100) return undefined
  return { bytes, totalBytes, percent }
}

export interface TransferTarget {
  btih: string
  md5: string
  index: number
  size: number
  archivePath?: string
  member?: string
  nativePath?: string
}

export type TorrentRunner = (manifest: string, stage: string, index: number, signal: AbortSignal) => Promise<void>

/** Local-only mode is for loopback fixtures; production uses the selected manifest's trackers and DHT. */
export function runAriaTorrent(manifest: string, stage: string, index: number, signal: AbortSignal, localOnly = false, rates?: TransferRates, options: TorrentRunOptions = { resume: true }): Promise<void> {
  signal.throwIfAborted()
  const args = [
    '--no-conf', '--enable-rpc=false', '--file-allocation=none', '--seed-time=0',
    '--allow-overwrite=false', '--auto-file-renaming=false', '--bt-enable-lpd=false',
    // The bundled helper has no Metalink support, so it does not recognize this option.
    '--follow-torrent=false', ...(!isBundledAria2() ? ['--follow-metalink=false'] : []), '--enable-mmap=false',
    '--enable-dht6=false', '--enable-peer-exchange=false', '--bt-stop-timeout=180',
    `--dht-file-path=${join(stage, 'dht.dat')}`, `--enable-dht=${!localOnly}`,
    ...(options.resume ? ['--auto-save-interval=1', '--check-integrity=true'] : []),
    ...(options.onProgress ? ['--summary-interval=1', '--enable-color=false'] : []),
    ...(rates ? [`--max-download-limit=${rates.downloadKiBps * 1024}`, `--max-upload-limit=${rates.uploadKiBps * 1024}`] : []),
    ...(localOnly ? ['--disable-ipv6=true', '--interface=127.0.0.1'] : []),
    `--dir=${stage}`, `--select-file=${index}`, `--index-out=${index}=payload`, `--torrent-file=${manifest}`
  ]
  return new Promise((resolve, reject) => {
    const child = spawn(aria2Executable(), args, { windowsHide: true, stdio: ['ignore', options.onProgress ? 'pipe' : 'ignore', 'ignore'] })
    let remainder = ''
    let lastUpdate = 0
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      const lines = (remainder + chunk).split(/[\r\n]+/)
      remainder = (lines.pop() ?? '').slice(-512)
      if (Date.now() - lastUpdate < 500) return
      for (let i = lines.length - 1; i >= 0; i--) {
        const progress = parseTorrentProgress(lines[i])
        if (progress) { lastUpdate = Date.now(); options.onProgress?.(progress); break }
      }
    })
    let startupError: Error | undefined
    const stop = (): void => { child.kill() }
    const deadline = options.longTransfer ? undefined : AbortSignal.timeout(30 * 60_000)
    signal.addEventListener('abort', stop, { once: true })
    deadline?.addEventListener('abort', stop, { once: true })
    child.on('error', (error: NodeJS.ErrnoException) => {
      startupError = new Error(aria2StartupError(error))
    })
    child.once('close', (code) => {
      signal.removeEventListener('abort', stop)
      deadline?.removeEventListener('abort', stop)
      if (signal.aborted) reject(signal.reason)
      else if (deadline?.aborted) reject(new RetryableTransferError('The transfer timed out.'))
      else if (startupError) reject(startupError)
      else if (code !== 0) {
        const message = `aria2 could not finish the transfer (exit ${code ?? 'unknown'}). Check peer availability and retry.`
        reject(code === 2 || code === 5 || code === 6 || code === 19 ? new RetryableTransferError(message) : new Error(message))
      }
      else resolve()
    })
  })
}

export async function verifyBookFile(path: string, target: { size?: number; md5: string }, signal?: AbortSignal): Promise<void> {
  const info = await lstat(path)
  if (!info.isFile() || info.size <= 0 || (target.size !== undefined && info.size !== target.size) || (target.size === undefined && info.size > MAX_ARCHIVE_BOOK_BYTES)) throw new Error('The file is missing or does not match the expected size.')
  const checksum = createHash('md5')
  for await (const chunk of createReadStream(path, { signal })) checksum.update(chunk)
  if (checksum.digest('hex') !== target.md5) throw new Error('The file did not match the catalog checksum.')
}

export async function ensureTransferSpace(root: string, size: number, pieceLength: number, reserve: number): Promise<void> {
  if (pieceLength > 64 * 1024 * 1024) throw new Error('The torrent piece size exceeds the transfer limit.')
  const disk = await statfs(root, { bigint: true })
  if (disk.bavail * disk.bsize < BigInt(size) + 2n * BigInt(pieceLength) + BigInt(reserve)) throw new Error('Not enough free space for the selected file.')
}

/** Verify the same local manifest bytes that are handed to aria2, then publish without overwriting. */
export async function retrieveBook(source: string, root: string, fileName: string, target: TransferTarget, signal: AbortSignal, run: TorrentRunner = runAriaTorrent): Promise<void> {
  signal.throwIfAborted()
  if (!fileName.startsWith(`${target.md5}.`) || !/^[a-f0-9]{32}\.[a-z0-9]+$/.test(fileName)) throw new Error('Invalid download filename.')
  await mkdir(root, { recursive: true, mode: 0o700 })
  if (!(await lstat(root)).isDirectory()) throw new Error('The download folder is not a regular directory.')
  const check = { size: target.member ? undefined : target.size, md5: target.md5 }
  const final = join(root, fileName)
  try {
    await verifyBookFile(final, check, signal)
    signal.throwIfAborted()
    return // Recover if the prior process published the file before updating SQLite.
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const sourceInfo = await lstat(source).catch(() => null)
  if (!sourceInfo?.isFile()) throw new Error('The indexed torrent file is missing. Re-index its folder and retry.')
  const manifest = prepareTransferManifest(readLocalManifest(source), target.btih)
  const selected = manifest.files.filter((file) => target.member ? file.archivePath === target.archivePath : target.nativePath ? file.nativePath === target.nativePath : file.md5 === target.md5)
  const archiveFormat = target.archivePath && bookArchiveFormat(target.archivePath)
  if (target.member && (!archiveFormat || target.size > MAX_BOOK_ARCHIVE_BYTES)) throw new Error('The mapped archive exceeds the supported limits.')
  if (selected.length !== 1 || selected[0].index !== target.index || selected[0].size !== target.size || target.size <= 0) throw new Error('The selected file no longer matches the indexed torrent.')
  const reserve = target.member ? MAX_ARCHIVE_BOOK_BYTES : 32 * 1024 * 1024
  await withTorrentStage(root, `${target.btih}-${target.index}-${target.md5}`, manifest.bytes, signal, async (stage) => {
    await verifyTorrentWorkFiles(stage, signal)
    await ensureTransferSpace(root, target.size, manifest.pieceLength, reserve)
    await run(stage.torrent, stage.data, target.index, signal)
    const payload = join(stage.data, 'payload')
    let book = payload
    if (target.member) {
      const archive = await lstat(payload)
      if (!archive.isFile() || archive.size !== target.size) throw new Error('The downloaded archive has an unexpected size.')
      book = join(stage.path, 'book')
      // Previous extraction can be interrupted; only reuse verified torrent pieces.
      await rm(book, { force: true })
      const extract = archiveFormat === 'tar' ? extractTarBook : extractZipBook
      await extract(payload, target.member, book, signal)
    }
    await verifyBookFile(book, check, signal)
    signal.throwIfAborted()
    await link(book, final)
  })
}
