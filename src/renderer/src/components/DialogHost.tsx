import { useEffect, useState } from 'react'
import { resolveConfirm, resolvePick, useDialogRequest } from '@/lib/dialogHost'
import { Button } from '@/components/ui/button'

interface BrowseEntry { name: string; path: string; kind: 'file' | 'directory' }
interface BrowseListing { path: string; entries: BrowseEntry[] }

export function DialogHost(): React.JSX.Element | null {
  const request = useDialogRequest()
  const pick = request?.kind === 'pick' ? request : null
  const [stack, setStack] = useState<string[]>([])
  const [listing, setListing] = useState<BrowseListing | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    setStack([])
    setListing(null)
    setError('')
  }, [pick])

  const currentPath = stack[stack.length - 1]

  useEffect(() => {
    if (!pick) return
    let live = true
    setLoading(true)
    setError('')
    const query = currentPath ? `?path=${encodeURIComponent(currentPath)}` : ''
    void fetch(`/api/browse${query}`)
      .then(async (response) => {
        if (!response.ok) {
          const body = (await response.json().catch(() => null)) as { error?: string } | null
          throw new Error(body?.error || 'Could not list this folder.')
        }
        return response.json() as Promise<BrowseListing>
      })
      .then((data) => { if (live) setListing(data) })
      .catch((reason: unknown) => {
        if (live) setError(reason instanceof Error ? reason.message : 'Could not list this folder.')
      })
      .finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [pick, currentPath])

  if (!request) return null

  if (request.kind === 'confirm') {
    return (
      <div className="fixed inset-0 z-50 grid place-items-center bg-background/70 p-4" role="presentation">
        <div role="alertdialog" aria-modal="true" aria-labelledby="dialog-host-message" aria-describedby="dialog-host-detail" className="panel w-full max-w-md space-y-3 p-5">
          <p id="dialog-host-message" className="text-base font-semibold">{request.message}</p>
          <p id="dialog-host-detail" className="helper">{request.detail}</p>
          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="outline" onClick={() => resolveConfirm(false)}>Cancel</Button>
            <Button type="button" onClick={() => resolveConfirm(true)}>{request.actionLabel}</Button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-background/70 p-4" role="presentation">
      <div role="dialog" aria-modal="true" aria-labelledby="dialog-host-pick-title" className="panel flex max-h-[85vh] w-full max-w-lg flex-col gap-3 p-5">
        <p id="dialog-host-pick-title" className="text-base font-semibold">{request.title}</p>
        {listing && <p className="helper [overflow-wrap:anywhere]">{listing.path}</p>}
        <div className="min-h-40 flex-1 overflow-auto rounded-md border">
          {loading && <p className="status-message p-3">Loading…</p>}
          {!loading && error && <p role="alert" className="status-message p-3 text-destructive">{error}</p>}
          {!loading && !error && listing && (
            <ul className="divide-y">
              {stack.length > 0 && (
                <li>
                  <button type="button" className="w-full px-3 py-2 text-left text-sm hover:bg-accent" onClick={() => setStack((current) => current.slice(0, -1))}>.. (up)</button>
                </li>
              )}
              {listing.entries.length === 0 && stack.length === 0 && <li className="p-3 text-sm text-muted-foreground">This folder is empty.</li>}
              {listing.entries.map((entry) => (
                <li key={entry.path}>
                  {entry.kind === 'directory' ? (
                    <button type="button" className="w-full px-3 py-2 text-left text-sm hover:bg-accent [overflow-wrap:anywhere]" onClick={() => setStack((current) => [...current, entry.path])}>{entry.name}/</button>
                  ) : request.pickKind === 'file' ? (
                    <button type="button" className="w-full px-3 py-2 text-left text-sm hover:bg-accent [overflow-wrap:anywhere]" onClick={() => resolvePick(entry.path)}>{entry.name}</button>
                  ) : (
                    <span className="block px-3 py-2 text-sm text-muted-foreground [overflow-wrap:anywhere]">{entry.name}</span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={() => resolvePick(null)}>Cancel</Button>
          {request.pickKind === 'directory' && (
            <Button type="button" disabled={!listing} onClick={() => listing && resolvePick(listing.path)}>Choose this folder</Button>
          )}
        </div>
      </div>
    </div>
  )
}
