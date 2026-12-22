import type { ActivityApi } from '../../shared/activity'
import type { CatalogApi, InventoryApi, LibraryApi } from '../../shared/inventory'
import type { DownloadsApi } from '../../shared/downloads'
import type { SettingsApi } from '../../shared/settings'
import type { DatabaseSetupApi } from '../../shared/databaseSetup'

declare global {
  interface Window { inventory: InventoryApi; catalog: CatalogApi; library: LibraryApi; downloads: DownloadsApi; settings: SettingsApi; databaseSetup: DatabaseSetupApi; activity: ActivityApi }
}
export {}
