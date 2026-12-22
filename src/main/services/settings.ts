import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, parse, resolve } from 'node:path'
import {
  transferSettingLimits,
  unreadableSettingsMessage,
  type AppSettings,
  type SettingsDirectoryKind,
  type TransferSettings
} from '../../shared/settings'

const maxSettingsBytes = 1024 * 1024
const transferKeys = Object.keys(transferSettingLimits) as (keyof TransferSettings)[]
const directoryKeys = ['databaseDirectory', 'downloadDirectory'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isTransferValue(key: keyof TransferSettings, value: unknown): value is number {
  const { min, max } = transferSettingLimits[key]
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

function isDirectoryPath(value: unknown): value is string {
  if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0')) return false
  // A single leading slash on Windows still depends on the current drive.
  return process.platform !== 'win32' || (parse(value).root.length > 1 && !/^[\\/]{2}[?.][\\/]/.test(value))
}

export class SettingsStore {
  private readonly userData: string
  private readonly file: string
  private readonly defaults: AppSettings

  constructor(userData: string) {
    this.userData = resolve(userData)
    this.file = join(this.userData, 'settings.json')
    this.defaults = {
      databaseDirectory: this.userData,
      downloadDirectory: join(this.userData, 'books'),
      retryLimit: 0,
      downloadKiBps: 0,
      uploadKiBps: 0,
      concurrency: 1
    }
  }

  get(): AppSettings {
    return this.read().settings
  }

  update(values: unknown): AppSettings {
    if (!isRecord(values) || Object.keys(values).some((key) => !Object.hasOwn(transferSettingLimits, key))) {
      throw new Error('Invalid transfer settings.')
    }
    const settings = this.readForWrite()
    for (const key of transferKeys) {
      const value = values[key]
      if (!Object.hasOwn(values, key) || !isTransferValue(key, value)) {
        const { min, max } = transferSettingLimits[key]
        throw new Error(`${key} must be a whole number from ${min} to ${max}.`)
      }
      settings[key] = value
    }
    return this.write(settings)
  }

  setDirectory(kind: SettingsDirectoryKind, path: string): AppSettings {
    if (kind !== 'database' && kind !== 'downloads') throw new Error('Invalid directory kind.')
    if (!isDirectoryPath(path) || !lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('Choose an existing directory.')
    }
    const settings = this.readForWrite()
    settings[kind === 'database' ? 'databaseDirectory' : 'downloadDirectory'] = path
    return this.write(settings)
  }

  private read(): { settings: AppSettings; unreadable: boolean } {
    const settings = { ...this.defaults }
    try {
      const info = lstatSync(this.file, { throwIfNoEntry: false })
      if (!info) return { settings, unreadable: false }
      if (!info.isFile() || info.size > maxSettingsBytes) return { settings, unreadable: true }
      const bytes = readFileSync(this.file)
      const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      if (!isRecord(parsed)) return { settings, unreadable: true }
      for (const key of directoryKeys) {
        const value = parsed[key]
        // A valid saved path may be on a drive that is temporarily unavailable.
        if (isDirectoryPath(value)) settings[key] = value
      }
      for (const key of transferKeys) {
        const value = parsed[key]
        if (isTransferValue(key, value)) settings[key] = value
      }
      return { settings, unreadable: false }
    } catch {
      return { settings, unreadable: true }
    }
  }

  private readForWrite(): AppSettings {
    const { settings, unreadable } = this.read()
    if (unreadable) {
      throw new Error(unreadableSettingsMessage)
    }
    return settings
  }

  private write(settings: AppSettings): AppSettings {
    const data = JSON.stringify(settings, null, 2) + '\n'
    if (Buffer.byteLength(data) > maxSettingsBytes) throw new Error('Settings are too large to save.')
    mkdirSync(this.userData, { recursive: true })
    // Stage on the same filesystem, then replace the whole document in one rename.
    const staging = mkdtempSync(join(this.userData, '.settings-'))
    try {
      const temporary = join(staging, 'settings.json')
      writeFileSync(temporary, data, { flag: 'wx', mode: 0o600, flush: true })
      renameSync(temporary, this.file)
      return settings
    } finally {
      try {
        rmSync(staging, { recursive: true, force: true })
      } catch {
        // A cleanup failure must not obscure the write result.
      }
    }
  }
}
