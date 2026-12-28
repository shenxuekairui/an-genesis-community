import { expect, test, vi } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import type { PreviewRequest, ModelPreview } from '../../../contracts/model-preview.ts'
import { createSessionClient } from './session-client.ts'

const uuid = () => crypto.randomUUID()
const signal = new AbortController().signal
const modelId = 'synthetic.test'
const request: PreviewRequest = { modelId, context: '已选', targetVersions: [],
  sourceRefs: [{ sourceId: uuid(), version: 1, locator: { kind: 'text', start: 0, end: 1 } }] }
const preview: ModelPreview = { modelId, previewId: uuid(), scopeDigest: 'a'.repeat(64),
  expiresAt: new Date(Date.now() + 290000).toISOString(), renderedInputs: { context: '已选', items: [{ kind: 'text', text: '甲' }] } }
const running = { modelId, jobId: uuid(), status: 'running' as const, failure: null, elapsedMs: 0 }
const authenticated = (session = exampleSession) => Response.json(session, { headers: { 'X-CSRF-Token': 'synthetic' } })

async function setup(...replies: (Promise<Response> | Response)[]) {
  const queue = [authenticated(), ...replies]
  const send = vi.fn<typeof fetch>(async () => queue.shift()!)
  const host = createSessionClient(send)
  const user = await host.current()
  return { host, user, client: host.bindModels(user), send }
}

test('draft excerpts stay separate from canonical review and never create another model job', async () => {
  const whole: PreviewRequest = { modelId, context: '', targetVersions: [],
    sourceRefs: [{ sourceId: uuid(), version: 2, locator: { kind: 'page', page: 1 } }] }
  const done = { ...running, status: 'succeeded' as const }
  const cell = { id: uuid(), role: 'observation', reason: '图中可见', sourceRefs: whole.sourceRefs }
  const raw = { transcript: '干燥', suggestions: [{ ...cell, uncertain: false, value: '干燥' }] }
  const checked = { transcript: '干燥', suggestions: [{ ...cell, uncertain: true }] }
  const other = { ...raw, suggestions: [{ ...raw.suggestions[0], sourceRefs: request.sourceRefs }] }
  const { client, send } = await setup(Response.json(checked), Response.json(raw), Response.json(other))
  await expect(client.photoDraft(running, whole, signal)).rejects.toThrow()
  await expect(client.photoDraft(done, request, signal)).rejects.toThrow()
  await expect(client.photoDraft(done, { ...whole, context: '附加' }, signal)).rejects.toThrow()
  await expect(client.photoDraft(done, { ...whole, targetVersions: [{ recordId: uuid(), version: 1 }] }, signal))
    .rejects.toThrow()
  expect(await client.suggestions(done, whole, signal)).toEqual(checked)
  expect(await client.photoDraft(done, whole, signal)).toEqual(raw)
  await expect(client.photoDraft(done, whole, signal)).rejects.toThrow()
  const path = '/api/v1/ai/jobs/' + done.jobId
  expect(send.mock.calls.map(([url]) => String(url))).toEqual(['/api/v1/session',
    path + '/review', path + '/suggestions', path + '/suggestions'])
})

test('confirmed submission sends just the proof once, tracks the same job and cancels without a new prompt', async () => {
  const { client, send } = await setup(Response.json(preview), Response.json(running, { status: 202 }),
    Response.json(running), Response.json({ ...running, status: 'cancelled' }))
  const ready = await client.preview(request, signal)
  const key = uuid()
  const submit = ready.confirm(key, signal)
  await expect(ready.confirm(uuid(), signal)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  const receipt = await submit
  await expect(ready.confirm(key, signal)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  expect(receipt).toEqual(running)
  expect(await client.read(receipt, signal)).toEqual(running)
  expect((await client.cancel(receipt, uuid(), signal)).status).toBe('cancelled')
  const calls = send.mock.calls
  expect(calls.map(([p]) => String(p))).toEqual(['/api/v1/session', '/api/v1/ai/previews', '/api/v1/ai/jobs',
    '/api/v1/jobs/' + running.jobId, '/api/v1/jobs/' + running.jobId + '/cancel'])
  expect(JSON.parse(String(calls[2]![1]?.body))).toEqual({ previewId: preview.previewId, scopeDigest: preview.scopeDigest })
  expect(new Headers(calls[2]![1]?.headers).get('idempotency-key')).toBe(key)
  expect(calls[4]![1]?.body).toBeUndefined()
})

test('a revised scope or an account transition makes the old proof unusable, even for late replies', async () => {
  let accept!: (r: Response) => void
  const wait = new Promise<Response>(resolve => { accept = resolve })
  const { client, host, send } = await setup(wait, Response.json(preview), Response.json(preview),
    authenticated({ ...exampleSession, userId: uuid(), spaceId: uuid() }))
  const late = client.preview(request, signal)
  const old = await client.preview(request, signal)
  accept(Response.json(preview))
  await expect(late).rejects.toMatchObject({ code: 'STALE_RESPONSE' })
  client.discard()
  await expect(old.confirm(uuid(), signal)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  const current = await client.preview(request, signal)
  await host.current()
  await expect(current.confirm(uuid(), signal)).rejects.toMatchObject({ code: 'STALE_SESSION' })
  expect(send).toHaveBeenCalledTimes(5)
})

test('unconfirmed outcomes keep the original operation key and do not repeat the submission automatically', async () => {
  const { client, send } = await setup(Response.json(preview), new Response(null, { status: 503 }),
    Response.json(running, { status: 202 }), Response.json({ ...running, jobId: uuid() }))
  const ready = await client.preview(request, signal)
  const key = uuid()
  await expect(ready.confirm(key, signal)).rejects.toMatchObject({ status: 503 })
  await expect(ready.confirm(uuid(), signal)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  expect(send).toHaveBeenCalledTimes(3)
  const job = await ready.confirm(key, signal)
  expect(new Headers(send.mock.calls[3]![1]?.headers).get('idempotency-key')).toBe(key)
  await expect(client.read(job, signal)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
})

test('a preview for different content and a suggestion for a different source are rejected', async () => {
  const { client } = await setup(Response.json({ ...preview, renderedInputs: { ...preview.renderedInputs, context: '未选' } }),
    Response.json({ transcript: '甲', suggestions: [{ id: uuid(), role: 'result', reason: '原文', value: '甲',
      uncertain: false, sourceRefs: [{ ...request.sourceRefs[0], sourceId: uuid() }] }] }))
  await expect(client.preview(request, signal)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
  await expect(client.suggestions({ ...running, status: 'succeeded' }, request, signal)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
})
