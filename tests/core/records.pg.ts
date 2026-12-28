import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { TraceSnapshot } from '../../contracts/trace.ts'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { RecordDetail, RecordReceipt, SourceRef } from '../../contracts/records.ts'
import { projectProcess } from '../../server/src/exports/process-projection.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type Browser = Fixture['alpha']
type Options = { actor?: Browser, key?: string, payload?: object }
let fixture: Fixture
let second: Browser

beforeAll(async () => {
  fixture = await sourceFixture()
  const login = await fixture.app.inject({
    method: 'POST', url: '/api/v1/sessions', headers: { origin: fixture.origin }, payload: fixture.admin,
  })
  expect(login.statusCode).toBe(200)
  const cookie = login.cookies[0]!
  second = {
    cookie: cookie.name + '=' + cookie.value, csrf: String(login.headers['x-csrf-token']),
    spaceId: fixture.alpha.spaceId,
  }
  expect(second.cookie !== fixture.alpha.cookie).toBe(true)
})
afterAll(async () => { await fixture?.close() })

async function send(method: 'GET' | 'POST' | 'PATCH' | 'PUT', path: string, status: number, options: Options = {}) {
  const { actor = fixture.alpha, key = randomUUID(), payload } = options
  const reply = await fixture.app.inject({
    method, url: '/api/v1' + path,
    headers: {
      origin: fixture.origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
      ...(method === 'PUT' ? { 'content-type': 'application/octet-stream' } : {}),
      ...(method !== 'GET' && key ? { 'idempotency-key': key } : {}),
    },
    ...(payload ? { payload } : {}),
  })
  expect(reply.statusCode, method + ' ' + path).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  if (status >= 400) {
    const error = reply.json<{ error: { code: string, requestId: string } }>().error
    expect(typeof error?.code).toBe('string')
    expect(typeof error?.requestId).toBe('string')
  }
  return reply
}

async function source(text: string, actor = fixture.alpha): Promise<SourceRef> {
  const reply = await send('POST', '/sources', 201, { actor, payload: { kind: 'text', text } })
  const { sourceId, version } = reply.json<SourceReceipt>()
  return { sourceId, version }
}

async function create(payload: object, options: Options = {}) {
  return (await send('POST', '/records', 201, { ...options, payload })).json<RecordReceipt>()
}

async function patch(id: string, payload: object, options: Options = {}) {
  return (await send('PATCH', '/records/' + id, 200, { ...options, payload })).json<RecordReceipt>()
}

async function detail(id: string, actor = fixture.alpha) {
  return (await send('GET', '/records/' + id, 200, { actor })).json<RecordDetail>()
}

async function history(id: string, actor = fixture.alpha) {
  const reply = await send('GET', '/records/' + id + '/revisions', 200, { actor })
  return reply.json<{ items: {
    revisionId: string, version: number, snapshot: RecordDetail, reason: string | null, evidence: SourceRef[],
  }[] }>().items
}

test('pinned K3 history retains appended events and counts two distinct runs after a later edit in another session', async () => {
  const input = { kind: 'experiment', body: '合成历史', execution: 'running', confirmExecution: true }
  const a = await create(input)
  const b = await create(input)
  const event = { kind: 'measurement', occurred: { localDate: null, precision: 'unknown' }, body: '−1.27 V' }
  await patch(a.recordId, { baseVersion: 1, changes: { event } })
  await patch(a.recordId, { baseVersion: 2, changes: { body: '中间版本' } })
  await patch(a.recordId, { baseVersion: 3, changes: { execution: 'ended', body: '已结束' } })
  const revisions = await history(a.recordId)
  const other = await detail(b.recordId)
  const asOf = new Date().toISOString()
  await patch(a.recordId, { baseVersion: 4, changes: { body: '后续未选择的编辑' } }, { actor: second })
  const denied = await send('GET', '/records/' + a.recordId + '/revisions', 404, { actor: fixture.beta })
  expect(denied.body).not.toContain(event.body)

  const selected = {
    scope: 'workflow' as const, code: 'WF-03', version: 1, asOf, title: '合成历史', question: '是否复测？',
    steps: [{ state: 'done' as const, action: '回顾', records: ['E-02', 'E-04', 'E-05'] }],
  }
  const rows = new Map([
    ['E-04', revisions[3]!.snapshot], ['E-02', revisions[1]!.snapshot], ['E-05', other],
  ])
  const snapshot = projectProcess(selected, rows, [])
  expect(snapshot).toMatchObject({ distinctRunCount: 2, records: [
    { version: 4, body: '已结束', events: [event] },
    { version: 2, body: input.body, events: [event] },
    { version: 1, events: [] },
  ] })
  for (const value of ['后续未选择的编辑', '中间版本', a.recordId, a.runId!, b.recordId, b.runId!]) {
    expect(JSON.stringify(snapshot)).not.toContain(value)
  }
  rows.set('E-05', { ...other, runId: a.runId! })
  expect(() => projectProcess(selected, rows, [])).toThrow('INVALID_PROCESS_INPUT')
  expect((await detail(b.recordId)).runId).toBe(b.runId)
})

