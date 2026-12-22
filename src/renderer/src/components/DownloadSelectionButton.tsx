import { useState } from 'react'
import { Menu } from '@base-ui/react/menu'
import { ChevronDown } from 'lucide-react'
import { Button } from '@/components/ui/button'
import type { BulkDownloadResult } from '@shared/downloads'
import type { LibraryOptions } from '@shared/inventory'

interface MatchingSearch { query: string; options: LibraryOptions; total: number; limit: number }

const itemClass = 'cursor-pointer rounded-sm px-2.5 py-2 text-sm data-highlighted:bg-accent data-highlighted:text-foreground data-disabled:cursor-default data-disabled:opacity-50'

export function BookActionsMenu({ selection, disabled, matching, onUpdate, onClear, catalog }: {
  selection: ReadonlySet<string>; disabled: boolean; matching?: MatchingSearch
  onUpdate: () => void; onClear: () => void; catalog: boolean
}): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<BulkDownloadResult | null>(null)
  const [error, setError] = useState('')

  async function enqueue(allMatching: boolean): Promise<void> {
    setResult(null)
    setError('')
    setBusy(true)
    try {
      setResult(allMatching && matching
        ? await window.downloads.enqueueMatching(matching.query, matching.options)
        : await window.downloads.enqueueMany([...selection]))
    } catch { setError('Could not queue these books. Try again after any import finishes.') }
    finally { setBusy(false) }
  }

  const tooMany = !!matching && matching.total > matching.limit
  return (
    <>
      <Menu.Root>
        <Menu.Trigger render={<Button size="sm" variant={selection.size ? 'default' : 'outline'} />} disabled={disabled || busy || (!selection.size && !matching?.total)}>
          {busy ? 'Queuing…' : 'Book actions'} <ChevronDown size={15} aria-hidden="true" />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner align="end" sideOffset={6} className="z-20">
            <Menu.Popup className="min-w-48 rounded-lg border border-input bg-panel p-1 text-foreground shadow-lg">
              <Menu.Item className={itemClass} disabled={!selection.size} onClick={onUpdate}>{catalog ? 'Bookmark selected' : 'Remove selected'}</Menu.Item>
              <Menu.Item className={itemClass} disabled={!selection.size} onClick={() => void enqueue(false)}>Download selected</Menu.Item>
              {!!matching?.total && <Menu.Item className={itemClass} disabled={tooMany} onClick={() => void enqueue(true)}>{tooMany ? `Narrow search to ${matching.limit.toLocaleString()} matches to download all` : `Download all ${matching.total.toLocaleString()} matches`}</Menu.Item>}
              <Menu.Separator className="mx-1 my-1 h-px bg-border" />
              <Menu.Item className={itemClass} disabled={!selection.size} onClick={onClear}>Clear selection</Menu.Item>
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
      {(error || result) && (
        <div className="basis-full px-1 pt-1 text-sm text-muted-foreground">
          <p role="status">{error || (result && `${result.queued} queued, ${result.existing} already in Downloads, ${result.skipped.length} skipped.`)}</p>
          {!!result?.skipped.length && (
            <details className="mt-1">
              <summary className="w-fit underline-offset-3 hover:underline">Why books were skipped</summary>
              <ul className="my-2 max-h-48 list-disc overflow-auto pl-5 [overflow-wrap:anywhere]">
                {result.skipped.map(({ bookId, reason }) => <li key={bookId}>{bookId}: {reason}</li>)}
              </ul>
            </details>
          )}
        </div>
      )}
    </>
  )
}
