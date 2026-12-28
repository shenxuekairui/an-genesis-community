import { randomUUID } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { modelJob, type ModelJob } from '../../contracts/model-job.ts'
import { modelPreview, type Confirmation, type ModelPreview } from '../../contracts/model-preview.ts'
import type { ReportProsePlan, ReportProseRequest } from '../../contracts/report-prose.ts'
import { groups, model, proseFixture } from './report-prose-fixture.ts'

type Fixture = Awaited<ReturnType<typeof proseFixture>>
type Report = Awaited<ReturnType<Fixture['saved']>>
const previews = '/reports/prose/previews'
const jobs = '/reports/prose/jobs'
const models = '/reports/prose/models'
const review = (id: string) => jobs + '/' + id + '/review'
const status = (id: string) => '/jobs/' + id
const inputs = { context: '', items: groups.map(text => ({ kind: 'text', text })) }
const plan: ReportProsePlan = { parts: [{ index: 1, before: 'paragraph' }, { index: 0, before: 'also' }] }
const answer = JSON.stringify(plan)
const on = { aiEnabled: true, textModelId: model.modelId }
const off = { aiEnabled: false, textModelId: null, visionModelId: null }
const poll = { timeout: 3000, interval: 25 }
let f: Fixture
let pending = Promise.resolve()

beforeAll(async () => {
  f = await proseFixture()
  expect((await f.send('/preferences', 200)).json()).toMatchObject(off)
  await f.settings(on, f.beta)
})
afterAll(async () => {
  await pending
  if (!f) return
  try { await f.settings(off, f.beta) } finally { await f.close() }
})

// Every case starts at a real, independently saved v2. Drain even a failed
// request before teardown and retire any in-flight work through preferences.
function scenario(run: (report: Report) => Promise<void>) {
  return () => {
    const work = pending.then(async () => {
      f.calls.length = 0
      try {
        await run(await f.saved())
        expect(f.general).toHaveLength(0)
      } finally {
        for (const call of f.calls) call.finish('{}')
        await f.settings(off)
      }
    })
    pending = work.catch(() => {})
    return work
  }
}

function proof(preview: ModelPreview): Confirmation {
  expect(Check(modelPreview, preview)).toBe(true)
  expect(preview.modelId).toBe(model.modelId)
  return { previewId: preview.previewId, scopeDigest: preview.scopeDigest }
}

async function ticket(scope: ReportProseRequest) {
  const value = (await f.send(previews, 200, scope)).json<ModelPreview>()
  expect(value.renderedInputs).toStrictEqual(inputs)
  return proof(value)
}

async function submit(body: Confirmation, key: string) {
  const value = (await f.send(jobs, 202, body, key)).json<ModelJob>()
  expect(Check(modelJob, value)).toBe(true)
  expect(value.modelId).toBe(model.modelId)
  return value
}

async function delivered() {
  await expect.poll(() => f.calls.length, poll).toBe(1)
  const call = f.calls[0]!
  expect(call.input).toStrictEqual(inputs)
  return call
}

async function start(scope: ReportProseRequest) {
  const key = randomUUID()
  const { jobId } = await submit(await ticket(scope), key)
  return { jobId, key, call: await delivered() }
}

async function terminal(jobId: string) {
  const read = async () => (await f.send(status(jobId), 200)).json<ModelJob>()
  await expect.poll(async () => (await read()).status, poll).toMatch(/^(failed|succeeded|cancelled)$/)
  const result = await read()
  expect(Check(modelJob, result)).toBe(true)
  expect(result.jobId).toBe(jobId)
  return result
}

test('D02 requires an explicit text choice and a complete, visible saved passage', scenario(async ({ scope }) => {
  expect((await f.send(models, 200)).json()).toStrictEqual({ items: [] })
  await f.send(previews, 400, scope)
  await f.settings({ aiEnabled: true, visionModelId: model.modelId })
  expect((await f.send(models, 200)).json()).toStrictEqual({ items: [] })
  await f.send(previews, 400, scope)
  await f.settings(on)
  expect((await f.send(models, 200)).json()).toStrictEqual({ items: [{ ...model, vision: false }] })
  await f.send(previews, 400, { ...scope, modelId: 'unselected' })
  await f.send(previews, 400, { ...scope, body: '未保存草稿' })
  await f.send(previews, 400, scope, randomUUID())
  const cut = structuredClone(scope)
  cut.selection.ranges[0]!.end--
  await f.send(previews, 400, cut)
  await f.send(previews, 403, scope, undefined, { ...f.alpha, csrf: f.beta.csrf })
  await f.send(previews, 404, scope, undefined, f.beta)
  await ticket(scope)
  expect(f.calls).toHaveLength(0)
}))

