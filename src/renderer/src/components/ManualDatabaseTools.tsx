import { useEffect, useState } from 'react'
import { ToolRow } from '@/components/PageElements'
import { MetadataShardPanel } from '@/components/MetadataShardPanel'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import type { BatchResult, Release } from '@shared/inventory'

export function ManualDatabaseTools({ blocked, onBusy, onChanged, onNotice, onGenerate, sourceImport }: {
  blocked: boolean; onBusy: (busy: boolean) => void; onChanged: () => void; onNotice: (message: string) => void
  onGenerate: () => void; sourceImport: React.ReactNode
}): React.JSX.Element {
  const [count, setCount] = useState<number | null>(null)
  const [revision, setRevision] = useState(0)
  const [busy, setBusy] = useState<'inventory' | 'file' | 'folder' | 'catalog' | 'release' | null>(null)
  const [shardBusy, setShardBusy] = useState(false)
  const [folderPaused, setFolderPaused] = useState(false)
  const [importChanged, setImportChanged] = useState(false)
  const [query, setQuery] = useState('')
  const [rows, setRows] = useState<Release[]>([])
  const disabled = blocked || busy !== null || shardBusy

  useEffect(() => {
    if (blocked) return
    let live = true
    void window.inventory.count().then((total) => { if (live) setCount(total) }).catch(() => { if (live) setCount(null) })
    return () => { live = false }
  }, [blocked, revision])

  async function act(kind: NonNullable<typeof busy>, resume = false, release?: string): Promise<void> {
    setBusy(kind)
    onBusy(true)
    onNotice('')
    try {
      if (kind === 'inventory') {
        const result = await window.inventory.chooseAndImport()
        if (result) { setRows([]); onNotice(`Added ${result.count.toLocaleString()} entries to the download list.`) }
      } else if (kind === 'file') {
        const result = await window.inventory.indexManifest()
        if (result) onNotice(`Added download information for ${result.count.toLocaleString()} files.`)
      } else if (kind === 'folder') {
        const result: BatchResult | null = await (resume ? window.inventory.resumeFolder() : window.inventory.indexFolder())
        if (result) {
          setFolderPaused(result.paused)
          onNotice(`${result.paused ? 'Paused' : 'Finished'}: checked ${result.indexed.toLocaleString()} torrent files. ${result.failed.toLocaleString()} failed, ${result.skipped.toLocaleString()} skipped.`)
        }
      } else if (kind === 'catalog') {
        setImportChanged(false)
        const result = await window.catalog.chooseAndImport(resume)
        if (result?.status === 'changed') {
          setImportChanged(true)
          onNotice('This file has changed. Choose the original file to continue, or start again with the changed file.')
        } else if (result) {
          onNotice(`${result.status === 'paused' ? 'Paused' : 'Finished'}: ${result.inserted.toLocaleString()} added, ${result.updated.toLocaleString()} updated, ${result.unchanged.toLocaleString()} unchanged.${result.status === 'paused' ? ' Choose the same file to continue.' : ''}`)
        }
      } else if (release) {
        const result = await window.databaseSetup.fetchManifest(release)
        if (result) onNotice(`Added download information for ${result.count.toLocaleString()} files.`)
      }
    } catch {
      onNotice({
        inventory: 'Could not import the download list. Check that you selected a valid torrents.json file.',
        file: 'Could not verify this torrent file. Check that it is in your torrent list.',
        folder: 'Could not index this folder. Check that it contains .torrent files from your torrent list.',
        catalog: 'Could not import this file. Book Haven kept the records already imported.',
        release: 'Could not get this torrent file. If you have it on your computer, import it directly.'
      }[kind])
    } finally {
      setBusy(null); onBusy(false); setRevision((value) => value + 1); onChanged()
    }
  }

  async function search(event: React.FormEvent): Promise<void> {
    event.preventDefault()
    try {
      const results = await window.inventory.search(query)
      setRows(results)
      onNotice(results.length ? 'Showing up to 50 matching torrents.' : 'No torrents match this search.')
    } catch { onNotice('Could not search your list of torrents. Try again.') }
  }

  return (
    <div className="divide-y divide-border">
      <ToolRow title="Import a local torrent list" description="Replace the download list with a local torrents.json file, or build one from a folder of .torrent files.">
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => void act('inventory')}>{busy === 'inventory' ? 'Importing…' : count ? 'Replace torrent list' : 'Choose torrent list'}</Button>
          <Button type="button" size="sm" variant="outline" disabled={disabled} title="Build a download list from local .torrent files." onClick={onGenerate}>Generate inventory from manifests</Button>
          <span className="badge">{count === null ? 'Checking torrent list…' : `${count.toLocaleString()} ${count === 1 ? 'release' : 'releases'} imported`}</span>
        </div>
      </ToolRow>
      <ToolRow title="Index local torrent files" description="Connect books to files using local torrents. After a restart, select the same folder to continue.">
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" disabled={disabled || !count} onClick={() => void act('folder', folderPaused)}>{busy === 'folder' ? 'Indexing…' : folderPaused ? 'Resume indexing' : 'Index local folder'}</Button>
          <Button type="button" size="sm" variant="outline" disabled={disabled || !count} onClick={() => void act('file')}>Import one torrent file</Button>
        </div>
      </ToolRow>
      {sourceImport}
      <ToolRow title="Import a book metadata export" description="Add books from a local Anna’s Archive records file. Choose the same file to resume a paused import.">
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => void act('catalog')}>{busy === 'catalog' ? 'Importing…' : 'Import or resume metadata'}</Button>
          {importChanged && busy !== 'catalog' && <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => void act('catalog', true)}>Restart with changed file</Button>}
        </div>
      </ToolRow>
      <MetadataShardPanel disabled={disabled} onBusy={(value) => { setShardBusy(value); onBusy(value) }} />
      <ToolRow title="Find imported torrents" description="Search the local torrent list by release name or group. For books, use Catalog instead.">
        <form onSubmit={(event) => void search(event)} className="flex flex-wrap items-center gap-2">
          <label htmlFor="release-search" className="sr-only">Release name or group</label>
          <Input id="release-search" type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search release names or groups" maxLength={200} className="min-w-0 flex-1 basis-48" />
          <Button type="submit" variant="outline">Search torrents</Button>
        </form>
        {!!rows.length && <ul className="max-h-72 divide-y overflow-auto rounded-md border px-3">
          {rows.map((row) => <li key={row.btih} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm [overflow-wrap:anywhere]">
            <div className="min-w-0"><strong>{row.name}</strong><p className="helper">{row.group} · {row.isMetadata ? 'Metadata' : 'Book files'}</p></div>
            <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => void act('release', false, row.btih)}>Get torrent file</Button>
          </li>)}
        </ul>}
      </ToolRow>
    </div>
  )
}
