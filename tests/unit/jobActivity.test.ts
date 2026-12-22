import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ACTIVITY_INTERVAL_MS, JobActivity } from '../../src/main/jobActivity'
import type { ActivitySnapshot, JobProgress } from '../../src/shared/activity'

const progress = (indexed: number): JobProgress => ({ kind: 'folder', value: { indexed, files: indexed * 2, skipped: 0, failed: 0, paused: false } })

describe('job activity', () => {
  const snapshots: ActivitySnapshot[] = []
  let activity: JobActivity

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] })
    snapshots.length = 0
    activity = new JobActivity((value) => snapshots.push(value))
  })
  afterEach(() => { activity.close(); vi.useRealTimers() })

  it('coalesces 15,000 updates into the latest snapshot and flushes completion', () => {
    const id = activity.start('Index files')
    for (let i = 1; i <= 15_000; i++) activity.progress(id, progress(i))
    vi.advanceTimersByTime(ACTIVITY_INTERVAL_MS - 1)
    expect(snapshots).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(snapshots).toHaveLength(2)
    expect(snapshots[1].current?.progress).toEqual(progress(15_000))
    activity.progress(id, progress(15_001))
    activity.finish(id, 'complete')
    expect(snapshots).toHaveLength(3)
    expect(snapshots[2]).toMatchObject({ current: null, recent: [{ id, state: 'complete', progress: progress(15_001) }] })
    vi.runAllTimers()
    expect(snapshots).toHaveLength(3)
  })

  it('uses the same budget for download progress while keeping queue revisions', () => {
    activity.setDownloads({ active: 1, queued: 2, revision: 1, transfers: [{ id: 'book', title: 'Book' }] })
    for (let percent = 0; percent <= 100; percent++) activity.setDownloads({ active: 1, queued: 1, revision: 2, transfers: [{ id: 'book', title: 'Book', percent }] })
    expect(snapshots).toHaveLength(1)
    vi.advanceTimersByTime(ACTIVITY_INTERVAL_MS)
    expect(snapshots).toHaveLength(2)
    expect(snapshots[1].downloads).toEqual({ active: 1, queued: 1, revision: 2, transfers: [{ id: 'book', title: 'Book', percent: 100 }] })
  })

  it('keeps one database job active and ignores stale or duplicate pauses', async () => {
    const first = activity.start('Atomic import')
    await activity.pause(first)
    expect(snapshots[0].current).toMatchObject({ id: first, canPause: false, state: 'running' })
    expect(() => activity.start('Another job')).toThrow('Wait for the current database operation')
    activity.finish(first, 'complete')
    const stop = vi.fn()
    const second = activity.start('Folder scan', stop)
    await activity.pause(first)
    expect(stop).not.toHaveBeenCalled()
    await activity.pause(second)
    await activity.pause(second)
    expect(stop).toHaveBeenCalledTimes(1)
    expect(snapshots.at(-1)?.current).toMatchObject({ id: second, state: 'pausing' })
    activity.finish(second, 'paused')
    expect(snapshots.at(-1)?.recent[0]).toMatchObject({ id: second, state: 'paused', canPause: false })
  })

  it('bounds history and preserves the paused action after a pause failure', async () => {
    const id = activity.start('Import', () => { throw new Error('Try again') })
    await expect(activity.pause(id)).rejects.toThrow('Try again')
    expect(activity.snapshot().current?.state).toBe('running')
    activity.finish(id, 'failed', 'Could not import')
    for (let i = 0; i < 13; i++) activity.finish(activity.start(`Job ${i}`), 'complete')
    expect(activity.snapshot().recent).toHaveLength(12)
    expect(activity.snapshot().recent[0].title).toBe('Job 12')
    expect(activity.snapshot().recent.at(-1)?.title).toBe('Job 1')
  })
})
