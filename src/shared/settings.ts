export interface AppSettings {
  databaseDirectory: string
  downloadDirectory: string
  retryLimit: number
  downloadKiBps: number
  uploadKiBps: number
  concurrency: number
}

export type TransferSettings = Pick<
  AppSettings,
  'retryLimit' | 'downloadKiBps' | 'uploadKiBps' | 'concurrency'
>
export type SettingsDirectoryKind = 'database' | 'downloads'

export const transferSettingLimits = {
  retryLimit: { min: 0, max: 5 },
  downloadKiBps: { min: 0, max: 1048576 },
  uploadKiBps: { min: 0, max: 1048576 },
  concurrency: { min: 1, max: 4 }
} as const

export const unreadableSettingsMessage =
  'Settings were not saved. Restore or rename settings.json in the app data directory and try again.'

export interface SettingsApi {
  get(): Promise<AppSettings>
  update(values: TransferSettings): Promise<AppSettings>
  chooseDirectory(kind: SettingsDirectoryKind): Promise<AppSettings | null>
}