test('only the latest ticket across purposes dispatches once and only parts return for local review',
  scenario(async ({ scope, head, read, advance }) => {
    await f.settings(on)
    const material = await f.materials()
    const old = await ticket(scope)
    const other = proof((await f.send('/ai/previews', 200, material)).json<ModelPreview>())
    await f.send(jobs, 400, old, randomUUID())
    await f.send(jobs, 400, other, randomUUID())
    const current = await ticket(scope)
    await f.send('/ai/jobs', 400, other, randomUUID())
    await f.send('/ai/jobs', 400, current, randomUUID())
    await f.send(jobs, 400, current, randomUUID(), f.beta)
    await f.send(jobs, 400, current)
    await f.send(jobs, 400, { ...current, scopeDigest: old.scopeDigest }, randomUUID())
    expect(f.calls).toHaveLength(0)

    const key = randomUUID()
    const [first, duplicate] = await Promise.all([submit(current, key), submit(current, key)])
    const { jobId } = first
    expect(duplicate.jobId).toBe(jobId)
    const call = await delivered()
    await f.send(jobs, 400, current, randomUUID())
    await f.send(jobs, 409, old, key)
    await f.send(review(jobId), 409, scope)
    call.finish(answer)
    const completed = await terminal(jobId)
    expect(completed.status).toBe('succeeded')
    expect(await submit(current, key)).toStrictEqual(completed)
    expect(await f.stored(jobId, key)).toStrictEqual({
      jobs: [{ source_refs: [], target_versions: [], retry_of: null, suggestions: { purpose: 'prose', ...plan } }],
      ops: [{ payload: current, result: { jobId } }],
    })
    await f.send(status(jobId), 404, undefined, undefined, f.beta)
    await f.send(review(jobId), 404, scope, undefined, f.beta)
    await f.send('/ai/jobs/' + jobId + '/suggestions', 409)
    await f.send('/ai/jobs/' + jobId + '/review', 409, material)
    await f.send(review(jobId), 400, scope, randomUUID())
    const different = structuredClone(scope)
    different.selection.ranges[0]!.start = 0
    await f.send(review(jobId), 409, different)
    expect((await f.send(review(jobId), 200, scope)).json()).toStrictEqual(plan)
    await f.settings(off)
    expect((await f.send(review(jobId), 200, scope)).json()).toStrictEqual(plan)
    expect(await read()).toStrictEqual(head)

    await advance()
    const stale = await f.send(review(jobId), 409, scope)
    expect(stale.json()).toMatchObject({ error: { code: 'STALE_PREVIEW' } })
    await f.send(review(jobId), 409, { ...scope, selection: { ...scope.selection, version: 3 } })
    expect(f.calls).toHaveLength(1)
  }))

test('editing outside the passage voids both an unused confirmation and an in-flight answer',
  scenario(async ({ scope, advance, read }) => {
    await f.settings(on)
    const { jobId, call, key } = await start(scope)
    const waiting = await ticket(scope)
    await advance()
    const rejected = randomUUID()
    await f.send(jobs, 400, waiting, rejected)
    expect((await f.stored(jobId, rejected)).ops).toStrictEqual([])
    expect((await f.send(previews, 409, scope)).json()).toMatchObject({ error: { code: 'STALE_PREVIEW' } })
    call.finish(answer)
    expect(await terminal(jobId)).toMatchObject({ status: 'failed', failure: 'scope_changed' })
    await f.send(review(jobId), 409, scope)
    expect((await f.stored(jobId, key)).jobs).toMatchObject([{ suggestions: null }])
    expect((await read()).version).toBe(3)
    expect(f.calls).toHaveLength(1)
  }))

test('generic cancellation aborts prose and a material ticket cannot retry it', scenario(async ({ scope, head, read }) => {
  await f.settings(on)
  const { jobId, call } = await start(scope)
  const cancel = status(jobId) + '/cancel'
  await f.send(cancel, 404, undefined, randomUUID(), f.beta)
  const key = randomUUID()
  const stopped = (await f.send(cancel, 200, undefined, key)).json<ModelJob>()
  expect(stopped.status).toBe('cancelled')
  expect(call.signal.aborted).toBe(true)
  call.finish(answer)
  expect((await f.send(cancel, 200, undefined, key)).json()).toStrictEqual(stopped)
  const other = proof((await f.send('/ai/previews', 200, await f.materials())).json<ModelPreview>())
  await f.send(status(jobId) + '/retry', 400, other, randomUUID())
  expect(await terminal(jobId)).toStrictEqual(stopped)
  await f.send(review(jobId), 409, scope)
  expect(await read()).toStrictEqual(head)
}))

test('disabling AI retires a pending job and its next preview even after re-enabling', scenario(async ({ scope }) => {
  await f.settings(on)
  const { jobId, call, key } = await start(scope)
  const waiting = await ticket(scope)
  await f.settings(off)
  expect(call.signal.aborted).toBe(true)
  call.finish(answer)
  expect((await f.send(models, 200)).json()).toStrictEqual({ items: [] })
  await f.settings(on)
  await f.send(jobs, 400, waiting, randomUUID())
  expect(await terminal(jobId)).toMatchObject({ status: 'failed', failure: 'scope_changed' })
  await f.send(review(jobId), 409, scope)
  expect((await f.stored(jobId, key)).jobs).toMatchObject([{ suggestions: null }])
  expect(f.calls).toHaveLength(1)
}))

test('a free-text addition invalidates even a valid permutation without creating a report revision',
  scenario(async ({ scope, head, read }) => {
    await f.settings(on)
    const { jobId, call, key } = await start(scope)
    call.finish(JSON.stringify({ ...plan, proposed: '擅自补写结论。' }))
    expect(await terminal(jobId)).toMatchObject({ status: 'failed', failure: 'invalid_response' })
    await f.send(review(jobId), 409, scope)
    expect((await f.stored(jobId, key)).jobs).toMatchObject([{ suggestions: null }])
    expect(await read()).toStrictEqual(head)
  }))
