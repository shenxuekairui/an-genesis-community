import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { RecordDetail, RecordReceipt } from '../../contracts/records.ts'
import { isWorkflowDetail, type CreateWorkflow, type WorkflowDetail, type WorkflowReceipt } from '../../contracts/workflows.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { pinnedMarkdown } from '../../server/src/exports/pinned-markdown.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type Browser = Fixture['alpha']
type Options = { actor?: Browser, key?: string, payload?: object }
let fixture: Fixture
let second: Browser
async function markdown(target: Parameters<typeof pinnedMarkdown>[1], browser = fixture.alpha) {
  return authorized(fixture.pool, browser.cookie.split('=')[1]!, 'web', async (db, actor) => {
    await enterBusiness(db)
    return pinnedMarkdown({ db, actor, storage: fixture.storage }, target)
  })
}

const empty = { question: '为什么两次读数不同？', steps: [] }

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

async function send(method: 'GET' | 'POST' | 'PATCH', path: string, status: number | number[], options: Options = {}) {
  const { actor = fixture.alpha, key = randomUUID(), payload } = options
  const reply = await fixture.app.inject({
    method, url: '/api/v1' + path,
    headers: {
      origin: fixture.origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
      ...(method !== 'GET' && key ? { 'idempotency-key': key } : {}),
    },
    ...(payload ? { payload } : {}),
  })
  expect([status].flat(), method + ' ' + path).toContain(reply.statusCode)
  expect(reply.headers['cache-control']).toBe('no-store')
  if (reply.statusCode >= 400) {
    expect(reply.json()).toMatchObject({ error: { code: expect.any(String), requestId: expect.any(String) } })
  }
  return reply
}

async function create(payload: CreateWorkflow, options: Options = {}) {
  const saved = (await send('POST', '/workflows', 201, { ...options, payload })).json<WorkflowReceipt>()
  expect(saved).toEqual({ workflowId: expect.any(String), version: 1 })
  return saved
}

async function read(path: string, actor = fixture.alpha) {
  const detail = (await send('GET', path, 200, { actor })).json<WorkflowDetail>()
  expect(isWorkflowDetail(detail)).toBe(true)
  return detail
}

async function record(actor = fixture.alpha) {
  const payload = {
    kind: 'experiment', body: '合成观测', execution: 'running', confirmExecution: true,
    occurred: { precision: 'day', localDate: '2024-02-29' },
  }
  const { recordId, version } = (await send('POST', '/records', 201, { actor, payload })).json<RecordReceipt>()
  return { recordId, version }
}

test('a question alone is replayable across sessions and an operation binds the content and route', async () => {
  const key = randomUUID()
  const [first, retry] = await Promise.all([create(empty, { key }), create(empty, { key, actor: second })])
  expect(retry).toEqual(first)
  const path = '/workflows/' + first.workflowId
  const base = await read(path, second)
  expect(base).toEqual({ ...first, ...empty, code: expect.any(String), title: empty.question, gaps: [], todos: [] })
  const different = await send('POST', '/workflows', 409, { key, payload: { ...empty, title: '另一问题' } })
  expect(different.json()).toMatchObject({ error: { code: 'OPERATION_REUSED' } })
  const editKey = randomUUID()
  const payload = { baseVersion: 1, changes: { ...empty, title: '修改标题' } }
  const edits = await Promise.all([fixture.alpha, second].map(actor =>
    send('PATCH', path, 200, { key: editKey, actor, payload })))
  for (const reply of edits) expect(reply.json()).toEqual({ ...first, version: 2 })
  const other = '/workflows/' + (await create(empty)).workflowId
  const wrongTarget = await send('PATCH', other, 409, { key: editKey, payload })
  expect(wrongTarget.json()).toMatchObject({ error: { code: 'OPERATION_REUSED' } })
  expect((await read(other)).version).toBe(1)
  expect(await create(empty, { key })).toEqual(first)
  expect(await read(path + '?version=1')).toEqual(base)
  expect(await read(path)).toEqual({ ...base, version: 2, title: '修改标题' })
  await send('GET', path + '?version=3', 404)
})

