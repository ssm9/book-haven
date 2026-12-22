import type { MetadataImportApi } from './metadataImport'

export interface Release {
  btih: string
  name: string
  group: string
  isMetadata: boolean
  dataSize: number
}
export interface Book { id: string; title: string; author: string; year: string; language: string; format: string; isbn: string }
export const BOOK_PAGE_SIZE = 25
export const BOOK_SELECTION_LIMIT = 1000
export interface BookPage { books: (Book & { collections: string[] })[]; total: number; page: number }
export interface ManifestCandidate { btih: string; name: string; group: string; index: number; size: number; md5: string | null; archivePath?: string; member?: string; nativePath?: string }
export interface BookResolution { candidates: ManifestCandidate[]; ambiguous: boolean }
export interface CatalogApi extends MetadataImportApi {
  search(query: string, page: number, options?: LibraryOptions): Promise<BookPage>
  count(): Promise<number>
  collections(): Promise<string[]>
  resolve(id: string): Promise<BookResolution>
}
export interface BatchResult { indexed: number; files: number; failed: number; skipped: number; paused: boolean }
export interface LibraryOptions {
  language?: string
  collection?: string
  sort?: { field: 'title' | 'author' | 'isbn' | 'language'; direction: 'asc' | 'desc' } | null
}
export interface LibraryApi {
  list(query: string, page: number, options?: LibraryOptions): Promise<BookPage>
  add(id: string): Promise<boolean>
  addMany(ids: string[]): Promise<number>
  remove(id: string): Promise<boolean>
  removeMany(ids: string[]): Promise<number>
}
export interface InventoryApi {
  chooseAndImport(): Promise<{ count: number } | null>
  indexManifest(): Promise<{ count: number } | null>
  indexFolder(): Promise<BatchResult | null>
  resumeFolder(): Promise<BatchResult>
  count(): Promise<number>
  search(query: string): Promise<Release[]>
}