async function list(actor = fixture.alpha) {
  return (await send('GET', '/records', 200, { actor })).json<{ items: RecordDetail[], distinctRunCount: number }>()
}

test('three simultaneous creates and repeated updates each commit exactly one revision and one run', async () => {
  const before = await list()
  const key = randomUUID()
  const input = { kind: 'experiment', body: '合成实验', execution: 'running', confirmExecution: true }
  const [first, next, retry] = await Promise.all([
    create(input, { key }), create(input, { key, actor: second }), create(input, { key }),
  ])
  expect(first).toEqual(next)
  expect(retry).toEqual(first)
  expect(first.version).toBe(1)
  expect(first.runId).toBeTruthy()
  const change = { baseVersion: 1, changes: { body: '追加观测' }, reason: '补记' }
  const editKey = randomUUID()
  const [update, replay] = await Promise.all([
    patch(first.recordId, change, { key: editKey }),
    patch(first.recordId, change, { key: editKey, actor: second }),
  ])
  expect(update).toEqual(replay)
  expect(update.version).toBe(2)
  expect(update.runId).toBe(first.runId)
  expect(update.revisionId).not.toBe(first.revisionId)
  expect(await create(input, { key })).toEqual(first)
  const reused = await send('POST', '/records', 409, { key, payload: { ...input, body: '另一份' } })
  expect(reused.json()).toMatchObject({ error: { code: 'OPERATION_REUSED' } })
  const after = await list()
  expect(after.items).toHaveLength(before.items.length + 1)
  expect(after.distinctRunCount).toBe(before.distinctRunCount + 1)
  expect((await history(first.recordId)).map(r => r.revisionId)).toEqual([first.revisionId, update.revisionId])
})

test('two web sessions racing on one version receive a conflict with both snapshots and can merge explicitly', async () => {
  const initial = await create({ kind: 'note', body: '原文 −1.40 V' })
  const id = initial.recordId
  const base = await detail(id)
  const bodies = ['甲端 −1.45 V', '乙端 −1.50 V']
  const attempts = [fixture.alpha, second].map((actor, i) => ({
    headers: {
      origin: fixture.origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf, 'idempotency-key': randomUUID(),
    },
    payload: { baseVersion: 1, changes: { body: bodies[i]! }, reason: '重新核实' },
  }))
  const replies = await Promise.all(attempts.map(input => fixture.app.inject({
    method: 'PATCH', url: '/api/v1/records/' + id, ...input,
  })))
  expect(replies.map(r => r.statusCode).sort()).toEqual([200, 409])
  const winner = replies.findIndex(r => r.statusCode === 200)
  const saved = replies[winner]!.json<RecordReceipt>()
  const current = await detail(id, second)
  expect(current).toMatchObject({ version: 2, body: bodies[winner] })
  const conflict = replies[1 - winner]!
  expect(conflict.headers['cache-control']).toBe('no-store')
  expect(conflict.json()).toMatchObject({ error: { code: 'VERSION_CONFLICT', details: {
    targetId: id, baseVersion: 1, currentVersion: 2, base, current, actions: expect.any(Array),
  } } })
  expect(await history(id)).toHaveLength(2)
  const merged = bodies.join('\n')
  const resolution = await patch(id, {
    baseVersion: 2, changes: { body: merged }, reason: '保留两方说法',
  }, { actor: second })
  const original = attempts[winner]!
  expect(await patch(id, original.payload, { key: original.headers['idempotency-key'] })).toEqual(saved)
  expect((await detail(id)).body).toBe(merged)
  const revisions = await history(id, second)
  expect(revisions.map(r => r.revisionId)).toEqual([initial.revisionId, saved.revisionId, resolution.revisionId])
  expect(revisions.map(r => r.version)).toEqual([1, 2, 3])
  expect(revisions.map(r => r.snapshot.body)).toEqual([base.body, current.body, merged])
  expect(revisions[2]!.reason).toBe('保留两方说法')
})

