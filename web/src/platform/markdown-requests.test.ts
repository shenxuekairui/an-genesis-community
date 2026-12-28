import { createHash, randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import type { MarkdownPreview, MarkdownResult, MarkdownSelection } from '../../../contracts/markdown-export.ts'
import { createSessionClient } from './session-client.ts'

const markdown = '合成记录 🧪'
const selection: MarkdownSelection = {
  kind: 'record', targets: [randomUUID()], versions: [1], formats: ['markdown'],
  includeFileIds: [], excludeRefs: [], redactions: [],
}
const meta = {
  bytes: Buffer.byteLength(markdown), sha256: createHash('sha256').update(markdown).digest('hex'),
  expiresAt: '2026-12-25T00:00:00.000Z',
}
const view: MarkdownPreview = {
  ...meta, markdown, counts: { records: 1, steps: 0, distinctRuns: 0 }, privateWarnings: [],
  previewId: randomUUID(), snapshotId: randomUUID(), missing: 0, external: 0,
}
const job: MarkdownResult = {
  ...meta, jobId: randomUUID(), resultId: randomUUID(), kind: 'markdown', state: 'succeeded', stage: 'ready',
}

async function bind(next: (path: string, init: RequestInit) => Response) {
  const client = createSessionClient(async (url, init) => {
    if (url === '/api/v1/session') return Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'synthetic' } })
    return next(String(url), init!)
  })
  const port = client.bindMarkdown(await client.current())
  return { port, client }
}

test('the bound preview and confirmation use distinct operation keys and verify UTF-8 and expiry', async () => {
  const calls: { path: string, init: RequestInit }[] = []
  const { port } = await bind((path, init) => {
    calls.push({ path, init })
    return Response.json(calls.length === 1 ? view : job, { status: 201 })
  })
  const keys = [randomUUID(), randomUUID()]
  const preview = await port.preview(selection, keys[0]!)
  expect(preview).toEqual(view)
  expect(await port.confirm(preview, false, keys[1]!)).toEqual(job)
  expect(calls.map(c => c.path)).toEqual(['/api/v1/exports/preview', '/api/v1/exports'])
  for (const [i, { init }] of calls.entries()) {
    const headers = new Headers(init.headers)
    expect(headers.get('X-CSRF-Token')).toBe('synthetic')
    expect(headers.get('Idempotency-Key')).toBe(keys[i])
    expect(init).toMatchObject({ method: 'POST', cache: 'no-store', mode: 'same-origin', redirect: 'error' })
  }
  expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ previewId: view.previewId, allowMissing: false })
  await expect(port.confirm({ ...preview, markdown: '不同记录 🧪' }, true, randomUUID())).rejects.toThrow('INVALID_RESPONSE')
  expect(calls).toHaveLength(2)
})

test('never accept a mismatched preview, receipt, content type, length or download digest', async () => {
  for (const payload of [{ ...view, sha256: 'f'.repeat(64) }, { ...view, bytes: markdown.length }]) {
    const { port } = await bind(() => Response.json(payload, { status: 201 }))
    await expect(port.preview(selection, randomUUID())).rejects.toThrow('INVALID_RESPONSE')
  }
  for (const change of [{ expiresAt: '2026-12-31T00:00:00.000Z' }, { sha256: '0'.repeat(64) }]) {
    const { port } = await bind(() => Response.json({ ...job, ...change }, { status: 201 }))
    await expect(port.confirm(view, false, randomUUID())).rejects.toThrow('INVALID_RESPONSE')
  }
  const headers = { 'Content-Type': 'text/markdown', 'Content-Disposition': 'attachment' }
  for (const reply of [
    new Response(markdown, { headers: { ...headers, 'Content-Type': 'text/html' } }),
    new Response(markdown, { headers: { ...headers, 'Content-Disposition': 'inline' } }),
    new Response(markdown, { headers: { ...headers, 'Content-Length': '1' } }),
    new Response('不同记录 🧪', { headers }), new Response('截断', { headers }),
  ]) {
    const { port } = await bind(() => reply)
    await expect(port.save(job)).rejects.toThrow('INVALID_RESPONSE')
  }
})

test('lock or cancellation during confirmation invalidates the work before any POST', async () => {
  let calls = 0
  const { port, client } = await bind(() => {
    calls++
    return Response.json(job, { status: 201 })
  })
  const controller = new AbortController()
  const cancelled = port.confirm(view, false, randomUUID(), controller.signal)
  controller.abort()
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
  const late = port.confirm(view, false, randomUUID())
  client.lock()
  await expect(late).rejects.toThrow('STALE_SESSION')
  await expect(port.save(job)).rejects.toThrow('STALE_SESSION')
  expect(calls).toBe(0)
})
