export const MAX_ARCHIVE_BOOK_BYTES = 512 * 1024 * 1024
export const MAX_BOOK_ARCHIVE_BYTES = 8 * 1024 * 1024 * 1024

export function bookArchiveFormat(path: string): 'zip' | 'tar' | undefined {
  if (path.toLowerCase().endsWith('.zip')) return 'zip'
  if (path.toLowerCase().endsWith('.tar')) return 'tar'
}
