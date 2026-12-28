import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { matchesTrashPreview } from '../../contracts/trash-preview.ts'
import type { Folder } from '../../contracts/catalog.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { CreateWorkflow, WorkflowReceipt } from '../../contracts/workflows.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { inspectImpact } from '../../server/src/recovery/trash-impact.ts'
import { sourceFixture } from './source-fixture.ts'

let fixture: Awaited<ReturnType<typeof sourceFixture>>
beforeAll(async () => { fixture = await sourceFixture() })
afterAll(async () => { await fixture?.close() })

async function write(path: string, payload: object, method: 'POST' | 'PATCH' = 'POST') {
  const { app, origin, alpha } = fixture
  const reply = await app.inject({
    method, url: '/api/v1' + path, payload,
    headers: { origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf, 'idempotency-key': randomUUID() },
  })
  expect(reply.statusCode, method + ' ' + path).toBe(method === 'PATCH' || path === '/folders' ? 200 : 201)
  return reply
}

async function note(body: string, relatedIds: string[] = []) {
  return (await write('/records', { kind: 'note', body, relatedIds })).json<RecordReceipt>()
}

function inspect(id: string, version: number, who = fixture.alpha) {
  return authorized(fixture.pool, who.cookie.split('=')[1]!, 'web', async db => {
    await enterBusiness(db)
    return inspectImpact(db, { kind: 'record', id, version })
  })
}

async function preview(kind: 'record' | 'workflow', id: string, version: number) {
  await write('/exports/preview', {
    kind, targets: [id], versions: [version], formats: ['markdown'], includeFileIds: [], excludeRefs: [], redactions: [],
  })
}

test('record impact distinguishes live links from repeated historical links and ignores removed folders', async () => {
  const { recordId: id } = await note('合成目标')
  const old = await note('联系目标', [id])
  await write('/records/' + old.recordId, { baseVersion: 1, changes: { body: '保留联系' } }, 'PATCH')
  await write('/records/' + old.recordId, { baseVersion: 2, changes: { relatedIds: [] } }, 'PATCH')
  await note('另一条仍在引用目标', [id])
  for (const label of ['有效项目', '已移除项目']) {
    const folder = (await write('/folders', { action: 'create', kind: 'project', label })).json<Folder>()
    const link = { id: folder.id, baseVersion: 1, action: 'link', recordIds: [id] }
    await write('/folders', link)
    if (label === '已移除项目') await write('/folders', { ...link, action: 'remove', baseVersion: 2 })
  }
  await expect(inspect(id, 1)).resolves.toMatchObject({
    versions: 1, activeRecords: 1, historicalRecords: 1, folders: 1,
    activeWorkflows: 0, historicalWorkflows: 0, snapshots: 0,
  })
  await expect(inspect(id, 1, fixture.beta)).rejects.toThrow('TARGET_MISSING')
  await expect(inspect(randomUUID(), 1)).rejects.toThrow('TARGET_MISSING')
})

test('two steps pinned to v1 protect a revised record once, even after the workflow moves on', async () => {
  const { recordId: id } = await note('原始合成读数')
  const other = await note('不同读数')
  const workflow: CreateWorkflow = {
    question: '复核初始版本',
    steps: ['取值', '交叉检查'].map((action, i) => ({
      id: randomUUID(), order: i + 1, action, state: 'done' as const, recordRefs: [{ recordId: id, version: 1 }],
    })),
  }
  const { workflowId } = (await write('/workflows', workflow)).json<WorkflowReceipt>()
  await preview('record', id, 1)
  await preview('workflow', workflowId, 1)
  await write('/records/' + id, { baseVersion: 1, changes: { body: '修订后的合成读数' } }, 'PATCH')
  await expect(inspect(id, 1)).rejects.toThrow('TARGET_STALE')
  await expect(inspect(id, 2)).resolves.toMatchObject({
    versions: 2, activeWorkflows: 1, historicalWorkflows: 0, snapshots: 2,
  })
  const steps = workflow.steps.map(step => ({ ...step, recordRefs: [{ recordId: other.recordId, version: 1 }] }))
  await write('/workflows/' + workflowId, { baseVersion: 1, changes: { ...workflow, steps } }, 'PATCH')
  await preview('workflow', workflowId, 2)
  await expect(inspect(id, 2)).resolves.toMatchObject({
    versions: 2, activeWorkflows: 0, historicalWorkflows: 1, snapshots: 2,
  })
  await expect(inspect(other.recordId, 1)).resolves.toMatchObject({
    versions: 1, activeWorkflows: 1, historicalWorkflows: 0, snapshots: 1,
  })
})

test('a link absent from the immutable revision blocks impact, rolling back the synthetic fault', async () => {
  const { recordId: id } = await note('合成保护目标')
  const other = await note('无关联')
  const { pool, alpha } = fixture
  await expect(authorized(pool, alpha.cookie.split('=')[1]!, 'web', async db => {
    await enterBusiness(db)
    await db.query('INSERT INTO record_links(space_id,revision_id,target_id) VALUES(current_space(),$1,$2)',
      [other.revisionId, id])
    await inspectImpact(db, { kind: 'record', id, version: 1 })
    throw new Error('INCONSISTENT_INDEX_ACCEPTED')
  })).rejects.toThrow('INVALID_RESTORE_INDEXES')
  await expect(inspect(id, 1)).resolves.toMatchObject({ activeRecords: 0, historicalRecords: 0 })
})

