import { parentPort, workerData } from 'node:worker_threads'
import { createWorkService, type WorkOptions } from './workService'
import { workMethods, type WorkRequest, type WorkResponse, type WorkResult, type WorkMethod } from './workProtocol'

const port = parentPort
if (!port) throw new Error('The work service must run in a worker thread.')
const post = (message: WorkResponse): void => port.postMessage(message)
const service = createWorkService(workerData as WorkOptions, (snapshot) => post({ type: 'activity', snapshot }))
const allowed = new Set<string>(workMethods)
let closing = false

// Start async operations without holding the message loop; pause and reads can
// run between batches. The service owns the exclusive database job slot.
port.on('message', async (request: WorkRequest) => {
  const { id, method, args } = request
  if (!allowed.has(method) || closing) {
    post({ type: 'failure', id, message: 'The background worker cannot accept this request.' })
    return
  }
  if (method === 'shutdown') closing = true
  try {
    // WorkRequest and WorkService tie each allowed method to its argument tuple.
    const run = service[method] as (...args: WorkRequest['args']) => WorkResult<WorkMethod> | Promise<WorkResult<WorkMethod>>
    post({ type: 'success', id, value: await run(...args) })
  } catch (error) {
    post({ type: 'failure', id, message: error instanceof Error ? error.message : 'The background operation failed.' })
  } finally {
    if (method === 'shutdown') port.close()
  }
})
