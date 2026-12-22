// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchSetupInventory, fetchSetupManifest, SETUP_INVENTORY_URL } from '../../src/main/services/setupFetch'

const INVENTORY_URL = 'https://web.archive.org/web/20261210013814id_/https://annas-archive.gl/dyn/torrents.json'
const METADATA_HASH = '2eafbb69cd213f597171e73d58fa5b6d162c8248'
const METADATA_URL = 'https://web.archive.org/web/20261210000000id_/https://annas-archive.gl/dyn/small_file/torrents/other_aa/aa_derived_mirror_metadata/aa_derived_mirror_metadata_20260208.torrent'
const SOURCE = 'https://annas-archive.gl/dyn/small_file/torrents/external/libgen_li_fic/test.is,zlib.torrent'
const REPLAY = `https://web.archive.org/web/20261210000000id_/${SOURCE}`
const INFO = `d4:name4:test6:lengthi3e12:piece lengthi16e6:pieces20:${'x'.repeat(20)}e`
const HASH = createHash('sha1').update(INFO).digest('hex')
const MANIFEST = `d4:info${INFO}e`
const SIZE = Buffer.byteLength(MANIFEST)
const inventory = (name: string): string => JSON.stringify([{
  btih: HASH, url: SOURCE, display_name: name, group_name: 'libgen_li_fic', is_metadata: false, data_size: 3
}])
const signal = (): AbortSignal => new AbortController().signal
const fetchMock = vi.fn<typeof fetch>()
let directory: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'book-haven-setup-'))
  fetchMock.mockReset().mockRejectedValue(new Error('Unexpected test request'))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  await rm(directory, { recursive: true, force: true, maxRetries: 2 })
})

function chunks(...pieces: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const piece of pieces) controller.enqueue(new TextEncoder().encode(piece))
      controller.close()
    }
  })
}

function manifest(onProgress?: (received: number, total: number | null) => void): Promise<string> {
  return fetchSetupManifest(HASH, directory, signal(), onProgress, REPLAY)
}

describe('setup inventory and known metadata pins', () => {
  it('validates, caches and refreshes the current inventory', async () => {
    fetchMock.mockResolvedValueOnce(new Response(inventory('first.torrent')))
      .mockResolvedValueOnce(new Response(inventory('latest.torrent')))
    const progress = vi.fn()
    const path = await fetchSetupInventory(directory, signal(), progress)
    expect(path).toBe(join(directory, 'torrents.live.json'))
    expect(await readFile(path, 'utf8')).toBe(inventory('first.torrent'))
    expect(progress).toHaveBeenLastCalledWith(Buffer.byteLength(inventory('first.torrent')), null)
    await expect(fetchSetupInventory(directory, signal())).resolves.toBe(path)
    expect(await readFile(path, 'utf8')).toBe(inventory('latest.torrent'))
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([SETUP_INVENTORY_URL, SETUP_INVENTORY_URL])
    expect(await readdir(directory)).toEqual(['torrents.live.json'])
  })

  it('requests the exact archive pin on live failure and refuses to publish a substituted pin', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://localhost/dyn/torrents.json' } }))
      .mockResolvedValueOnce(new Response(inventory('substituted.torrent')))
    await expect(fetchSetupInventory(directory, signal())).rejects.toThrow(/inventory SHA-256 mismatch/)
    expect(fetchMock.mock.calls.map(([url, options]) => [url, options?.redirect])).toEqual([
      [SETUP_INVENTORY_URL, 'manual'], [INVENTORY_URL, 'manual']
    ])
    expect(await readdir(directory)).toEqual([])
  })

  it('does not replace an existing live cache when both new responses fail validation', async () => {
    const live = join(directory, 'torrents.live.json')
    await writeFile(live, inventory('existing.torrent'))
    fetchMock.mockResolvedValueOnce(new Response('[{}]')).mockResolvedValueOnce(new Response(inventory('bad pin.torrent')))
    await expect(fetchSetupInventory(directory, signal())).rejects.toMatchObject({ cause: expect.objectContaining({
      errors: [expect.objectContaining({ message: 'Inventory contains an invalid release.' }), expect.any(Error)]
    }) })
    expect(await readFile(live, 'utf8')).toBe(inventory('existing.torrent'))
    expect(await readdir(directory)).toEqual(['torrents.live.json'])
  })

  it('does not fall back when live inventory is paused', async () => {
    const caller = new AbortController()
    const reason = new Error('paused')
    const cancel = vi.fn()
    const body = new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('[{}]')) }, cancel
    })
    fetchMock.mockResolvedValueOnce(new Response(body))
    await expect(fetchSetupInventory(directory, caller.signal, () => caller.abort(reason))).rejects.toBe(reason)
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([SETUP_INVENTORY_URL])
    expect(cancel).toHaveBeenCalledOnce()
    expect(await readdir(directory)).toEqual([])
  })

  it('bounds the live attempt separately before switching to the archive', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let started!: () => void
    const requested = new Promise<void>((resolve) => { started = resolve })
    fetchMock.mockImplementationOnce((_url, options) => new Promise((_resolve, reject) => {
      const signal = options!.signal!
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      started()
    })).mockResolvedValueOnce(new Response(inventory('bad pin.torrent')))
    const done = expect(fetchSetupInventory(directory, signal())).rejects.toMatchObject({ cause: expect.objectContaining({
      errors: [expect.objectContaining({ name: 'TimeoutError' }), expect.objectContaining({ message: 'Setup inventory SHA-256 mismatch.' })]
    }) })
    await requested
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([SETUP_INVENTORY_URL])
    await vi.advanceTimersByTimeAsync(30_000)
    await done
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([SETUP_INVENTORY_URL, INVENTORY_URL])
    expect(await readdir(directory)).toEqual([])
  })

  it('uses the exact metadata replay and checks its full-file SHA-256', async () => {
    fetchMock.mockResolvedValueOnce(new Response(MANIFEST))
    await expect(fetchSetupManifest(METADATA_HASH, directory, signal())).rejects.toThrow(/metadata manifest SHA-256 mismatch/)
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(METADATA_URL, expect.objectContaining({ redirect: 'manual' }))
    expect(await readdir(directory)).toEqual([])
  })

  it('uses an approved current inventory link even for the former reference hash', async () => {
    fetchMock.mockResolvedValueOnce(new Response('unrelated bytes')).mockResolvedValueOnce(new Response('unrelated bytes'))
    await expect(fetchSetupManifest(METADATA_HASH, directory, signal(), undefined, SOURCE)).rejects.toThrow('Live and archived setup manifest downloads failed')
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([SOURCE, REPLAY])
    expect(await readdir(directory)).toEqual([])
  })

  it('does not derive endpoints from an unpinned local inventory', async () => {
    await writeFile(join(directory, 'torrents.json'), JSON.stringify([{ btih: HASH, url: SOURCE }]))
    await expect(fetchSetupManifest(HASH, directory, signal())).rejects.toThrow(/inventory SHA-256 mismatch/)
    await expect(fetchSetupInventory(directory, signal())).rejects.toThrow(/inventory SHA-256 mismatch/)
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([SETUP_INVENTORY_URL])
    expect(await readdir(directory)).toEqual(['torrents.json'])
  })
})

