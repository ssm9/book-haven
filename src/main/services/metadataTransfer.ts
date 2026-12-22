import type Database from 'better-sqlite3'
import { lstat, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { MetadataShard } from '../../shared/metadataImport'
import { prepareTransferManifest, readLocalManifest } from './manifestIndex'
import { ensureTransferSpace, runAriaTorrent, type TorrentRunner } from './bookTransfer'
import { verifyTorrentWorkFiles, withTorrentStage } from './torrentStage'
import { classifyMetadataFile, isZlib3MapPart } from './metadataFormats'

const from = `FROM manifest_metadata m JOIN manifest_files f ON f.btih = m.btih AND f.file_index = m.file_index
  JOIN releases r ON r.btih = m.btih COLLATE NOCASE JOIN manifest_locations l ON l.btih = m.btih`
const columns = 'm.btih, m.file_index AS "index", m.name, r.name AS release, f.size'

function indexed(db: Database.Database): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='manifest_metadata'").get()
}

export function listMetadataShards(db: Database.Database, query: string, includeSourceTables = false): MetadataShard[] {
  if (!indexed(db)) return []
  const term = `%${query.trim().replace(/[\\%_]/g, '\\$&')}%`
  return db.prepare(`SELECT ${columns} ${from} WHERE f.size > 0 AND (? OR m.name NOT LIKE '%.dat.gz')
    AND (m.name LIKE ? ESCAPE '\\' OR r.name LIKE ? ESCAPE '\\') ORDER BY r.name, m.file_index LIMIT 100`).all(Number(includeSourceTables), term, term) as MetadataShard[]
}

export function metadataShardsForRelease(db: Database.Database, btih: string): MetadataShard[] {
  if (!indexed(db)) return []
  return db.prepare(`SELECT ${columns} ${from} WHERE m.btih = ? AND f.size > 0 ORDER BY m.file_index`).all(btih) as MetadataShard[]
}

export function metadataShard(db: Database.Database, btih: string, index: number, includeSourceTables = false): (MetadataShard & { source: string }) | undefined {
  if (!indexed(db)) return undefined
  const matches = db.prepare(`SELECT ${columns}, l.path AS source ${from} WHERE m.btih = ? AND m.file_index = ? AND f.size > 0
    AND (? OR m.name NOT LIKE '%.dat.gz') LIMIT 2`).all(btih, index, Number(includeSourceTables))
  return matches.length === 1 ? matches[0] as MetadataShard & { source: string } : undefined
}

export function metadataShardFileName(shard: MetadataShard): string {
  const suffix = shard.name.endsWith('.dat.gz') ? '.dat.gz' : shard.name.toLowerCase().endsWith('.gz') ? '.jsonl.gz' : '.jsonl'
  return `${shard.btih}-${shard.index}${suffix}`
}

/** aria2 verifies the BitTorrent pieces. The metadata importer separately validates the records. */
export interface MetadataTransferOptions {
  resume?: boolean
  onPublished?: (path: string) => Promise<void>
}

export async function downloadMetadataShard(shard: MetadataShard & { source: string }, root: string, signal: AbortSignal, run: TorrentRunner = runAriaTorrent, options: MetadataTransferOptions = {}): Promise<{ fileName: string }> {
  signal.throwIfAborted()
  const source = await lstat(shard.source).catch(() => null)
  if (!source?.isFile()) throw new Error('Re-index the local metadata torrent and try again.')
  const manifest = prepareTransferManifest(readLocalManifest(shard.source), shard.btih)
  const file = manifest.files[shard.index - 1]
  if (!file?.metadataName || file.metadataName !== shard.name || file.size !== shard.size || shard.size <= 0) throw new Error('The indexed metadata file no longer matches.')
  const format = classifyMetadataFile(shard.name)
  if (shard.name.endsWith('.dat.gz') && !format) throw new Error('This metadata table is not a supported import format.')
  if (format?.kind === 'zlib3-map' && manifest.files.filter(({ metadataName }) => metadataName && isZlib3MapPart(metadataName)).length !== 1) {
    throw new Error('This manifest contains multiple Z-Library 3 map parts. A complete single-file map is required.')
  }
  const fileName = metadataShardFileName(shard)
  await mkdir(root, { recursive: true, mode: 0o700 })
  if (!(await lstat(root)).isDirectory()) throw new Error('The metadata cache is not a regular directory.')
  const output = join(root, fileName)
  return withTorrentStage(root, options.resume ? `${shard.btih}-${shard.index}` : undefined, manifest.bytes, signal, async (stage) => {
    if (!await stage.published(output, shard.size)) {
      await verifyTorrentWorkFiles(stage, signal)
      await ensureTransferSpace(root, shard.size, manifest.pieceLength, 32 * 1024 * 1024)
      await run(stage.torrent, stage.data, shard.index, signal)
      await stage.publish(output, shard.size)
    }
    await options.onPublished?.(output)
    return { fileName }
  })
}
