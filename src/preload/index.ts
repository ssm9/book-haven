import { contextBridge, ipcRenderer } from 'electron'
import type { CatalogApi, InventoryApi, LibraryApi } from '../shared/inventory'
import type { DownloadsApi } from '../shared/downloads'
import type { SettingsApi } from '../shared/settings'
import type { ActivityApi, ActivitySnapshot } from '../shared/activity'

const inventory: InventoryApi = {
  chooseAndImport: () => ipcRenderer.invoke('inventory:import'),
  indexManifest: () => ipcRenderer.invoke('inventory:manifest'),
  indexFolder: () => ipcRenderer.invoke('inventory:folder'),
  resumeFolder: () => ipcRenderer.invoke('inventory:resume'),
  count: () => ipcRenderer.invoke('inventory:count'),
  search: (query) => ipcRenderer.invoke('inventory:search', query)
}
contextBridge.exposeInMainWorld('inventory', inventory)
const catalog: CatalogApi = {
  listShards: (query) => ipcRenderer.invoke('catalog:metadata-shards', query),
  downloadShard: (btih, index) => ipcRenderer.invoke('catalog:metadata-download', btih, index),
  chooseAndImport: (restart) => ipcRenderer.invoke('catalog:import', restart),
  count: () => ipcRenderer.invoke('catalog:count'),
  collections: () => ipcRenderer.invoke('catalog:collections'),
  search: (query, page, options) => ipcRenderer.invoke('catalog:search', query, page, options),
  resolve: (id) => ipcRenderer.invoke('catalog:resolve', id)
}
contextBridge.exposeInMainWorld('catalog', catalog)
const library: LibraryApi = {
  list: (query, page, options) => ipcRenderer.invoke('library:list', query, page, options),
  add: (id) => ipcRenderer.invoke('library:add', id),
  addMany: (ids) => ipcRenderer.invoke('library:add-many', ids),
  remove: (id) => ipcRenderer.invoke('library:remove', id),
  removeMany: (ids) => ipcRenderer.invoke('library:remove-many', ids)
}
contextBridge.exposeInMainWorld('library', library)

const downloads: DownloadsApi = {
  enqueue: (bookId) => ipcRenderer.invoke('downloads:enqueue', bookId),
  enqueueMany: (bookIds) => ipcRenderer.invoke('downloads:enqueue-many', bookIds),
  enqueueMatching: (query, options) => ipcRenderer.invoke('downloads:enqueue-matching', query, options),
  list: () => ipcRenderer.invoke('downloads:list'),
  pause: (id) => ipcRenderer.invoke('downloads:pause', id),
  resume: (id) => ipcRenderer.invoke('downloads:resume', id),
  remove: (id) => ipcRenderer.invoke('downloads:remove', id),
  open: (id) => ipcRenderer.invoke('downloads:open', id)
}
contextBridge.exposeInMainWorld('downloads', downloads)

const settings: SettingsApi = {
  get: () => ipcRenderer.invoke('settings:get'),
  update: (values) => ipcRenderer.invoke('settings:update', values),
  chooseDirectory: (kind) => ipcRenderer.invoke('settings:choose-directory', kind)
}
contextBridge.exposeInMainWorld('settings', settings)

const databaseSetup: import('../shared/databaseSetup').DatabaseSetupApi = {
  overview: () => ipcRenderer.invoke('setup:overview'),
  fetchInventory: () => ipcRenderer.invoke('setup:inventory'),
  fetchManifest: (btih) => ipcRenderer.invoke('setup:manifest', btih),
  prepare: () => ipcRenderer.invoke('setup:prepare'),
  generateInventory: () => ipcRenderer.invoke('setup:generate'),
  buildStarter: (profile, sync) => ipcRenderer.invoke('setup:starter', profile, sync),
  syncBookManifests: (id) => ipcRenderer.invoke('setup:book-manifests', id),
  importSource: (format) => ipcRenderer.invoke('setup:source-file', format),
  build: (shards) => ipcRenderer.invoke('setup:build', shards)
}
contextBridge.exposeInMainWorld('databaseSetup', databaseSetup)

const activity: ActivityApi = {
  snapshot: () => ipcRenderer.invoke('activity:snapshot'),
  pause: (id) => ipcRenderer.invoke('activity:pause', id),
  onChange: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, snapshot: ActivitySnapshot): void => callback(snapshot)
    ipcRenderer.on('activity:change', listener)
    return () => ipcRenderer.removeListener('activity:change', listener)
  }
}
contextBridge.exposeInMainWorld('activity', activity)
