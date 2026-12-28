import { randomUUID } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { withConcurrentEdit } from './handoff-concurrent-edit.ts'
import {
  handoffChoices, handoffPreview, handoffResult, type HandoffBuildRequest, type HandoffPreviewRequest,
  type HandoffResult,
} from '../../contracts/handoff-export.ts'
import { handoffDocuments } from '../../contracts/handoff-input.ts'
import { id } from '../../contracts/identity.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { TrashEntry } from '../../contracts/trash.ts'
import type { TrashPreview } from '../../contracts/trash-preview.ts'
import type { CreateWorkflow, WorkflowReceipt } from '../../contracts/workflows.ts'
import { inspectZip } from '../inspect/handoff/archive.ts'
import { digest } from '../inspect/handoff/audit.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type User = Pick<Fixture['alpha'], 'cookie' | 'csrf'>
type Options = { user?: User, payload?: object, key?: string }
let f: Fixture
const keys = new Set<string>()
const lifetime = new AbortController()
let pending = Promise.resolve()

// Separate PG budgets. If one phase times out, drain its in-flight request
// before proceeding or deleting the synthetic objects it could still pin.
function phase(run: () => Promise<void>) {
  return () => {
    const work = pending.then(() => {
      lifetime.signal.throwIfAborted()
      return run()
    })
    // Vitest receives the rejection. Each independent scenario waits only
    // for the preceding phase to settle.
    pending = work.catch(() => {})
    return work
  }
}
beforeAll(phase(async () => { f = await sourceFixture() }))

afterAll(async () => {
  lifetime.abort()
  await Promise.allSettled([pending])
  if (!f) return
  try {
    for (const table of ['handoff_exports', 'trash_entries', 'workflow_pins', 'workflow_versions', 'events']) {
      await f.owner.query('DELETE FROM ' + table + ' WHERE space_id IN ($1,$2)', [f.alpha.spaceId, f.beta.spaceId])
    }
    for (const alpha of [f.alpha, f.beta]) await clearSynthetic({ ...f, alpha }, [...keys])
  } finally { await f.close() }
})

const root = '/handoffs'
const download = (snapshotId: string) => root + '/' + snapshotId + '/download'
const bodies = ['甲步合成依据', '乙步合成依据']
const actions = ['核对甲步', '核对乙步']

async function send(method: 'GET' | 'POST' | 'PATCH', path: string, status: number, options: Options = {}) {
  lifetime.signal.throwIfAborted()
  const { user = f.alpha, payload, key } = options
  if (key) keys.add(key)
  const reply = await f.app.inject({
    method, url: '/api/v1' + path, ...(payload && { payload }), headers: {
      origin: f.origin, cookie: user.cookie, 'x-csrf-token': user.csrf, ...(key && { 'idempotency-key': key }),
    },
  })
  expect(reply.statusCode, method + ' ' + path).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  if (status >= 400) {
    expect(reply.headers['content-disposition']).toBeUndefined()
    expect(reply.headers['x-handoff-operation']).toBeUndefined()
    expect(reply.headers['content-type']).toContain('application/json')
    expect(reply.body).not.toMatch(/合成依据|核对甲步|核对乙步|attachmentToken|workflow\.json/)
  }
  return reply
}

async function denied(path: string, status: number, code: string, options: Options = {}) {
  const reply = await send(options.payload ? 'POST' : 'GET', path, status, options)
  expect(reply.json()).toMatchObject({ error: { code, retryable: false } })
}

async function write<T>(path: string, payload: object) {
  const patch = path.startsWith('/records/') || path.startsWith('/workflows/')
  const reply = await send(patch ? 'PATCH' : 'POST', path, patch || path.endsWith('/restore') ? 200 : 201,
    { payload, key: randomUUID() })
  return reply.json<T>()
}

async function scenario() {
  const steps: CreateWorkflow['steps'] = []
  for (const [i, body] of bodies.entries()) {
    const { recordId, version } = await write<RecordReceipt>('/records', { kind: 'note', body })
    steps.push({ id: randomUUID(), order: i + 1, action: actions[i]!, state: 'done', recordRefs: [{ recordId, version }] })
  }
  const target = await write<WorkflowReceipt>('/workflows', { question: '合成流程', steps })
  const reply = await send('POST', root + '/choices', 200, { payload: target })
  const menu: unknown = reply.json()
  if (!Check(handoffChoices, menu)) throw new Error('Invalid handoff menu')
  expect(menu.workflow.version).toBe(1)
  expect(menu.steps.map(step => step.order)).toEqual([1, 2])
  expect(menu.records).toHaveLength(2)
  expect(reply.body).not.toMatch(/合成依据|recordId|workflowId|revisionId/)
  return { target, steps }
}