test('reordering preserves step identities, repeated pins, version order and the original run and date', async () => {
  const pin = await record()
  const target = '/records/' + pin.recordId
  const original = (await send('GET', target, 200)).json<RecordDetail>()
  const change = (baseVersion: number) => send('PATCH', target, 200, {
    actor: second, payload: { baseVersion, changes: { body: '后续修订 ' + baseVersion } },
  })
  await change(1)
  const first = { id: randomUUID(), order: 1, action: '比较', state: 'done' as const, recordRefs: [{ ...pin, version: 2 }, pin] }
  const next = { id: randomUUID(), order: 2, action: '核查', state: 'planned' as const, recordRefs: [pin], next: '复测' }
  const input = { ...empty, title: '重排 🧪', steps: [first, next], gaps: ['缺图', '缺图'], todos: ['补图'] }
  const saved = await create(input)
  const path = '/workflows/' + saved.workflowId
  const base = await read(path)
  expect(base).toEqual({ ...input, ...saved, code: base.code })
  const selection = { scope: 'workflow' as const, id: saved.workflowId, version: 1 }
  const beforeEdit = await markdown(selection)
  expect(beforeEdit.snapshot).toMatchObject({ distinctRunCount: 1, records: [
    { version: 1, body: original.body }, { version: 2, body: '后续修订 1' },
  ] })
  expect(beforeEdit.markdown).toContain('合成观测')
  expect(beforeEdit.markdown).toContain('后续修订 1')
  expect(beforeEdit.markdown).not.toContain(pin.recordId)
  await change(2)
  const steps = [{ ...next, order: 1 }, { ...first, order: 2 }]
  const payload = { baseVersion: 1, changes: { ...input, steps } }
  expect((await send('PATCH', path, 200, { payload })).json()).toEqual({ ...saved, version: 2 })
  expect(await read(path + '?version=1', second)).toEqual(base)
  expect(await read(path, second)).toEqual({ ...base, steps, version: 2 })
  expect(await markdown(selection, second)).toEqual(beforeEdit)
  const after = await markdown({ ...selection, version: 2 })
  expect(after.snapshot.distinctRunCount).toBe(1)
  expect(after.markdown).toContain('步骤 1：核查')
  expect(after.markdown).not.toContain('后续修订 2')
  await expect(markdown(selection, fixture.beta)).rejects.toMatchObject({ status: 404 })
  await expect(markdown({ ...selection, version: 3 })).rejects.toMatchObject({ status: 404 })
  expect((await send('GET', target, 200)).json()).toMatchObject({
    version: 3, occurred: original.occurred, runId: original.runId, body: '后续修订 2',
  })
})

test('a single pinned record renders only the selected code points after later edits', async () => {
  const source = (await send('POST', '/sources', 201, {
    payload: { kind: 'text', text: '甲🧪可见禁止外显' },
  })).json<{ sourceId: string }>()
  const ref = { sourceId: source.sourceId, version: 1, locator: { kind: 'text', start: 1, end: 4 } }
  const saved = (await send('POST', '/records', 201, {
    payload: { kind: 'note', body: '原始记录', sourceRefs: [ref] },
  })).json<RecordReceipt>()
  await send('PATCH', '/records/' + saved.recordId, 200, {
    payload: { baseVersion: 1, changes: { body: '新正文', sourceRefs: [] } },
  })
  const selection = { scope: 'record' as const, id: saved.recordId, version: 1 }
  const view = await markdown(selection)
  for (const text of ['原始记录', '🧪可见']) expect(view.markdown).toContain(text)
  for (const text of ['甲', '禁止外显', '新正文', source.sourceId, saved.recordId, saved.revisionId]) {
    expect(view.markdown).not.toContain(text)
  }
  await expect(markdown(selection, fixture.beta)).rejects.toMatchObject({ status: 404 })
  await expect(markdown({ ...selection, version: 0 })).rejects.toThrow('INVALID_PROCESS_INPUT')
})

test('a stale edit reports both authorized snapshots and replaying the winner cannot overwrite a later revision', async () => {
  const { workflowId } = await create(empty)
  const path = '/workflows/' + workflowId
  const base = await read(path)
  const attempts = [fixture.alpha, second].map((actor, i) => ({
    actor, key: randomUUID(), payload: { baseVersion: 1, changes: { ...empty, title: '标题 ' + i } },
  }))
  const replies = await Promise.all(attempts.map(options => send('PATCH', path, [200, 409], options)))
  expect(replies.map(reply => reply.statusCode).sort()).toEqual([200, 409])
  const winner = replies.findIndex(reply => reply.statusCode === 200)
  const current = await read(path)
  expect(current).toEqual({ ...base, version: 2, title: attempts[winner]!.payload.changes.title })
  expect(replies[1 - winner]!.json()).toMatchObject({ error: { code: 'VERSION_CONFLICT', details: {
    targetId: workflowId, baseVersion: 1, currentVersion: 2, base, current, actions: expect.any(Array),
  } } })
  const changes = { ...empty, title: '两端共同确认' }
  await send('PATCH', path, 200, { payload: { baseVersion: 2, changes } })
  const replay = await send('PATCH', path, 200, attempts[winner]!)
  expect(replay.json()).toEqual({ workflowId, version: 2 })
  expect(await read(path + '?version=2')).toEqual(current)
  expect(await read(path)).toEqual({ ...base, ...changes, version: 3 })
})

