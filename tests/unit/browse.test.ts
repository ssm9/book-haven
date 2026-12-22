// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { listDirectory } from '../../src/server/browse'

describe('listDirectory', () => {
  let tmpRoot: string

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'book-haven-browse-'))
  })

  afterEach(() => rmSync(tmpRoot, { recursive: true, force: true }))

  it('rejects a path outside every configured root', () => {
    const root = join(tmpRoot, 'root')
    const outside = join(tmpRoot, 'outside')

    mkdirSync(root)
    mkdirSync(outside)

    expect(() => listDirectory([root], outside)).toThrow()
  })

  it('rejects dot-dot segments that resolve outside the root', () => {
    const root = join(tmpRoot, 'root')
    const escapePath = join(root, '..', 'outside')

    mkdirSync(root)
    mkdirSync(escapePath)

    expect(() => listDirectory([root], escapePath)).toThrow()
  })

  it('rejects a symlink that resolves outside the root', () => {
    const root = join(tmpRoot, 'root')
    const outside = join(tmpRoot, 'outside')
    const link = join(root, 'link')

    mkdirSync(root)
    mkdirSync(outside)
    symlinkSync(outside, link)

    expect(() => listDirectory([root], link)).toThrow()
  })

  it('lists files and directories under the root, defaulting to the first root', () => {
    const root = join(tmpRoot, 'root')
    const subdir = join(root, 'subdir')
    const file = join(root, 'file.txt')

    mkdirSync(root)
    mkdirSync(subdir)
    writeFileSync(file, 'content')

    const result = listDirectory([root], undefined)
    const canonicalRoot = realpathSync(root)
    const canonicalSubdir = realpathSync(subdir)
    const canonicalFile = realpathSync(file)

    expect(result.path).toBe(canonicalRoot)
    expect(result.entries).toHaveLength(2)
    expect(result.entries).toContainEqual({
      name: 'file.txt',
      path: canonicalFile,
      kind: 'file'
    })
    expect(result.entries).toContainEqual({
      name: 'subdir',
      path: canonicalSubdir,
      kind: 'directory'
    })
  })

  it('lists files and directories under a specified root path', () => {
    const root = join(tmpRoot, 'root')
    const subdir = join(root, 'subdir')
    const nestedFile = join(subdir, 'nested.txt')

    mkdirSync(root)
    mkdirSync(subdir)
    writeFileSync(nestedFile, 'nested content')

    const result = listDirectory([root], subdir)
    const canonicalSubdir = realpathSync(subdir)
    const canonicalNestedFile = realpathSync(nestedFile)

    expect(result.path).toBe(canonicalSubdir)
    expect(result.entries).toHaveLength(1)
    expect(result.entries[0]).toEqual({
      name: 'nested.txt',
      path: canonicalNestedFile,
      kind: 'file'
    })
  })

  it('rejects a nonexistent path', () => {
    const root = join(tmpRoot, 'root')
    mkdirSync(root)
    expect(() => listDirectory([root], join(root, 'nonexistent'))).toThrow()
  })

  it('rejects a path that is a file, not a directory', () => {
    const root = join(tmpRoot, 'root')
    const file = join(root, 'file.txt')

    mkdirSync(root)
    writeFileSync(file, 'content')

    expect(() => listDirectory([root], file)).toThrow()
  })

  it('handles multiple root paths', () => {
    const root1 = join(tmpRoot, 'root1')
    const root2 = join(tmpRoot, 'root2')
    const file1 = join(root1, 'file1.txt')
    const file2 = join(root2, 'file2.txt')

    mkdirSync(root1)
    mkdirSync(root2)
    writeFileSync(file1, 'content1')
    writeFileSync(file2, 'content2')

    const canonicalRoot1 = realpathSync(root1)
    const canonicalRoot2 = realpathSync(root2)

    const result1 = listDirectory([root1, root2], root1)
    expect(result1.path).toBe(canonicalRoot1)
    expect(result1.entries).toHaveLength(1)
    expect(result1.entries[0].name).toBe('file1.txt')

    const result2 = listDirectory([root1, root2], root2)
    expect(result2.path).toBe(canonicalRoot2)
    expect(result2.entries).toHaveLength(1)
    expect(result2.entries[0].name).toBe('file2.txt')
  })
})