describe('setup manifest URL and response validation', () => {
  it('fetches the exact current manifest and caches only its verified infohash', async () => {
    fetchMock.mockResolvedValueOnce(new Response(MANIFEST))
    const path = await fetchSetupManifest(HASH, directory, signal(), undefined, SOURCE)
    expect(await readFile(path, 'utf8')).toBe(MANIFEST)
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(SOURCE, expect.objectContaining({ redirect: 'manual', credentials: 'omit' }))
  })

  it('retries only the same approved archived resource when the live manifest fails verification', async () => {
    fetchMock.mockResolvedValueOnce(new Response(MANIFEST.replace('4:test', '4:fake')))
      .mockResolvedValueOnce(new Response(MANIFEST))
    const progress = vi.fn()
    const path = await fetchSetupManifest(HASH, directory, signal(), progress, SOURCE)
    expect(await readFile(path, 'utf8')).toBe(MANIFEST)
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([SOURCE, REPLAY])
    expect(progress.mock.calls).toEqual([[SIZE, null], [0, null], [SIZE, null]])
  })
  it('rejects malformed live redirects and uses only the preset capture fallback', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://example.com/not-approved.torrent' } }))
      .mockResolvedValueOnce(new Response(MANIFEST))
    await expect(fetchSetupManifest(HASH, directory, signal(), undefined, SOURCE)).resolves.toBe(join(directory, `${HASH}.torrent`))
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([SOURCE, REPLAY])
  })

  it.each([
    'http://annas-archive.gl/dyn/small_file/torrents/external/group/a.torrent',
    'https://localhost/dyn/small_file/torrents/external/group/a.torrent',
    'https://annas-archive.gl.evil.example/dyn/small_file/torrents/external/group/a.torrent',
    SOURCE.replace('.gl/', '.gl:444/'),
    SOURCE.replace('https://', 'https://user@'),
    SOURCE.replace('/external/', '/external/../external/'),
    SOURCE.replace('/external/', '/external/%2f/'),
    `${SOURCE}?file=a`,
    `${SOURCE}#a`,
    `${SOURCE}\n`,
    `${REPLAY}\r`,
    REPLAY.replace('id_', ''),
    REPLAY.replace('annas-archive.gl', '127.0.0.1')
  ])('rejects unapproved source %s before fetching', async (sourceUrl) => {
    await expect(fetchSetupManifest(HASH, directory, signal(), undefined, sourceUrl)).rejects.toThrow(/unapproved/i)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects an invalid infohash before fetching or writing', async () => {
    await expect(fetchSetupManifest('../torrents.json', directory, signal(), undefined, SOURCE)).rejects.toThrow(/invalid setup infohash/i)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await readdir(directory)).toEqual([])
  })

  it('follows raw capture redirects for the same original resource and reports streamed bytes', async () => {
    const capture = `/web/20261210013815id_/${SOURCE}`
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: capture } }))
    fetchMock.mockResolvedValueOnce(new Response(chunks(MANIFEST.slice(0, 8), MANIFEST.slice(8)), {
      headers: { 'content-length': String(SIZE) }
    }))
    const progress = vi.fn()
    const path = await manifest(progress)
    expect(path).toBe(join(directory, `${HASH}.torrent`))
    expect(await readFile(path, 'utf8')).toBe(MANIFEST)
    expect(await readdir(directory)).toEqual([`${HASH}.torrent`])
    expect(progress.mock.calls).toEqual([[8, SIZE], [SIZE, SIZE]])
    expect(fetchMock.mock.calls.map(([url, options]) => [url, options?.redirect])).toEqual([
      [REPLAY, 'manual'], [`https://web.archive.org${capture}`, 'manual']
    ])
  })

  it.each([
    SOURCE,
    REPLAY.replace('https://web.archive.org', 'https://evil.example'),
    REPLAY.replace('https://web.archive.org', 'http://web.archive.org'),
    REPLAY.replace('test.is,zlib.torrent', 'other.torrent'),
    REPLAY.replace('annas-archive.gl', 'localhost'),
    REPLAY.replace('id_', ''),
    `${REPLAY}?x=1`
  ])('never requests unapproved redirect %s', async (location) => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location } }))
    await expect(manifest()).rejects.toThrow(/unapproved.*redirect/i)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await readdir(directory)).toEqual([])
  })

  it('bounds redirects and rejects partial and HTTP error responses', async () => {
    fetchMock.mockImplementation(async () => new Response(null, { status: 302, headers: { location: REPLAY } }))
    await expect(manifest()).rejects.toThrow(/too many.*redirects/i)
    expect(fetchMock).toHaveBeenCalledTimes(6)
    fetchMock.mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
    await expect(manifest()).rejects.toThrow(/HTTP 503/)
    fetchMock.mockResolvedValueOnce(new Response('partial', { status: 206 }))
    await expect(manifest()).rejects.toThrow(/HTTP 206/)
    expect(await readdir(directory)).toEqual([])
  })

  it('reports unknown decoded totals for compressed responses', async () => {
    fetchMock.mockResolvedValueOnce(new Response(MANIFEST, {
      headers: { 'content-length': '42', 'content-encoding': 'gzip' }
    }))
    const progress = vi.fn()
    await manifest(progress)
    expect(progress).toHaveBeenLastCalledWith(SIZE, null)
  })

  it('rejects an oversized advertised body without consuming it', async () => {
    const cancel = vi.fn()
    fetchMock.mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), {
      headers: { 'content-length': String(128 * 1024 * 1024 + 1) }
    }))
    await expect(manifest()).rejects.toThrow(/size limit/)
    expect(cancel).toHaveBeenCalledOnce()
    expect(await readdir(directory)).toEqual([])
  })

  it('enforces a streamed size limit even when the length is unknown', async () => {
    const body = new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(32_000_001)); controller.close() }
    })
    fetchMock.mockRejectedValueOnce(new Error('live unavailable')).mockResolvedValueOnce(new Response(body))
    await expect(fetchSetupInventory(directory, signal())).rejects.toThrow(/size limit/)
    expect(await readdir(directory)).toEqual([])
  })

  it.each([
    [MANIFEST, SIZE + 1, /truncated/],
    [MANIFEST, SIZE - 1, /length mismatch/],
    ['', 0, /empty/i],
    ['not bencoded', Buffer.byteLength('not bencoded'), /invalid torrent manifest/i],
    [MANIFEST.replace('4:test', '4:fake'), SIZE, /infohash mismatch/]
  ] as const)('rejects bad content or mismatched lengths without caching (length %s/%s)', async (body, length, reason) => {
    fetchMock.mockResolvedValueOnce(new Response(body, { headers: { 'content-length': String(length) } }))
    await expect(manifest()).rejects.toThrow(reason)
    expect(await readdir(directory)).toEqual([])
  })
})

