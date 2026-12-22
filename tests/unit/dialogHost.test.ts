import { describe, expect, test } from 'vitest'
import { confirmAction, pickPath, resolveConfirm, resolvePick } from '../../src/renderer/src/lib/dialogHost'

describe('dialogHost', () => {
  test('confirmAction resolves true when the host calls resolveConfirm(true)', async () => {
    const pending = confirmAction('Build it?', 'Detail text', 'Build')
    resolveConfirm(true)
    await expect(pending).resolves.toBe(true)
  })

  test('confirmAction resolves false on cancel and clears the pending request', async () => {
    const pending = confirmAction('Build it?', 'Detail text', 'Build')
    resolveConfirm(false)
    await expect(pending).resolves.toBe(false)
  })

  test('pickPath resolves with the chosen path', async () => {
    const pending = pickPath('directory', 'Choose a folder')
    resolvePick('/data/books')
    await expect(pending).resolves.toBe('/data/books')
  })

  test('pickPath resolves null on cancel', async () => {
    const pending = pickPath('file', 'Choose a file')
    resolvePick(null)
    await expect(pending).resolves.toBeNull()
  })

  test('only one request is pending at a time; a second attempt resolves immediately without blocking the first', async () => {
    const first = confirmAction('First?', 'detail', 'Go')
    const second = confirmAction('Second?', 'detail', 'Go')
    await expect(second).resolves.toBe(false)
    resolveConfirm(true)
    await expect(first).resolves.toBe(true)
  })

  test('resolveConfirm/resolvePick are no-ops when there is nothing pending, or the wrong kind is pending', async () => {
    resolveConfirm(true)
    resolvePick('/x')
    const pending = confirmAction('Q?', 'd', 'Go')
    resolvePick('/x')
    resolveConfirm(true)
    await expect(pending).resolves.toBe(true)
  })
})
