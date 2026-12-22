import { useEffect, useState } from 'react'
import { Tabs } from '@base-ui/react/tabs'
import { ArrowDownToLine, ChevronDown, FolderOpen, HardDrive, ListOrdered, SlidersHorizontal } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { PageHeading, ToolRow } from '@/components/PageElements'
import { useActivity } from '@/lib/activity'
import { ManualDatabaseTools } from '@/components/ManualDatabaseTools'
import { sourceFormats, type ManifestSyncResult, type SetupOverview, type SetupProfile, type SetupShard, type SourceFormat } from '@shared/databaseSetup'

const sizes = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 })
const gb = (bytes: number): string => `${sizes.format(bytes / 1e9)} GB`
const key = (shard: SetupShard): string => `${shard.btih}:${shard.index}`
type Action = 'inventory' | 'prepare' | 'build' | 'generate' | SetupProfile | 'manifests' | 'source' | 'inspect'
const pipeline = [
  { action: 'inventory', label: 'Download inventory', hint: 'Get the public list of torrents. This keeps entries you added from local files.' },
  { action: 'prepare', label: 'Prepare metadata sources', hint: 'Find and check the files you can import to add more books to the catalog.' }
] as const
const tabClass = 'flex min-w-0 items-center justify-center gap-2 rounded-md px-2 py-2 text-center text-sm font-semibold text-muted-foreground hover:bg-accent data-active:bg-gold-wash data-active:text-gold-ink sm:px-3'
const localImportHint = 'Add searchable book records from a file already on your computer.'

function manifestSummary(result: ManifestSyncResult): string {
  return `${result.paused ? 'Paused. ' : ''}Added download information from ${result.indexed.toLocaleString()} torrent files. ${result.failed.toLocaleString()} could not be checked.${result.discoveryPending ? ' Run this again to check more files.' : ''}`
}

function importedSummary(result: { completed: number; skipped: number; paused: boolean }): string {
  return `${result.paused ? 'Paused' : 'Finished'}: ${result.completed.toLocaleString()} files imported, ${result.skipped.toLocaleString()} already complete.${result.paused ? ' Run the same step again to continue.' : ''}`
}

