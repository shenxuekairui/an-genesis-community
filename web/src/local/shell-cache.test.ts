import { createHash } from 'node:crypto'
import { expect, test, vi } from 'vitest'
import { readShell, stageShell } from './shell-cache.ts'
import { shellPolicy } from './shell-policy.ts'

const origin = 'https://shell.example.invalid'
const files = [
  { path: '/index.html', type: 'text/html', text: '<main>合成壳</main>' },
  { path: '/assets/main.js', type: 'text/javascript', text: 'export default 1' },
]
const pins = files.map(({ path, text }) => ({
  path, bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex'),
}))
const policy = shellPolicy('web', origin, pins)

function fixture(fault: 'ok' | 'quota' | 'eviction' | 'collision') {
  const fetcher = vi.fn(async ({ url }: Request) => {
    const { text, type } = files.find(file => origin + file.path === url)!
    return Object.defineProperty(new Response(text, { headers: { 'Content-Type': type } }), 'url', { value: url })
  })
  const index = origin + '/index.html'
  const caches = new Map([['active', new Map([[index, new Response('旧壳')]])]])
  let candidate: string
  const put = vi.fn(async (url: string, response: Response) => {
    const rows = caches.get(candidate)!
    if (rows.size && fault === 'quota') throw new DOMException('full', 'QuotaExceededError')
    rows.set(url, response.clone())
    if (rows.size === files.length && fault === 'eviction') rows.delete(index)
  })
  const storage = {
    has: vi.fn(async (name: string) => fault === 'collision' || caches.has(name)),
    open: vi.fn(async (name: string) => {
      candidate = name
      caches.set(name, new Map())
      return { put }
    }),
    match: vi.fn(async (url: string, { cacheName }: { cacheName: string }) => caches.get(cacheName)?.get(url)?.clone()),
    delete: vi.fn(async (name: string) => caches.delete(name)),
  }
  return { fetcher, storage, put, caches, index }
}

test('a candidate belongs to a whole build even when the entry page did not change', async () => {
  const { fetcher, storage } = fixture('ok')
  const current = structuredClone(await stageShell(policy, storage, fetcher))
  const request = new Request(origin)
  const same = shellPolicy('web', origin, [...pins].reverse())
  expect(await (await readShell(same, storage, current, request))?.text()).toBe(files[0]!.text)
  storage.match.mockClear()
  const changed = shellPolicy('web', origin, [pins[0]!, { ...pins[1]!, sha256: 'a'.repeat(64) }])
  expect(await readShell(changed, storage, current, request)).toBeNull()
  expect(storage.match).not.toHaveBeenCalled()
})

for (const fault of ['quota', 'eviction'] as const) {
  test('discards only the unfinished candidate after ' + fault, async () => {
    const { fetcher, storage, put, caches, index } = fixture(fault)
    const staged = stageShell(policy, storage, fetcher)
    if (fault === 'quota') await expect(staged).rejects.toMatchObject({ name: 'QuotaExceededError' })
    else await expect(staged).rejects.toThrow('INCOMPLETE_SHELL')
    expect(put).toHaveBeenCalledTimes(files.length)
    expect(storage.open).toHaveBeenCalledTimes(1)
    const name = storage.open.mock.calls[0]![0]
    if (fault === 'eviction') {
      expect(storage.match).toHaveBeenCalledWith(index, expect.objectContaining({ cacheName: name }))
    }
    expect(storage.delete.mock.calls).toEqual([[name]])
    expect([...caches.keys()]).toEqual(['active'])
    expect(await caches.get('active')!.get(index)!.text()).toBe('旧壳')
  })
}

test('a name collision cannot open, overwrite or remove an existing cache', async () => {
  const { fetcher, storage } = fixture('collision')
  await expect(stageShell(policy, storage, fetcher)).rejects.toThrow('SHELL_EXISTS')
  expect(storage.has).toHaveBeenCalled()
  expect(storage.open).not.toHaveBeenCalled()
  expect(fetcher).not.toHaveBeenCalled()
  expect(storage.delete).not.toHaveBeenCalled()
})

test('a cleanup failure preserves both the write error and the deletion error', async () => {
  const { fetcher, storage } = fixture('quota')
  const cleanup = new Error('cannot delete')
  storage.delete.mockRejectedValueOnce(cleanup)
  await expect(stageShell(policy, storage, fetcher)).rejects.toMatchObject({
    message: 'SHELL_CLEANUP_FAILED', errors: [{ name: 'QuotaExceededError' }, cleanup],
  })
  expect(storage.delete.mock.calls).toEqual(storage.open.mock.calls)
})
