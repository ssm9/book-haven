import { useEffect, useRef, useState } from 'react'
import { Activity, BookOpen, Database, Download, Library, Search, Settings } from 'lucide-react'
import { BooksPanel } from '@/components/BooksPanel'
import { DatabaseSetupPanel } from '@/components/DatabaseSetupPanel'
import { DownloadsPanel } from '@/components/DownloadsPanel'
import { SettingsPanel } from '@/components/SettingsPanel'
import { ActivityPanel } from '@/components/ActivityPanel'
import { DialogHost } from '@/components/DialogHost'
import { useActivity } from '@/lib/activity'

const sections = [
  { name: 'Library', icon: Library },
  { name: 'Catalog', icon: Search },
  { name: 'Downloads', icon: Download },
  { name: 'Database', icon: Database },
  { name: 'Activity', icon: Activity },
  { name: 'Settings', icon: Settings }
] as const

type Section = typeof sections[number]['name']
const compactNumber = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 })

export default function App(): React.JSX.Element {
  const [section, setSection] = useState<Section>('Database')
  const [catalogRevision, setCatalogRevision] = useState(0)
  const [bookCount, setBookCount] = useState<number | null>(null)
  const [indexError, setIndexError] = useState(false)
  const active = useActivity((state) => state?.downloads.active)
  const downloadsError = useActivity((state) => !!state?.unavailable)
  const processing = useActivity((state) => !!state?.current)
  const main = useRef<HTMLElement>(null)
  const focusHeading = useRef(false)

  function navigate(next: Section, fromContent = false): void {
    focusHeading.current = fromContent
    setSection(next)
  }

  useEffect(() => {
    const workspace = main.current
    if (workspace) {
      workspace.scrollTop = 0
      window.scrollTo({ top: 0 })
      if (focusHeading.current) workspace.querySelector<HTMLElement>('[data-current-page] h2')?.focus({ preventScroll: true })
    }
    focusHeading.current = false
  }, [section])

  useEffect(() => {
    let current = true
    void window.catalog.count().then((total) => {
      if (current) { setBookCount(total); setIndexError(false) }
    }).catch(() => { if (current) setIndexError(true) })
    return () => { current = false }
  }, [catalogRevision])

  const ready = !indexError && !!bookCount
  const indexLabel = indexError ? 'Unavailable' : ready ? `${compactNumber.format(bookCount)} ${bookCount === 1 ? 'book' : 'books'} ready` : bookCount === 0 ? 'Not built' : 'Checking…'
  const indexTitle = ready ? `${bookCount.toLocaleString()} ${bookCount === 1 ? 'book' : 'books'} in your offline catalog` : undefined

  return (
    <div className="flex min-h-dvh flex-col md:h-dvh md:flex-row md:overflow-hidden">
      <DialogHost />
      <aside className="order-first flex shrink-0 flex-col border-b bg-panel px-3 pb-2 pt-3 sm:px-5 md:w-52 md:overflow-y-auto md:border-r md:border-b-0 md:px-4 md:py-6 lg:w-56">
        <div className="mb-3 flex items-center gap-2.5 px-1 md:mb-8 md:px-1.5">
          <span className="grid size-9 shrink-0 place-items-center rounded-md border border-primary/30 bg-gold-wash text-gold-ink md:size-10">
            <BookOpen size={21} strokeWidth={1.65} aria-hidden="true" />
          </span>
          <h1 className="font-serif text-[1.4rem] leading-none tracking-tight">Book Haven</h1>
        </div>
        <nav aria-label="Main navigation" className="grid grid-cols-3 gap-1 sm:grid-cols-6 md:flex md:flex-col">
          {sections.map(({ name, icon: Icon }) => (
            <button key={name} type="button" className="nav-item flex-col sm:flex-row" aria-current={section === name ? 'page' : undefined} onClick={() => navigate(name)}>
              <Icon size={18} strokeWidth={1.8} aria-hidden="true" />
              <span className="relative">{name}{name === 'Activity' && processing && <><span className="sr-only"> (job running)</span><span aria-hidden="true" className="absolute -right-2 -top-0.5 size-1.5 rounded-full bg-primary" /></>}</span>
            </button>
          ))}
        </nav>
        <footer className="mt-2 border-t px-1 pt-2 md:mt-auto md:px-1.5 md:pt-4" aria-label="Workspace status">
          <dl className="flex flex-wrap items-baseline gap-x-4 gap-y-1.5 text-xs md:grid md:gap-3">
            <div className="flex items-center gap-2 md:flex-wrap md:gap-x-2 md:gap-y-1">
              <dt className="text-muted-foreground md:w-full">Index status:</dt>
              <dd title={indexTitle} className={`badge ${ready ? 'badge-ready' : ''}`}>{indexLabel}</dd>
            </div>
            <div className="flex items-center gap-2 md:justify-between">
              <dt className="text-muted-foreground">Active transfers:</dt>
              <dd className={`badge tabular-nums ${!downloadsError && !!active ? 'badge-ready' : ''}`}>{downloadsError ? 'Unavailable' : active ?? '—'}</dd>
            </div>
          </dl>
        </footer>
      </aside>
      <main ref={main} className="min-w-0 flex-1 md:overflow-y-auto">
        <div className="mx-auto max-w-7xl px-4 pt-5 pb-8 sm:px-6 sm:pt-6 lg:px-8 lg:pt-7">
          <div hidden={section !== 'Library'} data-current-page={section === 'Library' ? '' : undefined}>
            <BooksPanel mode="Library" active={section === 'Library'} revision={catalogRevision} bookCount={bookCount} onNavigate={() => navigate('Catalog', true)} />
          </div>
          <div hidden={section !== 'Catalog'} data-current-page={section === 'Catalog' ? '' : undefined}>
            <BooksPanel mode="Catalog" active={section === 'Catalog'} revision={catalogRevision} bookCount={indexError ? null : bookCount} onNavigate={() => navigate('Database', true)} />
          </div>
          <div hidden={section !== 'Database'} data-current-page={section === 'Database' ? '' : undefined}>
            <DatabaseSetupPanel onActivity={() => navigate('Activity', true)} onChanged={() => setCatalogRevision((revision) => revision + 1)} />
          </div>
          {section === 'Downloads' && <div data-current-page><DownloadsPanel onBrowse={() => navigate('Catalog', true)} /></div>}
          {section === 'Activity' && <div data-current-page><ActivityPanel onDownloads={() => navigate('Downloads', true)} /></div>}
          {section === 'Settings' && <div data-current-page><SettingsPanel /></div>}
        </div>
      </main>
    </div>
  )
}