test('locators follow the specified source version and count Unicode code points, not UTF-16 units', async () => {
  const text = '甲🧪乙'
  const ref = await source(text)
  await send('POST', '/sources/' + ref.sourceId + '/versions', 201, {
    payload: { baseVersion: 1, change: { kind: 'derive', source: { kind: 'text', text: '短' } } },
  })
  const range = (start: number, end: number, version = 1) =>
    ({ ...ref, version, locator: { kind: 'text', start, end } })
  const sourceRefs = [range(1, 2)]
  const created = await create({ kind: 'note', body: '🧪', sourceRefs })
  expect((await detail(created.recordId)).sourceRefs).toEqual(sourceRefs)
  const path = '/records/' + created.recordId
  for (const invalid of [range(1, 1), range(2, 1), range(0, text.length), range(1, 2, 2)]) {
    await send('PATCH', path, 400, { payload: { baseVersion: 1, changes: { sourceRefs: [invalid] } } })
  }
  const changed = [range(0, 3)]
  await patch(created.recordId, { baseVersion: 1, changes: { sourceRefs: changed }, evidence: sourceRefs })
  const revisions = await history(created.recordId)
  expect(revisions.map(r => r.snapshot.sourceRefs)).toEqual([sourceRefs, changed])
  expect(revisions.map(r => r.evidence)).toEqual([[], sourceRefs])
})

test('reordering sources and editing one section preserves the prior order, body and untouched sections', async () => {
  const a = await source('第一份合成原件')
  const b = await source('第二份合成原件')
  const initial = {
    kind: 'experiment', body: '原话保留', sourceRefs: [a, b],
    sections: { observation: '有气泡', interpretation: '原因待核实' },
  }
  const { recordId } = await create(initial)
  const changes = { sourceRefs: [b, a], sections: { interpretation: '决定复测' } }
  await patch(recordId, { baseVersion: 1, changes, reason: '核对原件顺序' })
  const revisions = await history(recordId, second)
  expect(revisions).toHaveLength(2)
  expect(revisions[0]!.snapshot).toMatchObject(initial)
  expect(revisions[1]!.snapshot).toMatchObject({
    body: initial.body, sourceRefs: changes.sourceRefs, sections: { observation: '有气泡', interpretation: '决定复测' },
  })
  expect(await detail(recordId)).toEqual(revisions[1]!.snapshot)
})

