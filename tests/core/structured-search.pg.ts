import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { StructuredPage } from '../../contracts/structured-search.ts'
import type { StoredView } from '../../contracts/structured-views.ts'
import { clearLedger } from './batch-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

let fx: Awaited<ReturnType<typeof sourceFixture>>
beforeAll(async () => { fx = await sourceFixture() })
afterAll(async () => {
  if (!fx) return
  try {
    // Release only this fixture's synthetic data before the next down/up cycle.
    const space = [fx.alpha.spaceId]
    await fx.owner.query('DELETE FROM structured_views WHERE space_id=$1', space)
    await clearLedger(fx)
    await fx.owner.query('UPDATE revisions SET field_bindings=NULL WHERE space_id=$1 AND field_bindings IS NOT NULL', space)
    await fx.owner.query('DELETE FROM field_versions WHERE space_id=$1', space)
  } finally { await fx.close() }
})

async function call<T>(url: string, payload: object, status = 201, who = fx.alpha, operation = randomUUID()) {
  const response = await fx.app.inject({
    method: url.startsWith('/records/') ? 'PATCH' : 'POST', url: '/api/v1' + url, payload,
    headers: { origin: fx.origin, cookie: who.cookie, 'x-csrf-token': who.csrf, 'idempotency-key': operation },
  })
  expect(response.statusCode, url).toBe(status)
  expect(response.headers['cache-control']).toBe('no-store')
  return response.json<T>()
}

const field = { label: 'pH', min: '2.5', max: '2.5', unit: 'pH' }
const criteria = { keyword: '苹果酸', field }
const path = '/search/structured'
const query = { mode: 'confirmed', criteria, limit: 1 }

async function definition(label: string, role: string, input: object) {
  return (await call<{ fieldVersionId: string }>('/field-definitions', {
    definition: { label, meaning: label, role, input, subject: '溶液', method: '合成' },
  })).fieldVersionId
}

test('K4 exact confirmed hits, original status, scoped cursor, pinned related file and edit departure', async () => {
  const fieldVersionId = await definition('pH', 'actual', { kind: 'quantity', unit: 'pH' })
  const { sourceId } = await call<{ sourceId: string }>('/sources', {
    kind: 'external', locator: 'synthetic://test', details: { filename: 'B-02.csv' },
  })
  function bindings(raw: string, disputed = false) {
    return { fields: [{ fieldVersionId, entry: { fieldVersionId, role: 'actual', status: 'confirmed',
      disputed, value: { kind: 'quantity', raw, unit: 'pH' }, evidence: [] } }] }
  }
  const record = { kind: 'experiment', execution: 'ended', confirmExecution: true,
    body: 'B-02 苹果酸', sourceRefs: [{ sourceId, version: 1 }] }
  const first = await call<RecordReceipt>('/records', { record, bindings: bindings('2.50') })
  await call('/records', { record, bindings: bindings('25e-1') })
  await call('/records', { record, bindings: bindings('2.500000000000000001') })
  await call('/records', { record, bindings: bindings('2.5', true) })
  const found = await call<StructuredPage>(path, query, 200)
  expect(found).toMatchObject({ totalMatched: 2, distinctRunCount: 2, items: [{
    value: { fieldVersionId }, sources: [{ sourceId, version: 1, label: 'B-02.csv' }],
  }] })
  const next = { ...query, cursor: found.nextCursor }
  const last = await call<StructuredPage>(path, next, 200)
  expect(last.items[0]!.recordId).not.toBe(found.items[0]!.recordId)
  expect(last.nextCursor).toBeNull()
  await call(path, next, 400, fx.beta)
  await call(path, { ...next, mode: 'original' }, 400)
  await call(path, { ...query, spaceId: fx.alpha.spaceId }, 400, fx.beta)
  expect(await call(path, query, 200, fx.beta)).toMatchObject({ items: [], totalMatched: 0 })
  const original = await call<StructuredPage>(path, { ...query, mode: 'original', limit: 10 }, 200)
  expect(original.items.filter(item => item.value?.status === 'disputed')).toHaveLength(1)
  await call('/records/' + first.recordId, { baseVersion: 1, bindings: bindings('3'), reason: '校正' }, 200)
  await call(path, next, 409)
  expect(await call(path, { ...query, checkRecordId: first.recordId }, 200))
    .toMatchObject({ includesChecked: false, totalMatched: 1 })
})

