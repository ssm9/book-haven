export type Theme = 'dark' | 'light'

const key = 'book-haven-theme'

export function readTheme(): Theme {
  try { return localStorage.getItem(key) === 'light' ? 'light' : 'dark' }
  catch { return 'dark' }
}

export function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme
}

export function storeTheme(theme: Theme): void {
  try { localStorage.setItem(key, theme) }
  catch { /* Theme still applies for this window if storage is unavailable. */ }
}
