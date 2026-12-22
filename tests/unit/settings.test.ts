// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsStore } from '../../src/main/services/settings'
import type { TransferSettings } from '../../src/shared/settings'

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, renameSync: vi.fn(fs.renameSync) }
})

const defaultTransfer: TransferSettings = {
  retryLimit: 0,
  downloadKiBps: 0,
  uploadKiBps: 0,
  concurrency: 1
}
const customTransfer: TransferSettings = {
  retryLimit: 5,
  downloadKiBps: 1_048_576,
  uploadKiBps: 1_048_576,
  concurrency: 4
}

describe('SettingsStore', () => {
  let root: string
  let file: string
  let store: SettingsStore

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'book-haven-settings-'))
    file = join(root, 'settings.json')
    store = new SettingsStore(root)
  })

  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('uses the existing data and books locations and leaves disk untouched on first read', () => {
    const defaults = { databaseDirectory: root, downloadDirectory: join(root, 'books'), ...defaultTransfer }
    const result = store.get()
    expect(result).toEqual(defaults)
    result.retryLimit = 5
    expect(store.get()).toEqual(defaults)
    expect(readdirSync(root)).toEqual([])
  })

  it('persists both directory selections and all transfer values independently', () => {
    const databaseDirectory = join(root, 'Library data')
    const downloadDirectory = join(root, 'My books')
    mkdirSync(databaseDirectory)
    mkdirSync(downloadDirectory)
    expect(store.setDirectory('database', databaseDirectory)).toMatchObject({
      databaseDirectory,
      downloadDirectory: join(root, 'books')
    })
    const expected = { databaseDirectory, downloadDirectory, ...customTransfer }
    expect(store.update(customTransfer)).toMatchObject(customTransfer)
    expect(store.setDirectory('downloads', downloadDirectory)).toEqual(expected)
    expect(new SettingsStore(root).get()).toEqual(expected)
    expect(store.update(defaultTransfer)).toEqual({ ...expected, ...defaultTransfer })
    expect(readdirSync(databaseDirectory)).toEqual([])
    expect(readdirSync(downloadDirectory)).toEqual([])
  })

  it('rejects malformed or out-of-range updates without changing any saved fields', () => {
    store.update(customTransfer)
    const before = readFileSync(file)
    const invalidValues = [
      undefined,
      null,
      [],
      {},
      { retryLimit: 1 },
      { ...defaultTransfer, databaseDirectory: root },
      ...[-1, 6, 2.5, '2', NaN, Infinity].map((retryLimit) => ({ ...defaultTransfer, retryLimit })),
      ...[-1, 1_048_577, 0.5].map((downloadKiBps) => ({ ...defaultTransfer, downloadKiBps })),
      ...[-1, 1_048_577, 0.5].map((uploadKiBps) => ({ ...defaultTransfer, uploadKiBps })),
      ...[0, 5, 1.5].map((concurrency) => ({ ...defaultTransfer, concurrency }))
    ]
    for (const values of invalidValues) expect(() => store.update(values)).toThrow()
    expect(readFileSync(file)).toEqual(before)
  })

  it('rejects relative, missing, non-directory and NUL-containing paths', () => {
    store.update(defaultTransfer)
    const before = readFileSync(file)
    for (const path of ['', 'relative/books', join(root, 'missing'), file, `${root}\0suffix`]) {
      expect(() => store.setDirectory('downloads', path)).toThrow('Choose an existing directory')
    }
    expect(readFileSync(file)).toEqual(before)
  })

  it('recovers per field from readable malformed settings without rewriting on load', () => {
    const saved = JSON.stringify({
      databaseDirectory: 'relative',
      downloadDirectory: join(root, 'temporarily unavailable'),
      retryLimit: 9,
      downloadKiBps: 512,
      uploadKiBps: '8',
      concurrency: 2
    })
    writeFileSync(file, saved)
    expect(store.get()).toEqual({
      ...defaultTransfer,
      databaseDirectory: root,
      downloadDirectory: join(root, 'temporarily unavailable'),
      downloadKiBps: 512,
      concurrency: 2
    })
    expect(readFileSync(file, 'utf8')).toBe(saved)
  })

  it.each([Buffer.from('{"retryLimit":'), Buffer.from('[]'), Buffer.from('{"unknown":"\xff"}', 'latin1')])(
    'keeps unreadable settings intact despite using defaults',
    (bytes) => {
      writeFileSync(file, bytes)
      expect(store.get()).toMatchObject(defaultTransfer)
      expect(() => store.update(customTransfer)).toThrow('Restore or rename settings.json')
      expect(() => store.setDirectory('downloads', root)).toThrow('Restore or rename settings.json')
      expect(readFileSync(file)).toEqual(bytes)
      expect(readdirSync(root)).toEqual(['settings.json'])
    }
  )

  it('does not replace a non-file settings path', () => {
    mkdirSync(file)
    expect(store.get()).toMatchObject(defaultTransfer)
    expect(() => store.update(customTransfer)).toThrow('Restore or rename settings.json')
    expect(readdirSync(file)).toEqual([])
  })

  it('keeps the prior snapshot and removes staging files if replacement fails', () => {
    store.update(defaultTransfer)
    const before = readFileSync(file)
    vi.mocked(renameSync).mockImplementationOnce(() => {
      throw new Error('Test rename failure')
    })
    expect(() => store.update(customTransfer)).toThrow('Test rename failure')
    expect(readFileSync(file)).toEqual(before)
    expect(store.get()).toMatchObject(defaultTransfer)
    expect(readdirSync(root)).toEqual(['settings.json'])
  })
})