test('foreign workflows and mixed-space or absent revisions are not readable even as conflict details', async () => {
  const key = randomUUID()
  const actor = fixture.beta
  const local = await record()
  const foreign = await record(actor)
  const secret = '仅乙空间可见的合成内容'
  const step = { id: randomUUID(), order: 1, action: '汇总', state: 'done' as const, recordRefs: [foreign] }
  const other = await create({ question: secret, steps: [step] }, { actor, key })
  const mine = await create(empty, { key })
  expect(mine.workflowId).not.toBe(other.workflowId)
  const path = '/workflows/' + other.workflowId
  const ownPath = '/workflows/' + mine.workflowId
  const before = await read(ownPath)
  const denied = [
    await send('GET', path, 404), await send('GET', path + '?version=1', 404),
    await send('PATCH', path, 404, { payload: { baseVersion: 2, changes: empty } }),
    await send('PATCH', path, 404, { payload: { baseVersion: 1, changes: empty } }),
  ]
  for (const pin of [foreign, { ...local, version: 2 }]) {
    const changes = { ...empty, steps: [{ ...step, recordRefs: [local, pin] }] }
    denied.push(await send('POST', '/workflows', 404, { payload: changes }))
    denied.push(await send('PATCH', ownPath, 404, { payload: { baseVersion: 1, changes } }))
  }
  for (const reply of denied) {
    expect(reply.json()).toMatchObject({ error: { code: 'NOT_FOUND' } })
    for (const value of [secret, other.workflowId, foreign.recordId, local.recordId]) expect(reply.body).not.toContain(value)
  }
  expect(await read(ownPath)).toEqual(before)
  expect(await read(path, actor)).toMatchObject({ ...other, question: secret, steps: [step] })
})

test('invalid input cannot create a revision or silently fall back to reading the live head', async () => {
  const path = '/workflows/' + (await create(empty)).workflowId
  const base = await read(path)
  const pin = await record()
  const step = { id: randomUUID(), order: 1, action: '记录', state: 'done', recordRefs: [pin] }
  for (const changes of [
    { ...empty, question: '  ' }, { ...empty, spaceId: fixture.beta.spaceId }, { ...empty, title: '值\u0000' },
    { ...empty, steps: [step, { ...step, order: 2 }] }, { ...empty, steps: [{ ...step, order: 2 }] },
    { ...empty, steps: [{ ...step, recordRefs: [pin, pin] }] }, { ...empty, steps: [{ ...step, next: '\ud800' }] },
  ]) {
    await send('POST', '/workflows', 400, { payload: changes })
    await send('PATCH', path, 400, { payload: { baseVersion: 1, changes } })
  }
  await send('POST', '/workflows', 400, { key: '', payload: empty })
  await send('PATCH', path, 400, { key: 'wrong', payload: { baseVersion: 1, changes: empty } })
  await send('PATCH', path + '?version=1', 400, { payload: { baseVersion: 1, changes: empty } })
  await send('GET', path + '?version=2147483647', 404)
  for (const query of ['version=0', 'version=1.5', 'version=2147483648', 'version=1&version=2', 'version=1&spaceId=other']) {
    await send('GET', path + '?' + query, 400)
  }
  expect(await read(path)).toEqual(base)
})

test('a commit failure rolls back both the pinned edit and its receipt so the same key can retry', async () => {
  const { workflowId } = await create(empty)
  const path = '/workflows/' + workflowId
  const base = await read(path)
  const changes = { ...empty, steps: [{ id: randomUUID(), order: 1, action: '读取', state: 'done', recordRefs: [await record()] }] }
  const options = { key: randomUUID(), payload: { baseVersion: 1, changes } }
  await fixture.owner.query(`CREATE FUNCTION synthetic_workflow_failure() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic interruption'; END $$;
    CREATE CONSTRAINT TRIGGER synthetic_workflow_failure AFTER INSERT ON operations
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION synthetic_workflow_failure()`)
  try {
    const failed = await send('PATCH', path, 503, options)
    expect(failed.json()).toMatchObject({ error: { code: 'TEMPORARY_FAILURE', retryable: true } })
    expect(failed.body).not.toContain('synthetic interruption')
    expect(await read(path, second)).toEqual(base)
    await send('GET', path + '?version=2', 404)
  } finally {
    await fixture.owner.query('DROP TRIGGER synthetic_workflow_failure ON operations; DROP FUNCTION synthetic_workflow_failure()')
  }
  const retry = await send('PATCH', path, 200, { ...options, actor: second })
  expect(retry.json()).toEqual({ workflowId, version: 2 })
  expect(await read(path)).toEqual({ ...base, ...changes, version: 2 })
})
