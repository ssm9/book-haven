import Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { lstat } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { BOOK_SELECTION_LIMIT } from '../../shared/inventory'
import type { BulkDownloadResult, DownloadItem } from '../../shared/downloads'
import { bookMd5, resolveBookCandidates } from './bookResolver'
import { retrieveBook, RetryableTransferError, runAriaTorrent, verifyBookFile, type TransferRates, type TransferTarget } from './bookTransfer'
import { getManifestLocation } from './manifestIndex'
import { MAX_BOOK_ARCHIVE_BYTES } from './bookArchiveFormat'
import { getZlib3FileMapping } from './zlib3Mapping'

const formats = new Set(['epub', 'pdf', 'mobi', 'azw3', 'djvu', 'fb2', 'cbz', 'txt'])
const maxJobs = 1000
interface Job extends DownloadItem, TransferTarget { book_id: string; directory: string }
interface ActiveJob { controller: AbortController; done: Promise<void> }
interface QueueOptions extends TransferRates { downloadDirectory: string; concurrency: number; retryLimit: number }

export interface DownloadDependencies {
  catalog: Database.Database
  inventory: Database.Database
  databasePath: string
  directory: string
  settings?: () => QueueOptions
  transfer?: typeof retrieveBook
  onChanged?: (revision: number) => void
  onProgress?: (id: string, percent: number | undefined) => void
}

function toItem({ id, title, fileName, size, status, error, member }: Job): DownloadItem {
  return { id, title, fileName, size, status, error, ...(member ? { fromArchive: true } : {}) }
}

function errorMessage(error: unknown): string {
  if (!(error instanceof Error) || 'code' in error) return 'Could not access the download files or folder.'
  return error.message
}

export class DownloadQueue {
  private readonly db: Database.Database
  private readonly active = new Map<string, ActiveJob>()
  private stopping = false
  private revision = 0
  private stopPromise?: Promise<void>

  constructor(private readonly deps: DownloadDependencies) {
    this.db = new Database(deps.databasePath)
    this.db.pragma('journal_mode = WAL')
    this.db.exec(`CREATE TABLE IF NOT EXISTS downloads (
      id TEXT PRIMARY KEY, book_id TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
      fileName TEXT NOT NULL, size INTEGER NOT NULL, status TEXT NOT NULL,
      error TEXT, btih TEXT NOT NULL, md5 TEXT NOT NULL, "index" INTEGER NOT NULL,
      directory TEXT, archivePath TEXT, member TEXT, nativePath TEXT
    );`)
    this.db.transaction(() => {
      const columns = new Set(this.db.prepare('PRAGMA table_info(downloads)').all().map((column) => (column as { name: string }).name))
      for (const name of ['directory', 'archivePath', 'member', 'nativePath']) {
        if (!columns.has(name)) this.db.exec(`ALTER TABLE downloads ADD COLUMN ${name} TEXT`)
      }
      this.db.prepare('UPDATE downloads SET directory = ? WHERE directory IS NULL').run(deps.directory)
      this.db.exec("UPDATE downloads SET status = 'paused' WHERE status IN ('queued', 'downloading')")
    })()
  }

  list(): DownloadItem[] {
    return (this.db.prepare('SELECT * FROM downloads ORDER BY rowid DESC').all() as Job[]).map(toItem)
  }

  summary(): { active: number; queued: number; transfers: { id: string; title: string }[] } {
    const queued = (this.db.prepare("SELECT count(*) AS total FROM downloads WHERE status = 'queued'").get() as { total: number }).total
    const transfers = this.db.prepare("SELECT id, title FROM downloads WHERE status = 'downloading' ORDER BY rowid").all() as { id: string; title: string }[]
    return { active: transfers.length, queued, transfers }
  }

  enqueue(bookId: string): DownloadItem {
    const result = this.enqueueMany([bookId])
    if (result.skipped.length) throw new Error(result.skipped[0].reason)
    return toItem(this.db.prepare('SELECT * FROM downloads WHERE book_id = ?').get(bookId) as Job)
  }

