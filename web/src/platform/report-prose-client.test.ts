import { afterEach, expect, test, vi } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import type { ModelPreview } from '../../../contracts/model-preview.ts'
import type { ReportProseRequest } from '../../../contracts/report-prose.ts'
import { createSessionClient } from './session-client.ts'

afterEach(() => { vi.restoreAllMocks() })
const uuid = () => crypto.randomUUID()
const signal = new AbortController().signal
const modelId = 'synthetic.prose'
const model = { modelId, service: '合成服务', name: '简报整理', text: true, vision: false }
const scope: ReportProseRequest = {
  modelId, selection: { reportId: uuid(), version: 2, ranges: [{ start: 2, end: 5 }, { start: 7, end: 9 }] },
}
const displayed: ModelPreview = {
  previewId: uuid(), scopeDigest: 'a'.repeat(64), modelId, expiresAt: new Date(Date.now() + 290000).toISOString(),
  renderedInputs: { context: '', items: [{ kind: 'text', text: '甲🧪。' }, { kind: 'text', text: '乙。' }] },
}
const proof = { previewId: displayed.previewId, scopeDigest: displayed.scopeDigest }
const jobId = uuid()
const running = { jobId, modelId, status: 'running', elapsedMs: 1, failure: null }
const done = { ...running, status: 'succeeded', elapsedMs: 40 }
const cancelled = { ...running, status: 'cancelled', elapsedMs: 20 }
const plan = { parts: [{ index: 1, before: 'paragraph' }, { index: 0, before: 'also' }] }
const invalid = { code: 'INVALID_INPUT' }, unexpected = { code: 'INVALID_RESPONSE' }
const base = '/api/v1/reports/prose'
const job = '/api/v1/jobs/' + jobId
const auth = () => Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'synthetic' } })
const accepted = (data: unknown) => Response.json(data, { status: 202 })
function delayed() {
  let release!: (response: Response) => void
  const response = new Promise<Response>(resolve => { release = resolve })
  return { response, release }
}

async function setup(...responses: (Response | Promise<Response> | Error)[]) {
  const queue = [auth(), ...responses]
  const send = vi.fn<typeof fetch>(async () => {
    const next = queue.shift()
    if (next instanceof Error) throw next
    if (!next) throw new Error('unexpected request')
    return next
  })
  const host = createSessionClient(send)
  const account = await host.current()
  send.mockClear()
  const expired = vi.fn()
  const client = host.bindReportHistory(account, expired).prose
  const paths = () => send.mock.calls.map(([path, init]) => init?.method + ' ' + String(path))
  const body = (index: number) => send.mock.calls[index]![1]?.body
  const headers = (index: number) => new Headers(send.mock.calls[index]![1]?.headers)
  const key = (index: number) => headers(index).get('Idempotency-Key')
  return { client, host, account, expired, paths, body, headers, key }
}

test('只发送固定选择与确认凭据，成功后按原选区读取受限方案', async () => {
  const list = { items: [model] }
  const { client, host, account, paths, body, headers, key } = await setup(Response.json(list),
    Response.json(displayed), accepted(running), Response.json(done), Response.json(plan))
  expect(await client.models(signal)).toStrictEqual(list)
  const selection = structuredClone(scope)
  const shown = await client.preview(selection, signal)
  selection.selection.ranges[0]!.end++
  expect(shown).toStrictEqual(displayed)
  expect(Object.isFrozen(shown.renderedInputs.items[0])).toBe(true)
  expect(Reflect.set(shown, 'scopeDigest', 'b'.repeat(64))).toBe(false)
  await expect(client.confirm(structuredClone(shown), signal)).rejects.toMatchObject(invalid)
  await expect(host.bindReportHistory(account).prose.confirm(shown, signal)).rejects.toMatchObject(invalid)
  expect(paths()).toEqual(['GET ' + base + '/models', 'POST ' + base + '/previews'])
  expect(await client.confirm(shown, signal)).toStrictEqual(running)
  await expect(client.confirm(shown, signal)).rejects.toMatchObject(invalid)
  await expect(client.review(jobId, scope, signal)).rejects.toMatchObject(invalid)
  expect(await client.status(jobId, signal)).toStrictEqual(done)
  await expect(client.review(jobId, selection, signal)).rejects.toMatchObject(invalid)
  await expect(client.review(jobId, { ...scope, modelId: 'other' }, signal)).rejects.toMatchObject(invalid)
  await expect(client.cancel(jobId, signal)).rejects.toMatchObject(invalid)
  expect(await client.review(jobId, structuredClone(scope), signal)).toStrictEqual(plan)
  expect(paths()).toEqual(['GET ' + base + '/models', 'POST ' + base + '/previews', 'POST ' + base + '/jobs',
    'GET ' + job, 'POST ' + base + '/jobs/' + jobId + '/review'])
  expect(body(0)).toBeUndefined()
  expect(JSON.parse(String(body(1)))).toStrictEqual(scope)
  expect(JSON.parse(String(body(2)))).toStrictEqual(proof)
  expect(body(3)).toBeUndefined()
  expect(JSON.parse(String(body(4)))).toStrictEqual(scope)
  expect(key(2)).toMatch(/^[a-f0-9-]{36}$/)
  for (const i of [0, 1, 3, 4]) expect(key(i)).toBeNull()
  for (const i of [1, 2, 4]) expect(headers(i).get('X-CSRF-Token')).toBe('synthetic')
})