test('a workflow and snapshots retain only the precise revision containing a removed source', async () => {
  const source = (await write('/sources', { kind: 'text', text: '合成对照原文' })).json<{ sourceId: string }>()
  const pin = { sourceId: source.sourceId, version: 1 }
  const { recordId } = (await write('/records', { kind: 'note', body: '观察', sourceRefs: [pin] })).json<RecordReceipt>()
  await write('/records/' + recordId, { baseVersion: 1, changes: { sourceRefs: [] } }, 'PATCH')
  const workflow: CreateWorkflow = {
    question: '固定版本对照',
    steps: [{ id: randomUUID(), order: 1, action: '读数', state: 'done', recordRefs: [{ recordId, version: 1 }] }],
  }
  const { workflowId } = (await write('/workflows', workflow)).json<WorkflowReceipt>()
  await preview('record', recordId, 1)
  await preview('record', recordId, 2)
  await preview('workflow', workflowId, 1)
  const read = () => authorized(fixture.pool, fixture.alpha.cookie.split('=')[1]!, 'web', async db => {
    await enterBusiness(db)
    return inspectImpact(db, { kind: 'source', id: pin.sourceId, version: pin.version })
  })
  expect(await read()).toMatchObject({
    activeRecords: 0, historicalRecords: 1, activeWorkflows: 1, historicalWorkflows: 0, snapshots: 2,
  })
  const steps = workflow.steps.map(step => ({ ...step, recordRefs: [{ recordId, version: 2 }] }))
  await write('/workflows/' + workflowId, { baseVersion: 1, changes: { ...workflow, steps } }, 'PATCH')
  await preview('workflow', workflowId, 2)
  const counts = await read()
  expect(counts).toMatchObject({ activeWorkflows: 0, historicalWorkflows: 1, snapshots: 2 })
  for (const value of [pin.sourceId, recordId, workflowId, '合成对照原文']) expect(JSON.stringify(counts)).not.toContain(value)
})

test('HTTP preview requires the current owner and CSRF, discloses counts only and never writes operations', async () => {
  const { app, origin, alpha, beta, owner } = fixture
  const text = 'SYNTHETIC_PRIVATE_' + randomUUID()
  const source = (await write('/sources', { kind: 'text', text })).json<{ sourceId: string }>()
  const pin = { sourceId: source.sourceId, version: 1 }
  const { recordId } = (await write('/records', { kind: 'note', body: text, sourceRefs: [pin] })).json<RecordReceipt>()
  const target = { kind: 'record' as const, id: recordId, version: 1 }
  const sourceTarget = { kind: 'source' as const, id: pin.sourceId, version: 1 }
  async function send(payload: object, status: number, actor = alpha, csrf = true, query = '') {
    const response = await app.inject({
      method: 'POST', url: '/api/v1/trash/preview' + query, payload,
      headers: { origin, cookie: actor.cookie, ...(csrf ? { 'x-csrf-token': actor.csrf } : {}) },
    })
    expect(response.statusCode).toBe(status)
    expect(response.headers['cache-control']).toBe('no-store')
    expect(response.body.includes(text)).toBe(false)
    if (status !== 200) {
      expect(response.body.includes(recordId)).toBe(false)
      expect(response.body.includes(source.sourceId)).toBe(false)
    }
    return response.json()
  }
  async function state() {
    return (await owner.query(`SELECT (SELECT count(*) FROM operations) AS receipts,
      (SELECT count(*) FROM records) AS records,(SELECT count(*) FROM revisions) AS revisions,
      (SELECT count(*) FROM record_sources) AS pins,(SELECT count(*) FROM sources) AS sources`)).rows[0]
  }
  const before = await state()
  const record = await send(target, 200)
  expect(matchesTrashPreview(target, record)).toBe(true)
  expect(await send(target, 200)).toEqual(record)
  const preview = await send(sourceTarget, 200)
  expect(matchesTrashPreview(sourceTarget, preview)).toBe(true)
  expect(preview.counts.activeRecords).toBe(1)
  await send(target, 403, alpha, false)
  await send({ ...target, spaceId: beta.spaceId }, 400)
  await send({ ...target, action: 'purge' }, 400)
  await send(target, 400, alpha, true, '?force=true')
  for (const hidden of [target, sourceTarget, { ...target, version: 2 }]) {
    expect((await send(hidden, 404, beta)).error.code).toBe('NOT_FOUND')
  }
  expect(await state()).toEqual(before)
  await write('/records/' + recordId, { baseVersion: 1, changes: { sourceRefs: [] } }, 'PATCH')
  expect((await send(target, 409)).error.code).toBe('STALE_PREVIEW')
  expect((await send(sourceTarget, 200)).counts).toMatchObject({ activeRecords: 0, historicalRecords: 1 })
})
