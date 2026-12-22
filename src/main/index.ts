import { app, BrowserWindow, dialog, ipcMain, session, shell } from 'electron'
import { sourceFormats, type SetupShardId, type SourceFormat } from '../shared/databaseSetup'
import { dirname, join } from 'node:path'
import { realpath, stat } from 'node:fs/promises'
import { WorkClient } from './workClient'
import { SettingsStore } from './services/settings'
import { BOOK_SELECTION_LIMIT } from '../shared/inventory'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 720,
    minHeight: 480,
    show: false,
    title: 'Book Haven',
    webPreferences: {
      preload: join(here, '../preload/index.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true
    }
  })
  win.once('ready-to-show', () => win.show())
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event) => event.preventDefault())
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) void win.loadURL(devUrl)
  else void win.loadFile(join(here, '../renderer/index.html'))
}

void app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  const userData = app.getPath('userData')
  const settings = new SettingsStore(userData)
  const initialSettings = settings.get()
  const metadataDirectory = join(initialSettings.databaseDirectory, 'metadata')
  const work = new WorkClient({ settings: initialSettings, defaultDownloadDirectory: join(userData, 'books'),
    bundledAria2Directory: app.isPackaged ? join(process.resourcesPath, 'aria2') : undefined
  }, (snapshot) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.webContents.isDestroyed()) window.webContents.send('activity:change', snapshot)
    }
  })
  let closing = false
  let confirmationOpen = false
  const trusted = (event: Electron.IpcMainInvokeEvent): void => {
    const window = BrowserWindow.fromWebContents(event.sender)
    if (!window || event.senderFrame !== window.webContents.mainFrame) throw new Error('Untrusted sender')
    const expected = process.env['ELECTRON_RENDERER_URL']
    const actual = event.senderFrame.url
    if (expected ? new URL(actual).origin !== new URL(expected).origin : actual !== pathToFileURL(join(here, '../renderer/index.html')).href) throw new Error('Untrusted origin')
  }
  const setupAvailable = (): void => {
    if (closing || confirmationOpen || work.snapshot().current) throw new Error('Wait for the current database operation to finish.')
  }
  async function confirmSetup(event: Electron.IpcMainInvokeEvent, message: string, detail: string, action: string): Promise<boolean> {
    setupAvailable()
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!owner) return false
    confirmationOpen = true
    try {
      const { response } = await dialog.showMessageBox(owner, {
        type: 'warning', message, detail, buttons: ['Cancel', action], defaultId: 0, cancelId: 0
      })
      if (response !== 1 || closing || event.sender.isDestroyed()) return false
    } finally { confirmationOpen = false }
    setupAvailable()
    return true
  }
  async function pickForJob(event: Electron.IpcMainInvokeEvent, options: Electron.OpenDialogOptions, restart = false): Promise<string | null> {
    setupAvailable()
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!owner) return null
    confirmationOpen = true
    try {
      const picked = await dialog.showOpenDialog(owner, options)
      if (picked.canceled || !picked.filePaths[0] || closing || event.sender.isDestroyed()) return null
      if (restart) {
        const { response } = await dialog.showMessageBox(owner, {
          type: 'warning', message: 'Restart the selected metadata file from the beginning?',
          detail: 'Already imported records are kept and may be updated by this file.',
          buttons: ['Cancel', 'Restart import'], defaultId: 0, cancelId: 0
        })
        if (response !== 1 || closing || event.sender.isDestroyed()) return null
      }
      return picked.filePaths[0]
    } finally { confirmationOpen = false }
  }
  ipcMain.handle('activity:snapshot', (event) => { trusted(event); return work.snapshot() })
  ipcMain.handle('activity:pause', (event, id: unknown) => {
    trusted(event)
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) throw new Error('Invalid activity ID.')
    return work.call('pause', id)
  })
  ipcMain.handle('setup:overview', (event) => { trusted(event); return work.call('setupOverview') })
  ipcMain.handle('setup:generate', async (event) => {
    trusted(event)
    const path = await pickForJob(event, { title: 'Choose a folder of torrent manifests', properties: ['openDirectory'] })
    return path ? work.call('setupGenerate', path) : null
  })
  ipcMain.handle('setup:starter', async (event, profile: unknown, sync: unknown) => {
    trusted(event)
    if ((profile !== 'starter' && profile !== 'zlibrary3') || typeof sync !== 'boolean') throw new Error('Invalid catalog build option.')
    setupAvailable()
    const { completed, total } = await work.call('starterStatus', profile)
    if (completed === total && !sync) return { completed: 0, skipped: total, paused: false }
    const label = profile === 'starter' ? 'starter catalog' : 'Z-Library 3 expansion'
    const estimate = profile === 'starter' ? 'The reference starter downloads about 4.5 GB and recommends 11 GiB of working space.' : 'Allow at least 11 GiB of working space for the five additional Parquet files and SQLite.'
    const extra = sync ? ' Book Haven may also fetch the torrent inventory and up to 100 exact catalog-mapped .torrent manifests over HTTPS. This does not contact BitTorrent peers.' : ''
    if (!await confirmSetup(event, `Build the ${label}?`, `${total - completed} metadata inputs remain. Book Haven uses HTTPS and keeps completed imports. ${estimate}${extra}`, 'Build catalog')) return null
    return work.call('setupStarter', profile, sync)
  })
  ipcMain.handle('setup:book-manifests', async (event, id: unknown) => {
    trusted(event)
    if (id !== undefined && (typeof id !== 'string' || !id || id.length > 10_000)) throw new Error('Invalid book ID.')
    const selected = id !== undefined ? 'this catalog record' : 'the catalog'
    if (!await confirmSetup(event, `Get missing torrent manifests for ${selected}?`, `Book Haven fetches the inventory if needed and up to ${id !== undefined ? 8 : 100} exact matching .torrent files from approved HTTPS sources. It does not contact peers or download books.`, 'Get manifests')) return null
    return work.call('setupBookManifests', id)
  })
  ipcMain.handle('setup:source-file', async (event, format: unknown) => {
    trusted(event)
    if (typeof format !== 'string' || !Object.hasOwn(sourceFormats, format)) throw new Error('Invalid source format.')
    const selected = format as SourceFormat
    const extensions = selected === 'zlib3-parquet' ? ['parquet'] : ['jsonl', 'gz', 'zst']
    const path = await pickForJob(event, { title: `Import ${sourceFormats[selected]}`, properties: ['openFile'], filters: [{ name: sourceFormats[selected], extensions }] })
    return path ? work.call('setupSource', selected, path) : null
  })
  ipcMain.handle('setup:inventory', async (event) => {
    trusted(event)
    if (!await confirmSetup(event, 'Download the current torrent inventory?', 'Book Haven tries the live public inventory over HTTPS, then a pinned archived copy if needed. It refreshes remote release entries and keeps releases generated only from local manifests. Your catalog and library are not deleted.', 'Download inventory')) return null
    return work.call('setupInventory')
  })
  ipcMain.handle('setup:manifest', async (event, hash: unknown) => {
    trusted(event)
    if (typeof hash !== 'string' || hash.length !== 40 || !/^[a-f0-9]{40}$/.test(hash)) throw new Error('Invalid release ID.')
    if (!await confirmSetup(event, 'Get the selected torrent manifest?', 'Book Haven uses a verified local manifest if available, or fetches the .torrent file over HTTPS. This does not download its contents or contact peers.', 'Get manifest')) return null
    return work.call('setupManifest', hash)
  })
  ipcMain.handle('setup:prepare', async (event) => {
    trusted(event)
    if (!await confirmSetup(event, 'Prepare the book metadata sources?', 'Book Haven uses your current inventory and indexed manifests where possible. If needed, it downloads the inventory and supported .torrent manifests over HTTPS. No book metadata or covers are downloaded in this step.', 'Prepare sources')) return null
    return work.call('setupPrepare')
  })
  ipcMain.handle('setup:build', async (event, selection: unknown) => {
    trusted(event)
    setupAvailable()
    if (!Array.isArray(selection) || !selection.length || selection.length > 32) throw new Error('Select between 1 and 32 metadata files.')
    const ids = new Map<string, SetupShardId>()
    for (const item of selection) {
      if (typeof item !== 'object' || item === null) throw new Error('Invalid metadata selection.')
      const { btih, index } = item as Record<string, unknown>
      if (typeof btih !== 'string' || btih.length !== 40 || !/^[a-f0-9]{40}$/.test(btih) || typeof index !== 'number' || !Number.isSafeInteger(index) || index < 1 || index > 200_000) throw new Error('Invalid metadata selection.')
      ids.set(`${btih}:${index}`, { btih, index })
    }
    const selected = [...ids.values()]
    const pending = (await work.call('selectedShards', selected)).filter((shard) => !shard.completed)
    if (!pending.length) return { completed: 0, skipped: ids.size, paused: false }
    const bytes = pending.reduce((total, shard) => total + shard.size, 0)
    if (!await confirmSetup(event, `Download and import ${pending.length} selected metadata file(s)?`, `The selected compressed files total ${(bytes / 1e9).toFixed(2)} GB before reuse of downloaded files. SQLite needs extra disk space. BitTorrent trackers and peers can see your IP address and aria2 may upload pieces. Book files and covers are not selected.`, 'Build database')) return null
    return work.call('setupBuild', selected)
  })
  ipcMain.handle('settings:get', (event) => { trusted(event); return settings.get() })
  ipcMain.handle('settings:update', (event, values: unknown) => {
    trusted(event)
    if (closing) throw new Error('Book Haven is shutting down.')
    const result = settings.update(values)
    void work.call('settingsChanged', result).catch(() => { /* Activity reports worker availability. */ })
    return result
  })
  ipcMain.handle('settings:choose-directory', async (event, kind: unknown) => {
    trusted(event)
    if (kind !== 'database' && kind !== 'downloads') throw new Error('Invalid folder type.')
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!owner || closing) return null
    const current = settings.get()
    const selection = await dialog.showOpenDialog(owner, {
      title: kind === 'database' ? 'Choose database folder for the next launch' : 'Choose a folder for new downloads',
      defaultPath: kind === 'database' ? current.databaseDirectory : current.downloadDirectory,
      properties: ['openDirectory', 'createDirectory']
    })
    if (selection.canceled || !selection.filePaths[0] || closing) return null
    const directory = await realpath(selection.filePaths[0])
    if (!(await stat(directory)).isDirectory()) throw new Error('Choose an existing directory.')
    if (kind === 'database' && directory !== current.databaseDirectory) {
      const answer = await dialog.showMessageBox(owner, {
        type: 'warning', title: 'Switch database folders?', message: 'Use the selected database folder the next time Book Haven opens?',
        detail: 'Your existing catalog, library, and download queue remain in the current folder. Book Haven will not move or copy them.',
        buttons: ['Cancel', 'Use folder'], defaultId: 0, cancelId: 0
      })
      if (answer.response !== 1 || closing) return null
    }
    if (closing || event.sender.isDestroyed()) return null
    const result = settings.setDirectory(kind, directory)
    void work.call('settingsChanged', result).catch(() => { /* Activity reports worker availability. */ })
    return result
  })
  ipcMain.handle('inventory:count', (event) => { trusted(event); return work.call('inventoryCount') })
  ipcMain.handle('inventory:search', (event, query: unknown) => {
    trusted(event)
    if (typeof query !== 'string' || query.length > 200) throw new Error('Invalid query')
    return work.call('inventorySearch', query)
  })
  ipcMain.handle('inventory:import', async (event) => {
    trusted(event)
    const path = await pickForJob(event, { properties: ['openFile'], filters: [{ name: 'JSON inventory', extensions: ['json'] }] })
    return path ? work.call('inventoryImport', path) : null
  })
  ipcMain.handle('inventory:manifest', async (event) => {
    trusted(event)
    const path = await pickForJob(event, { properties: ['openFile'], filters: [{ name: 'Infohash-named torrent', extensions: ['torrent'] }] })
    return path ? work.call('inventoryManifest', path) : null
  })
  ipcMain.handle('inventory:folder', async (event) => {
    trusted(event)
    const path = await pickForJob(event, { properties: ['openDirectory'] })
    return path ? work.call('inventoryFolder', path) : null
  })
  ipcMain.handle('inventory:resume', (event) => { trusted(event); setupAvailable(); return work.call('inventoryResume') })
  ipcMain.handle('library:list', (event, query: unknown, page: unknown, options: unknown) => {
    trusted(event)
    if (typeof query !== 'string' || typeof page !== 'number') throw new Error('Invalid library query')
    return work.call('libraryList', query, page, options)
  })
  ipcMain.handle('library:add', (event, id: unknown) => {
    trusted(event)
    if (typeof id !== 'string' || !id || id.length > 10000) throw new Error('Invalid book ID')
    return work.call('libraryAdd', id)
  })
  ipcMain.handle('library:add-many', (event, ids: unknown) => {
    trusted(event)
    return work.call('libraryAddMany', ids)
  })
  ipcMain.handle('library:remove', (event, id: unknown) => {
    trusted(event)
    if (typeof id !== 'string' || !id || id.length > 10000) throw new Error('Invalid book ID')
    return work.call('libraryRemove', id)
  })
  ipcMain.handle('library:remove-many', (event, ids: unknown) => {
    trusted(event)
    return work.call('libraryRemoveMany', ids)
  })
  ipcMain.handle('catalog:resolve', (event, id: unknown) => {
    trusted(event)
    if (typeof id !== 'string' || id.length > 256) throw new Error('Invalid book ID')
    return work.call('catalogResolve', id)
  })
  ipcMain.handle('catalog:count', (event) => {
    trusted(event)
    return work.call('catalogCount')
  })
  ipcMain.handle('catalog:collections', (event) => { trusted(event); return work.call('catalogCollections') })
  ipcMain.handle('catalog:search', (event, query: unknown, page: unknown, options: unknown) => {
    trusted(event)
    return work.call('catalogSearch', query, page, options)
  })
  ipcMain.handle('catalog:import', async (event, restart: unknown) => {
    trusted(event)
    if (restart !== undefined && typeof restart !== 'boolean') throw new Error('Invalid import mode.')
    const path = await pickForJob(event, { title: 'Choose metadata to import or resume', defaultPath: metadataDirectory, properties: ['openFile'], filters: [{ name: 'Metadata JSONL or gzip', extensions: ['jsonl', 'json', 'gz'] }] }, restart === true)
    return path ? work.call('catalogImport', path, restart === true) : null
  })
  ipcMain.handle('catalog:metadata-shards', (event, query: unknown) => {
    trusted(event)
    if (closing || typeof query !== 'string' || query.length > 200) throw new Error('Invalid metadata search.')
    return work.call('metadataShards', query)
  })
  ipcMain.handle('catalog:metadata-download', async (event, btih: unknown, index: unknown) => {
    trusted(event)
    if (typeof btih !== 'string' || btih.length !== 40 || !/^[a-f0-9]{40}$/.test(btih) || typeof index !== 'number' || !Number.isSafeInteger(index) || index < 1 || index > 200000) throw new Error('Invalid metadata shard.')
    setupAvailable()
    const shard = await work.call('metadataShard', btih, index)
    if (!shard) throw new Error('This shard is not indexed. Index its local torrent first.')
    if (!await confirmSetup(event, `Download ${shard.name}?`,
      `The selected file is ${(shard.size / 1048576).toFixed(1)} MiB. Torrent boundary pieces may use extra space, and importing requires additional disk space. Trackers and peers can see your IP address. aria2 may upload pieces.`, 'Download shard')) return null
    return work.call('metadataDownload', shard)
  })
  const downloadId = (id: unknown): string => {
    if (typeof id !== 'string' || id.length !== 36 || !/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid download ID.')
    return id
  }
  async function confirmDownloads(event: Electron.IpcMainInvokeEvent, count: number): Promise<boolean> {
    if (confirmationOpen || closing) throw new Error('Wait for the current operation to finish.')
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!owner) throw new Error('Window unavailable.')
    confirmationOpen = true
    try {
      const { response } = await dialog.showMessageBox(owner, {
        type: 'warning', title: 'Download via BitTorrent?', message: `Queue ${count} ${count === 1 ? 'book' : 'books'} for BitTorrent download?`,
        detail: 'Trackers and peers can see your IP address, and aria2 may upload pieces while downloading. Books stored inside ZIP or TAR bundles require downloading the containing archive. Only download files you have permission to access.',
        buttons: ['Cancel', 'Download'], defaultId: 0, cancelId: 0
      })
      return response === 1 && !closing && !event.sender.isDestroyed()
    } finally { confirmationOpen = false }
  }
  ipcMain.handle('downloads:enqueue', async (event, bookId: unknown) => {
    trusted(event)
    if (typeof bookId !== 'string' || !bookId || bookId.length > 10000) throw new Error('Invalid book ID.')
    return await confirmDownloads(event, 1) ? work.call('downloadsEnqueue', bookId) : null
  })
  ipcMain.handle('downloads:enqueue-many', async (event, ids: unknown) => {
    trusted(event)
    if (!Array.isArray(ids) || !ids.length || ids.length > BOOK_SELECTION_LIMIT) throw new Error('Invalid download selection.')
    const unique = new Set<string>()
    for (const id of ids) {
      if (typeof id !== 'string' || !id || id.length > 10000) throw new Error('Invalid book ID.')
      unique.add(id)
    }
    return await confirmDownloads(event, unique.size) ? work.call('downloadsEnqueueMany', [...unique]) : null
  })
  ipcMain.handle('downloads:enqueue-matching', async (event, query: unknown, options: unknown) => {
    trusted(event)
    if (closing) throw new Error('Wait for the current operation to finish.')
    const ids = await work.call('downloadMatchingIds', query, options)
    if (!ids.length) return { queued: 0, existing: 0, skipped: [] }
    return await confirmDownloads(event, ids.length) ? work.call('downloadsEnqueueMany', ids) : null
  })
  ipcMain.handle('downloads:list', (event) => { trusted(event); return work.call('downloadsList') })
  ipcMain.handle('downloads:pause', (event, id: unknown) => { trusted(event); return work.call('downloadsPause', downloadId(id)) })
  ipcMain.handle('downloads:resume', async (event, id: unknown) => {
    trusted(event)
    const jobId = downloadId(id)
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!owner || closing || confirmationOpen) return
    confirmationOpen = true
    try {
      const { response } = await dialog.showMessageBox(owner, {
        type: 'warning', title: 'Continue BitTorrent download?', message: 'Continue the selected download?',
        detail: 'Book Haven checks previously saved parts and may download some again. Trackers and peers can see your IP address, and the app may upload parts while downloading.',
        buttons: ['Cancel', 'Continue'], defaultId: 0, cancelId: 0
      })
      if (response === 1 && !closing && !event.sender.isDestroyed()) await work.call('downloadsResume', jobId)
    } finally { confirmationOpen = false }
  })
  ipcMain.handle('downloads:remove', (event, id: unknown) => { trusted(event); return work.call('downloadsRemove', downloadId(id)) })
  ipcMain.handle('downloads:open', async (event, id: unknown) => {
    trusted(event)
    const path = await work.call('downloadsFile', downloadId(id))
    if (closing || event.sender.isDestroyed()) return
    const error = await shell.openPath(path)
    if (error) throw new Error('Your operating system could not open this file.')
  })
  let readyToQuit = false
  app.on('before-quit', (event) => {
    if (readyToQuit) return
    event.preventDefault()
    if (closing) return
    closing = true
    void work.shutdown().catch((error: unknown) => console.error('Book Haven background shutdown:', error)).finally(() => {
      readyToQuit = true
      app.quit()
    })
  })
  createWindow()
  app.on('activate', () => {
    if (!closing && BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