test('确认及取消中断均仅允许主动同键核对，迟到的运行状态不能撤销已确认的取消', async () => {
  const submit = delayed(), poll = delayed(), cancel = delayed()
  const { client, paths, body, key } = await setup(Response.json(displayed), submit.response, accepted(running),
    poll.response, cancel.response, Response.json(cancelled))
  const shown = await client.preview(scope, signal)
  const first = client.confirm(shown, signal)
  await expect(client.confirm(shown, signal)).rejects.toMatchObject({ code: 'BUSY' })
  submit.release(new Response(null, { status: 503 }))
  await expect(first).rejects.toMatchObject({ status: 503 })
  expect(paths()).toHaveLength(2)
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(displayed.expiresAt) + 1)
  expect(await client.confirm(shown, signal)).toStrictEqual(running)
  expect(key(1)).toBeTruthy()
  expect(key(2)).toBe(key(1))
  expect(body(2)).toBe(body(1))
  const read = client.status(jobId, signal)
  const stop = client.cancel(jobId, signal)
  for (let i = 0; i < 2; i++) await expect(client.cancel(jobId, signal)).rejects.toMatchObject({ code: 'BUSY' })
  cancel.release(new Response(null, { status: 503 }))
  await expect(stop).rejects.toMatchObject({ status: 503 })
  expect(paths()).toHaveLength(5)
  expect(await client.cancel(jobId, signal)).toStrictEqual(cancelled)
  expect(key(4)).toBeTruthy()
  expect(key(4)).not.toBe(key(1))
  expect(key(5)).toBe(key(4))
  expect(body(4)).toBeUndefined()
  expect(body(5)).toBeUndefined()
  poll.release(Response.json(running))
  await expect(read).rejects.toMatchObject({ code: 'STALE_RESPONSE' })
  await expect(client.review(jobId, scope, signal)).rejects.toMatchObject(invalid)
  expect(paths().slice(3)).toEqual(['GET ' + job, 'POST ' + job + '/cancel', 'POST ' + job + '/cancel'])
})

test('本地中断只能沿用原键核对，明确撤权后旧凭据不能重发', async () => {
  const late = delayed()
  const { client, paths, key } = await setup(Response.json(displayed), late.response, accepted(running),
    Response.json({ ...displayed, previewId: uuid() }), Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 }))
  const first = await client.preview(scope, signal)
  const controller = new AbortController()
  const interrupted = client.confirm(first, controller.signal)
  controller.abort()
  expect(await client.confirm(first, signal)).toStrictEqual(running)
  expect(key(1)).toBe(key(2))
  late.release(accepted(done))
  await expect(interrupted).rejects.toMatchObject({ name: 'AbortError' })
  await expect(client.review(jobId, scope, signal)).rejects.toMatchObject(invalid)
  const second = await client.preview(scope, signal)
  await expect(client.confirm(second, signal)).rejects.toMatchObject({ status: 403 })
  expect(key(4)).not.toBe(key(1))
  await expect(client.confirm(second, signal)).rejects.toMatchObject(invalid)
  expect(paths()).toHaveLength(5)
})

