import { randomUUID } from 'node:crypto'
import sharp from 'sharp'
import { expect, test, vi } from 'vitest'
import type { PreviewRequest } from '../../../contracts/model-preview.ts'
import { attemptModel } from './attempt.ts'
import { trialDeployments } from './trial-deployments.ts'
import { previewStore } from './previews.ts'

const modelId = 'deepseek-flash'
const env = { ELN_DEEPSEEK_MODEL: modelId, DEEPSEEK_API_KEY: 'synthetic-test-value' }
const current = async () => true
const signal = new AbortController().signal
const choice = { finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({
  transcript: '所选', suggestions: [{ inputIndices: [0, 1], value: '所选', role: 'observation', reason: '原文', uncertain: false }],
}) } }
function textFixture() {
  const request: PreviewRequest = { modelId, targetVersions: [], context: '',
    sourceRefs: [{ sourceId: randomUUID(), version: 1, locator: { kind: 'text', start: 0, end: 2 } }] }
  return { request, renderedInputs: { context: '', items: [{ kind: 'text' as const, text: '所选' }] } }
}

test('the host must opt in explicitly and the catalog contains only public labels', () => {
  const send = vi.fn<typeof fetch>()
  const disabled = Object.defineProperty({}, 'DEEPSEEK_API_KEY', { get() { throw new Error('unexpected access') } })
  expect(trialDeployments(disabled, send).list()).toEqual({ items: [] })
  expect(trialDeployments({ DEEPSEEK_API_KEY: env.DEEPSEEK_API_KEY }, send).list().items).toHaveLength(0)
  expect(() => trialDeployments({ ...env, ELN_DEEPSEEK_MODEL: 'other' }, send)).toThrow(/^INVALID_DEEPSEEK_MODEL$/)
  for (const key of [undefined, '', 'bad\nkey']) {
    expect(() => trialDeployments({ ...env, DEEPSEEK_API_KEY: key }, send)).toThrow(/^MISSING_DEEPSEEK_CONFIGURATION$/)
  }
  const deployments = trialDeployments(env, send)
  const model = { modelId, service: 'DeepSeek', name: modelId, text: true, vision: true }
  expect(deployments.list()).toStrictEqual({ items: [model] })
  expect(JSON.parse(JSON.stringify(deployments.resolve(modelId)))).toEqual({ model })
  expect(send).not.toHaveBeenCalled()
})

test('confirmed request contains exactly the selected text and rendered crop, and maps indices back locally', async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ choices: [choice] }))
  const binding = trialDeployments(env, send).resolve(modelId)!
  const authority = { spaceId: randomUUID(), userId: randomUUID(), sessionId: randomUUID(), enabled: true,
    deploymentRevision: binding.revision, preferencesVersion: 1, model: binding.model }
  const request: PreviewRequest = { modelId, context: '合成上下文', targetVersions: [{ recordId: randomUUID(), version: 2 }],
    sourceRefs: [
      { sourceId: randomUUID(), version: 1, locator: { kind: 'text', start: 1, end: 3 } },
      { sourceId: randomUUID(), version: 1, locator: { kind: 'region', page: 1, x: 0, y: 0, w: 0.5, h: 0.5 } },
    ] }
  const rgb = Buffer.from(Array.from({ length: 24 }, (_, i) => i + 10))
  const bytes = await sharp(rgb, { raw: { width: 4, height: 2, channels: 3 } })
    .withExif({ IFD0: { ImageDescription: 'PRIVATE' } }).png().toBuffer()
  const store = previewStore()
  const { previewId, scopeDigest, renderedInputs } = await store.prepare(authority, request, async ref =>
    ref.locator.kind === 'text' ? { kind: 'text', text: '甲所选PRIVATE' } : { kind: 'image', page: 1, bytes }, signal)
  expect(send).not.toHaveBeenCalled()
  const approved = await store.take(authority, { previewId, scopeDigest }, current, signal)
  expect(await attemptModel(approved, binding.adapter, signal, 10000, async () => false))
    .toStrictEqual({ status: 'failed', failure: 'scope_changed' })
  expect(send).not.toHaveBeenCalled()
  const out = await attemptModel(approved, binding.adapter, signal, 10000, current)
  expect(out).toMatchObject({ status: 'succeeded', result: { suggestions: [{ value: '所选', sourceRefs: request.sourceRefs }] } })
  expect(send).toHaveBeenCalledTimes(1)
  const [url, opts] = send.mock.calls[0]!
  expect(url).toBe('https://api.deepseek.com/chat/completions')
  expect(opts).toMatchObject({ method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.DEEPSEEK_API_KEY } })
  const raw = String(opts!.body)
  for (const excluded of ['PRIVATE', '甲所选', 'locator', 'sourceId', 'targetVersions', bytes.toString('base64'), previewId,
    scopeDigest, authority.sessionId, authority.userId, authority.spaceId, env.DEEPSEEK_API_KEY,
    ...request.sourceRefs.map(s => s.sourceId), request.targetVersions[0]!.recordId]) expect(raw).not.toContain(excluded)
  const image = renderedInputs.items[1]!
  if (image.kind !== 'image') throw new Error('missing image')
  const crop = sharp(Buffer.from(image.pngBase64, 'base64'))
  const meta = await crop.metadata()
  expect(meta).toMatchObject({ width: 2, height: 1, channels: 3 })
  expect(meta.exif).toBeUndefined()
  expect(await crop.raw().toBuffer()).toEqual(rgb.subarray(0, 6))
  expect(JSON.parse(raw)).toStrictEqual({ model: modelId, stream: false, thinking: { type: 'disabled' }, max_tokens: 4096,
    response_format: { type: 'json_object' }, messages: [
      { role: 'system', content: expect.stringContaining('JSON') }, { role: 'user', content: [
        { type: 'text', text: JSON.stringify({ context: request.context }) },
        { type: 'text', text: JSON.stringify({ index: 0, text: '所选' }) },
        { type: 'text', text: JSON.stringify({ index: 1, image: true }) },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,' + image.pngBase64 } },
      ] },
    ] })
})

