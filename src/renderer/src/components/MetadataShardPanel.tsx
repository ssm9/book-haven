import { useState } from 'react'
import { ToolRow } from '@/components/PageElements'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import type { MetadataShard } from '../../../shared/metadataImport'

export function MetadataShardPanel({ disabled, onBusy }: { disabled: boolean; onBusy: (value: boolean) => void }): React.JSX.Element {
  const [query, setQuery] = useState('')
  const [shards, setShards] = useState<MetadataShard[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [active, setActive] = useState<string | null>(null)
  const [message, setMessage] = useState('')

  async function search(event: React.FormEvent): Promise<void> {
    event.preventDefault()
    setBusy(true)
    setMessage('')
    try { setShards(await window.catalog.listShards(query)) }
    catch { setShards(null); setMessage('Could not find indexed metadata files.') }
    finally { setBusy(false) }
  }

  async function download(shard: MetadataShard): Promise<void> {
    setActive(shard.name)
    onBusy(true)
    setMessage('')
    try {
      const result = await window.catalog.downloadShard(shard.btih, shard.index)
      setMessage(result ? `Saved ${result.fileName}. Choose it with Import or resume metadata.` : 'No metadata file was saved.')
    } catch (error) {
      const text = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : ''
      setMessage(text || 'Could not download the selected metadata file.')
    } finally { setActive(null); onBusy(false) }
  }

  return (
    <ToolRow title="Download indexed metadata" description="Find a metadata file in the torrent files you indexed. These downloads are separate from your book queue.">
      <form className="flex flex-wrap gap-2" onSubmit={(event) => void search(event)}>
        <label className="sr-only" htmlFor="metadata-shard-search">Search indexed metadata files</label>
        <Input id="metadata-shard-search" placeholder="File or release name" className="min-w-0 flex-1 basis-40" value={query} maxLength={200} onChange={(event) => setQuery(event.target.value)} />
        <Button type="submit" variant="outline" disabled={disabled || busy || !!active}>{busy ? 'Searching…' : 'Find metadata files'}</Button>
      </form>
      <p role="status" className="status-message mt-2 empty:hidden">{active ? `Preparing or downloading ${active}…` : message}</p>
      {shards?.length === 0 && <p className="helper">No metadata files match. If you haven’t indexed a folder of torrent files yet, do that first.</p>}
      {!!shards?.length && (
        <>
          <p className="helper">Showing up to 100 matches. When you retry, Book Haven can reuse the parts already saved.</p>
          <ul className="max-h-64 overflow-auto divide-y">
            {shards.map((shard) => (
              <li key={`${shard.btih}:${shard.index}`} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                <div className="min-w-0 [overflow-wrap:anywhere]"><strong>{shard.name}</strong><p className="helper">{shard.release} · {(shard.size / 1048576).toLocaleString(undefined, { maximumFractionDigits: 2 })} MiB</p></div>
                <Button type="button" size="sm" variant="outline" disabled={disabled || !!active || busy} aria-label={`Download ${shard.name}`} onClick={() => void download(shard)}>Download file</Button>
              </li>
            ))}
          </ul>
        </>
      )}
    </ToolRow>
  )
}
