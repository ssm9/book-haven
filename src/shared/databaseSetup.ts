import type { MetadataShard } from './metadataImport'

export interface SetupSource {
  btih: string
  name: string
  collection: string
  mode: 'native' | 'source-table' | 'review'
  reason: string
  size?: number
  group?: string
  inspected?: boolean
  role?: 'mixed' | 'records' | 'file-map' | 'unknown'
  fileCount?: number
  exampleFiles?: string[]
}

export interface SetupShard extends MetadataShard {
  collection: string
  completed: boolean
}

export interface SetupOverview {
  sources: SetupSource[]
  shards: SetupShard[]
  running: boolean
  progress: SetupProgress | null
  starter: { completed: number; total: number }
  zlibrary3: { completed: number; total: number; mapReady: boolean }
}

export interface SetupProgress {
  phase: 'inventory' | 'manifest' | 'download' | 'import' | 'scan'
  profile?: SetupProfile
  name: string
  completed: number
  total: number
  /** Exact HTTP bytes or committed import bytes, not torrent apparent file length. */
  bytes?: number
  totalBytes?: number
  transfer?: { bytes: number; totalBytes: number; percent: number }
  records?: number
  inventoryRecords?: { completed: number; total?: number }
}

export interface SetupShardId { btih: string; index: number }
export interface SetupBuildResult {
  completed: number
  skipped: number
  paused: boolean
}

export const sourceFormats = {
  'zlib3-records': 'Z-Library 3 projected JSONL',
  'zlib3-parquet': 'Z-Library 3 projected Parquet',
  'duxiu-unified': 'DuXiu from unified AA records',
  'ia-metadata': 'Internet Archive texts metadata JSONL',
  'hathifiles': 'HathiFiles records as JSONL'
} as const
export type SourceFormat = keyof typeof sourceFormats

export interface ManifestSyncResult { indexed: number; failed: number; paused: boolean; discoveryPending: boolean }
export interface LocalInventoryResult { count: number; skipped: number; indexed: number; failed: number; paused: boolean }
export type SetupProfile = 'starter' | 'zlibrary3'
export interface StarterResult extends SetupBuildResult { manifests?: ManifestSyncResult; manifestError?: boolean }

export interface DatabaseSetupApi {
  overview(): Promise<SetupOverview>
  fetchInventory(): Promise<{ count: number } | null>
  fetchManifest(btih: string): Promise<{ count: number } | null>
  prepare(): Promise<(SetupOverview & { prepareFailures: number }) | null>
  generateInventory(): Promise<LocalInventoryResult | null>
  buildStarter(profile: SetupProfile, syncManifests: boolean): Promise<StarterResult | null>
  syncBookManifests(bookId?: string): Promise<ManifestSyncResult | null>
  importSource(format: SourceFormat): Promise<{ inserted: number; records: number } | null>
  build(shards: SetupShardId[]): Promise<SetupBuildResult | null>
}
