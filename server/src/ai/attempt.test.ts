import { randomUUID } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import { expect, test, vi } from 'vitest'
import { modelExample } from '../../../contracts/model-fixture.ts'
import { modelJob } from '../../../contracts/model-job.ts'
import { isModelSuggestions } from '../../../contracts/model-suggestions.ts'
import { previewStore } from './previews.ts'
import { attemptModel } from './attempt.ts'

async function confirmed() {
  const { request, result } = modelExample()
  const authority = { spaceId: randomUUID(), sessionId: randomUUID(), userId: randomUUID(),
    enabled: true, deploymentRevision: '1', preferencesVersion: 1,
    model: { modelId: request.modelId, name: '替身', service: '合成', text: true, vision: false } }
  const store = previewStore()
  const signal = new AbortController().signal
  const preview = await store.prepare(authority, request,
    async () => ({ kind: 'text', text: result.transcript + 'PRIVATE' }), signal)
  const { previewId, scopeDigest } = preview
  const approved = await store.take(authority, { previewId, scopeDigest }, async () => true, signal)
  const reply = { transcript: result.transcript, suggestions: result.suggestions.map((s, i) =>
    ({ inputIndices: [i], role: s.role, reason: s.reason, value: s.value, uncertain: false })) }
  return { signal, request, approved, preview, reply }
}

test('a local adapter gets just the visible selection. Only the host can assign source and candidate identities', async () => {
  const { approved, signal, preview, request, reply } = await confirmed()
  let calls = 0
  const outcome = await attemptModel(approved, async input => {
    calls++
    expect(input).toEqual(preview.renderedInputs)
    expect(JSON.stringify(input)).not.toMatch(/PRIVATE|sourceId|target|locator|session|token|profile/)
    return JSON.stringify(reply)
  }, signal, 10000, async () => true)
  expect(calls).toBe(1)
  expect(outcome.status).toBe('succeeded')
  if (outcome.status !== 'succeeded') throw new Error('result')
  expect(isModelSuggestions(outcome.result, request)).toBe(true)
  expect(outcome.result.suggestions.map(s => s.sourceRefs[0])).toEqual(request.sourceRefs)
  expect(outcome.result.suggestions.map(s => s.role)).toEqual(['timepoint', 'duration', 'plan'])
  for (const s of outcome.result.suggestions) expect(s).not.toHaveProperty('targetRef')
})

test('malformed, ungrounded and command-like responses never become writes or approved facts', async () => {
  const { approved, signal, reply } = await confirmed()
  for (const change of [{ action: 'delete' }, { targetRef: approved.request.targetVersions[0] },
    { inputIndices: [] }, { inputIndices: [3] }, { inputIndices: [1, 1] }, { value: undefined }]) {
    const raw = JSON.stringify({ ...reply, suggestions: [{ ...reply.suggestions[0], ...change }] })
    expect(await attemptModel(approved, async () => raw, signal, 10000, async () => true))
      .toEqual({ status: 'failed', failure: 'invalid_response' })
  }
  const base = { jobId: randomUUID(), modelId: 'local', elapsedMs: 1, status: 'failed' }
  expect(Check(modelJob, { ...base, failure: 'quota' })).toBe(true)
  expect(Check(modelJob, { ...base, failure: 'PRIVATE' })).toBe(false)
  expect(Check(modelJob, { ...base, status: 'succeeded', failure: 'quota' })).toBe(false)
})

test('a late success after account change, disabled model or failure is withheld', async () => {
  const { approved, signal, reply } = await confirmed()
  const adapter = vi.fn(async () => JSON.stringify(reply))
  const changed = { status: 'failed', failure: 'scope_changed' }
  expect(await attemptModel(approved, adapter, signal, 10000, async () => false)).toEqual(changed)
  expect(adapter).not.toHaveBeenCalled()
  let checks = 0
  expect(await attemptModel(approved, adapter, signal, 10000, async () => ++checks === 1)).toEqual(changed)
  expect(adapter).toHaveBeenCalledTimes(1)
  expect(await attemptModel(approved, async () => { throw new Error('PRIVATE') }, signal, 10000, async () => true))
    .toEqual({ status: 'failed', failure: 'unavailable' })
})

test('an overdue authority check cannot start an adapter before the timer callback fires', async () => {
  const { approved, signal } = await confirmed()
  const clock = vi.spyOn(performance, 'now').mockReturnValue(100)
  try {
    const adapter = vi.fn(async () => '{}')
    const decision = await attemptModel(approved, adapter, signal, 100, async () => {
      clock.mockReturnValue(201)
      return true
    })
    expect(decision).toEqual({ status: 'failed', failure: 'timeout' })
    expect(adapter).not.toHaveBeenCalled()
  } finally { clock.mockRestore() }
})

test('cancellation and timeout settle even if the adapter ignores abort and returns much later', async () => {
  const { approved, reply } = await confirmed()
  vi.useFakeTimers()
  try {
    for (const manual of [true, false]) {
      let deliver!: (text: string) => void
      const blocked = new Promise<string>(resolve => { deliver = resolve })
      const controller = new AbortController()
      const check = vi.fn(async () => true)
      const adapter = vi.fn(async (_payload: unknown, _signal: AbortSignal) => blocked)
      const task = attemptModel(approved, adapter, controller.signal, 250, check)
      await vi.advanceTimersByTimeAsync(1)
      expect(adapter).toHaveBeenCalledTimes(1)
      if (manual) controller.abort(new Error('PRIVATE_CANCEL'))
      else await vi.advanceTimersByTimeAsync(250)
      expect(await task).toEqual(manual ? { status: 'cancelled' } : { status: 'failed', failure: 'timeout' })
      expect(adapter.mock.calls[0]![1].aborted).toBe(true)
      deliver(JSON.stringify(reply))
      await vi.advanceTimersByTimeAsync(1)
      expect(check).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    }
  } finally { vi.useRealTimers() }
})

test('the dispatch deadline includes reservation, material checks and commit time', async () => {
  const { approved, reply, signal } = await confirmed()
  const adapter = vi.fn(async () => JSON.stringify(reply))
  vi.useFakeTimers()
  try {
    for (const elapsed of [1000, 600]) {
      const deadline = performance.now() + 1000
      vi.advanceTimersByTime(elapsed)
      const result = await attemptModel(approved, adapter, signal, 1000, async () => {
        vi.advanceTimersByTime(600)
        return true
      }, deadline)
      expect(result).toEqual({ status: 'failed', failure: 'timeout' })
    }
    expect(adapter).not.toHaveBeenCalled()
    const result = await attemptModel(approved, adapter, signal, 1000, async () => true, performance.now() + 900)
    expect(result.status).toBe('succeeded')
    expect(adapter).toHaveBeenCalledTimes(1)
  } finally { vi.useRealTimers() }
})