export function DatabaseSetupPanel({ onChanged, onActivity }: { onChanged: () => void; onActivity: () => void }): React.JSX.Element {
  const [overview, setOverview] = useState<SetupOverview | null>(null)
  const [action, setAction] = useState<Action | null>(null)
  const [manualBusy, setManualBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [loadError, setLoadError] = useState(false)
  const [revision, setRevision] = useState(0)
  const [lastProfile, setLastProfile] = useState<SetupProfile>('starter')
  const [pausedProfile, setPausedProfile] = useState<SetupProfile | null>(null)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [noticeInAdvanced, setNoticeInAdvanced] = useState(false)
  const [collection, setCollection] = useState('')
  const [showSources, setShowSources] = useState(false)
  const [format, setFormat] = useState<SourceFormat>('zlib3-records')
  const [syncAfterBuild, setSyncAfterBuild] = useState(false)
  const [chosen, setChosen] = useState<Set<string>>(new Set())

  const running = useActivity((state) => !!state?.current)
  const lastJob = useActivity((state) => state?.recent[0]?.id)
  useEffect(() => {
    let live = true
    void window.databaseSetup.overview().then((data) => {
      if (live) { setOverview(data); setLoadError(false) }
    }).catch(() => { if (live) setLoadError(true) })
    return () => { live = false }
  }, [revision, lastJob])

  const setupBusy = action !== null || running
  const blocked = setupBusy || manualBusy
  const starterComplete = !!overview && overview.starter.completed === overview.starter.total
  const expansionComplete = !!overview && overview.zlibrary3.completed === overview.zlibrary3.total
  const sources = overview?.sources ?? []
  const shards = overview?.shards ?? []
  const collections = [...new Set([...sources.map((s) => s.collection), ...shards.map((s) => s.collection)])].sort()
  const visible = shards.filter((shard) => !collection || shard.collection === collection)
  const visibleReleases = new Set(visible.map(({ btih }) => btih))
  const visibleSources = sources.filter((source) => !collection || source.collection === collection || visibleReleases.has(source.btih))
  const selectable = (shard: SetupShard): boolean => !shard.completed && (shard.collection !== 'Z-Library 3 file links' || !!overview?.zlibrary3.mapReady)
  const available = visible.filter(selectable)
  const selected = shards.filter((shard) => selectable(shard) && chosen.has(key(shard)))
  const total = selected.reduce((bytes, shard) => bytes + shard.size, 0)

  function refresh(): void {
    setRevision((value) => value + 1)
    onChanged()
  }

  async function act(kind: Action, btih?: string): Promise<void> {
    setAction(kind)
    setNoticeInAdvanced(kind !== 'starter' && kind !== 'zlibrary3')
    if (kind === 'starter' || kind === 'zlibrary3') setLastProfile(kind)
    setNotice('')
    try {
      if (kind === 'inventory') {
        const result = await window.databaseSetup.fetchInventory()
        if (result) { setChosen(new Set()); setNotice(`Added ${result.count.toLocaleString()} entries to the download list.`) }
      } else if (kind === 'prepare') {
        const result = await window.databaseSetup.prepare()
        if (result) setNotice(`${result.shards.length} metadata files available to select.${result.prepareFailures ? ` Could not check ${result.prepareFailures} torrent files. You can add a local copy below.` : ''}`)
      } else if (kind === 'generate') {
        const result = await window.databaseSetup.generateInventory()
        if (result) setNotice(`${result.paused ? 'Paused. ' : ''}Found ${result.count.toLocaleString()} download ${result.count === 1 ? 'entry' : 'entries'} and added information from ${result.indexed.toLocaleString()} torrent ${result.indexed === 1 ? 'file' : 'files'}. ${result.skipped} skipped, ${result.failed} failed.`)
      } else if (kind === 'starter' || kind === 'zlibrary3') {
        const result = await window.databaseSetup.buildStarter(kind, kind === 'starter' && syncAfterBuild)
        if (result) {
          setPausedProfile(result.paused ? kind : null)
          setNotice(`${importedSummary(result)}${result.manifests ? ` ${manifestSummary(result.manifests)}` : ''}${result.manifestError ? ' The catalog is ready, but Book Haven could not look up torrent files.' : ''}`)
        }
      } else if (kind === 'manifests') {
        const result = await window.databaseSetup.syncBookManifests()
        if (result) setNotice(manifestSummary(result))
      } else if (kind === 'source') {
        const result = await window.databaseSetup.importSource(format)
        if (result) setNotice(`Added ${result.inserted.toLocaleString()} books after reading ${result.records.toLocaleString()} records.`)
      } else if (kind === 'inspect' && btih) {
        const result = await window.databaseSetup.fetchManifest(btih)
        if (result) setNotice(`Checked ${result.count.toLocaleString()} file entries. No books were downloaded.`)
      } else if (kind === 'build') {
        const result = await window.databaseSetup.build(selected.map(({ btih, index }) => ({ btih, index })))
        if (result) setNotice(importedSummary(result))
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : ''
      setNotice(detail || 'Setup did not finish. Book Haven kept the files already imported.')
    } finally { setAction(null); refresh() }
  }

  const fileCount = overview?.[lastProfile]
  const ready = lastProfile === 'starter' ? starterComplete : expansionComplete
  const status = running ? 'Working in background' : action ? 'Preparing…' : ready ? 'Ready' : pausedProfile === lastProfile ? 'Paused' : 'Idle'
  const label = lastProfile === 'starter' ? 'Starter index progress' : 'Expansion progress'
  const barLabel = lastProfile === 'starter' ? 'Starter files imported' : 'Expansion files imported'
  const barText = fileCount ? `${fileCount.completed} / ${fileCount.total} files imported` : 'Checking setup…'

  return (
    <section aria-labelledby="database-title">
      <PageHeading id="database-title" title="Database" subtitle="Set up and manage the book index stored on this device." />
      <div className="space-y-4">
        <section className="panel overflow-hidden" aria-labelledby="guided-setup-title">
          <div className="border-b px-4 py-4 sm:px-6">
            <h3 id="guided-setup-title" className="font-serif text-2xl sm:text-[1.8rem]">Set Up Your Offline Catalog</h3>
            <p className="helper mt-1.5">Download the public book index and build a fast local search database on your drive.</p>
          </div>
          <ol className="divide-y divide-border">
            <li className="flex gap-3 px-4 py-4 sm:gap-4 sm:px-6">
              <span aria-hidden="true" className="grid size-8 shrink-0 place-items-center rounded-full border border-primary/35 bg-gold-wash text-sm font-semibold text-gold-ink">1</span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
                  <div className="min-w-0 flex-[1_1_24rem]">
                    <h4 className="text-base font-semibold">Starter Index</h4>
                    <p className="helper mt-1">Downloads the starter Z-Library and Project Gutenberg metadata index so you can search millions of books offline.</p>
                    <div className="mt-2.5 flex flex-wrap gap-1.5">
                      <span className="badge"><ArrowDownToLine size={13} aria-hidden="true" /> ~4.5 GB download</span>
                      <span className="badge"><HardDrive size={13} aria-hidden="true" /> ~11 GiB temporary space</span>
                    </div>
                  </div>
                  <Button type="button" disabled={blocked || starterComplete} onClick={() => void act('starter')}>{starterComplete ? 'Starter Index Built' : 'Build Starter Index'}</Button>
                </div>
              </div>
            </li>
            <li className="flex gap-3 px-4 py-4 sm:gap-4 sm:px-6">
              <span aria-hidden="true" className="grid size-8 shrink-0 place-items-center rounded-full border border-input bg-muted text-sm font-semibold text-muted-foreground">2</span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
                  <div className="min-w-0 flex-[1_1_24rem]">
                    <div className="flex flex-wrap items-center gap-2"><h4 className="text-base font-semibold">Expand Coverage</h4><span className="badge">Optional</span></div>
                    <p className="helper mt-1">Once the starter index is built, expand it with newer Z-Library 3 shards.</p>
                    {!!overview?.zlibrary3.completed && <p className="mt-2 text-xs text-muted-foreground">{overview.zlibrary3.completed} / {overview.zlibrary3.total} expansion files imported</p>}
                  </div>
                  <Button type="button" variant="outline" disabled={blocked || !starterComplete || expansionComplete} onClick={() => void act('zlibrary3')}>{expansionComplete ? 'Expansion Added' : 'Add Z-Library 3 Shard'}</Button>
                </div>
              </div>
            </li>
          </ol>
          <div className="space-y-2 border-t bg-muted/45 px-4 py-3 sm:px-6">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-semibold">{label}</span>
              <div className="flex items-center gap-2">
                <span role="status" className={`badge ${status === 'Ready' ? 'badge-ready' : running ? 'bg-gold-wash text-gold-ink' : ''}`}>{status}</span>
                {running && <Button type="button" size="sm" variant="outline" onClick={onActivity}>View activity</Button>}
              </div>
            </div>
            <div className="setup-progress">
              <progress aria-label={barLabel} max={fileCount?.total || 1} value={fileCount?.completed} />
              <span className="setup-progress-label">{barText}</span>
            </div>
            {loadError && <div className="flex flex-wrap items-center gap-2"><p className="helper">Could not read setup status.</p><Button type="button" size="sm" variant="outline" onClick={() => setRevision((value) => value + 1)}>Try again</Button></div>}
            <p role="status" className="status-message empty:hidden">{!(noticeInAdvanced && advancedOpen) && notice}</p>
          </div>
        </section>

        <details className="panel" onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}>
          <summary className="accordion-summary px-4 py-4 sm:px-6">
            <SlidersHorizontal size={19} aria-hidden="true" className="shrink-0 text-gold-ink" />
            <span><span className="block">Advanced Setup &amp; Manual Import</span><span className="mt-0.5 block text-xs font-normal text-muted-foreground">Work with individual sources and files.</span></span>
            <ChevronDown size={18} aria-hidden="true" />
          </summary>
          <div className="space-y-3 border-t px-4 py-4 sm:px-6">
            <Tabs.Root defaultValue="pipeline">
              <Tabs.List aria-label="Advanced database tools" className="grid w-full max-w-md grid-cols-2 gap-1 rounded-lg border bg-background p-1">
                <Tabs.Tab value="pipeline" className={tabClass}><ListOrdered size={16} className="hidden shrink-0 sm:block" aria-hidden="true" /> Step-by-Step Pipeline</Tabs.Tab>
                <Tabs.Tab value="local" className={tabClass}><FolderOpen size={16} className="hidden shrink-0 sm:block" aria-hidden="true" /> Local File Imports</Tabs.Tab>
              </Tabs.List>
              <Tabs.Panel value="pipeline" keepMounted className="pt-2">
                <ol className="divide-y divide-border">
                  {pipeline.map(({ action, label, hint }, index) => (
                    <li key={action} className="flex gap-3 py-3">
                      <span aria-hidden="true" className="badge size-7 shrink-0 justify-center p-0">{index + 1}</span>
                      <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-2">
                        <p id={`tool-${action}`} className="helper min-w-0 flex-[1_1_16rem]">{hint}</p>
                        <Button type="button" size="sm" variant="outline" disabled={blocked} title={hint} aria-describedby={`tool-${action}`} onClick={() => void act(action)}>{label}</Button>
                      </div>
                    </li>
                  ))}
                  <li className="flex gap-3 py-3">
                    <span aria-hidden="true" className="badge size-7 shrink-0 justify-center p-0">3</span>
                    <div className="min-w-0 flex-1 space-y-2">
                      <h4 id="metadata-files-title" className="text-sm font-semibold">Choose metadata files</h4>
                      {collections.length === 0 && <p className="helper">Prepare metadata sources first. Files you can import will appear here.</p>}
                      {collections.length > 0 && (
                        <section className="space-y-2" aria-labelledby="metadata-files-title">
                          <div className="flex flex-wrap items-center gap-2">
                            <label className="flex flex-wrap items-center gap-2 text-sm">
                              Metadata collection
                              <select className="field-select" value={collection} onChange={(event) => setCollection(event.target.value)}>
                                <option value="">All collections</option>
                                {collections.map((name) => <option key={name}>{name}</option>)}
                              </select>
                            </label>
                            {visible.length > 0 && visibleSources.length > 0 && <Button type="button" size="sm" variant="ghost" aria-expanded={showSources} aria-controls="available-metadata-sources" onClick={() => setShowSources((value) => !value)}>{showSources ? 'Hide sources' : `View sources (${visibleSources.length})`}</Button>}
                          </div>
                          {!!visible.length && (
                            <>
                              <div className="flex flex-wrap items-center gap-2">
                                <Button type="button" size="sm" variant="outline" disabled={blocked || !available.length} onClick={() => setChosen((current) => new Set([...current, ...available.map(key)]))}>Select visible files</Button>
                                <Button type="button" size="sm" variant="ghost" disabled={blocked || !chosen.size} onClick={() => setChosen(new Set())}>Clear selection</Button>
                                <span className="helper">{selected.length} selected · {gb(total)} compressed</span>
                              </div>
                              <ul className="max-h-72 divide-y overflow-auto">
                                {visible.map((shard) => (
                                  <li key={key(shard)} className="py-2 text-sm">
                                    <label className="flex items-start gap-2">
                                      <input type="checkbox" className="mt-1" checked={shard.completed || chosen.has(key(shard))} disabled={blocked || !selectable(shard)} onChange={(event) => {
                                        const checked = event.target.checked
                                        setChosen((current) => { const next = new Set(current); if (checked) next.add(key(shard)); else next.delete(key(shard)); return next })
                                      }} />
                                      <span className="min-w-0 [overflow-wrap:anywhere]"><strong>{shard.name}</strong><span className="helper block">{shard.collection} · {gb(shard.size)}{shard.completed ? ' · Imported' : !selectable(shard) ? ' · Import Z-Library 3 records first' : ''}</span></span>
                                    </label>
                                  </li>
                                ))}
                              </ul>
                            </>
                          )}
                          <div id="available-metadata-sources" hidden={!(visibleSources.length && (showSources || !visible.length))}>
                            <ul className="max-h-60 divide-y overflow-auto rounded-md border px-3">
                              {visibleSources.map((source) => (
                                <li key={source.btih} className="space-y-1 py-2 text-sm [overflow-wrap:anywhere]">
                                  <strong>{source.collection}</strong><p>{source.name}</p>
                                  {source.size !== undefined && <p className="helper">{gb(source.size)} total across all files in this torrent</p>}
                                  <p className="helper">{source.reason}</p>
                                  {source.inspected && <p className="helper">{source.fileCount?.toLocaleString()} file entries checked{source.exampleFiles?.length ? `, including ${source.exampleFiles.join(', ')}` : ''}.</p>}
                                  <Button type="button" size="sm" variant="outline" disabled={blocked} onClick={() => void act('inspect', source.btih)}>{source.inspected ? 'Recheck torrent file' : 'Inspect torrent file'}</Button>
                                </li>
                              ))}
                            </ul>
                          </div>
                          <Button type="button" size="sm" variant="outline" disabled={blocked || !selected.length || selected.length > 32} onClick={() => void act('build')}>Download and import selected metadata</Button>
                          <p className="helper">Select up to 32 files. This transfers book metadata, not books or covers.</p>
                        </section>
                      )}
                    </div>
                  </li>
                </ol>
                <div className="space-y-2 border-t pt-3">
                  <Button type="button" size="sm" variant="outline" disabled={blocked} title="Look up missing .torrent files without downloading books." onClick={() => void act('manifests')}>Sync catalog torrent manifests</Button>
                  <label className="flex items-start gap-2 text-sm text-muted-foreground">
                    <input type="checkbox" className="mt-1" checked={syncAfterBuild} disabled={blocked || starterComplete} onChange={(event) => setSyncAfterBuild(event.target.checked)} />
                    Look up torrent files after building the starter index (HTTPS only)
                  </label>
                </div>
              </Tabs.Panel>
              <Tabs.Panel value="local" keepMounted className="pt-1">
                <ManualDatabaseTools blocked={setupBusy} onBusy={setManualBusy} onChanged={refresh} onNotice={(message) => { setNoticeInAdvanced(true); setNotice(message) }} onGenerate={() => void act('generate')} sourceImport={(
                  <ToolRow title="Import a source file" description={localImportHint}>
                    <div className="flex flex-wrap items-center gap-2">
                      <select aria-label="File format" className="field-select" value={format} disabled={blocked} onChange={(event) => setFormat(event.target.value as SourceFormat)}>
                        {Object.entries(sourceFormats).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                      </select>
                      <Button type="button" size="sm" variant="outline" disabled={blocked} title={localImportHint} onClick={() => void act('source')}>Import local source file</Button>
                    </div>
                  </ToolRow>
                )} />
              </Tabs.Panel>
            </Tabs.Root>
            <p role="status" className="status-message sticky bottom-2 rounded-md border bg-background p-3 empty:hidden">{noticeInAdvanced && notice}</p>
          </div>
        </details>
      </div>
    </section>
  )
}
