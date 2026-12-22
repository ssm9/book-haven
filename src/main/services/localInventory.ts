import { lstat, mkdir, mkdtemp, opendir, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { MAX_INVENTORY_BYTES, type InventoryRecord } from './inventory'
import { inspectLocalManifest } from './manifestIndex'
import { readSetupFile } from './setupFetch'

const MAX_MANIFEST_BYTES = 128 * 1024 * 1024
const MAX_MANIFESTS = 20_000
const MAX_DIRECTORY_ENTRIES = 100_000

export interface LocalInventoryResult {
  path: string
  count: number
  skipped: number
  manifests: { btih: string; path: string }[]
}

/** Build an offline inventory of regular .torrent members of the selected directory. */
export async function generateLocalInventory(
  manifestsDirectory: string,
  cacheDirectory: string,
  signal: AbortSignal,
  onProgress?: (scanned: number, total: number) => void
): Promise<LocalInventoryResult> {
  signal.throwIfAborted()
  const source = resolve(manifestsDirectory)
  const selected = await lstat(source, { bigint: true })
  if (!selected.isDirectory()) throw new Error('Select a regular folder of .torrent manifests.')
  const checkDirectory = async (): Promise<void> => {
    const current = await lstat(source, { bigint: true })
    if (!current.isDirectory() || current.dev !== selected.dev || current.ino !== selected.ino) {
      throw new Error('The selected manifest folder changed during scanning.')
    }
  }
  const names: string[] = []
  let entries = 0
  for await (const entry of await opendir(source)) {
    signal.throwIfAborted()
    if (++entries > MAX_DIRECTORY_ENTRIES) throw new Error('The selected folder contains too many entries.')
    if (/\.torrent$/i.test(entry.name)) {
      if (names.length >= MAX_MANIFESTS) throw new Error('Select a folder of at most 20,000 torrent manifests.')
      names.push(entry.name)
    }
  }
  const manifests: LocalInventoryResult['manifests'] = []
  const rows: InventoryRecord[] = []
  const seen = new Set<string>()
  const report = (scanned: number): void => {
    try { onProgress?.(scanned, names.length) } catch { /* Observer only. */ }
    signal.throwIfAborted()
  }
  report(0)
  let byteLength = 2
  for (const [index, name] of names.sort().entries()) {
    signal.throwIfAborted()
    await checkDirectory()
    const path = join(source, name)
    let row: InventoryRecord | undefined
    try {
      const bytes = await readSetupFile(path, MAX_MANIFEST_BYTES, signal)
      if (bytes) {
        const { btih, name: root, files } = inspectLocalManifest(bytes)
        const namedHash = /^([a-f0-9]{40})\.torrent$/i.exec(name)?.[1]
        const displayName = /\.torrent$/i.test(root) ? root : `${root}.torrent`
        if ((!namedHash || btih === namedHash.toLowerCase()) && !seen.has(btih) && root.trim() && displayName.length <= 1024) {
          row = {
            btih, display_name: displayName, group_name: 'local', is_metadata: false,
            data_size: files.reduce((size, file) => size + file.size, 0)
          }
        }
      }
    } catch { signal.throwIfAborted() /* Ignore unreadable, changing or malformed manifest entries. */ }
    if (row) {
      byteLength += Buffer.byteLength(JSON.stringify(row)) + Number(rows.length > 0)
      if (byteLength > MAX_INVENTORY_BYTES) throw new Error('Generated inventory exceeds 64 MiB limit.')
      seen.add(row.btih)
      rows.push(row)
      manifests.push({ btih: row.btih, path })
    }
    report(index + 1)
  }
  await checkDirectory()
  signal.throwIfAborted()
  if (!rows.length) throw new Error('No valid v1 torrent manifests found in the selected folder.')

  const directory = resolve(cacheDirectory)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (!(await lstat(directory)).isDirectory()) throw new Error('The setup cache is not a regular directory.')
  const path = join(directory, 'torrents.local.json')
  const stage = await mkdtemp(join(directory, '.setup-'))
  try {
    const temporary = join(stage, 'inventory')
    await writeFile(temporary, JSON.stringify(rows), { flag: 'wx', mode: 0o600, signal })
    const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error })
    if (existing && !existing.isFile()) throw new Error('The local inventory cache is not a regular file.')
    signal.throwIfAborted()
    await rename(temporary, path)
  } catch (error) {
    signal.throwIfAborted()
    throw error
  } finally { await rm(stage, { recursive: true, force: true, maxRetries: 2 }) }
  return { path, count: rows.length, skipped: names.length - rows.length, manifests }
}
