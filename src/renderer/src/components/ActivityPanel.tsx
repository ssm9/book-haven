import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { PageHeading } from '@/components/PageElements'
import { useActivity } from '@/lib/activity'
import type { ActivityJob, JobProgress, JobState } from '@shared/activity'
import type { SetupProgress } from '@shared/databaseSetup'

const labels: Record<JobState, string> = {
  running: 'Running', pausing: 'Pausing…', complete: 'Finished', paused: 'Paused', failed: 'Failed'
}
const phases: Record<SetupProgress['phase'], string> = {
  inventory: 'Downloading the torrent list', manifest: 'Checking torrent files', download: 'Downloading', import: 'Indexing', scan: 'Reading torrent files'
}
const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
const number = (value: number): string => value.toLocaleString()
const percent = (value: number): number => Math.max(0, Math.min(100, Math.floor(value)))

function describe(progress?: JobProgress): { text: string; detail?: string; amount?: number } {
  if (!progress) return { text: 'Preparing…' }
  switch (progress.kind) {
    case 'inventory': {
      const { phase, completed, total } = progress
      return { text: phase, detail: completed !== undefined && total !== undefined ? `${number(completed)} / ${number(total)} releases processed` : undefined,
        amount: total && completed !== undefined ? percent(100 * completed / total) : undefined }
    }
    case 'folder': {
      const { indexed, files, failed, skipped } = progress.value
      return { text: `${number(indexed)} torrents indexed`, detail: `${number(files)} file entries · ${number(skipped)} skipped · ${number(failed)} failed` }
    }
    case 'import': {
      const { phase, fileName, inserted, updated, unchanged, committedBytes, totalBytes } = progress.value
      return { text: `${phase === 'replaying' ? 'Checking saved progress' : 'Importing'}: ${fileName}`,
        detail: `${number(inserted)} added · ${number(updated)} updated · ${number(unchanged)} unchanged`,
        amount: totalBytes ? percent(100 * committedBytes / totalBytes) : undefined }
    }
    case 'transfer': return { text: 'Downloading metadata', amount: percent(progress.percent) }
    case 'setup': {
      const { phase, name, transfer, bytes, totalBytes, records, completed, total, inventoryRecords } = progress.value
      const details = [total > 1 ? `${number(completed)} / ${number(total)} files processed` : '',
        inventoryRecords?.total === undefined ? '' : `${number(inventoryRecords.completed)} / ${number(inventoryRecords.total)} releases processed`,
        records === undefined ? '' : `${number(records)} records read`].filter(Boolean)
      return { text: `${inventoryRecords ? 'Saving the torrent list' : phases[phase]}: ${name}`, detail: details.join(' · '),
        amount: inventoryRecords?.total ? percent(100 * inventoryRecords.completed / inventoryRecords.total)
          : transfer ? percent(transfer.percent) : bytes !== undefined && totalBytes ? percent(100 * bytes / totalBytes) : undefined }
    }
  }
}

function JobBadge({ state }: { state: JobState }): React.JSX.Element {
  return <span className={`badge ${state === 'complete' ? 'badge-ready' : state === 'failed' ? 'text-destructive' : state === 'running' ? 'bg-gold-wash text-gold-ink' : ''}`}>{labels[state]}</span>
}

function Meter({ value, label }: { value: number; label: string }): React.JSX.Element {
  return <div className="setup-progress"><progress aria-label={label} max={100} value={value} /><span className="setup-progress-label">{value}%</span></div>
}

export function ActivityPanel({ onDownloads }: { onDownloads: () => void }): React.JSX.Element {
  const snapshot = useActivity((state) => state)
  const [pauseError, setPauseError] = useState<number | null>(null)
  const [pausePending, setPausePending] = useState<number | null>(null)
  const job = snapshot?.current
  const downloads = snapshot?.downloads
  const progress = describe(job?.progress)

  async function pause(current: ActivityJob): Promise<void> {
    setPausePending(current.id)
    setPauseError(null)
    try { await window.activity.pause(current.id) }
    catch { setPauseError(current.id) }
    finally { setPausePending(null) }
  }

  return (
    <section aria-labelledby="activity-title">
      <PageHeading id="activity-title" title="Activity" subtitle="Monitor imports, indexing, and downloads while you use Book Haven." />
      <div className="max-w-3xl space-y-4">
        <section className="panel overflow-hidden" aria-labelledby="database-work-title">
          <h3 id="database-work-title" className="border-b px-4 py-3 text-sm font-semibold sm:px-5">Database work</h3>
          <div className="space-y-2 px-4 py-4 sm:px-5">
            {snapshot?.unavailable ? <p role="status" className="helper">Background processing stopped. Restart Book Haven to try again.</p>
              : job ? <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2" role="status"><strong>{job.title}</strong><JobBadge state={job.state} /></div>
                  {job.canPause && <Button variant="outline" size="sm" disabled={job.state === 'pausing' || pausePending === job.id} onClick={() => void pause(job)}>Pause job</Button>}
                </div>
                <p className="helper [overflow-wrap:anywhere]">{progress.text}</p>
                {progress.detail && <p className="helper tabular-nums">{progress.detail}</p>}
                {progress.amount !== undefined && <Meter value={progress.amount} label="Database job progress" />}
                {pauseError === job.id && <p role="status" className="helper">Could not pause this job. Try again.</p>}
              </> : <p role="status" className="helper">{snapshot ? 'No database job running.' : 'Checking background jobs…'}</p>}
          </div>
        </section>
        <section className="panel overflow-hidden" aria-labelledby="book-transfers-title">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3 sm:px-5">
            <h3 id="book-transfers-title" className="text-sm font-semibold">Book transfers</h3>
            <Button variant="outline" size="sm" onClick={onDownloads}>Manage downloads</Button>
          </div>
          <div className="px-4 py-3 sm:px-5">
            <p className="helper tabular-nums">{snapshot?.unavailable ? 'Transfer status unavailable.' : downloads ? `${number(downloads.active)} active · ${number(downloads.queued)} queued` : 'Checking transfers…'}</p>
            {!!downloads?.transfers.length && <ul className="mt-2 divide-y">
              {downloads.transfers.map(({ id, title, percent: transferred }) => <li key={id} className="space-y-2 py-2">
                <p className="text-sm font-medium [overflow-wrap:anywhere]">{title || 'Untitled'}</p>
                {transferred !== undefined ? <Meter value={percent(transferred)} label={`Transfer progress: ${title || 'Untitled'}`} /> : <p className="helper">Preparing or checking files…</p>}
              </li>)}
            </ul>}
          </div>
        </section>
        <section className="panel overflow-hidden" aria-labelledby="recent-work-title">
          <h3 id="recent-work-title" className="border-b px-4 py-3 text-sm font-semibold sm:px-5">Recent database jobs</h3>
          {snapshot?.recent.length ? <ol className="divide-y">
            {snapshot.recent.map((item) => {
              const result = item.progress && describe(item.progress)
              return <li key={item.id} className="px-4 py-3 sm:px-5">
                <div className="flex flex-wrap items-baseline gap-2"><strong className="text-sm">{item.title}</strong><JobBadge state={item.state} /><span className="helper sm:ml-auto">{time.format(item.finishedAt ?? item.startedAt)}</span></div>
                {(item.message || result?.detail) && <p className="helper mt-1 [overflow-wrap:anywhere]">{item.message || result?.detail}</p>}
              </li>
            })}
          </ol> : <p className="helper px-4 py-4 sm:px-5">No jobs finished in this session.</p>}
        </section>
      </div>
    </section>
  )
}
