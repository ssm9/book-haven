import { useState } from 'react'
import { Button } from '@/components/ui/button'
import type { Book } from '../../../shared/inventory'

export function DownloadBookButton({ book, disabled }: { book: Book; disabled?: boolean }): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  async function download(): Promise<void> {
    setBusy(true)
    setMessage('')
    try {
      const item = await window.downloads.enqueue(book.id)
      if (item) setMessage('See Downloads for this book’s status.')
    } catch (error) {
      // Electron prefixes main-process errors with the IPC channel name.
      const text = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : ''
      setMessage(text || 'Could not queue this book.')
    } finally { setBusy(false) }
  }
  return <div><Button type="button" size="sm" variant="outline" disabled={disabled || busy} onClick={() => void download()}>{busy ? 'Queuing…' : 'Download book'}</Button><p role="status" className="mt-1 text-xs text-muted-foreground empty:hidden">{message}</p></div>
}
