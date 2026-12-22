import type { ActivityJob, ActivitySnapshot, JobProgress, JobState } from '../shared/activity'

export const ACTIVITY_INTERVAL_MS = 400

/** One database job at a time. Only the latest progress is sent, never a per-file backlog. */
export class JobActivity {
  private nextId = 0
  private running: { job: ActivityJob; pause?: () => void | Promise<void> } | null = null
  private recent: ActivityJob[] = []
  private downloads: ActivitySnapshot['downloads'] = { active: 0, queued: 0, revision: 0, transfers: [] }
  private timer: ReturnType<typeof setTimeout> | undefined
  private lastPublished = -Infinity

  constructor(private readonly publish: (snapshot: ActivitySnapshot) => void) {}

  snapshot(): ActivitySnapshot {
    return { current: this.running ? { ...this.running.job } : null, recent: this.recent, downloads: this.downloads }
  }

  start(title: string, pause?: () => void | Promise<void>): number {
    if (this.running) throw new Error('Wait for the current database operation to finish.')
    const id = ++this.nextId
    this.running = { job: { id, title, startedAt: Date.now(), state: 'running', canPause: !!pause }, pause }
    this.flush()
    return id
  }

  progress(id: number, progress: JobProgress): void {
    if (this.running?.job.id !== id) return
    this.running.job.progress = progress
    this.schedule()
  }

  finish(id: number, state: Exclude<JobState, 'running' | 'pausing'>, message?: string): void {
    if (this.running?.job.id !== id) return
    this.recent = [{ ...this.running.job, state, canPause: false, message, finishedAt: Date.now() }, ...this.recent].slice(0, 12)
    this.running = null
    this.flush()
  }

  async pause(id: number): Promise<void> {
    const running = this.running
    if (!running || running.job.id !== id || !running.pause || running.job.state === 'pausing') return
    running.job.state = 'pausing'
    this.flush()
    try { await running.pause() }
    catch (error) {
      if (this.running === running) { running.job.state = 'running'; this.flush() }
      throw error
    }
  }

  setDownloads(downloads: ActivitySnapshot['downloads']): void {
    this.downloads = downloads
    this.schedule()
  }

  close(): void { clearTimeout(this.timer) }

  private schedule(): void {
    const wait = ACTIVITY_INTERVAL_MS - (performance.now() - this.lastPublished)
    // Synchronous work may still be running when the trailing timer is due.
    if (wait <= 0) this.flush()
    else if (!this.timer) this.timer = setTimeout(() => this.flush(), Math.ceil(wait))
  }

  private flush(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    this.lastPublished = performance.now()
    this.publish(this.snapshot())
  }
}