test('a planned text field and quantity are searchable as original values only', async () => {
  const text = await definition('底物', 'planned', { kind: 'text' })
  const ph = await definition('pH', 'planned', { kind: 'quantity', unit: 'pH' })
  function slot(fieldVersionId: string, value: object) {
    return { fieldVersionId, entry: { fieldVersionId, role: 'planned', status: 'confirmed', disputed: false, value, evidence: [] } }
  }
  await call('/records', { record: { kind: 'plan', execution: 'planned', body: '下一轮' }, bindings: { fields: [
    slot(text, { kind: 'text', raw: '苹果酸计划组' }), slot(ph, { kind: 'quantity', unit: 'pH', raw: '2.5' }),
  ] } })
  const input = { ...query, criteria: { keyword: '苹果酸计划组', field } }
  expect(await call(path, input, 200)).toMatchObject({ items: [] })
  expect(await call(path, { ...input, mode: 'original' }, 200)).toMatchObject({ items: [{ value: { status: 'planned' } }] })
})

test('a measurement uses its own sample and reading, never a sibling or a missing sample', async () => {
  const pin = { sourceId: (await call<{ sourceId: string }>('/sources',
    { kind: 'text', text: '仅有合成来源' })).sourceId, version: 1 }
  const run = await call<RecordReceipt>('/records', {
    kind: 'experiment', body: '测量组', sourceRefs: [pin], execution: 'ended', confirmExecution: true,
  })
  const samples = []
  for (const label of ['甲液', '乙液']) {
    const { outputs } = await call<{ outputs: { sampleId: string }[] }>('/sample-events', {
      action: 'create', value: { label, state: '合成' },
    })
    const sample = { sampleId: outputs[0]!.sampleId, version: 1 }
    await call('/run-samples', { run, sample, role: 'input' })
    samples.push(sample)
  }
  const data = { record: run, assets: [], readings: [{ label: 'pH', unit: 'pH', raw: '2.50', status: 'quantified' }] }
  await call('/measurements', { ...data, label: '同批实测甲', sample: samples[0] })
  await call('/measurements', { ...data, label: '同批实测无样品' })
  await call('/measurements', { record: run, label: '仅有资产', sample: samples[1],
    readings: [], assets: [{ ...pin, role: 'original' }] })
  const search = (criteria: object) => call<StructuredPage>(path, { ...query, criteria }, 200)
  expect((await search({ keyword: '仅有资产', sample: '乙液' })).items).toHaveLength(1)
  expect((await search({ keyword: '仅有资产', sample: '甲液' })).items).toHaveLength(0)
  expect((await search({ field, keyword: '同批实测无样品', sample: '甲液' })).items).toHaveLength(0)
  expect((await search({ field, keyword: '同批实测', sample: '乙液' })).items).toEqual([])
  expect((await search({ field, keyword: '同批实测', sample: '甲液' })).items).toHaveLength(1)
  expect((await search({ keyword: '同批实测甲', sample: '甲液' })).items).toHaveLength(1)
  expect((await search({ keyword: '同批实测甲', sample: '乙液' })).items).toHaveLength(0)
})

test('views isolate preferences, deduplicate retries, reject stale edits and hide tombstones', async () => {
  const settings = { criteria, mode: 'confirmed', label: '苹果酸实验', pinned: true,
    presentation: 'cards', columns: null, showCommon: false }
  const command = { action: 'create', settings }
  const url = '/search/views'
  const key = randomUUID()
  const created = await call<StoredView>(url, command, 201, fx.alpha, key)
  expect(await call(url, command, 201, fx.alpha, key)).toEqual(created)
  await call(url, { ...command, settings: { ...settings, label: '其他' } }, 409, fx.alpha, key)
  const update = { action: 'update', id: created.id, baseVersion: 1, settings: { ...settings, pinned: false } }
  expect(await call(url + '/list', {}, 200, fx.beta)).toMatchObject({ items: [] })
  await call(url, update, 404, fx.beta)
  expect(await call(url + '/list', { pinnedOnly: true }, 200)).toMatchObject({ items: [created] })
  await call(url, update)
  await call(url, update, 409)
  expect(await call(url + '/list', { pinnedOnly: true }, 200)).toMatchObject({ items: [] })
  await call(url, { action: 'remove', id: created.id, baseVersion: 2 })
  expect(await call(url + '/list', {}, 200)).toMatchObject({ items: [] })
})