test('a plan only starts after confirmation and keeps its run and local times across midnight', async () => {
  const before = await list()
  const planned = await create({ kind: 'plan', body: '拟执行', execution: 'planned' })
  expect(planned.runId).toBeUndefined()
  expect((await list()).distinctRunCount).toBe(before.distinctRunCount)
  const path = '/records/' + planned.recordId
  await send('PATCH', path, 400, { payload: { baseVersion: 1, changes: { execution: 'running' } } })
  const start = { precision: 'minute', localDate: '2026-12-31', localTime: '23:59', zone: 'Asia/Shanghai' }
  const end = { ...start, localDate: '2027-01-01', localTime: '00:01' }
  const running = await patch(planned.recordId, {
    baseVersion: 1, changes: { occurred: start, execution: 'running', confirmExecution: true },
  })
  expect(running.runId).toBeTruthy()
  await send('PATCH', path, 400, { payload: { baseVersion: 2, changes: { execution: 'cancelled' } } })
  const payload = Buffer.from('synthetic,1\n')
  const reserved = await send('POST', '/sources', 201, { payload: { kind: 'managed', files: [{
    localFileId: randomUUID(), name: '次日.csv', mediaType: 'text/csv', bytes: payload.length,
    sha256: createHash('sha256').update(payload).digest('hex'),
  }] } })
  const { sourceId, version, files } = reserved.json<SourceReceipt>()
  const event = { kind: 'return', occurred: end, body: '次日回传', sourceRefs: [{ sourceId, version }] }
  const finish = { baseVersion: 2, changes: { execution: 'ended', event }, reason: '次日结束' }
  const key = randomUUID()
  const missing = await send('PATCH', path, 409, { payload: finish, key })
  expect(missing.json()).toMatchObject({ error: { code: 'ATTACHMENT_MISSING' } })
  expect(await detail(planned.recordId)).toMatchObject({ version: 2, execution: 'running', events: [] })
  await send('PUT', '/sources/' + sourceId + '/files/' + files[0]!.fileId, 200, { payload })
  const ended = await patch(planned.recordId, finish, { key })
  expect(await patch(planned.recordId, finish, { key, actor: second })).toEqual(ended)
  expect(ended.runId).toBe(running.runId)
  const revisions = await history(planned.recordId)
  expect(revisions).toHaveLength(3)
  expect(revisions[1]!.snapshot).toMatchObject({ occurred: start, execution: 'running', runId: running.runId })
  expect(revisions[2]!.snapshot).toMatchObject({ occurred: start, execution: 'ended', runId: running.runId, events: [event] })
  const persisted = await fixture.owner.query(`
    SELECT e.occurred, s.source_id, s.source_version FROM events e
    JOIN record_sources s USING (space_id, revision_id)
    WHERE e.revision_id=$1 AND s.usage='event'`, [ended.revisionId])
  expect(persisted.rows).toEqual([{ occurred: end, source_id: sourceId, source_version: version }])
  expect((await list()).distinctRunCount).toBe(before.distinctRunCount + 1)
})

test('unknown and day-only dates retain their precision, impossible dates leave no revisions', async () => {
  const occurred = { precision: 'unknown', localDate: null }
  const { recordId } = await create({ kind: 'note', body: '无日期历史笔记', occurred })
  expect((await detail(recordId)).occurred).toEqual(occurred)
  const day = { precision: 'day', localDate: '2024-02-29' }
  for (const invalid of [
    { ...day, localDate: '2026-02-29' }, { ...day, localTime: '01:00' }, { ...day, zone: 'Asia/Unknown' },
    { ...day, precision: 'minute', localTime: '24:15' }, { ...occurred, localDate: day.localDate },
  ]) {
    await send('PATCH', '/records/' + recordId, 400, { payload: { baseVersion: 1, changes: { occurred: invalid } } })
  }
  await patch(recordId, { baseVersion: 1, changes: { occurred: day } })
  expect((await history(recordId)).map(r => r.snapshot.occurred)).toEqual([occurred, day])
})

test('cross-account reads, stale edits, history, source links and evidence reveal no private data', async () => {
  const marker = '甲方合成私有内容'
  const ref = await source(marker)
  const { recordId } = await create({ kind: 'note', body: marker, sourceRefs: [ref] })
  await patch(recordId, { baseVersion: 1, changes: { body: marker + '二版' } })
  const actor = fixture.beta
  const path = '/records/' + recordId
  const edit = { baseVersion: 1, changes: { body: '不应生效' } }
  const foreign = await source('乙方证据', actor)
  const denied = [
    await send('GET', path, 404, { actor }),
    await send('GET', path + '/revisions', 404, { actor }),
    await send('PATCH', path, 404, { actor, payload: edit }),
    await send('POST', '/records', 404, { actor, payload: { kind: 'note', body: '跨号', sourceRefs: [ref] } }),
    await send('POST', '/records', 404, { actor, payload: { kind: 'note', body: '跨号', relatedIds: [recordId] } }),
    await send('PATCH', path, 404, { payload: { baseVersion: 2, changes: { sourceRefs: [foreign] } } }),
    await send('PATCH', path, 404, { payload: { ...edit, baseVersion: 2, evidence: [foreign] } }),
  ]
  for (const reply of denied) {
    expect(reply.json()).toMatchObject({ error: { code: 'NOT_FOUND' } })
    expect(reply.body.includes(marker)).toBe(false)
  }
  expect((await list(actor)).items.some(row => row.recordId === recordId)).toBe(false)
  expect(await history(recordId)).toHaveLength(2)
  expect(await detail(recordId)).toMatchObject({ body: marker + '二版', sourceRefs: [ref] })
})

