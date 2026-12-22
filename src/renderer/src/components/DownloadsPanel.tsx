import { useEffect, useState } from 'react'
import { ChevronRight, Download, Info } from 'lucide-react'
import { EmptyState, PageHeading } from '@/components/PageElements'
import { Button } from '@/components/ui/button'
import { useActivity } from '@/lib/activity'
import type { DownloadItem } from '@shared/downloads'

const labels: Record<DownloadItem['status'], string> = {
  queued: 'Queued', downloading: 'Downloading', completed: 'Completed', failed: 'Failed', paused: 'Paused'
}

function readableSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const unit = bytes >= 1024 ** 3 ? 3 : bytes >= 1024 ** 2 ? 2 : 1
  return `${(bytes / 1024 ** unit).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${['B', 'KiB', 'MiB', 'GiB'][unit]}`
}

type Action = 'pause' | 'resume' | 'remove' | 'open'

export function DownloadsPanel({ onBrowse }: { onBrowse: () => void }): React.JSX.Element {
  const revision = useActivity((state) => state?.downloads.revision)
  const unavailable = useActivity((state) => !!state?.unavailable)
  const [items, setItems] = useState<DownloadItem[] | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    if (revision === undefined || unavailable) return
    let live = true
    void window.downloads.list().then((rows) => {
      if (live) { setItems(rows); setLoadFailed(false) }
    }).catch(() => { if (live) setLoadFailed(true) })
    return () => { live = false }
  }, [revision, retry, unavailable])

  const failed = loadFailed || unavailable
  const [actionError, setActionError] = useState('')
  const [busy, setBusy] = useState(false)
  const showPauseNote = items?.some(({ status }) => status === 'downloading' || status === 'paused')

  async function act(action: Action, item: DownloadItem): Promise<void> {
    if (action === 'remove' && !window.confirm('Remove this entry from Downloads? A completed file will stay on disk.')) return
    setBusy(true)
    setActionError('')
    try { await window.downloads[action](item.id) }
    catch { setActionError(action === 'open' ? 'Could not open the file. Check that it is still in your downloads folder and that you have an app that can open it.' : 'Could not update this download. Check its status and try again.') }
    finally { setBusy(false) }
  }

  return (
    <section aria-labelledby="downloads-title">
      <PageHeading id="downloads-title" title="Downloads" subtitle="Monitor active and completed book downloads." />
      {showPauseNote && <p className="helper mb-4 flex gap-2.5 rounded-md border bg-panel p-3"><Info size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-gold-ink" /> <span>Note: When you resume, Book Haven checks the saved parts and may download some again. Completed files stay saved in your download folder.</span></p>}
      <div role="status" className="status-message mb-3 empty:hidden">{actionError || (failed ? unavailable ? 'Background processing stopped. Restart Book Haven to try again.' : 'Could not read your downloads.' : items === null ? 'Loading downloads…' : '')}</div>
      {loadFailed && !unavailable && <Button className="mb-3" variant="outline" size="sm" onClick={() => setRetry((value) => value + 1)}>Try again</Button>}
      {items?.length === 0 && !failed && (
        <EmptyState icon={Download} title="No downloads in queue" description="Select books from the Catalog or your Library to start downloading.">
          <Button onClick={onBrowse}>Browse Catalog <ChevronRight size={16} aria-hidden="true" /></Button>
        </EmptyState>
      )}
      {!!items?.length && (
        <div className="table-frame" tabIndex={0} role="region" aria-label="Download queue table area">
          <table className="data-table min-w-[540px]">
            <caption className="sr-only">Download queue</caption>
            <thead><tr><th scope="col">File</th><th scope="col">Size</th><th scope="col">Status</th><th scope="col">Actions</th></tr></thead>
            <tbody>{items.map((item) => (
              <tr key={item.id}>
                <td className="w-1/3"><strong>{item.title || 'Untitled'}</strong><div className="mt-1 text-xs text-muted-foreground">{item.fileName}</div></td>
                <td className="whitespace-nowrap tabular-nums">{readableSize(item.size)}{item.fromArchive && <span className="block text-xs text-muted-foreground">Archive</span>}</td>
                <td><span className={`badge ${item.status === 'downloading' || item.status === 'completed' ? 'badge-ready' : item.status === 'failed' ? 'text-destructive' : ''}`}>{labels[item.status]}</span>{item.error && <p className="mt-1 text-xs text-muted-foreground">{item.error}</p>}</td>
                <td><div className="flex flex-wrap gap-1.5">
                  {(item.status === 'queued' || item.status === 'downloading') && <Button type="button" size="sm" variant="outline" disabled={busy || unavailable} onClick={() => void act('pause', item)}>Pause</Button>}
                  {(item.status === 'paused' || item.status === 'failed') && <Button type="button" size="sm" variant="outline" disabled={busy || unavailable} onClick={() => void act('resume', item)}>{item.status === 'failed' ? 'Retry' : 'Resume'}</Button>}
                  {item.status === 'completed' && <Button type="button" size="sm" variant="outline" disabled={busy || unavailable} onClick={() => void act('open', item)}>Open file</Button>}
                  {item.status !== 'downloading' && <Button type="button" size="sm" variant="ghost" disabled={busy || unavailable} onClick={() => void act('remove', item)}>Remove entry</Button>}
                </div></td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </section>
  )
}
