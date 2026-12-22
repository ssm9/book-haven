import { useEffect, useState } from 'react'
import { BookOpen, Bookmark, ChevronLeft, ChevronRight, Database, Info, Search } from 'lucide-react'
import { BookTable, toggleBookSort } from '@/components/BookTable'
import { DownloadBookButton } from '@/components/DownloadBookButton'
import { BookActionsMenu } from '@/components/DownloadSelectionButton'
import { EmptyState, PageHeading } from '@/components/PageElements'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { bookLanguages } from '@shared/bookLanguages'
import { BOOK_PAGE_SIZE, BOOK_SELECTION_LIMIT, type BookPage, type BookResolution, type LibraryOptions } from '@shared/inventory'

const displayLanguage = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'code' })
const languages = Object.keys(bookLanguages).map((code) => ({ code, label: displayLanguage.of(code) ?? code })).sort((a, b) => a.label.localeCompare(b.label))
const searchPlaceholder = 'Search by title, author, or ISBN...'

export function BooksPanel({ mode, active, revision, bookCount, onNavigate }: {
  mode: 'Library' | 'Catalog'; active: boolean; revision: number; bookCount: number | null; onNavigate: () => void
}): React.JSX.Element {
  const catalog = mode === 'Catalog'
  const id = mode.toLowerCase()
  const [draft, setDraft] = useState('')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const [languageChoice, setLanguageChoice] = useState('')
  const [customLanguage, setCustomLanguage] = useState('')
  const language = languageChoice === 'other' ? customLanguage.trim() : languageChoice
  const [collection, setCollection] = useState('')
  const [sort, setSort] = useState<LibraryOptions['sort']>(null)
  const [collections, setCollections] = useState<string[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [resolved, setResolved] = useState<{ id: string; result: BookResolution } | null>(null)
  const [checking, setChecking] = useState<string | null>(null)
  const [results, setResults] = useState<{ key: string; data: BookPage | null } | null>(null)
  const key = JSON.stringify([query, page, language, collection, sort, revision, refresh])
  const emptyIndex = catalog && bookCount === 0
  const shouldSearch = !catalog || (!!query && !emptyIndex)
  const current = shouldSearch && results?.key === key ? results : null
  const data = current?.data
  const loading = shouldSearch && !current
  const filtered = !!(query || language || collection)

  useEffect(() => {
    if (!active) return
    let live = true
    void window.catalog.collections().then((choices) => { if (live) setCollections(choices) }).catch(() => undefined)
    return () => { live = false }
  }, [active, revision])

  useEffect(() => {
    if (!active || !shouldSearch) return
    let live = true
    const search = catalog ? window.catalog.search : window.library.list
    void search(query, page, { language, collection, sort }).then((result) => {
      if (live) {
        setResults({ key: JSON.stringify([query, result.page, language, collection, sort, revision, refresh]), data: result })
        if (result.page !== page) setPage(result.page)
      }
    }).catch(() => { if (live) setResults({ key, data: null }) })
    return () => { live = false }
  }, [active, shouldSearch, catalog, query, page, language, collection, sort, revision, refresh, key])

  function resetSelection(): void {
    setPage(0)
    setSelected(new Set())
    setNotice('')
  }

  function clearFilters(): void {
    resetSelection()
    setDraft(''); setQuery(''); setLanguageChoice(''); setCustomLanguage(''); setCollection('')
  }

  function find(event: React.FormEvent): void {
    event.preventDefault()
    resetSelection()
    setQuery(draft.trim())
    setRefresh((value) => value + 1)
  }

  async function updateLibrary(ids: string[], bulk = false): Promise<void> {
    if (!ids.length || (!catalog && !window.confirm(`Remove ${ids.length === 1 ? 'the selected book' : `${ids.length} selected books`} from your library? Downloads and catalog entries will stay.`))) return
    setSaving(true)
    setNotice('')
    try {
      if (catalog) {
        const count = await window.library.addMany(ids)
        setNotice(count ? `Bookmarked ${count === 1 ? '1 book' : `${count.toLocaleString()} books`}.${count < ids.length ? ' Books already in your library were left as they were.' : ''}` : 'Already in your library or no longer available.')
      } else {
        const count = await window.library.removeMany(ids)
        setNotice(`Removed ${count === 1 ? '1 book' : `${count.toLocaleString()} books`} from your library.`)
        setRefresh((value) => value + 1)
      }
      if (bulk) setSelected(new Set())
    } catch { setNotice(catalog ? 'Could not bookmark the books. Try again.' : 'Could not remove the books. Try again.') }
    finally { setSaving(false) }
  }

  async function checkFiles(bookId: string, findMissing = false): Promise<void> {
    setNotice('')
    setChecking(bookId)
    try {
      if (findMissing) {
        const found = await window.databaseSetup.syncBookManifests(bookId)
        if (!found) return
        if (!found.indexed) setNotice(found.failed ? 'Could not get the download information. Try again later.' : 'No new download information was found for this book.')
      }
      const result = await window.catalog.resolve(bookId)
      setResolved({ id: bookId, result })
    } catch { setNotice('Could not check for download files. If you have a local torrent file, you can add it in Database.') }
    finally { setChecking(null) }
  }

  return (
    <section aria-labelledby={`${id}-title`}>
      <PageHeading id={`${id}-title`} title={mode} subtitle={catalog ? 'Search your local offline book index by title, author, or ISBN.' : 'Your personal reading list. Bookmark titles from the Catalog here to organize collections or download later.'} />
      <div className="panel mb-4 flex flex-wrap items-center gap-x-2 gap-y-2 p-2.5">
        <form className="relative flex min-w-56 flex-[2_1_15rem] items-center" onSubmit={find}>
          <label className="sr-only" htmlFor={`${id}-search`}>{catalog ? 'Search books by title, author, or ISBN' : 'Search library by title, author, or ISBN'}</label>
          <Input type="search" id={`${id}-search`} maxLength={200} placeholder={searchPlaceholder} value={draft} onChange={(event) => setDraft(event.target.value)} className="h-9 pr-10 placeholder:text-muted-foreground" />
          <Button type="submit" size="icon" variant="ghost" className="absolute inset-y-0 right-0 size-9 text-muted-foreground" aria-label={catalog ? 'Search books' : 'Search library'} title="Search">
            <Search size={16} aria-hidden="true" />
          </Button>
        </form>
        <select aria-label="Language" className="field-select flex-1 sm:flex-none" value={languageChoice} onChange={(event) => { setLanguageChoice(event.target.value); resetSelection() }}>
          <option value="">All languages</option>
          {languages.map(({ code, label }) => <option key={code} value={code}>{label}</option>)}
          <option value="other">Other language…</option>
        </select>
        {languageChoice === 'other' && <Input aria-label="Other language code" title="Enter the code used by your catalog, such as eo for Esperanto." className="h-9 w-31" placeholder="Language code" maxLength={100} value={customLanguage} onChange={(event) => { setCustomLanguage(event.target.value.replace(/,/g, '')); resetSelection() }} />}
        <select aria-label="Collection" className="field-select w-36 flex-1 sm:flex-none" value={collection} onChange={(event) => { setCollection(event.target.value); resetSelection() }}>
          <option value="">All collections</option>
          {collections.map((name) => <option key={name}>{name}</option>)}
        </select>
        <span aria-live="polite" className="ml-auto px-1 text-xs text-muted-foreground tabular-nums">{selected.size.toLocaleString()} selected (max {BOOK_SELECTION_LIMIT.toLocaleString()} across pages)</span>
        <BookActionsMenu selection={selected} disabled={!data || saving} catalog={catalog} onUpdate={() => void updateLibrary([...selected], true)} onClear={() => setSelected(new Set())} matching={catalog && data ? { query, options: { language, collection, sort }, total: data.total, limit: BOOK_SELECTION_LIMIT } : undefined} />
      </div>
      <div role="status" className="status-message empty:hidden mb-3">{notice}</div>
      {emptyIndex ? (
        <EmptyState icon={Database} title="Set up your catalog" description="No catalog index found yet. Head to Database to build your local search index first.">
          <Button onClick={onNavigate}>Go to Database Setup <ChevronRight size={16} aria-hidden="true" /></Button>
        </EmptyState>
      ) : catalog && !query ? (
        <EmptyState icon={Search} title="Find your next book" description="Enter a title, author, or ISBN to search your catalog." />
      ) : loading ? (
        <p role="status" className="helper px-1 py-2">{catalog ? 'Searching the catalog…' : 'Loading your library…'}</p>
      ) : !data ? (
        <EmptyState icon={Info} title={catalog ? 'Could not search the catalog' : 'Could not load your library'} description="If an import is running, wait for it to finish and try again.">
          <Button variant="outline" onClick={() => setRefresh((value) => value + 1)}>Try again</Button>
        </EmptyState>
      ) : !data.books.length ? (
        !catalog && !filtered ? (
          <EmptyState icon={BookOpen} title="Your library is empty" description="Search the Catalog to bookmark books or queue downloads.">
            <Button onClick={onNavigate}>Browse Catalog <ChevronRight size={16} aria-hidden="true" /></Button>
          </EmptyState>
        ) : (
          <EmptyState icon={Search} title={catalog ? 'No books match this search' : 'No saved books match this search.'} description="Try a different search or clear your filters.">
            <Button variant="outline" onClick={clearFilters}>Clear search and filters</Button>
          </EmptyState>
        )
      ) : (
        <>
          <BookTable caption={catalog ? 'Catalog search results' : 'Saved library books'} books={data.books} selected={selected} sort={sort} onSort={(field) => { setPage(0); setSort((value) => toggleBookSort(value, field)) }} onSelectionChange={setSelected} disabled={saving} actions={(book) => (
            <div className="flex min-w-32 flex-wrap items-start gap-1.5">
              {catalog && <Button type="button" size="sm" variant="outline" disabled={saving} aria-label={`Bookmark ${book.title || 'untitled book'}`} onClick={() => void updateLibrary([book.id])}><Bookmark size={14} aria-hidden="true" /> Bookmark</Button>}
              <DownloadBookButton book={book} disabled={saving} />
              {catalog && (
                <details className="w-full text-xs text-muted-foreground">
                  <summary className="w-fit rounded-sm py-1 underline-offset-3 hover:underline">Download details</summary>
                  <Button size="sm" variant="ghost" disabled={checking !== null} onClick={() => void checkFiles(book.id)}>{checking === book.id ? 'Checking…' : 'Check available files'}</Button>
                  {resolved?.id === book.id && (
                    <div className="space-y-1" role="status">
                      <p>{resolved.result.ambiguous ? 'Several files match. Book Haven cannot safely pick one.' : resolved.result.candidates.length ? 'A matching file was found. Book Haven checks it after downloading.' : 'No matching file was found.'}</p>
                      {resolved.result.candidates.map((file) => <p key={JSON.stringify([file.btih, file.index, file.member])}>{file.member ?? file.name} ({file.size.toLocaleString()} bytes)</p>)}
                      {!resolved.result.candidates.length && <Button size="sm" variant="outline" disabled={checking !== null} onClick={() => void checkFiles(book.id, true)}>Look for download information</Button>}
                    </div>
                  )}
                </details>
              )}
            </div>
          )} />
          <nav aria-label={`${mode} pages`} className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <span aria-live="polite" className="text-sm text-muted-foreground tabular-nums">Page {data.page + 1} of {Math.ceil(data.total / BOOK_PAGE_SIZE)} · {data.total.toLocaleString()} {data.total === 1 ? 'book' : 'books'}</span>
            <div className="flex gap-2">
              <Button size="sm" variant="outline" disabled={data.page === 0} onClick={() => setPage(data.page - 1)}><ChevronLeft size={15} aria-hidden="true" /> Previous</Button>
              <Button size="sm" variant="outline" disabled={(data.page + 1) * BOOK_PAGE_SIZE >= data.total} onClick={() => setPage(data.page + 1)}>Next <ChevronRight size={15} aria-hidden="true" /></Button>
            </div>
          </nav>
        </>
      )}
      {catalog && <p className="helper mt-4 px-1">Bookmark titles to save them to your Library, or select books to start downloading.</p>}
    </section>
  )
}
