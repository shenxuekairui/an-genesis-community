import { expect, test, vi } from 'vitest'
import { attemptModel } from '../../../../server/src/ai/attempt.ts'
import { authorizePreview } from '../../../../server/src/ai/policy.ts'
import { trialDeployments } from '../../../../server/src/ai/trial-deployments.ts'
import { actor, answer, preferences, prepare, success } from './fixture.ts'
import { inspectOutbound } from './index.ts'

test('AC21 disabled deployment, disabled preference and a different account cannot consume the original grant', async () => {
  const f = await prepare(['text', 'region'])
  const send = vi.fn<typeof fetch>()
  const pref = preferences(f.request.modelId)
  expect(authorizePreview(trialDeployments({}, send), f.principal, pref, f.request)).toBeNull()
  expect(authorizePreview(f.registry, f.principal, { ...pref, aiEnabled: false }, f.request)).toBeNull()
  expect(authorizePreview(f.registry, f.principal, { ...pref, visionModelId: null }, f.request)).toBeNull()
  const other = actor()
  const second = preferences('gpt-5.4-mini')
  expect(authorizePreview(f.registry, other, second, f.request)).toBeNull()
  const alternative = { ...f.request, modelId: 'gpt-5.4-mini' }
  const different = authorizePreview(f.registry, other, second, alternative)!
  const signal = f.controller.signal
  await f.store.prepare(different, alternative, f.materials.read, signal)
  await expect(f.store.take(different, f.proof, async () => true, signal)).rejects.toThrow('PREVIEW_UNAVAILABLE')
  f.store.invalidate(f.principal.spaceId, pref.version + 1)
  await expect(f.take()).rejects.toThrow('PREVIEW_UNAVAILABLE')
  expect(f.calls).toHaveLength(0)
  expect(send).not.toHaveBeenCalled()
})

test('AC21 switching the model requires a new preview and a fresh one-time confirmation', async () => {
  const f = await prepare(['text'])
  const request = { ...f.request, modelId: 'gpt-5.4-mini' as const }
  const authority = authorizePreview(f.registry, f.principal, { ...preferences(request.modelId), version: 3 }, request)!
  const signal = f.controller.signal
  const view = await f.store.prepare(authority, request, f.materials.read, signal)
  const { previewId, scopeDigest } = view
  await expect(f.take()).rejects.toThrow('PREVIEW_UNAVAILABLE')
  await expect(f.store.take(authority, { previewId, scopeDigest: f.proof.scopeDigest }, async () => true, signal))
    .rejects.toThrow('PREVIEW_UNAVAILABLE')
  expect(f.calls).toHaveLength(0)
  const selected = await f.store.take(authority, { previewId, scopeDigest }, async scope => {
    expect(scope).toEqual(request)
    return true
  }, signal)
  const result = await attemptModel(selected, f.registry.resolve(request.modelId)!.adapter, signal, 30000, async () => true)
  expect(result.status).toBe('succeeded')
  expect(f.calls).toHaveLength(1)
  const expected = { ...f.expected, modelId: request.modelId }
  expect((await inspectOutbound(expected, view, f.calls[0]!)).issues).toEqual([])
})

for (const when of ['before', 'during'] as const) {
  test('AC22 preference revoked ' + when + ' dispatch prevents publication', async () => {
    let enabled = true
    const f = await prepare(['text'], 'deepseek-flash', async () => {
      enabled = false
      return success()
    })
    const approved = await f.take()
    if (when === 'before') enabled = false
    const current = async () => authorizePreview(f.registry, f.principal,
      { ...preferences(f.request.modelId), aiEnabled: enabled }, f.request) !== null
    const task = await attemptModel(approved, f.registry.resolve(f.request.modelId)!.adapter,
      f.controller.signal, 30000, current)
    expect(task).toEqual({ status: 'failed', failure: 'scope_changed' })
    expect(f.calls).toHaveLength(when === 'before' ? 0 : 1)
  })
}

for (const stop of ['cancel', 'timeout'] as const) {
  test('AC22 ' + stop + ' aborts the transport, a late response cannot supply a result', async () => {
    let deliver!: (response: Response) => void
    const held = new Promise<Response>(resolve => { deliver = resolve })
    const f = await prepare(['region'], 'deepseek-flash', () => held)
    const approved = await f.take()
    const adapter = f.registry.resolve(f.request.modelId)!.adapter
    const current = vi.fn(async () => true)
    let finished = false
    vi.useFakeTimers()
    try {
      const task = attemptModel(approved, (payload, signal) =>
        adapter(payload, signal).finally(() => { finished = true }), f.controller.signal, 500, current)
      await vi.advanceTimersByTimeAsync(0)
      expect(f.calls).toHaveLength(1)
      const signal = f.calls[0]![1]!.signal!
      expect(signal.aborted).toBe(false)
      if (stop === 'cancel') f.controller.abort()
      else await vi.advanceTimersByTimeAsync(500)
      const settled = await task
      expect(settled).toEqual(stop === 'cancel' ? { status: 'cancelled' } : { status: 'failed', failure: 'timeout' })
      expect(signal.aborted).toBe(true)
      expect(finished).toBe(false)
      deliver(success())
      await vi.advanceTimersByTimeAsync(0)
      expect(finished).toBe(true)
      expect(current).toHaveBeenCalledTimes(1)
      expect(f.calls).toHaveLength(1)
      expect(await task).toBe(settled)
    } finally { vi.useRealTimers() }
    expect((await inspectOutbound(f.expected, f.preview, f.calls[0]!)).issues).toEqual([])
  })
}

const suggestion = { role: 'observation', value: '合成观察', reason: '待核对', uncertain: false, inputIndices: [0] }
const suggest = (change: object) => answer(JSON.stringify({ transcript: '合成', suggestions: [{ ...suggestion, ...change }] }))
for (const [name, response, failure] of [
  ['truncated envelope', () => new Response('{"choices":'), 'invalid_response'],
  ['malformed content', () => answer('not json'), 'invalid_response'],
  ['unselected source index', () => suggest({ inputIndices: [2] }), 'invalid_response'],
  ['attempted action', () => suggest({ action: 'delete' }), 'invalid_response'],
  ['tool call', () => Response.json({ choices: [{ finish_reason: 'stop', message: {
    role: 'assistant', content: '{"transcript":"合成","suggestions":[]}', tool_calls: [{ name: 'publish' }],
  } }] }), 'invalid_response'],
  ['quota', () => new Response('OFF_SCOPE', { status: 429 }), 'quota'],
  ['service failure', () => new Response('OFF_SCOPE', { status: 503 }), 'unavailable'],
] as const) {
  test('AC22 ' + name + ' leaves the selected materials intact without retry or fallback', async () => {
    const f = await prepare(['text', 'region'], 'deepseek-flash', async () => response())
    const originals = await Promise.all(f.request.sourceRefs.map(f.materials.read))
    const before = JSON.stringify(originals)
    expect(await f.dispatch()).toEqual({ status: 'failed', failure })
    expect(f.calls).toHaveLength(1)
    expect((await inspectOutbound(f.expected, f.preview, f.calls[0]!)).issues).toEqual([])
    expect(JSON.stringify(await Promise.all(f.request.sourceRefs.map(f.materials.read)))).toBe(before)
  })
}