describe('setup cache and cancellation', () => {
  it('coalesces concurrent requests and re-verifies the cache on a later offline lookup', async () => {
    fetchMock.mockResolvedValueOnce(new Response(MANIFEST))
    const left = vi.fn(), right = vi.fn()
    const path = join(directory, `${HASH}.torrent`)
    await expect(Promise.all([
      manifest(left), fetchSetupManifest(HASH.toUpperCase(), directory, signal(), right, REPLAY)
    ])).resolves.toEqual([path, path])
    expect(left).toHaveBeenLastCalledWith(SIZE, null)
    expect(right).toHaveBeenLastCalledWith(SIZE, null)
    const cached = vi.fn()
    await expect(fetchSetupManifest(HASH, directory, signal(), cached)).resolves.toBe(path)
    expect(cached).toHaveBeenCalledExactlyOnceWith(SIZE, SIZE)
    expect(fetchMock).toHaveBeenCalledOnce()
    await writeFile(path, MANIFEST.replace('4:test', '4:fake'))
    await expect(manifest()).rejects.toThrow(/infohash mismatch/)
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it.each([true, false])('verifies a racing cache winner without clobbering it (valid: %s)', async (valid) => {
    const path = join(directory, `${HASH}.torrent`)
    const incumbent = valid ? `d7:comment6:winner4:info${INFO}e` : 'invalid cache file'
    fetchMock.mockImplementationOnce(async () => {
      await writeFile(path, incumbent, { flag: 'wx' })
      return new Response(MANIFEST)
    })
    if (valid) await expect(manifest()).resolves.toBe(path)
    else await expect(manifest()).rejects.toThrow(/invalid torrent manifest/i)
    expect(await readFile(path, 'utf8')).toBe(incumbent)
    expect(await readdir(directory)).toEqual([`${HASH}.torrent`])
  })

  it('does nothing for an already-aborted caller', async () => {
    const reason = new Error('cancelled before start')
    await expect(fetchSetupInventory(directory, AbortSignal.abort(reason))).rejects.toBe(reason)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await readdir(directory)).toEqual([])
  })

  it('cancels the active stream and clears staging when its last caller aborts', async () => {
    const caller = new AbortController()
    const cancel = vi.fn()
    const reason = new Error('cancelled mid-body')
    const body = new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('d4:info')) }, cancel
    })
    fetchMock.mockResolvedValueOnce(new Response(body))
    await expect(fetchSetupManifest(HASH, directory, caller.signal, () => caller.abort(reason), SOURCE)).rejects.toBe(reason)
    expect(cancel).toHaveBeenCalledOnce()
    expect(await readdir(directory)).toEqual([])
    fetchMock.mockResolvedValueOnce(new Response(MANIFEST))
    await expect(manifest()).resolves.toBe(join(directory, `${HASH}.torrent`))
  })

  it('lets one subscriber cancel without cancelling another subscriber', async () => {
    fetchMock.mockResolvedValueOnce(new Response(MANIFEST))
    const caller = new AbortController()
    const reason = new Error('cancel one subscriber')
    const cancelled = fetchSetupManifest(HASH, directory, caller.signal, () => caller.abort(reason), SOURCE)
    const remaining = manifest()
    await expect(cancelled).rejects.toBe(reason)
    await expect(remaining).resolves.toBe(join(directory, `${HASH}.torrent`))
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(false)
  })

  it('enforces a deadline while waiting for response headers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let started!: () => void
    const requested = new Promise<void>((resolve) => { started = resolve })
    fetchMock.mockImplementationOnce((_url, options) => new Promise((_resolve, reject) => {
      options!.signal!.addEventListener('abort', () => reject(options!.signal!.reason), { once: true })
      started()
    }))
    const done = expect(manifest()).rejects.toMatchObject({ name: 'TimeoutError' })
    await requested
    await vi.advanceTimersByTimeAsync(90_000)
    await done
    expect(await readdir(directory)).toEqual([])
  })

  it('enforces the same deadline while the body is stalled', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let started!: () => void
    const firstChunk = new Promise<void>((resolve) => { started = resolve })
    const cancel = vi.fn()
    const body = new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('d4:info')) }, cancel
    })
    fetchMock.mockResolvedValueOnce(new Response(body))
    const done = expect(manifest(started)).rejects.toMatchObject({ name: 'TimeoutError' })
    await firstChunk
    await vi.advanceTimersByTimeAsync(90_000)
    await done
    expect(cancel).toHaveBeenCalledOnce()
    expect(await readdir(directory)).toEqual([])
  })
})
