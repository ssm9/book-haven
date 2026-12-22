import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react'
import type { ReactNode } from 'react'
import { BOOK_SELECTION_LIMIT, type Book, type BookPage, type LibraryOptions } from '@shared/inventory'

const languageNames = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'code' })

function languageName(code: string): string {
  try { return languageNames.of(code) ?? code }
  catch { return code }
}

const columns = { title: 'Title', author: 'Author', isbn: 'ISBN', language: 'Language' } as const
export type BookSortField = keyof typeof columns

export function toggleBookSort(sort: LibraryOptions['sort'], field: BookSortField): LibraryOptions['sort'] {
  if (sort?.field !== field) return { field, direction: 'asc' }
  return sort.direction === 'asc' ? { field, direction: 'desc' } : null
}

interface Props {
  caption: string
  books: BookPage['books']
  selected: ReadonlySet<string>
  sort: LibraryOptions['sort']
  onSort: (field: BookSortField) => void
  onSelectionChange: (selection: Set<string>) => void
  disabled?: boolean
  actions?: (book: Book) => ReactNode
}

export function BookTable({ caption, books, selected, sort, onSort, onSelectionChange, disabled, actions }: Props): React.JSX.Element {
  const selectedOnPage = books.filter((book) => selected.has(book.id)).length
  const allChecked = books.length > 0 && selectedOnPage === books.length
  const someChecked = selectedOnPage > 0 && !allChecked
  const canSelectPage = selected.size + books.length - selectedOnPage <= BOOK_SELECTION_LIMIT
  function select(ids: string[], checked: boolean): void {
    const next = new Set(selected)
    for (const id of ids) {
      if (!checked) next.delete(id)
      else if (next.size < BOOK_SELECTION_LIMIT) next.add(id)
    }
    onSelectionChange(next)
  }

  return (
    <div className="table-frame" tabIndex={0} role="region" aria-label={`${caption} table area`}>
      <table className="data-table min-w-[620px]">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr className="border-b">
            <th scope="col" className="p-3">
              <input
                type="checkbox"
                aria-label="Select all books on this page"
                ref={(input) => { if (input) input.indeterminate = someChecked }}
                checked={allChecked}
                disabled={disabled || !books.length || (!allChecked && !canSelectPage)}
                onChange={(event) => select(books.map((book) => book.id), event.target.checked)}
              />
            </th>
            {(Object.keys(columns) as BookSortField[]).map((field) => {
              const direction = sort?.field === field ? sort.direction : null
              return (
                <th key={field} scope="col" className="p-3" aria-sort={direction === 'asc' ? 'ascending' : direction === 'desc' ? 'descending' : undefined}>
                  <button type="button" className="inline-flex items-center gap-1.5 whitespace-nowrap hover:text-foreground" onClick={() => onSort(field)}>
                    {columns[field]}
                    {direction === 'asc' ? <ArrowUp size={13} aria-hidden="true" /> : direction === 'desc' ? <ArrowDown size={13} aria-hidden="true" /> : <ArrowUpDown size={13} aria-hidden="true" />}
                  </button>
                </th>
              )
            })}
            {actions && <th scope="col" className="p-3">Actions</th>}
          </tr>
        </thead>
        <tbody>
          {books.map((book) => (
            <tr key={book.id} data-selected={selected.has(book.id)}>
              <td className="p-3">
                <input type="checkbox" aria-label={`Select ${book.title || 'untitled book'} (${book.id})`} checked={selected.has(book.id)} disabled={disabled || (!selected.has(book.id) && selected.size >= BOOK_SELECTION_LIMIT)} onChange={(event) => select([book.id], event.target.checked)} />
              </td>
              <td className="w-1/3 min-w-32">
                <span className="font-semibold">{book.title || 'Untitled'}</span>
                {(book.format || !!book.collections.length) && <div className="mt-1.5 flex flex-wrap gap-1">
                  {book.format && <span className="badge">{book.format.toUpperCase()}</span>}
                  {book.collections.map((collection) => <span className="badge" key={collection}>{collection}</span>)}
                </div>}
              </td>
              <td>{book.author || 'Unknown author'}</td>
              <td className="text-muted-foreground">{book.isbn || '—'}</td>
              <td>
                <div className="flex flex-wrap gap-1">
                  {book.language ? [...new Set(book.language.split(',').map((code) => languageName(code.trim())).filter(Boolean))].map((name) => <span className="badge" key={name}>{name}</span>) : <span className="text-muted-foreground">—</span>}
                </div>
              </td>
              {actions && <td className="p-3 [overflow-wrap:anywhere]">{actions(book)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
