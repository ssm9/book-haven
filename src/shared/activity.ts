import type { SetupProgress } from './databaseSetup'
import type { MetadataImportUpdate } from './metadataImport'
import type { BatchResult } from './inventory'

export type JobState = 'running' | 'pausing' | 'complete' | 'paused' | 'failed'
export type JobProgress =
  | { kind: 'setup'; value: SetupProgress }
  | { kind: 'folder'; value: BatchResult }
  | { kind: 'import'; value: MetadataImportUpdate }
  | { kind: 'inventory'; phase: 'Reading inventory' | 'Saving releases'; completed?: number; total?: number }
  | { kind: 'transfer'; percent: number }

export interface ActivityJob {
  id: number
  title: string
  state: JobState
  canPause: boolean
  startedAt: number
  finishedAt?: number
  progress?: JobProgress
  message?: string
}

export interface ActivitySnapshot {
  current: ActivityJob | null
  recent: ActivityJob[]
  downloads: { active: number; queued: number; revision: number; transfers: { id: string; title: string; percent?: number }[] }
  unavailable?: boolean
}

export interface ActivityApi {
  snapshot(): Promise<ActivitySnapshot>
  onChange(callback: (snapshot: ActivitySnapshot) => void): () => void
  pause(id: number): Promise<void>
}
