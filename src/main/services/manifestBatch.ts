import type Database from 'better-sqlite3'
import { opendir, lstat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { getManifestLocation, indexManifest } from './manifestIndex'

export interface BatchResult { indexed: number; files: number; failed: number; skipped: number; paused: boolean }
export interface BatchControl { pauseRequested: boolean }

/** Successful manifests are checkpointed. Failed files are retried when the scan is resumed. */
export async function indexManifestDirectory(db: Database.Database, directory: string, onProgress?: (result: BatchResult) => void, control: BatchControl = { pauseRequested: false }): Promise<BatchResult> {
  db.exec(`CREATE TABLE IF NOT EXISTS manifest_checkpoints_v6 (
    directory TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL, mtime REAL NOT NULL,
    PRIMARY KEY(directory, name)
  )`)
  const previous = db.prepare('SELECT size, mtime FROM manifest_checkpoints_v6 WHERE directory = ? AND name = ?')
  const save = db.prepare('INSERT OR REPLACE INTO manifest_checkpoints_v6 VALUES (?, ?, ?, ?)')
  const result: BatchResult = { indexed: 0, files: 0, failed: 0, skipped: 0, paused: false }
  const entries = await opendir(directory)
  for await (const entry of entries) {
    // A pause takes effect after the current manifest's transaction and checkpoint.
    if (control.pauseRequested) { result.paused = true; break }
    const match = /^([a-f0-9]{40})\.torrent$/i.exec(entry.name)
    if (!entry.isFile() || !match) { result.skipped++; continue }
    try {
      const file = join(directory, entry.name)
      const before = await lstat(file)
      if (!before.isFile() || before.isSymbolicLink()) throw new Error('Not a regular file')
      const checkpoint = previous.get(directory, entry.name) as { size: number; mtime: number } | undefined
      const indexed = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='manifest_files'").get() && db.prepare('SELECT 1 FROM manifest_files WHERE btih=? LIMIT 1').get(match[1].toLowerCase())
      if (checkpoint && indexed && checkpoint.size === before.size && checkpoint.mtime === before.mtimeMs && getManifestLocation(db, match[1].toLowerCase()) === resolve(file)) {
        result.skipped++
      } else {
        const count = indexManifest(db, match[1], file)
        const after = await lstat(file)
        if (!after.isFile() || after.isSymbolicLink() || after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new Error('File changed while indexing')
        save.run(directory, entry.name, after.size, after.mtimeMs)
        result.files += count
        result.indexed++
      }
    } catch { result.failed++ }
    onProgress?.({ ...result })
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  return result
}
