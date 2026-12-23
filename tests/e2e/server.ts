import { type ChildProcess, spawn } from 'node:child_process'
import { resolve, join } from 'node:path'

export interface TestServer {
  url: string
  port: number
  close: () => Promise<void>
}

// Workers may run spec files concurrently, so ports are picked off a shared
// counter per worker process and retried on collision rather than reserved.
let nextPort = 9100 + (Number(process.env['TEST_PARALLEL_INDEX'] ?? 0) * 200)

async function waitForReady(child: ChildProcess, url: string): Promise<void> {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Server process exited early (code ${child.exitCode}, signal ${child.signalCode})`)
    }
    try {
      const response = await fetch(`${url}/api/settings`)
      if (response.ok) return
    } catch { /* not listening yet */ }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('Server did not become ready in time')
}

async function stopServer(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise<void>((resolveStop) => {
    child.once('exit', () => resolveStop())
    child.kill()
  })
}

// `reusePort` restarts a server on the exact same port as a previous one (the
// caller must have awaited that previous server's `close()` first) so the
// browser keeps hitting the same origin — e.g. to exercise localStorage-based
// state (like the theme toggle) surviving a server restart.
export async function startServer(dir: string, extraEnv: Record<string, string> = {}, reusePort?: number): Promise<TestServer> {
  let lastError: unknown
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = reusePort ?? nextPort++
    const child = spawn('node', [resolve('dist/server/index.js')], {
      env: {
        ...process.env,
        PORT: String(port),
        CONFIG_DIR: dir,
        // Tests seed sqlite fixtures directly under `dir` before the server
        // starts, so point the database/download defaults back at `dir`
        // (matching the pre-fix behavior) rather than real deployment's
        // dedicated /data/db and /data/downloads volumes.
        DB_DIR: dir,
        DOWNLOAD_DIR: join(dir, 'books'),
        BROWSE_ROOTS: dir,
        ...extraEnv
      },
      stdio: 'ignore'
    })
    const url = `http://localhost:${port}`
    try {
      await waitForReady(child, url)
      return { url, port, close: () => stopServer(child) }
    } catch (error) {
      lastError = error
      await stopServer(child)
      if (reusePort !== undefined) throw lastError instanceof Error ? lastError : new Error('Could not restart test server on the same port.')
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Could not start a test server.')
}
