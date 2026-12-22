// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { indexManifestDirectory } from '../../src/main/services/manifestBatch'
import { openInventory } from '../../src/main/services/inventory'

describe('manifest folder scan', () => {
  it('pauses and resumes using persistent checkpoints', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'manifest-resume-'))
    const db = openInventory(':memory:')
    try {
      for (const name of ['first', 'second']) {
        const info = `d4:name${name.length}:${name}6:lengthi3e12:piece lengthi16e6:pieces20:${'x'.repeat(20)}e`
        const hash = createHash('sha1').update(info).digest('hex')
        writeFileSync(join(dir, `${hash}.torrent`), `d4:info${info}e`)
        db.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, ?)').run(hash, name, 'books', 0, 3)
      }
      const control = { pauseRequested: false }
      const first = await indexManifestDirectory(db, dir, () => { control.pauseRequested = true }, control)
      expect(first.paused).toBe(true)
      expect(first.indexed).toBe(1)
      const resumed = await indexManifestDirectory(db, dir)
      expect(resumed.indexed).toBe(1)
      expect(resumed.skipped).toBe(1)
      const again = await indexManifestDirectory(db, dir)
      expect(again.indexed).toBe(0)
      expect(again.skipped).toBe(2)
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }) }
  })
  it('reports invalid manifests and skips non-matching names', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'manifest-batch-'))
    const db = openInventory(':memory:')
    try {
      writeFileSync(join(dir, `${'a'.repeat(40)}.torrent`), 'not bencoded')
      writeFileSync(join(dir, 'readme.txt'), 'ignored')
      // Symbolic links are optional on Windows; when supported they are ignored.
      try { symlinkSync(join(dir, 'readme.txt'), join(dir, `${'b'.repeat(40)}.torrent`)) } catch { /* unavailable */ }
      const events: number[] = []
      const result = await indexManifestDirectory(db, dir, (p) => events.push(p.failed))
      expect(result.failed).toBe(1)
      expect(result.indexed).toBe(0)
      expect(result.skipped).toBeGreaterThanOrEqual(1)
      expect(events).toEqual([1])
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }) }
  })
})