test('拒绝非专用模型、篡改范围、额外原文、错配项和过期预览', async () => {
  const { items } = displayed.renderedInputs
  const other = { ...scope, text: '不得传入的正文' }
  const invalidInputs = [
    { context: '多余', items }, { context: '', items: [items[0]] },
    { context: '', items: [{ kind: 'image', pngBase64: 'iVBORw0KGgo=' }, items[1]] },
    { context: '', items: [{ kind: 'text', text: '错。' }, items[1]] },
    { context: '', items: [{ kind: 'text', text: '甲\u202e。' }, items[1]] },
  ]
  const bad = [{ ...displayed, modelId: 'other' }, { ...displayed, expiresAt: new Date(0).toISOString() },
    ...invalidInputs.map(renderedInputs => ({ ...displayed, renderedInputs }))]
  const { client, paths } = await setup(Response.json({ items: [] }), Response.json({ items: [{ ...model, vision: true }] }),
    ...bad.map(x => Response.json(x)), Response.json(displayed))
  expect(await client.models(signal)).toStrictEqual({ items: [] })
  await expect(client.models(signal)).rejects.toMatchObject(unexpected)
  await expect(client.preview(other, signal)).rejects.toMatchObject(invalid)
  await expect(client.preview({ ...scope, selection: { ...scope.selection, ranges: [] } }, signal)).rejects.toMatchObject(invalid)
  for (const _ of bad) await expect(client.preview(scope, signal)).rejects.toMatchObject(unexpected)
  const shown = await client.preview(scope, signal)
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(shown.expiresAt))
  await expect(client.confirm(shown, signal)).rejects.toMatchObject(invalid)
  expect(paths()).toHaveLength(3 + bad.length)
})

test('严格核对任务身份与取消竞争的实际终态，拒绝重复、越界或附带正文的方案', async () => {
  const invalidPlans = [
    { ...plan, proposed: '自由改写' }, { parts: [plan.parts[0], plan.parts[0]] },
    { parts: [{ index: 2, before: 'paragraph' }, plan.parts[1]] },
    { parts: plan.parts.toReversed() }, { parts: [...plan.parts, { index: 2, before: 'space' }] },
  ]
  const { client, key } = await setup(Response.json(displayed), Response.json(running), accepted({ ...running, retryOf: uuid() }),
    accepted({ ...running, modelId: 'other' }), accepted(running), Response.json({ ...done, jobId: uuid() }),
    Response.json({ ...cancelled, modelId: 'other' }), Response.json(running), Response.json(done),
    ...invalidPlans.map(x => Response.json(x)), Response.json(plan))
  const shown = await client.preview(scope, signal)
  for (let i = 0; i < 3; i++) await expect(client.confirm(shown, signal)).rejects.toMatchObject(unexpected)
  await client.confirm(shown, signal)
  for (const i of [2, 3, 4]) expect(key(i)).toBe(key(1))
  await expect(client.status(uuid(), signal)).rejects.toMatchObject(invalid)
  await expect(client.cancel(uuid(), signal)).rejects.toMatchObject(invalid)
  await expect(client.status(jobId, signal)).rejects.toMatchObject(unexpected)
  for (let i = 0; i < 2; i++) await expect(client.cancel(jobId, signal)).rejects.toMatchObject(unexpected)
  expect(await client.cancel(jobId, signal)).toStrictEqual(done)
  for (const _ of invalidPlans) await expect(client.review(jobId, scope, signal)).rejects.toMatchObject(unexpected)
  expect(await client.review(jobId, scope, signal)).toStrictEqual(plan)
})

test('切换预览、退出、会话换代及失效都不能用旧凭据发送或展示迟到回包', async () => {
  const late = delayed(), pending = delayed()
  const { client, paths, host } = await setup(late.response, Response.json(displayed), Response.json(displayed),
    accepted(done), pending.response, auth(), Response.json({ error: { code: 'SESSION_EXPIRED' } }, { status: 401 }))
  const old = client.preview(scope, signal)
  const next = await client.preview(scope, signal)
  late.release(Response.json(displayed))
  await expect(old).rejects.toMatchObject({ code: 'STALE_RESPONSE' })
  const current = await client.preview(scope, signal)
  await expect(client.confirm(next, signal)).rejects.toMatchObject(invalid)
  await expect(client.confirm(current, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  expect(await client.confirm(current, signal)).toStrictEqual(done)
  const reviewing = client.review(jobId, scope, signal)
  const expired = vi.fn()
  const renewed = host.bindReportHistory(await host.current(), expired).prose
  pending.release(Response.json(plan))
  await expect(reviewing).rejects.toMatchObject({ code: 'STALE_SESSION' })
  await expect(client.status(jobId, signal)).rejects.toMatchObject({ code: 'STALE_SESSION' })
  await expect(renewed.status(jobId, signal)).rejects.toMatchObject(invalid)
  await expect(renewed.confirm(current, signal)).rejects.toMatchObject(invalid)
  await expect(renewed.models(signal)).rejects.toMatchObject({ code: 'SESSION_EXPIRED' })
  expect(expired).toHaveBeenCalledOnce()
  expect(paths()).toHaveLength(7)
})