async function history(target: WorkflowReceipt, items: HandoffResult[], user: User = f.alpha) {
  const reply = await send('POST', root + '/history', 200, { user, payload: target })
  expect(reply.json()).toStrictEqual({ items })
}

async function review(target: WorkflowReceipt, order: number | { all: number[] }) {
  const expected = typeof order === 'number' ? [order] : order.all
  const payload: HandoffPreviewRequest = { selection: typeof order === 'number' ? { ...target, steps: [order] } : target }
  const reply = await send('POST', root + '/preview', 200, { payload })
  const key = reply.headers['x-handoff-operation'], view: unknown = reply.json()
  if (!Check(id, key) || !Check(handoffPreview, view)) throw new Error('Missing handoff preview or operation')
  expect(reply.body).not.toContain(key)
  expect(reply.body).not.toMatch(/合成依据|attachmentToken|seal|workflowId|recordId/)
  expect(view.preview.stepOrders).toEqual(expected)
  expect(view.counts).toMatchObject({ steps: expected.length, records: expected.length, distinctRuns: 0 })
  const command: HandoffBuildRequest = {
    ...payload, selected: [], preview: view.preview.token, confirmed: true, allowMissing: false,
  }
  return { key, payload: command, view }
}

async function build(reviewed: Awaited<ReturnType<typeof review>>) {
  const { key, payload, view } = reviewed
  const reply = await send('POST', root, 201, { key, payload })
  const result: unknown = reply.json()
  if (!Check(handoffResult, result)) throw new Error('Invalid handoff result')
  expect(result).toMatchObject({ snapshotId: view.snapshotId, generatedAt: view.generatedAt, missing: 0 })
  expect(result.bytes).toBeGreaterThan(view.bytes)
  return result
}

async function archive(result: HandoffResult, user: User, inspect: (text: Map<string, string>) => void) {
  const { snapshotId, generatedAt, bytes, sha256 } = result
  const reply = await send('GET', download(snapshotId), 200, { user })
  expect(reply.headers['content-type']).toBe('application/zip')
  expect(reply.headers['content-disposition']).toBe('attachment; filename="an-genesis-' + snapshotId + '.zip"')
  expect(Number(reply.headers['content-length'])).toBe(bytes)
  expect(digest(reply.rawPayload)).toEqual({ bytes, sha256 })
  expect(inspectZip(reply.rawPayload, entries => {
    expect(entries.map(([path]) => path)).toEqual(handoffDocuments)
    const text = new Map(entries.map(([name, data]) => [name, Buffer.from(data).toString('utf8')] as const))
    expect(JSON.parse(text.get('manifest.json')!)).toMatchObject({ snapshotId, generatedAt })
    inspect(text)
    return true
  })).toBe(true)
  return reply.rawPayload
}

async function zip(result: HandoffResult, order: number, user: User = f.alpha) {
  return archive(result, user, text => {
    expect(JSON.parse(text.get('workflow.json')!)).toMatchObject({
      execution: { version: 1, records: [{ version: 1, body: bodies[order - 1] }] },
      steps: [{ order: 1, action: actions[order - 1] }],
    })
    expect(text.get('run.md')).toContain(bodies[order - 1]!)
    expect([...text.values()].join('\n')).not.toContain(bodies[2 - order]!)
  })
}

async function loginPeer(): Promise<User> {
  const login = await f.app.inject({ method: 'POST', url: '/api/v1/sessions', headers: { origin: f.origin }, payload: f.admin })
  expect(login.statusCode).toBe(200)
  const cookie = login.cookies[0]!
  return { cookie: cookie.name + '=' + cookie.value, csrf: String(login.headers['x-csrf-token']) }
}

test('D03 HTTP binds consent to one review, operation and login, and rechecks the downloader', phase(async () => {
  const { target } = await scenario()
  const peer = await loginPeer()
  const reviewed = await review(target, 1)
  const { key, payload, view } = reviewed
  const another = await review(target, 1)
  expect(another.key).not.toBe(key)
  expect(another.view.preview.token).not.toBe(payload.preview)
  for (const path of ['/choices', '/history']) await denied(root + path, 404, 'NOT_FOUND', { user: f.beta, payload: target })
  await denied(root + '/preview', 404, 'NOT_FOUND', { user: f.beta, payload: { selection: target } })
  await denied(download(view.snapshotId), 404, 'NOT_FOUND')
  await denied(root, 400, 'INVALID_INPUT', { payload })
  await denied(root, 400, 'INVALID_INPUT', { key, payload: { ...payload, confirmed: false } })
  await denied(root, 409, 'STALE_PREVIEW', { key, payload, user: f.beta })
  await denied(root, 409, 'STALE_PREVIEW', { key, payload, user: peer })
  await denied(root, 409, 'STALE_PREVIEW', { key: another.key, payload })
  await denied(root, 409, 'STALE_PREVIEW', { key, payload: { ...payload, selection: { ...target, steps: [2] } } })
  await history(target, [])
  const result = await build(reviewed)
  await zip(result, 1, peer)
  await denied(download(result.snapshotId), 404, 'NOT_FOUND', { user: f.beta })
  await send('POST', '/sessions/logout', 204, { user: peer })
  await denied(download(result.snapshotId), 401, 'SESSION_EXPIRED', { user: peer })
  await zip(result, 1)
}))

