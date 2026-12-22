import { test, expect, _electron as electron } from '@playwright/test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { openInventory } from '../../src/main/services/inventory'
import { indexManifest } from '../../src/main/services/manifestIndex'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openCatalog } from '../../src/main/services/catalog'
import { addBook, initializeLibrary } from '../../src/main/services/library'

test('filters catalog results and saves books selected across pages', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'book-haven-catalog-e2e-'))
  let app: Awaited<ReturnType<typeof electron.launch>> | undefined
  try {
    const db = openCatalog(join(dir, 'catalog.db'))
    try {
      const insert = db.prepare('INSERT INTO books VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      const index = db.prepare('INSERT INTO book_terms(rowid, title, author) VALUES (?, ?, ?)')
      const addCollection = db.prepare('INSERT INTO book_collections VALUES (?, ?)')
      db.transaction(() => {
        for (let i = 0; i < 28; i++) {
          const suffix = String(i).padStart(2, '0')
          const title = `Catalog Title ${suffix}`
          const row = insert.run(`catalog-${suffix}`, title, 'Writer', '', i === 27 ? 'fr' : 'en', i === 0 ? 'epub' : '', i === 0 ? '978-0-14-032872-1' : '', '[]')
          index.run(row.lastInsertRowid, title, 'Writer')
          addCollection.run(`catalog-${suffix}`, i % 2 ? 'LibGen.rs fiction' : 'Z-Library')
        }
      })()
    } finally { db.close() }
    app = await electron.launch({ args: ['.', `--user-data-dir=${dir}`] })
    const window = await app.firstWindow()
    await expect(window.getByText('28 books ready', { exact: true })).toBeVisible()
    await window.getByRole('button', { name: 'Catalog', exact: true }).click()
    await window.getByLabel('Search books by title, author, or ISBN').fill('9780140328721')
    await window.getByRole('button', { name: 'Search books', exact: true }).click()
    const isbnRow = window.getByRole('row').filter({ hasText: 'Catalog Title 00' })
    await expect(isbnRow.getByText('EPUB', { exact: true })).toBeVisible()
    await expect(isbnRow.getByText('Z-Library', { exact: true })).toBeVisible()
    await window.getByLabel('Search books by title, author, or ISBN').fill('Catalog Title')
    await window.getByRole('button', { name: 'Search books', exact: true }).click()
    await expect(window.getByText('Page 1 of 2 · 28 books')).toBeVisible()
    const titleSort = window.getByRole('button', { name: 'Title', exact: true })
    await titleSort.click()
    await titleSort.click()
    await expect(window.getByRole('columnheader', { name: 'Title', exact: true })).toHaveAttribute('aria-sort', 'descending')
    const rows = window.getByRole('table', { name: 'Catalog search results' }).getByRole('row')
    await expect(rows.nth(1)).toContainText('Catalog Title 27')
    await window.getByRole('combobox', { name: 'Language', exact: true }).selectOption('en')
    await expect(window.getByText('Page 1 of 2 · 27 books')).toBeVisible()
    await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) })
    await window.getByRole('combobox', { name: 'Collection', exact: true }).selectOption('Z-Library')
    await expect(window.getByText('Page 1 of 1 · 14 books')).toBeVisible()
    await window.getByRole('button', { name: 'Book actions' }).click()
    await window.getByRole('menuitem', { name: 'Download all 14 matches' }).click()
    await expect(window.getByText('0 queued, 0 already in Downloads, 14 skipped.')).toBeVisible()
    await window.getByRole('combobox', { name: 'Collection', exact: true }).selectOption('')
    await expect(window.getByText('Page 1 of 2 · 27 books')).toBeVisible()
    await window.getByRole('checkbox', { name: 'Select Catalog Title 26 (catalog-26)' }).check()
    await window.getByRole('button', { name: 'Next', exact: true }).click()
    await window.getByRole('checkbox', { name: 'Select Catalog Title 00 (catalog-00)' }).check()
    await window.getByRole('button', { name: 'Book actions' }).click()
    await window.getByRole('menuitem', { name: 'Bookmark selected' }).click()
    await expect(window.getByText('Bookmarked 2 books.')).toBeVisible()
    await titleSort.click()
    await expect(window.getByRole('columnheader', { name: 'Title', exact: true })).not.toHaveAttribute('aria-sort', /.+/)
    await expect(window.getByText('Page 1 of 2 · 27 books')).toBeVisible()
    await expect(rows.nth(1)).toContainText('Catalog Title 00')
    await window.getByRole('button', { name: 'Library', exact: true }).click()
    const saved = window.getByRole('table', { name: 'Saved library books' })
    await expect(saved.getByRole('cell', { name: /^Catalog Title 00/ })).toBeVisible()
    await expect(saved.getByRole('cell', { name: /^Catalog Title 26/ })).toBeVisible()
    await expect(window.getByText('Page 1 of 1 · 2 books')).toBeVisible()
  } finally {
    await app?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('manages selected library books across pages', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'book-haven-e2e-'))
  const db = openCatalog(join(dir, 'catalog.db'))
  initializeLibrary(db)
  const insert = db.prepare('INSERT INTO books VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  db.transaction(() => {
    for (let i = 0; i < 27; i++) {
      const id = `book-${String(i).padStart(2, '0')}`
      insert.run(id, `Title ${String(i).padStart(2, '0')}`, 'Writer', '', i === 26 ? 'fr' : 'en', '', '', '[]')
      addBook(db, id)
    }
  })()
  db.close()
  let app: Awaited<ReturnType<typeof electron.launch>> | undefined
  try {
    app = await electron.launch({ args: ['.', `--user-data-dir=${dir}`] })
    const window = await app.firstWindow()
    await window.getByRole('button', { name: 'Library', exact: true }).click()
    await expect(window.getByRole('navigation', { name: 'Library pages' }).getByText(/27 books/)).toBeVisible()
    await window.getByRole('button', { name: /Title/ }).click()
    await expect(window.getByRole('columnheader', { name: /Title/ })).toHaveAttribute('aria-sort', 'ascending')
    await window.getByLabel('Select Title 00 (book-00)').check()
    await window.getByRole('button', { name: 'Next', exact: true }).click()
    await window.getByLabel('Select Title 26 (book-26)').check()
    await expect(window.getByText('2 selected (max 1,000 across pages)')).toBeVisible()
    window.once('dialog', (dialog) => void dialog.accept())
    await window.getByRole('button', { name: 'Book actions' }).click()
    await window.getByRole('menuitem', { name: 'Remove selected' }).click()
    await expect(window.getByText(/25 books/)).toBeVisible()
    await window.getByRole('combobox', { name: 'Language', exact: true }).selectOption('fr')
    await expect(window.getByText('No saved books match this search.')).toBeVisible()
  } finally {
    await app?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('requires download confirmation and keeps completed files when removing queue entries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'book-haven-download-e2e-'))
  let app: Awaited<ReturnType<typeof electron.launch>> | undefined
  try {
    const payload = Buffer.from('A locally created book fixture.\n')
    const md5 = createHash('md5').update(payload).digest('hex')
    const id = `md5:${md5}`, fileName = `${md5}.txt`
    const title = 'Download fixture'
    const info = Buffer.concat([Buffer.from(`d6:lengthi${payload.length}e4:name${fileName.length}:${fileName}12:piece lengthi16384e6:pieces20:`), createHash('sha1').update(payload).digest(), Buffer.from('e')])
    const hash = createHash('sha1').update(info).digest('hex')
    const manifest = join(dir, `${hash}.torrent`)
    writeFileSync(manifest, Buffer.concat([Buffer.from('d4:info'), info, Buffer.from('e')]))
    const inv = openInventory(join(dir, 'inventory.db'))
    try {
      inv.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, ?)').run(hash, 'Fixture release', 'test', 0, payload.length)
      indexManifest(inv, hash, manifest)
    } finally { inv.close() }
    const catalog = openCatalog(join(dir, 'catalog.db'))
    try {
      initializeLibrary(catalog)
      catalog.prepare('INSERT INTO books VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, title, 'Tester', '', 'en', 'txt', '', '[]')
      addBook(catalog, id)
      catalog.prepare('INSERT INTO books VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('Missing match', 'Unsupported fixture', 'Tester', '', 'en', '', '', '[]')
      addBook(catalog, 'Missing match')
    } finally { catalog.close() }
    const books = join(dir, 'books'), file = join(books, fileName)
    mkdirSync(books)
    writeFileSync(file, payload) // Exercises recovery of a previously verified file; no network or external reader.
    app = await electron.launch({ args: ['.', `--user-data-dir=${dir}`] })
    const window = await app.firstWindow()
    await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false }) })
    await window.getByRole('button', { name: 'Library', exact: true }).click()
    const download = window.getByRole('row').filter({ hasText: title }).getByRole('button', { name: 'Download book', exact: true })
    await download.click()
    await expect(download).toBeEnabled()
    expect(await window.evaluate(() => globalThis.window.downloads.list())).toEqual([])
    await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) })
    await window.getByRole('checkbox', { name: 'Select all books on this page' }).check()
    await window.getByRole('button', { name: 'Book actions' }).click()
    await window.getByRole('menuitem', { name: 'Download selected' }).click()
    await expect(window.getByText('1 queued, 0 already in Downloads, 1 skipped.')).toBeVisible()
    await window.getByText('Why books were skipped').click()
    await expect(window.getByText(/Missing match: This book format is not supported/)).toBeVisible()
    await window.getByRole('button', { name: 'Downloads', exact: true }).click()
    const row = window.getByRole('row').filter({ hasText: title })
    await expect(row.getByText('Completed', { exact: true })).toBeVisible()
    await expect(window.getByText(/Book Haven checks the saved parts/)).toBeHidden()
    await expect(row.getByText(fileName, { exact: true })).toBeVisible()
    unlinkSync(file)
    await row.getByRole('button', { name: 'Open file' }).click()
    await expect(window.getByText(/Could not open the file/)).toBeVisible()
    writeFileSync(file, payload)
    await window.evaluate(() => { globalThis.confirm = (message) => message?.includes('will stay on disk') ?? false })
    await row.getByRole('button', { name: 'Remove entry' }).click()
    await expect(window.getByText('No downloads in queue')).toBeVisible()
    unlinkSync(file) // Throws if removing the entry deleted the file.
  } finally {
    await app?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('persists transfer settings and switches the database directory on restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'book-haven-settings-e2e-'))
  const newDb = join(dir, 'alternate'), newBooks = join(dir, 'new-books')
  let app: Awaited<ReturnType<typeof electron.launch>> | undefined
  try {
    mkdirSync(newDb); mkdirSync(newBooks)
    const db = openInventory(join(newDb, 'inventory.db'))
    try { db.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, ?)').run('6'.repeat(40), 'alternate release', 'test', 0, 1) }
    finally { db.close() }
    app = await electron.launch({ args: ['.', `--user-data-dir=${dir}`] })
    const window = await app.firstWindow()
    await window.getByText('Advanced Setup & Manual Import', { exact: true }).click()
    await window.getByRole('tab', { name: 'Local File Imports' }).click()
    await expect(window.getByText('0 releases imported')).toBeVisible()
    await window.getByRole('button', { name: 'Settings', exact: true }).click()
    await expect(window.getByRole('radio', { name: 'Dark', exact: true })).toBeChecked()
    await window.getByRole('radio', { name: 'Light', exact: true }).check()
    await expect(window.locator('html')).toHaveAttribute('data-theme', 'light')
    await window.getByLabel('Automatic retries', { exact: true }).fill('2')
    await window.getByLabel('Max Concurrent Downloads', { exact: true }).fill('3')
    await window.getByLabel('Bandwidth Limit (KiB/s, 0 = Unlimited)', { exact: true }).fill('128')
    await window.getByRole('button', { name: 'Save transfer settings' }).click()
    await expect(window.getByText('Transfer settings saved.')).toBeVisible()
    await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, newBooks)
    await window.getByRole('button', { name: 'Choose downloads folder' }).click()
    await expect(window.getByText('New downloads will be saved to this folder.')).toBeVisible()
    const savedBooks = await window.evaluate(async () => (await globalThis.window.settings.get()).downloadDirectory)
    // Native realpath normalizes Windows short names and macOS /var aliases.
    expect(realpathSync.native(savedBooks)).toBe(realpathSync.native(newBooks))
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
      dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
    }, newDb)
    await window.getByRole('button', { name: 'Choose database folder' }).click()
    await expect(window.getByText('Database folder saved. Restart Book Haven to use it.')).toBeVisible()
    await window.getByRole('button', { name: 'Database', exact: true }).click()
    await expect(window.getByText('0 releases imported')).toBeVisible()
    await app.close()
    app = undefined
    app = await electron.launch({ args: ['.', `--user-data-dir=${dir}`] })
    const reopened = await app.firstWindow()
    await expect(reopened.locator('html')).toHaveAttribute('data-theme', 'light')
    await reopened.getByText('Advanced Setup & Manual Import', { exact: true }).click()
    await reopened.getByRole('tab', { name: 'Local File Imports' }).click()
    await expect(reopened.getByText('1 release imported')).toBeVisible()
    await reopened.getByRole('button', { name: 'Settings', exact: true }).click()
    await expect(reopened.getByLabel('Automatic retries', { exact: true })).toHaveValue('2')
    await expect(reopened.getByLabel('Max Concurrent Downloads', { exact: true })).toHaveValue('3')
    await expect(reopened.getByLabel('Bandwidth Limit (KiB/s, 0 = Unlimited)', { exact: true })).toHaveValue('128')
    await expect(reopened.getByText(savedBooks, { exact: true })).toBeVisible()
  } finally { await app?.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('imports a local metadata file through Database and finds it in Catalog', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'book-haven-import-e2e-'))
  const source = join(dir, 'fixture.jsonl')
  let app: Awaited<ReturnType<typeof electron.launch>> | undefined
  try {
    writeFileSync(source, JSON.stringify({ _source: { id: 'fixture', file_unified_data: { title_best: 'Imported fixture', author_best: 'Writer' } } }) + '\n')
    app = await electron.launch({ args: ['.', `--user-data-dir=${dir}`] })
    const window = await app.firstWindow()
    await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, source)
    await window.getByText('Advanced Setup & Manual Import', { exact: true }).click()
    await window.getByRole('tab', { name: 'Local File Imports' }).click()
    await window.getByRole('button', { name: 'Import or resume metadata' }).click()
    await expect(window.getByText('Finished: 1 added, 0 updated, 0 unchanged.')).toBeVisible()
    await window.getByRole('button', { name: 'Catalog', exact: true }).click()
    await window.getByLabel('Search books by title, author, or ISBN').fill('Imported fixture')
    await window.getByRole('button', { name: 'Search books', exact: true }).click()
    await expect(window.getByRole('cell', { name: /^Imported fixture/ })).toBeVisible()
  } finally { await app?.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('guides local source selection and confirms the compressed size before networking', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'book-haven-guided-e2e-'))
  const current = 'a'.repeat(40)
  let app: Awaited<ReturnType<typeof electron.launch>> | undefined
  try {
    const db = openInventory(join(dir, 'inventory.db'))
    try {
      const insert = db.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, ?)')
      insert.run(current, 'aa_derived_mirror_metadata_20261008.torrent', 'aa_derived_mirror_metadata', 0, 1518802364904)
      insert.run('57a0493f9bb32271d6c9b473194dc7513355bf96', 'annas_archive_meta__aacid__zlib3_records__20240101T000000Z--20261001T000000Z.jsonl.seekable.zst.torrent', 'zlib', 1, 10)
      db.exec(`CREATE TABLE manifest_metadata (btih, file_index, name);
        CREATE TABLE manifest_files (btih, file_index, size);
        CREATE TABLE manifest_locations (btih TEXT PRIMARY KEY, path TEXT NOT NULL)`)
      db.prepare('INSERT INTO manifest_locations VALUES (?,?)').run(current, join(dir, 'fixture.torrent'))
      for (const [index, name, size] of [
        [4, 'aarecords__0.json.gz', 14078685515],
        [136, 'aarecords_journals__0.json.gz', 7770411898],
        [875, 'allthethings.libgenrs_fiction.00000.dat.gz', 297882361]
      ] as const) {
        db.prepare('INSERT INTO manifest_metadata VALUES (?,?,?)').run(current, index, name)
        db.prepare('INSERT INTO manifest_files VALUES (?,?,?)').run(current, index, size)
      }
    } finally { db.close() }
    app = await electron.launch({ args: ['.', `--user-data-dir=${dir}`] })
    const window = await app.firstWindow()
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async (_window, options?: Electron.MessageBoxOptions) => {
        if (!options?.message.includes('1 selected metadata file') || !options.detail?.includes('14.08 GB')) throw new Error('Wrong download confirmation.')
        return { response: 0, checkboxChecked: false }
      }
    })
    await window.getByText('Advanced Setup & Manual Import', { exact: true }).click()
    const setup = window.getByRole('region', { name: 'Choose metadata files' })
    await expect(setup.getByRole('checkbox')).toHaveCount(2)
    await setup.getByLabel('Metadata collection').selectOption('Z-Library')
    await expect(setup.getByText(/unavailable for automatic import/i)).toBeVisible()
    await expect(setup.getByRole('checkbox')).toHaveCount(0)
    await setup.getByLabel('Metadata collection').selectOption({ label: 'Anna’s Archive books' })
    await setup.getByRole('button', { name: 'Select visible files' }).click()
    await expect(setup.getByText('1 selected · 14.08 GB compressed')).toBeVisible()
    const build = setup.getByRole('button', { name: 'Download and import selected metadata' })
    await build.click()
    await expect(build).toBeEnabled()
    await expect(window.getByText('Idle', { exact: true })).toBeVisible()
  } finally { await app?.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('generates local inventory and requires native confirmation before the HTTPS starter', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'book-haven-starter-e2e-'))
  let app: Awaited<ReturnType<typeof electron.launch>> | undefined
  try {
    const manifests = join(dir, 'manifests')
    mkdirSync(manifests)
    const name = 'fixture.txt'
    const info = `d6:lengthi4e4:name${name.length}:${name}12:piece lengthi16384e6:pieces20:${'x'.repeat(20)}e`
    writeFileSync(join(manifests, 'fixture.torrent'), `d4:info${info}e`)
    app = await electron.launch({ args: ['.', `--user-data-dir=${dir}`] })
    const window = await app.firstWindow()
    await app.evaluate(({ dialog }, manifests) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [manifests] })
      dialog.showMessageBox = async (_window, options?: Electron.MessageBoxOptions) => {
        if (!options?.message.includes('starter catalog') || !options.detail?.includes('4.5 GB') || !options.detail?.includes('11 GiB')) throw new Error('Missing starter confirmation details.')
        return { response: 0, checkboxChecked: false }
      }
    }, manifests)
    const setup = window.getByRole('region', { name: 'Set Up Your Offline Catalog' })
    await expect(setup.getByText('0 / 19 files imported')).toBeVisible()
    await setup.getByRole('button', { name: 'Build Starter Index' }).click()
    await expect(setup.getByRole('button', { name: 'Build Starter Index' })).toBeEnabled()
    await expect(setup.getByText('Idle', { exact: true })).toBeVisible()
    await window.getByText('Advanced Setup & Manual Import', { exact: true }).click()
    await window.getByRole('tab', { name: 'Local File Imports' }).click()
    await window.getByRole('button', { name: 'Generate inventory from manifests' }).click()
    await expect(window.getByRole('status').filter({ hasText: 'Found 1 download entry' })).toBeVisible()
    await expect(window.getByText('1 release imported', { exact: true })).toBeVisible()
  } finally { await app?.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('opens the application shell with isolated renderer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'book-haven-shell-e2e-'))
  let app: Awaited<ReturnType<typeof electron.launch>> | undefined
  try {
    app = await electron.launch({ args: ['.', `--user-data-dir=${dir}`] })
    const window = await app.firstWindow()
    await expect(window.getByRole('heading', { name: 'Book Haven' })).toBeVisible()
    await expect(window.getByText('Not built', { exact: true })).toBeVisible()
    await expect(window.getByRole('button', { name: 'Download inventory' })).toBeHidden()
    await expect(window.getByRole('progressbar', { name: 'Starter files imported' })).toHaveAttribute('value', '0')
    await expect(window.getByRole('button', { name: 'Add Z-Library 3 Shard' })).toBeDisabled()
    await expect(window.getByText('Once the starter index is built, expand it with newer Z-Library 3 shards.', { exact: true })).toBeVisible()
    await window.getByRole('button', { name: 'Library', exact: true }).click()
    await expect(window.getByRole('heading', { name: 'Your library is empty' })).toBeVisible()
    await window.getByRole('button', { name: 'Browse Catalog' }).click()
    await expect(window.getByRole('heading', { name: 'Catalog', exact: true })).toBeFocused()
    await expect(window.getByText('No catalog index found yet.', { exact: false })).toBeVisible()
    await window.getByRole('button', { name: 'Go to Database Setup' }).click()
    await expect(window.getByRole('heading', { name: 'Database', exact: true })).toBeFocused()
    for (const section of ['Library', 'Catalog', 'Downloads', 'Activity', 'Settings']) {
      await window.getByRole('button', { name: section, exact: true }).click()
      await expect(window.getByRole('button', { name: section, exact: true })).toHaveAttribute(
        'aria-current',
        'page'
      )
      if (section === 'Library') {
        await window.getByLabel('Search library by title, author, or ISBN').fill('no matching title')
        await window.getByRole('button', { name: 'Search library' }).click()
        await expect(window.getByText('No saved books match this search.')).toBeVisible()
        await expect(window.getByRole('button', { name: 'Previous' })).toBeHidden()
      }
    }
    await window.getByRole('button', { name: 'Database', exact: true }).click()
    await window.getByText('Advanced Setup & Manual Import', { exact: true }).click()
    const pipeline = window.getByRole('tab', { name: 'Step-by-Step Pipeline' })
    const local = window.getByRole('tab', { name: 'Local File Imports' })
    await expect(pipeline).toHaveAttribute('aria-selected', 'true')
    await expect(window.getByRole('button', { name: 'Import local source file' })).toBeHidden()
    await pipeline.focus()
    await pipeline.press('ArrowRight')
    await expect(local).toBeFocused()
    await local.press('Enter')
    await expect(local).toHaveAttribute('aria-selected', 'true')
    await expect(window.getByRole('button', { name: 'Download inventory' })).toBeHidden()
    await expect(window.getByRole('tabpanel', { name: 'Local File Imports' }).locator('details')).toHaveCount(0)
    await window.getByRole('button', { name: 'Search torrents', exact: true }).click()
    await expect(window.getByRole('status').filter({ hasText: 'No torrents match this search.' })).toBeVisible()
    expect(await window.evaluate(() => typeof (window as unknown as { require?: unknown }).require)).toBe(
      'undefined'
    )
  } finally {
    await app?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
