import { link, lstat, mkdir, mkdtemp, opendir, readFile, rm, rmdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const active = new Set<string>()
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT'

async function directory(path: string): Promise<void> {
  try { await mkdir(path, { mode: 0o700 }) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  if (!(await lstat(path)).isDirectory()) throw new Error('The torrent work directory is not a regular directory.')
}

/** aria2 can touch adjacent-file fragments and control files as well as the selected payload. */
async function checkWorkTree(path: string, signal: AbortSignal): Promise<void> {
  let entries = 0
  async function check(folder: string, depth: number): Promise<void> {
    if (depth > 40) throw new Error('The torrent work directory is too deeply nested.')
    for await (const entry of await opendir(folder)) {
      signal.throwIfAborted()
      if (++entries > 200_000) throw new Error('The torrent work directory contains too many entries.')
      const file = join(folder, entry.name)
      const info = await lstat(file)
      if (info.isDirectory()) await check(file, depth + 1)
      else if (!info.isFile() || info.nlink !== 1) throw new Error('The torrent work directory contains an unexpected file or link.')
    }
  }
  await check(path, 0)
}

async function writeManifest(path: string, bytes: Buffer): Promise<void> {
  try { await writeFile(path, bytes, { flag: 'wx', mode: 0o600 }); return }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  const info = await lstat(path)
  if (!info.isFile() || info.nlink !== 1 || info.size !== bytes.length || !(await readFile(path)).equals(bytes)) {
    throw new Error('The saved torrent work manifest does not match the current manifest. Move its work folder aside and retry.')
  }
}

export interface TorrentStage {
  path: string
  data: string
  torrent: string
  /** Recover a publication interrupted before the SQLite transaction. */
  published(output: string, expectedSize: number): Promise<boolean>
  publish(output: string, expectedSize: number): Promise<void>
}

/** Stable work folders are private to a release/file pair. Failed and paused transfers retain their pieces. */
export async function withTorrentStage<T>(root: string, name: string | undefined, manifest: Buffer, signal: AbortSignal, work: (stage: TorrentStage) => Promise<T>): Promise<T> {
  if (name !== undefined && !/^[a-f0-9]{40}-[1-9][0-9]{0,5}(?:-[a-f0-9]{32})?$/.test(name)) throw new Error('Invalid torrent work key.')
  const base = join(root, '.partial')
  if (name) await directory(base)
  const path = name ? join(base, name) : await mkdtemp(join(root, '.torrent-'))
  const lock = resolve(path)
  if (active.has(lock)) throw new Error('This torrent file is already transferring.')
  active.add(lock)
  let complete = false
  try {
    await directory(path)
    const data = join(path, 'data'), torrent = join(path, 'source.torrent')
    await directory(data)
    await writeManifest(torrent, manifest)
    const payload = join(data, 'payload')
    const published: TorrentStage['published'] = async (output, expectedSize) => {
      const final = await lstat(output, { bigint: true }).catch((error: unknown) => { if (missing(error)) return null; throw error })
      if (!final) return false
      const staged = await lstat(payload, { bigint: true }).catch((error: unknown) => { if (missing(error)) return null; throw error })
      if (!staged?.isFile() || !final.isFile() || staged.size !== BigInt(expectedSize) || final.size !== staged.size || !staged.ino || final.ino !== staged.ino || final.dev !== staged.dev) {
        throw new Error('This shard already exists in the metadata folder. Choose it with Import or resume metadata.')
      }
      return true
    }
    const result = await work({ path, data, torrent, published, async publish(output, expectedSize) {
      const info = await lstat(payload)
      if (!info.isFile() || info.nlink !== 1 || info.size !== expectedSize) throw new Error('The downloaded metadata has an unexpected size or type.')
      signal.throwIfAborted()
      await link(payload, output)
    } })
    complete = true
    return result
  } finally {
    if (!name || complete) {
      await rm(path, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined)
      if (name) await rmdir(base).catch(() => undefined)
    }
    active.delete(lock)
  }
}

export function verifyTorrentWorkFiles(stage: TorrentStage, signal: AbortSignal): Promise<void> {
  return checkWorkTree(stage.data, signal)
}
