import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
let bundledDirectory: string | undefined

/** The worker receives this trusted resource directory from Electron main, never the renderer. */
export function setBundledAria2Directory(directory: string | undefined): void {
  bundledDirectory = directory
}

export function isBundledAria2(): boolean {
  return bundledDirectory !== undefined
}

export function aria2Executable(): string {
  const file = process.platform === 'win32' ? 'aria2c.exe' : 'aria2c'
  return bundledDirectory ? join(bundledDirectory, file) : 'aria2c'
}

export function aria2StartupError(error: NodeJS.ErrnoException): string {
  if (bundledDirectory) return 'Could not start the built-in download engine. Try reinstalling Book Haven.'
  if (error.code === 'ENOENT') return 'Install aria2c and make it available on PATH for this development build.'
  return 'Could not run aria2c.'
}

export interface Aria2Status {
  available: boolean
  version?: string
  bittorrent?: boolean
  error?: string
}

/** Check an explicitly selected executable or the same executable transfers use. */
export async function checkAria2(executable = aria2Executable()): Promise<Aria2Status> {
  try {
    const { stdout } = await run(executable, ['--version'], {
      timeout: 10_000,
      maxBuffer: 1024 * 1024,
      windowsHide: true
    })
    const version = /^aria2 version ([^\s]+)/m.exec(stdout)?.[1]
    if (!version) return { available: false, error: 'Unexpected aria2 version output.' }
    return { available: true, version, bittorrent: /Enabled Features:.*\bBitTorrent\b/i.test(stdout) }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return { available: false, error: code === 'ENOENT' ? 'aria2c was not found.' : 'Could not run aria2c.' }
  }
}
