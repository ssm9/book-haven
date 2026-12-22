import { readdirSync, realpathSync } from 'node:fs'
import { join, sep } from 'node:path'

export interface DirectoryEntry {
  name: string
  path: string
  kind: 'file' | 'directory'
}

export interface DirectoryListing {
  path: string
  entries: DirectoryEntry[]
}

export function listDirectory(roots: string[], requestedPath: string | undefined): DirectoryListing {
  const targetPath = requestedPath ?? roots[0]
  const resolvedRoots = roots.map((root) => realpathSync(root))
  const resolvedTarget = realpathSync(targetPath)

  const isUnderRoot = resolvedRoots.some(
    (root) => resolvedTarget === root || resolvedTarget.startsWith(root + sep)
  )

  if (!isUnderRoot) {
    throw new Error('Requested path is outside configured roots.')
  }

  const entries = readdirSync(resolvedTarget, { withFileTypes: true })

  return {
    path: resolvedTarget,
    entries: entries.map((dirent) => ({
      name: dirent.name,
      path: join(resolvedTarget, dirent.name),
      kind: dirent.isDirectory() ? 'directory' : 'file'
    }))
  }
}
