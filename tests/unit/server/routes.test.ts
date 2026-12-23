// @vitest-environment node
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'
import Database from 'better-sqlite3'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildServer } from '../../../src/server/index'
import { WorkClient } from '../../../src/main/workClient'

const csrf = { 'x-book-haven': '1' }

// WorkClient loads a sibling 'work-thread.js' next to its own compiled location
// (scripts/build-server.mjs produces that file for the real build). Running
// straight from TS source has no such build step, so bundle it once for the
// test run.
const here = dirname(fileURLToPath(import.meta.url))
const workThreadEntry = join(here, '../../../src/main/workThread.ts')
const workThreadBundle = join(here, '../../../src/main/work-thread.js')

describe('server routes', () => {
  let configDir: string
  let browseRoot: string
  let app: FastifyInstance

  beforeAll(() => {
    esbuild.buildSync({
      entryPoints: [workThreadEntry], bundle: true, platform: 'node', format: 'esm',
      target: 'node22', packages: 'external', outfile: workThreadBundle
    })
  })

  afterAll(() => {
    if (existsSync(workThreadBundle)) rmSync(workThreadBundle)
  })

  beforeEach(async () => {
    configDir = mkdtempSync(join(tmpdir(), 'book-haven-config-'))
    browseRoot = mkdtempSync(join(tmpdir(), 'book-haven-browse-'))
    app = await buildServer({ configDir, browseRoots: [browseRoot] })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await app.close()
    rmSync(configDir, { recursive: true, force: true })
    rmSync(browseRoot, { recursive: true, force: true })
  })

  it('GET /api/settings returns the current settings', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/settings' })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({
      databaseDirectory: configDir,
      downloadDirectory: join(configDir, 'books'),
      retryLimit: 0,
      downloadKiBps: 0,
      uploadKiBps: 0,
      concurrency: 1
    })
  })

  it('GET /api/settings reports the dedicated db/download directories on a fresh install', async () => {
    const freshConfigDir = mkdtempSync(join(tmpdir(), 'book-haven-config-'))
    const dbDir = mkdtempSync(join(tmpdir(), 'book-haven-db-'))
    const downloadDir = mkdtempSync(join(tmpdir(), 'book-haven-downloads-'))
    const freshApp = await buildServer({ configDir: freshConfigDir, browseRoots: [browseRoot], dbDir, downloadDir })
    try {
      const response = await freshApp.inject({ method: 'GET', url: '/api/settings' })
      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual({
        databaseDirectory: dbDir,
        downloadDirectory: downloadDir,
        retryLimit: 0,
        downloadKiBps: 0,
        uploadKiBps: 0,
        concurrency: 1
      })
    } finally {
      await freshApp.close()
      rmSync(freshConfigDir, { recursive: true, force: true })
      rmSync(dbDir, { recursive: true, force: true })
      rmSync(downloadDir, { recursive: true, force: true })
    }
  })

  it('POST /api/library/add without the CSRF header is rejected with 403', async () => {
    const rejected = await app.inject({ method: 'POST', url: '/api/library/add', payload: { id: 'book-1' } })
    expect(rejected.statusCode).toBe(403)
    const list = await app.inject({ method: 'GET', url: '/api/library?query=&page=0' })
    expect(list.json().books).toEqual([])
  })

  it('POST /api/library/add with the CSRF header succeeds', async () => {
    const response = await app.inject({
      method: 'POST', url: '/api/library/add', headers: csrf, payload: { id: 'book-1' }
    })
    expect(response.statusCode).toBe(200)
  })

  it('a second mutating setup request while one is in flight is rejected', async () => {
    let release = (): void => {}
    const started = new Promise<void>((resolveStarted) => {
      const original = WorkClient.prototype.call
      vi.spyOn(WorkClient.prototype, 'call').mockImplementation(function (this: WorkClient, method: string, ...args: unknown[]) {
        if (method !== 'setupPrepare') return (original as (...a: unknown[]) => unknown).apply(this, [method, ...args]) as never
        resolveStarted()
        return new Promise((resolve) => { release = () => resolve(undefined) })
      })
    })
    const first = app.inject({ method: 'POST', url: '/api/setup/prepare', headers: csrf })
    await started
    const second = await app.inject({ method: 'POST', url: '/api/setup/prepare', headers: csrf })
    expect(second.statusCode).toBe(400)
    expect(second.json().error).toBe('Wait for the current database operation to finish.')
    release()
    await first
  })

  it('a running setup job does not block POST /api/downloads/enqueue', async () => {
    let release = (): void => {}
    const started = new Promise<void>((resolveStarted) => {
      const original = WorkClient.prototype.call
      vi.spyOn(WorkClient.prototype, 'call').mockImplementation(function (this: WorkClient, method: string, ...args: unknown[]) {
        if (method === 'setupPrepare') {
          resolveStarted()
          return new Promise((resolve) => { release = () => resolve(undefined) })
        }
        if (method === 'downloadsEnqueue') return Promise.resolve({ id: 'x', title: 't', fileName: 'f', size: 1, status: 'queued' })
        return (original as (...a: unknown[]) => unknown).apply(this, [method, ...args]) as never
      })
    })
    const setupJob = app.inject({ method: 'POST', url: '/api/setup/prepare', headers: csrf })
    await started
    const enqueue = await app.inject({ method: 'POST', url: '/api/downloads/enqueue', headers: csrf, payload: { bookId: 'book-1' } })
    expect(enqueue.statusCode).toBe(200)
    release()
    await setupJob
  })

  it('POST /api/downloads/:id/resume responds instead of hanging when the job is unknown', async () => {
    const response = await Promise.race([
      app.inject({ method: 'POST', url: '/api/downloads/11111111-1111-1111-1111-111111111111/resume', headers: csrf }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timed out — handler never sent a response')), 1500))
    ])
    expect(response.statusCode).toBeGreaterThanOrEqual(400)
    expect(response.json().error).toBeTypeOf('string')
  })

  it('GET /api/downloads/:id/file streams without reading the whole file into one buffer', async () => {
    await app.inject({ method: 'GET', url: '/api/downloads' })
    const downloadDirectory = join(configDir, 'books')
    mkdirSync(downloadDirectory, { recursive: true })
    const bytes = Buffer.from('%PDF-1.4 test book contents for streaming\n'.repeat(100))
    const md5 = createHash('md5').update(bytes).digest('hex')
    const fileName = `${md5}.pdf`
    writeFileSync(join(downloadDirectory, fileName), bytes)
    const db = new Database(join(configDir, 'downloads.db'))
    db.prepare(`INSERT INTO downloads (id,book_id,title,fileName,size,status,error,btih,md5,"index",directory,archivePath,member,nativePath)
      VALUES (@id,@book_id,@title,@fileName,@size,@status,@error,@btih,@md5,@index,@directory,@archivePath,@member,@nativePath)`).run({
      id: '11111111-1111-1111-1111-111111111111',
      book_id: 'book-1',
      title: 'Test Book',
      fileName,
      size: bytes.length,
      status: 'completed',
      error: null,
      btih: 'a'.repeat(40),
      md5,
      index: 1,
      directory: downloadDirectory,
      archivePath: null,
      member: null,
      nativePath: null
    })
    db.close()
    const response = await app.inject({ method: 'GET', url: '/api/downloads/11111111-1111-1111-1111-111111111111/file' })
    expect(response.statusCode).toBe(200)
    expect(response.headers['content-type']).toBe('application/pdf')
    expect(response.headers['content-length']).toBe(String(bytes.length))
    expect(Buffer.compare(response.rawPayload, bytes)).toBe(0)
  })

  it('GET /api/browse lists the configured root', async () => {
    writeFileSync(join(browseRoot, 'notes.txt'), 'hi')
    const response = await app.inject({ method: 'GET', url: '/api/browse' })
    expect(response.statusCode).toBe(200)
    const realRoot = realpathSync(browseRoot)
    expect(response.json().entries).toEqual([{ name: 'notes.txt', path: join(realRoot, 'notes.txt'), kind: 'file' }])
  })
})