test('two experiments, a discussion and a reservation share evidence but account for only two runs', async () => {
  // No other test creates a record in beta.
  const actor = fixture.beta
  const sourceRefs = [await source('合成纸本：两次独立观测、一次讨论及预约', actor)]
  const created = []
  for (const input of [
    { kind: 'experiment', body: '甲组', execution: 'ended', confirmExecution: true },
    { kind: 'experiment', body: '乙组', execution: 'aborted', confirmExecution: true },
    { kind: 'discussion', body: '讨论' }, { kind: 'reservation', body: '预约' },
  ]) created.push(await create({ ...input, sourceRefs }, { actor }))
  const { items, distinctRunCount } = await list(actor)
  expect(items.map(r => r.recordId).sort()).toEqual(created.map(r => r.recordId).sort())
  expect(distinctRunCount).toBe(2)
  const runs = items.filter(item => item.runId)
  expect(runs).toHaveLength(2)
  expect(new Set(runs.map(row => row.runId)).size).toBe(2)
  expect(runs.every(row => row.kind === 'experiment')).toBe(true)
  for (const row of items) expect((await detail(row.recordId, actor)).sourceRefs).toEqual(sourceRefs)
})

test('ownership, operation keys, CSRF and execution boundaries are enforced before writing', async () => {
  const before = await list()
  const input = { kind: 'experiment', body: '未确认' }
  await send('POST', '/records', 400, { payload: input, key: '' })
  await send('POST', '/records', 403, { payload: input, actor: { ...fixture.alpha, csrf: fixture.beta.csrf } })
  for (const payload of [
    { ...input, spaceId: fixture.beta.spaceId },
    ...['running', 'ended', 'aborted'].map(execution => ({ ...input, execution })),
    ...['reservation', 'discussion', 'note'].map(kind => ({ ...input, kind, execution: 'ended', confirmExecution: true })),
  ]) await send('POST', '/records', 400, { payload })
  const after = await list()
  expect(after.items.length).toBe(before.items.length)
  expect(after.distinctRunCount).toBe(before.distinctRunCount)
})

test('source trace keeps only explicit, visible revision pins, even after editing the note', async () => {
  const ref = await source('PRIVATE_SYNTHETIC_TEXT')
  const first = { ...ref, locator: { kind: 'text', start: 0, end: 3 } }
  const last = { ...ref, locator: { kind: 'text', start: 3, end: 6 } }
  const { recordId } = await create({ kind: 'note', body: 'PRIVATE_NOTE', sourceRefs: [first, last] })
  await patch(recordId, { baseVersion: 1, changes: { sourceRefs: [] } })
  const pin = { kind: 'source', id: ref.sourceId, version: ref.version }
  const note = { kind: 'record', id: recordId, version: 1 }
  const path = '/trace/source/' + ref.sourceId + '?version=1'
  const graph = (await send('GET', path, 200)).json<TraceSnapshot>()
  expect(graph.edges).toEqual([expect.objectContaining({ from: note, to: pin, role: '记录引用' })])
  expect(graph.nodes).toHaveLength(2)
  expect(JSON.stringify(graph)).not.toMatch(/PRIVATE_|locator/)
  const old = '/trace/record/' + recordId + '?version='
  expect((await send('GET', old + 1, 200)).json().edges).toEqual(graph.edges)
  expect((await send('GET', old + 2, 200)).json().edges).toEqual([])
  await send('GET', path, 404, { actor: fixture.beta })
  const target = { ...note, version: 2 }
  const preview = (await send('POST', '/trash/preview', 200, { payload: target })).json()
  const { trashId } = (await send('POST', '/trash', 201, { payload: { preview, confirm: true } })).json()
  try {
    const visible = (await send('GET', path, 200)).json<TraceSnapshot>()
    expect(visible.edges).toEqual([])
    expect(visible.nodes).toHaveLength(1)
    await send('GET', old + 1, 404)
  } finally {
    await send('POST', '/trash/' + trashId + '/restore', 200, { payload: { confirm: true } })
  }
  expect((await send('GET', path, 200)).json()).toEqual(graph)
})