  enqueueMany(bookIds: unknown): BulkDownloadResult {
    if (this.stopping) throw new Error('Book Haven is shutting down.')
    if (!Array.isArray(bookIds) || bookIds.length < 1 || bookIds.length > BOOK_SELECTION_LIMIT) throw new Error('Invalid download selection.')
    const ids = new Set<string>()
    for (const id of bookIds) {
      if (typeof id !== 'string' || !id || id.length > 10000) throw new Error('Invalid book ID.')
      ids.add(id)
    }
    const result: BulkDownloadResult = { queued: 0, existing: 0, skipped: [] }
    const directory = this.options().downloadDirectory
    const existing = this.db.prepare('SELECT 1 FROM downloads WHERE book_id = ?')
    const insert = this.db.prepare(`INSERT INTO downloads (id,book_id,title,fileName,size,status,error,btih,md5,"index",directory,archivePath,member,nativePath)
      VALUES (@id,@book_id,@title,@fileName,@size,@status,@error,@btih,@md5,@index,@directory,@archivePath,@member,@nativePath)`)
    this.db.transaction(() => {
      const { count } = this.db.prepare('SELECT count(*) AS count FROM downloads').get() as { count: number }
      for (const id of ids) {
        if (existing.get(id)) { result.existing++; continue }
        if (count + result.queued >= maxJobs) {
          result.skipped.push({ bookId: id, reason: 'The download queue is full.' })
          continue
        }
        const job = this.prepareJob(id, directory)
        if (typeof job === 'string') result.skipped.push({ bookId: id, reason: job })
        else {
          insert.run({ ...job, archivePath: job.archivePath ?? null, member: job.member ?? null, nativePath: job.nativePath ?? null })
          result.queued++
        }
      }
    })()
    if (result.queued) this.changed()
    this.pump()
    return result
  }

  async pause(id: string): Promise<void> {
    const job = this.job(id)
    const running = this.active.get(id)
    if (job.status === 'queued') this.setStatus(id, 'paused')
    else if (running) { running.controller.abort(); await running.done }
  }

  resume(id: string): void {
    if (this.stopping) throw new Error('Book Haven is shutting down.')
    const job = this.job(id)
    if (this.active.has(id) || (job.status !== 'paused' && job.status !== 'failed')) return
    this.setStatus(id, 'queued')
    this.pump()
  }

  remove(id: string): void {
    const job = this.job(id)
    if (this.active.has(id) || job.status === 'downloading') throw new Error('Pause the download before removing it.')
    this.db.prepare('DELETE FROM downloads WHERE id = ?').run(id)
    this.changed()
  }

  async completedFile(id: string): Promise<string> {
    const job = this.job(id)
    if (job.status !== 'completed') throw new Error('Only completed downloads can be opened.')
    const path = this.outputPath(job)
    try {
      if (!(await lstat(job.directory)).isDirectory()) throw new Error('Invalid books folder.')
      await verifyBookFile(path, { md5: job.md5, size: job.member ? undefined : job.size })
    } catch { throw new Error('The downloaded file is missing or has changed.') }
    return path
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise
    this.stopping = true
    if (this.db.prepare("UPDATE downloads SET status = 'paused' WHERE status = 'queued'").run().changes) this.changed()
    const running = [...this.active.values()]
    for (const job of running) job.controller.abort()
    this.stopPromise = Promise.allSettled(running.map((job) => job.done)).then(() => { this.db.close() })
    return this.stopPromise
  }

  pump(): void {
    if (this.stopping) return
    const settings = this.options()
    while (this.active.size < settings.concurrency) {
      const job = this.db.prepare("SELECT * FROM downloads WHERE status = 'queued' ORDER BY rowid LIMIT 1").get() as Job | undefined
      if (!job) return
      this.setStatus(job.id, 'downloading')
      const controller = new AbortController()
      const done = Promise.resolve().then(() => this.run(job, settings, controller.signal)).finally(() => {
        this.active.delete(job.id)
        this.pump()
      })
      this.active.set(job.id, { controller, done })
      void done.catch((error: unknown) => { console.error('Download queue could not update:', error) })
    }
  }

  private options(): QueueOptions {
    return this.deps.settings?.() ?? { downloadDirectory: this.deps.directory, retryLimit: 0, downloadKiBps: 0, uploadKiBps: 0, concurrency: 1 }
  }

