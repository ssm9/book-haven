import { _electron as electron, expect, test } from '@playwright/test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BatchResult } from '../../src/shared/inventory'
import { openInventory } from '../../src/main/services/inventory'

test('keeps main IPC and navigation responsive during a large inventory import', async () => {
  test.setTimeout(60_000)
  const dir = mkdtempSync(join(tmpdir(), 'book-haven-background-inventory-'))
  const source = join(dir, 'torrents.json')
  const releases = 150_000
  let app: Awaited<ReturnType<typeof electron.launch>> | undefined
  try {
    writeFileSync(source, JSON.stringify(Array.from({ length: releases }, (_, i) => ({
      btih: i.toString(16).padStart(40, '0'), display_name: `Local release ${i}`, group_name: 'fixture', is_metadata: false, data_size: 4
    }))))
    app = await electron.launch({ args: ['.', `--user-data-dir=${dir}`] })
    const window = await app.firstWindow()
    await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, source)
    await window.getByText('Advanced Setup & Manual Import', { exact: true }).click()
    await window.getByRole('tab', { name: 'Local File Imports' }).click()
    const choose = window.getByRole('button', { name: 'Choose torrent list' })
    await expect(choose).toBeEnabled()
    // Observe both real IPC responses at start, before completion can mask a blocked main thread.
    const check = window.evaluate(() => new Promise<boolean>((resolve, reject) => {
      const stop = globalThis.window.activity.onChange((snapshot) => {
        if (snapshot.current?.title !== 'Import torrent inventory') return
        const id = snapshot.current.id
        stop()
        const settings = Array.from(document.querySelectorAll('nav[aria-label="Main navigation"] button')).find((button) => button.textContent === 'Settings')
        if (!(settings instanceof HTMLButtonElement)) { reject(new Error('Settings navigation is missing')); return }
        settings.click()
        void Promise.all([globalThis.window.settings.get(), globalThis.window.activity.snapshot()]).then(([, actual]) => resolve(actual.current?.id === id), reject)
      })
    }))
    await choose.click()
    expect(await check).toBe(true)
    await expect(window.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible()
    await window.getByRole('button', { name: /^Activity/ }).click()
    const recent = window.getByRole('region', { name: 'Recent database jobs' })
    await expect(recent.getByRole('listitem').filter({ hasText: 'Import torrent inventory' })).toContainText('Finished', { timeout: 20_000 })
    expect(await window.evaluate(() => globalThis.window.inventory.count())).toBe(releases)
    await expect(window.getByText('No database job running.')).toBeVisible()
  } finally { await app?.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
})

test('pauses a folder job and resumes with bounded progress updates', async () => {
  test.setTimeout(120_000)
  const dir = mkdtempSync(join(tmpdir(), 'book-haven-background-folder-'))
  const manifests = join(dir, 'manifests')
  const count = 2_000
  let app: Awaited<ReturnType<typeof electron.launch>> | undefined
  try {
    mkdirSync(manifests)
    const inventory = openInventory(join(dir, 'inventory.db'))
    try {
      const add = inventory.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, ?)')
      inventory.transaction(() => {
        for (let i = 0; i < count; i++) {
          const name = `fixture-${i}.txt`
          const info = `d6:lengthi4e4:name${name.length}:${name}12:piece lengthi16384e6:pieces20:${'x'.repeat(20)}e`
          const btih = createHash('sha1').update(info).digest('hex')
          writeFileSync(join(manifests, `${btih}.torrent`), `d4:info${info}e`)
          add.run(btih, name, 'fixture', 0, 4)
        }
      })()
    } finally { inventory.close() }
    app = await electron.launch({ args: ['.', `--user-data-dir=${dir}`] })
    const window = await app.firstWindow()
    await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, manifests)
    await window.getByRole('button', { name: 'Activity', exact: true }).click()
    await expect(window.getByText('No database job running.')).toBeVisible()
    const first = await window.evaluate(async () => {
      let pause: Promise<void> | undefined
      const stop = globalThis.window.activity.onChange(({ current }) => {
        if (current?.title === 'Index local torrent files' && current.canPause && !pause) {
          // Request pause on the lifecycle event, not on a periodic progress update.
          pause = globalThis.window.activity.pause(current.id)
        }
      })
      try {
        const result = await globalThis.window.inventory.indexFolder()
        await pause
        return result
      } finally { stop() }
    })
    expect(first).toMatchObject({ paused: true, failed: 0 })
    const checked = first?.indexed ?? 0
    expect(checked).toBeLessThan(count)
    const recent = window.getByRole('region', { name: 'Recent database jobs' })
    await expect(recent.getByRole('listitem').first()).toContainText('Paused')
    const { resumed, updates } = await window.evaluate(async () => {
      let updates = 0
      const stop = globalThis.window.activity.onChange(({ current }) => { if (current?.progress?.kind === 'folder') updates++ })
      try { return { resumed: await globalThis.window.inventory.resumeFolder(), updates } }
      finally { stop() }
    })
    const expected: BatchResult = { paused: false, indexed: count - checked, files: count - checked, failed: 0, skipped: checked }
    expect(resumed).toEqual(expected)
    expect(updates).toBeLessThan((count - checked) / 4)
    await expect(recent.getByRole('listitem').first()).toContainText('Finished')
  } finally { await app?.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
})

test('reports a worker startup failure without locking the app', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'book-haven-background-unavailable-'))
  let app: Awaited<ReturnType<typeof electron.launch>> | undefined
  try {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ databaseDirectory: join(dir, 'missing-directory') }))
    app = await electron.launch({ args: ['.', `--user-data-dir=${dir}`] })
    const window = await app.firstWindow()
    await window.getByRole('button', { name: 'Activity', exact: true }).click()
    await expect(window.getByText('Background processing stopped. Restart Book Haven to try again.')).toBeVisible()
    await expect(window.evaluate(() => globalThis.window.inventory.count())).rejects.toThrow('Background processing stopped')
    await window.getByRole('button', { name: 'Settings', exact: true }).click()
    await expect(window.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible()
  } finally { await app?.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
})
