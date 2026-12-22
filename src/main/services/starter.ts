import type Database from 'better-sqlite3'
import { statfs } from 'node:fs/promises'
import { dirname } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import { parse } from 'csv-parse'
import { decimalId, field, md5Id, type SourceBook, type SourceImportResult, writeSourceBooks } from './sourceCatalog'
import { type SourceInputFile, sourceFileChunks, withSourceInput } from './sourceInputFile'
import { readSourceParquet } from './sourceParquet'
import { importZlib3Parquet } from './sourceRecords'
import { downloadFixedStarterInput, type StarterDownloadProgress, verifyStarterInput } from './starterDownload'
import { starterInput, starterMaxBytes } from './starterInputs'
import type { BindRelease } from './releaseLookup'

export { STARTER_INPUTS, ZLIB3_INPUTS, type StarterInput, type StarterInputKind } from './starterInputs'

export function downloadStarterInput(id: string, directory: string, signal: AbortSignal, onProgress?: StarterDownloadProgress): Promise<string> {
  return Promise.resolve().then(() => downloadFixedStarterInput(starterInput(id), directory, signal, onProgress))
}

const GUTENBERG_COLUMNS = ['Text#', 'Type', 'Title', 'Authors', 'Language'] as const

export async function* readGutenbergBooks(file: SourceInputFile, signal: AbortSignal): AsyncGenerator<SourceBook> {
  const input = Readable.from(sourceFileChunks(file, signal), { objectMode: false, highWaterMark: 64 * 1024 })
  const gzip = createGunzip({ chunkSize: 64 * 1024 })
  const csv = parse({ bom: true, record_delimiter: ['\r\n', '\n'], skip_empty_lines: true, max_record_size: 1024 * 1024 })
  const done = pipeline(input, gzip, csv, { signal })
  void done.catch(() => undefined)
  try {
    let columns: number[] | undefined
    for await (const row of csv as AsyncIterable<string[]>) {
      signal.throwIfAborted()
      if (!columns) {
        columns = GUTENBERG_COLUMNS.map((name) => row.indexOf(name))
        if (columns.includes(-1) || new Set(row).size !== row.length) throw new Error('The Gutenberg catalog does not have the expected columns.')
        continue
      }
      const [id, type, title, author, language] = columns.map((column) => row[column])
      const sourceId = decimalId(id)
      if (type !== 'Text' || !sourceId || sourceId === '0') continue
      yield { id: `gutenberg:${sourceId}`, title: field(title), author: field(author), year: '', language: field(language), format: '', isbn: '' }
    }
    await done
    if (!columns) throw new Error('The Gutenberg catalog is empty.')
  } finally { csv.destroy(); await done.catch(() => undefined) }
}

export async function* readStarterParquetBooks(file: SourceInputFile, signal: AbortSignal, bind?: BindRelease): AsyncGenerator<SourceBook> {
  for await (const [title, author, year, language, extension, md5, zlibraryId, pilimiTorrent] of readSourceParquet(file, 'starter', signal)) {
    const digest = md5Id(md5)
    const sourceId = decimalId(zlibraryId)
    if (!digest && (!sourceId || sourceId === '0')) throw new Error('Z-Library row lacks a valid MD5 or source ID.')
    // Keep the exact release basename. Only the documented Pilimi releases use the Z-Library
    // numeric ID as a filename; other literal releases still retain an MD5 lookup hint.
    const filename = sourceId && sourceId !== '0' && typeof pilimiTorrent === 'string' && /^pilimi-zlib2?-\d+-\d+\.torrent$/.test(pilimiTorrent)
      ? sourceId : undefined
    const hint = digest && typeof pilimiTorrent === 'string' && /^[A-Za-z0-9][A-Za-z0-9._,-]{0,1015}\.torrent$/.test(pilimiTorrent)
      ? { torrent_path: pilimiTorrent, collection: 'zlib' } : undefined
    const paths = hint ? JSON.stringify([{ ...(bind?.(hint) ?? hint), file_level1: filename }]) : undefined
    yield { id: digest ?? `zlibrary:${sourceId}`, title: field(title), author: field(author), year: field(year),
      language: field(language), format: field(extension).toLowerCase(), isbn: '', paths }
  }
}

/** Verify the selected artifact before any writes; cancellation keeps only committed batches. */
export async function importStarterInput(db: Database.Database, id: string, path: string, signal: AbortSignal,
  onProgress?: (records: number) => void, bind?: BindRelease): Promise<SourceImportResult> {
  const input = starterInput(id)
  const disk = await statfs(dirname(db.name === ':memory:' ? path : db.name), { bigint: true })
  if (disk.bavail * disk.bsize < 4n * 1024n ** 3n) throw new Error('Not enough free space for the starter catalog build.')
  return withSourceInput(path, starterMaxBytes(input), signal, async (file) => {
    await verifyStarterInput(file, input, signal)
    if (input.kind === 'zlib3-parquet') return importZlib3Parquet(db, file, signal, onProgress)
    const books = input.kind === 'gutenberg-csv' ? readGutenbergBooks(file, signal) : readStarterParquetBooks(file, signal, bind)
    return writeSourceBooks(db, input.collection, books, signal, onProgress, file.check)
  })
}