test('one operation creates one ZIP, two approved selections retain distinct immutable history after edits', phase(async () => {
  const { target, steps } = await scenario()
  const reviewed = await review(target, 1)
  const first = await build(reviewed)
  expect(await build(reviewed)).toStrictEqual(first)
  await denied(root, 409, 'OPERATION_REUSED', { key: reviewed.key, payload: { ...reviewed.payload, allowMissing: true } })
  await denied(root, 409, 'STALE_PREVIEW', { key: randomUUID(), payload: reviewed.payload })
  await history(target, [first])
  const original = await zip(first, 1)
  const second = await build(await review(target, 2))
  expect(second.snapshotId).not.toBe(first.snapshotId)
  expect(second.sha256).not.toBe(first.sha256)
  const other = await zip(second, 2)
  await history(target, [second, first])

  const pin = steps[0]!.recordRefs[0]!
  await write('/records/' + pin.recordId, { baseVersion: pin.version, changes: { body: '后来改写的正文' } })
  const next = await write<WorkflowReceipt>('/workflows/' + target.workflowId, {
    baseVersion: 1, changes: { question: '更新流程', steps: [{ ...steps[1]!, order: 1, action: '更新步骤' }] },
  })
  expect(next.version).toBe(2)
  await history(next, [])
  await history(target, [second, first])
  expect(await build(reviewed)).toStrictEqual(first)
  expect((await zip(first, 1)).equals(original)).toBe(true)
  expect((await zip(second, 2)).equals(other)).toBe(true)
}))

const revised = '生成期间修正的合成依据'
const reason = '同号另一会话补正甲步'
type Review = Awaited<ReturnType<typeof review>>

async function editDuringBuild(reviewed: Review, pin: { recordId: string, version: number }, peer: User) {
  return withConcurrentEdit(f.owner, () => build(reviewed), () =>
    send('PATCH', '/records/' + pin.recordId, 200, {
      user: peer, key: randomUUID(), payload: { baseVersion: pin.version, changes: { body: revised }, reason },
    }).then(reply => reply.json<RecordReceipt>()))
}

function fullZip(result: HandoffResult, review: Review, user: User) {
  const { code, version, asOf } = review.view.preview.workflow
  expect(version).toBe(review.payload.selection.version)
  const included = version === 1 ? bodies : [revised]
  const omitted = version === 1 ? [revised] : bodies
  return archive(result, user, text => {
    expect(JSON.parse(text.get('manifest.json')!)).toMatchObject({ asOf })
    const flow = JSON.parse(text.get('workflow.json')!)
    expect(flow).toMatchObject({ asOf, execution: { code, version } })
    expect(flow.steps).toHaveLength(included.length)
    expect(flow.execution.records).toHaveLength(included.length)
    const run = text.get('run.md')!, rows = text.get('runs.csv')!.split('\r\n').slice(1)
    expect(run).toContain(code + ' 第 ' + version + ' 版 · 数据截至 ' + asOf)
    expect(rows).toHaveLength(2 * included.length)
    for (const [i, body] of included.entries()) {
      // Package codes depend on the sorted pins, not on the order of steps.
      const step = flow.steps[i]
      expect(step).toMatchObject({ order: i + 1, action: actions[i], records: [expect.any(String)] })
      expect(flow.execution.records).toContainEqual(expect.objectContaining({ code: step.records[0], version, body }))
      expect(run).toContain(step.records[0] + ' 第 ' + version + ' 版')
      expect(run).toContain(body)
      expect(run).toContain(actions[i]!)
      const prefix = ',"' + code + '",' + version + ',"' + asOf + '",,"' + step.records[0] + '",'
      expect(rows.some(row => row.startsWith('"记录"' + prefix + version + ',') && row.includes(body))).toBe(true)
      expect(rows.some(row => row.startsWith('"步骤"' + prefix) && row.includes(actions[i]!))).toBe(true)
    }
    for (const body of omitted) expect([...text.values()].join('\n')).not.toContain(body)
  })
}

