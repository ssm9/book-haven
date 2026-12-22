import { _electron as electron } from '@playwright/test'
import { DuckDBInstance } from '@duckdb/node-api'
import { access, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { dirname, join, resolve } from 'node:path'

const run = promisify(execFile)

async function findPackagedExecutable() {
  const suffixes = {
    win32: /^win(?:-.*)?-unpacked$/,
    linux: /^linux(?:-.*)?-unpacked$/,
    darwin: /^mac(?:-.*)?$/
  }
  const filenames = {
    win32: 'Book Haven.exe',
    linux: 'book-haven',
    darwin: join('Book Haven.app', 'Contents', 'MacOS', 'Book Haven')
  }
  const directories = await readdir('release', { withFileTypes: true })
  const candidates = []
  for (const entry of directories) {
    if (!entry.isDirectory() || !suffixes[process.platform]?.test(entry.name)) continue
    const filename = resolve('release', entry.name, filenames[process.platform])
    if (await access(filename).then(() => true, () => false)) candidates.push(filename)
  }
  if (candidates.length !== 1) throw new Error('Expected one packaged executable in release/. Pass its path explicitly.')
  return candidates[0]
}

const input = process.argv[2]
const executablePath = input ? resolve(input) : await findPackagedExecutable()
const resources = process.platform === 'darwin' ? join(dirname(executablePath), '..', 'Resources') : join(dirname(executablePath), 'resources')
const aria2 = join(resources, 'aria2')
const downloadEngine = join(aria2, process.platform === 'win32' ? 'aria2c.exe' : 'aria2c')
await Promise.all(['COPYING', 'SOURCES.txt', 'aria2-1.37.0.tar.xz', 'build-aria2.sh'].map((file) => access(join(aria2, file))))
const { stdout: engineInfo } = await run(downloadEngine, ['--version'], { timeout: 10000, windowsHide: true })
const engineFeatures = /^Enabled Features: (.*)$/m.exec(engineInfo)?.[1]
if (!/^aria2 version 1\.37\.0\b/m.test(engineInfo) || !engineFeatures?.includes('BitTorrent') || !engineFeatures.includes('HTTPS')) {
  throw new Error('The bundled aria2 executable lacks the expected BitTorrent or HTTPS support.')
}
const directory = await mkdtemp(join(tmpdir(), 'book-haven-packaged-'))
let app
try {
  const source = join(directory, 'fixture.parquet')
  const instance = await DuckDBInstance.create(':memory:')
  try {
    const connection = await instance.connect()
    try {
      await connection.run(`COPY (SELECT 'aacid__zlib3_records__fixture' AS aacid,
        {'zlibrary_id': 99, 'title': 'Packaged DuckDB fixture', 'author': 'Test Author', 'year': '2022',
         'language': 'en', 'extension': 'epub', 'md5_reported': '${'a'.repeat(32)}', 'isbns': ['978123'] } AS metadata)
        TO '${source.replace(/'/g, "''")}' (FORMAT PARQUET)`)
    } finally { connection.closeSync() }
  } finally { instance.closeSync() }

  app = await electron.launch({ executablePath, args: [`--user-data-dir=${join(directory, 'profile')}`], timeout: 20_000 })
  const window = await app.firstWindow({ timeout: 15_000 })
  await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, source)
  const imported = await window.evaluate(() => globalThis.databaseSetup.importSource('zlib3-parquet'))
  if (imported?.inserted !== 1) throw new Error('The packaged application did not import the Parquet record.')
  const finished = await window.evaluate(() => globalThis.activity.snapshot())
  if (finished.unavailable || finished.current || finished.recent[0]?.state !== 'complete') {
    throw new Error('The packaged background worker did not report the completed import.')
  }
  const result = await window.evaluate(() => globalThis.catalog.search('Packaged DuckDB fixture', 0, { collection: 'Z-Library 3' }))
  if (result.total !== 1 || result.books[0]?.id !== 'zlib3:99') throw new Error('The packaged application did not find the imported book.')
  console.log('Packaged smoke passed: Electron, SQLite, DuckDB Parquet search, and the built-in aria2 downloader.')
} finally {
  await app?.close()
  await rm(directory, { recursive: true, force: true, maxRetries: 3 })
}