test('unusable responses cannot publish partial output or trigger another request', async () => {
  const message = { ...choice.message, content: JSON.stringify({ transcript: '所选', suggestions: [] }) }
  const ok = { finish_reason: 'stop', message }
  for (const res of [
    new Response('PRIVATE'), new Response(new Uint8Array([0xff])), new Response(null),
    Response.json({ choices: [ok], ignored: 'x'.repeat(2 * 1024 * 1024) }),
    ...[[], [ok, ok], [{ ...ok, finish_reason: 'length' }], [choice],
      ...[{ role: 'user' }, { refusal: 'PRIVATE' }, { tool_calls: [{}] }, { function_call: {} }, { content: ' ' }]
        .map(change => [{ ...ok, message: { ...message, ...change } }])].map(choices => Response.json({ choices })),
  ]) {
    const send = vi.fn<typeof fetch>().mockResolvedValue(res)
    const { adapter } = trialDeployments(env, send).resolve(modelId)!
    expect(await attemptModel(textFixture(), adapter, signal, 10000, current))
      .toStrictEqual({ status: 'failed', failure: 'invalid_response' })
    expect(send).toHaveBeenCalledTimes(1)
  }
})

test('failures consume the three trial calls, suppress server messages and never auto-retry', async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('PRIVATE', { status: 402 }))
    .mockResolvedValueOnce(new Response('PRIVATE', { status: 429 }))
    .mockRejectedValueOnce(new Error('PRIVATE'))
  const { adapter } = trialDeployments(env, send).resolve(modelId)!
  for (const failure of ['quota', 'quota', 'unavailable', 'quota']) {
    expect(await attemptModel(textFixture(), adapter, signal, 10000, current)).toStrictEqual({ status: 'failed', failure })
  }
  expect(send).toHaveBeenCalledTimes(3)
  const unavailable = trialDeployments(env, async () => new Response('PRIVATE', { status: 503 })).resolve(modelId)!
  expect(await attemptModel(textFixture(), unavailable.adapter, signal, 10000, current))
    .toStrictEqual({ status: 'failed', failure: 'unavailable' })
})

test('in-flight cancellation reaches fetch, concurrent and pre-cancelled work cannot send', async () => {
  const controller = new AbortController()
  const send = vi.fn<typeof fetch>().mockImplementation((_url, opts) =>
    new Promise((_resolve, reject) => opts!.signal!.addEventListener('abort', () => reject(new Error('PRIVATE')))))
  const { adapter } = trialDeployments(env, send).resolve(modelId)!
  const run = () => attemptModel(textFixture(), adapter, controller.signal, 10000, current)
  const pending = run()
  await expect.poll(() => send.mock.calls.length).toBe(1)
  expect(await run()).toStrictEqual({ status: 'failed', failure: 'quota' })
  controller.abort()
  expect(await pending).toStrictEqual({ status: 'cancelled' })
  expect(send.mock.calls[0]![1]!.signal!.aborted).toBe(true)
  expect(await run()).toStrictEqual({ status: 'cancelled' })
  expect(send).toHaveBeenCalledTimes(1)
})