test('D03 an edit arriving during a full build stays out of its snapshot and requires a new pin', phase(async () => {
  const { target, steps } = await scenario()
  const peer = await loginPeer()
  const pin = steps[0]!.recordRefs[0]!
  const one = await review(target, { all: [1, 2] })
  const [first, edited] = await editDuringBuild(one, pin, peer)
  expect(edited).toMatchObject({ recordId: pin.recordId, version: 2 })
  const revisions = await send('GET', '/records/' + pin.recordId + '/revisions', 200)
  expect(revisions.json<{ items: unknown[] }>().items).toMatchObject([
    { version: 1, snapshot: { ...pin, body: bodies[0] } },
    { version: 2, revisionId: edited.revisionId, reason, snapshot: { ...edited, body: revised } },
  ])
  const original = await fullZip(first, one, peer)
  const next = await write<WorkflowReceipt>('/workflows/' + target.workflowId, {
    baseVersion: target.version, changes: { question: '改用修正后的甲步', steps: [{
      ...steps[0]!, recordRefs: [{ recordId: edited.recordId, version: edited.version }],
    }] },
  })
  expect(next).toEqual({ workflowId: target.workflowId, version: 2 })
  await history(next, [])
  const two = await review(next, { all: [1] })
  const second = await build(two)
  expect(second.snapshotId).not.toBe(first.snapshotId)
  expect(second.sha256).not.toBe(first.sha256)
  const updated = await fullZip(second, two, peer)
  await history(target, [first], peer)
  await history(next, [second], peer)
  expect(await build(one)).toStrictEqual(first)
  expect(await build(two)).toStrictEqual(second)
  for (const item of [first, second]) await denied(download(item.snapshotId), 404, 'NOT_FOUND', { user: f.beta })

  // Only v1 still references the retired step. Its hidden pin must not
  // revoke v2, nor may v2's visibility confer access to the older ZIP.
  const retired = steps[1]!.recordRefs[0]!
  const preview = (await send('POST', '/trash/preview', 200, {
    payload: { kind: 'record', id: retired.recordId, version: retired.version },
  })).json<TrashPreview>()
  expect(preview.counts).toMatchObject({ activeWorkflows: 0, historicalWorkflows: 1 })
  const moved = await write<TrashEntry>('/trash', { preview, confirm: true })
  await denied(root + '/history', 404, 'NOT_FOUND', { user: peer, payload: target })
  await denied(download(first.snapshotId), 404, 'NOT_FOUND', { user: peer })
  await denied(root, 404, 'NOT_FOUND', { key: one.key, payload: one.payload })
  await history(next, [second], peer)
  expect((await fullZip(second, two, peer)).equals(updated)).toBe(true)
  await write('/trash/' + moved.trashId + '/restore', { confirm: true })
  await history(target, [first])
  expect((await fullZip(first, one, f.alpha)).equals(original)).toBe(true)
  await send('POST', '/sessions/logout', 204, { user: peer })
}))

test('a hidden workflow pin blocks history, replay and both selection downloads until restored', phase(async () => {
  const { target, steps } = await scenario()
  const one = await review(target, 1), first = await build(one)
  const original = await zip(first, 1)
  const two = await review(target, 2), second = await build(two)
  const other = await zip(second, 2)
  const next = await write<WorkflowReceipt>('/workflows/' + target.workflowId, {
    baseVersion: 1, changes: { question: '仅保留乙步', steps: [{ ...steps[1]!, order: 1 }] },
  })
  const pin = steps[0]!.recordRefs[0]!
  const preview = (await send('POST', '/trash/preview', 200, { payload: { kind: 'record', id: pin.recordId, version: 1 } }))
    .json<TrashPreview>()
  expect(preview.counts).toMatchObject({ activeWorkflows: 0, historicalWorkflows: 1 })
  const moved = await write<TrashEntry>('/trash', { preview, confirm: true })
  await history(next, [])
  await denied(root + '/history', 404, 'NOT_FOUND', { payload: target })
  for (const request of [one, two]) {
    await denied(download(request.view.snapshotId), 404, 'NOT_FOUND')
    await denied(root, 404, 'NOT_FOUND', { key: request.key, payload: request.payload })
  }
  await write('/trash/' + moved.trashId + '/restore', { confirm: true })
  await history(target, [second, first])
  expect((await zip(first, 1)).equals(original)).toBe(true)
  expect((await zip(second, 2)).equals(other)).toBe(true)
}))
