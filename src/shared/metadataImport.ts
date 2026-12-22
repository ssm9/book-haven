/** Cumulative processed records by outcome; repeated IDs can contribute more than once. */
export interface MetadataImportCounts {
  inserted: number
  updated: number
  unchanged: number
}

/** Cumulative committed work for the selected snapshot, not just this run. */
export interface MetadataImportProgress extends MetadataImportCounts {
  fileName: string
  committedBytes: number // Uncompressed, including line endings.
  totalBytes: number | null // Unknown for gzip.
}

export type MetadataImportUpdate = MetadataImportProgress & { phase: 'replaying' | 'importing' }
export type MetadataImportResult = MetadataImportProgress & { status: 'paused' | 'complete' }

export type MetadataImportSelection = MetadataImportResult | { status: 'changed' } | null

export interface MetadataShard {
  btih: string
  index: number
  name: string
  release: string
  size: number
}

export interface MetadataImportApi {
  listShards(query: string): Promise<MetadataShard[]>
  downloadShard(btih: string, index: number): Promise<{ fileName: string } | null>
  /** Select a file locally in main. Reselect the same file to resume after quitting. */
  chooseAndImport(restart?: boolean): Promise<MetadataImportSelection>
}
