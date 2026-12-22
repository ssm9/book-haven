import { useSyncExternalStore } from 'react'
import type { ActivitySnapshot } from '@shared/activity'

let snapshot: ActivitySnapshot | null = null
let disconnect: (() => void) | undefined
const listeners = new Set<() => void>()

function publish(next: ActivitySnapshot): void {
  snapshot = next
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  if (!disconnect) {
    let live = true
    let received = false
    const unsubscribe = window.activity.onChange((next) => { received = true; publish(next) })
    void window.activity.snapshot().then((next) => {
      if (live && !received) publish(next)
    }).catch(() => {
      if (live && !received) publish({ current: null, recent: [], unavailable: true,
        downloads: { active: 0, queued: 0, revision: 0, transfers: [] } })
    })
    disconnect = () => { live = false; unsubscribe() }
  }
  return () => {
    listeners.delete(listener)
    if (!listeners.size) { disconnect?.(); disconnect = undefined; snapshot = null }
  }
}

/** Select primitives for off-screen consumers so progress doesn't re-render their UI. */
export function useActivity<T>(select: (state: ActivitySnapshot | null) => T): T {
  return useSyncExternalStore(subscribe, () => select(snapshot))
}
