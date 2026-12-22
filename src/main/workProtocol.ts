import type { WorkService } from './workService'
import type { ActivitySnapshot } from '../shared/activity'

// This is a private, main-to-worker protocol. Renderer IPC has its own fixed handlers.
export const workMethods = [
  'pause', 'settingsChanged', 'setupOverview', 'starterStatus', 'selectedShards',
  'setupGenerate', 'setupStarter', 'setupBookManifests', 'setupSource', 'setupInventory',
  'setupManifest', 'setupPrepare', 'setupBuild',
  'inventoryCount', 'inventorySearch', 'inventoryImport', 'inventoryManifest', 'inventoryFolder',
  'inventoryResume', 'libraryList', 'libraryAdd', 'libraryAddMany',
  'libraryRemove', 'libraryRemoveMany', 'catalogResolve', 'catalogCount', 'catalogCollections',
  'catalogSearch', 'catalogImport', 'metadataShards', 'metadataShard',
  'metadataDownload', 'downloadMatchingIds', 'downloadsList', 'downloadsEnqueue',
  'downloadsEnqueueMany', 'downloadsPause', 'downloadsResume', 'downloadsRemove', 'downloadsFile', 'shutdown'
] as const satisfies readonly (keyof WorkService)[]

export type WorkMethod = (typeof workMethods)[number]
export type WorkArgs<K extends WorkMethod> = Parameters<WorkService[K]>
export type WorkResult<K extends WorkMethod> = Awaited<ReturnType<WorkService[K]>>
export type WorkRequest = { [K in WorkMethod]: { id: number; method: K; args: WorkArgs<K> } }[WorkMethod]
export type WorkResponse =
  | { type: 'activity'; snapshot: ActivitySnapshot }
  | { type: 'success'; id: number; value: WorkResult<WorkMethod> }
  | { type: 'failure'; id: number; message: string }
