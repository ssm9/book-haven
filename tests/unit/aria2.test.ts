import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { aria2Executable, aria2StartupError, checkAria2, setBundledAria2Directory } from '../../src/main/services/aria2'
import { runAriaTorrent } from '../../src/main/services/bookTransfer'

afterEach(() => setBundledAria2Directory(undefined))

describe('aria2 executable detection', () => {
  it('uses PATH only for an unpackaged developer environment', () => {
    expect(aria2Executable()).toBe('aria2c')
    expect(aria2StartupError(Object.assign(new Error(), { code: 'ENOENT' }))).toContain('development build')
  })

  it('uses the package resource and refuses to fall back to PATH', async () => {
    const directory = join(process.cwd(), 'missing packaged aria2')
    setBundledAria2Directory(directory)
    expect(aria2Executable()).toBe(join(directory, process.platform === 'win32' ? 'aria2c.exe' : 'aria2c'))
    expect(await checkAria2()).toMatchObject({ available: false })
    await expect(runAriaTorrent('unused.torrent', directory, 1, new AbortController().signal))
      .rejects.toThrow('built-in download engine')
  })

  it('reports a missing executable without throwing', async () => {
    expect(await checkAria2('book-haven-missing-aria2-executable')).toEqual({
      available: false,
      error: 'aria2c was not found.'
    })
  })
})