  private prepareJob(bookId: string, directory: string): Job | string {
    const book = this.deps.catalog.prepare('SELECT title, format FROM books WHERE id = ?').get(bookId) as { title: string; format: string } | undefined
    if (!book) return 'This book is not in the catalog.'
    const format = book.format.trim().toLowerCase()
    if (!formats.has(format)) return 'This book format is not supported for downloads.'
    const { candidates } = resolveBookCandidates(this.deps.catalog, this.deps.inventory, bookId)
    if (candidates.length !== 1) return candidates.length ? 'Multiple torrent files match this book. No download was started.' : 'No indexed torrent file matches this book.'
    const target = candidates[0], md5 = this.digest(bookId)
    if (!md5 || target.size <= 0 || !getManifestLocation(this.deps.inventory, target.btih)) return 'Re-index the local torrent before downloading this book.'
    const archive = 'member' in target ? target : undefined
    if (archive && target.size > MAX_BOOK_ARCHIVE_BYTES) return 'The mapped archive exceeds the supported size limit.'
    return { id: randomUUID(), book_id: bookId, title: book.title, fileName: `${md5}.${format}`, size: target.size, status: 'queued', error: null,
      btih: target.btih, index: target.index, md5, directory, archivePath: archive?.archivePath, member: archive?.member, nativePath: target.nativePath }
  }

  private async run(job: Job, settings: QueueOptions, signal: AbortSignal): Promise<void> {
    try {
      this.outputPath(job)
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted()
        const { candidates } = resolveBookCandidates(this.deps.catalog, this.deps.inventory, job.book_id)
        const candidate = candidates[0]
        const archive = candidate && 'member' in candidate ? candidate : undefined
        if (candidates.length !== 1 || candidate.btih !== job.btih || candidate.index !== job.index || candidate.size !== job.size || this.digest(job.book_id) !== job.md5 || archive?.archivePath !== (job.archivePath ?? undefined) || archive?.member !== (job.member ?? undefined) || candidate.nativePath !== (job.nativePath ?? undefined)) throw new Error('The indexed match changed. Remove this entry and queue the book again.')
        const source = getManifestLocation(this.deps.inventory, job.btih)
        if (!source) throw new Error('The torrent file is unavailable. Re-index its folder and retry.')
        try {
          await (this.deps.transfer ?? retrieveBook)(source, job.directory, job.fileName, job, signal,
            (manifest, stage, index, signal) => runAriaTorrent(manifest, stage, index, signal, false, settings, {
              resume: true, onProgress: this.deps.onProgress && ((progress) => this.deps.onProgress?.(job.id, progress.percent))
            }))
          this.setStatus(job.id, 'completed')
          return
        } catch (error) {
          if (!(error instanceof RetryableTransferError) || attempt >= settings.retryLimit || signal.aborted) throw error
          this.setStatus(job.id, 'downloading', `Retry ${attempt + 1} of ${settings.retryLimit} starts shortly.`)
          await delay(1000 * (attempt + 1), undefined, { signal })
          this.setStatus(job.id, 'downloading')
        }
      }
    } catch (error) {
      if (signal.aborted) this.setStatus(job.id, 'paused')
      else this.setStatus(job.id, 'failed', errorMessage(error))
    }
  }

  private digest(id: string): string | null {
    return bookMd5(id) ?? getZlib3FileMapping(this.deps.catalog, id)?.md5 ?? null
  }

  private job(id: string): Job {
    const job = this.db.prepare('SELECT * FROM downloads WHERE id = ?').get(id) as Job | undefined
    if (!job) throw new Error('This download no longer exists.')
    return job
  }

  private outputPath(job: Job): string {
    const [hash, format, extra] = job.fileName.split('.')
    if (extra !== undefined || !/^[a-f0-9]{32}$/.test(hash) || hash !== job.md5 || !formats.has(format) || !isAbsolute(job.directory)) throw new Error('Invalid download filename or directory.')
    return join(job.directory, job.fileName)
  }

  private setStatus(id: string, status: DownloadItem['status'], error: string | null = null): void {
    this.db.prepare('UPDATE downloads SET status = ?, error = ? WHERE id = ?').run(status, error, id)
    this.deps.onProgress?.(id, undefined)
    this.changed()
  }

  private changed(): void { this.deps.onChanged?.(++this.revision) }
}
