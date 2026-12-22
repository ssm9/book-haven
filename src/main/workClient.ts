import { Worker } from 'node:worker_threads'
import type { ActivitySnapshot } from '../shared/activity'
import type { WorkOptions } from './workService'
import type { WorkArgs, WorkMethod, WorkResponse, WorkResult } from './workProtocol'

const unavailable = 'Background processing stopped. Restart Book Haven to try again.'

export class WorkClient {
  private worker: Worker | undefined
  private nextId = 0
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (reason: Error) => void }>()
  private closing = false
  private shutdownTask: Promise<void> | undefined
  private state: ActivitySnapshot = { current: null, recent: [], downloads: { active: 0, queued: 0, revision: 0, transfers: [] } }

  constructor(options: WorkOptions, private readonly publish: (snapshot: ActivitySnapshot) => void) {
    try {
      this.worker = new Worker(new URL('./work-thread.js', import.meta.url), { workerData: options })
      this.worker.on('message', (message: WorkResponse) => this.receive(message))
      this.worker.on('messageerror', (error) => this.fail(error))
      this.worker.on('error', (error) => this.fail(error))
      this.worker.once('exit', (code) => {
        if (this.worker) this.fail(code === 0 ? undefined : new Error(`Background worker exit code: ${code}`))
      })
    } catch (error) { this.fail(error) }
  }

  snapshot(): ActivitySnapshot { return this.state }

  call<K extends Exclude<WorkMethod, 'shutdown'>>(method: K, ...args: WorkArgs<K>): Promise<WorkResult<K>> {
    if (this.closing) return Promise.reject(new Error('Book Haven is shutting down.'))
    return this.send(method, ...args)
  }

  shutdown(): Promise<void> {
    if (this.shutdownTask) return this.shutdownTask
    this.closing = true
    this.shutdownTask = this.worker ? this.send('shutdown') : Promise.resolve()
    return this.shutdownTask
  }

  private send<K extends WorkMethod>(method: K, ...args: WorkArgs<K>): Promise<WorkResult<K>> {
    const worker = this.worker
    if (!worker) return Promise.reject(new Error(unavailable))
    const id = ++this.nextId
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      try { worker.postMessage({ id, method, args }) }
      catch (error) { this.pending.delete(id); reject(error) }
    }) as Promise<WorkResult<K>>
  }

  private receive(message: WorkResponse): void {
    if (!this.worker) return
    if (message.type === 'activity') {
      this.state = message.snapshot
      this.publish(this.state)
      return
    }
    const request = this.pending.get(message.id)
    if (!request) return
    this.pending.delete(message.id)
    if (message.type === 'success') request.resolve(message.value)
    else request.reject(new Error(message.message))
  }

  private fail(cause?: unknown): void {
    if (cause) console.error('Book Haven background worker:', cause)
    this.worker = undefined
    for (const request of this.pending.values()) request.reject(new Error(unavailable))
    this.pending.clear()
    if (this.closing || this.state.unavailable) return
    this.state = { current: null, recent: this.state.recent, unavailable: true,
      downloads: { active: 0, queued: 0, revision: this.state.downloads.revision + 1, transfers: [] } }
    this.publish(this.state)
  }
}
