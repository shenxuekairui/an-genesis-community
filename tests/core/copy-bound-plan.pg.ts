import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { FieldDefinition, FieldVersion } from '../../contracts/field-definition.ts'
import type { FieldValue } from '../../contracts/field-value.ts'
import type { RecordDetail, RecordReceipt } from '../../contracts/records.ts'
import type { TemplateVersion } from '../../contracts/template-version.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
let f: Fixture
beforeEach(async () => { f = await sourceFixture() })
afterEach(async () => {
  if (!f) return
  try {
    const space = [f.alpha.spaceId]
    await f.owner.query('DELETE FROM trash_entries WHERE space_id=$1', space)
    await f.owner.query('UPDATE revisions SET field_bindings=NULL WHERE space_id=$1 AND field_bindings IS NOT NULL', space)
    await f.owner.query('DELETE FROM template_versions WHERE space_id=$1', space)
    await f.owner.query('DELETE FROM field_versions WHERE space_id=$1', space)
  } finally { await f.close() }
})

async function send(path: string, status: number, payload?: object, key = randomUUID(), actor = f.alpha) {
  const method = !payload ? 'GET' : path.startsWith('/records/') ? 'PATCH' : 'POST'
  const reply = await f.app.inject({
    method, url: '/api/v1' + path,
    headers: { origin: f.origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
      ...(payload && { 'idempotency-key': key }) },
    ...(payload && { payload }),
  })
  expect(reply.statusCode, method + ' ' + path).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  if (status >= 400) expect(reply.json()).toMatchObject({ error: { code: expect.any(String) } })
  return reply
}

async function checkTotals(records: number, runs: number) {
  const page = (await send('/records', 200)).json()
  expect(page.items).toHaveLength(records)
  expect(page.distinctRunCount).toBe(runs)
}

async function field(label: string, input: FieldDefinition['input'], role: FieldDefinition['role'] = 'planned') {
  const definition = { label, meaning: label, subject: '合成对象', method: '合成方法', role, input }
  return (await send('/field-definitions', 201, { definition })).json<FieldVersion>()
}

function layout({ fieldId, fieldVersionId, definition, version }: FieldVersion) {
  const key = 'target'
  return {
    content: { key: 'synthetic', title: '合成条件', modules: [{
      key: 'conditions', label: '条件', hidden: false,
      fields: [{ key, definition, hidden: false, archivePrompt: true, compare: true }],
    }] },
    pins: [{ key, fieldId, fieldVersionId, version }],
  }
}

function slot({ fieldVersionId, definition }: FieldVersion, value: FieldValue['value'], evidence: FieldValue['evidence'] = []) {
  const entry: FieldValue = { fieldVersionId, role: definition.role, disputed: false,
    status: value === null ? 'pending' : 'confirmed', evidence, value }
  return { fieldVersionId, entry }
}

function select({ fieldVersionId }: FieldVersion, includeProposed = true) {
  return { fieldVersionId, includeProposed }
}

function command({ recordId, revisionId, version }: RecordReceipt, ...fields: ReturnType<typeof select>[]) {
  return { copyPlan: { recordId, revisionId, version, fields } }
}

test('copy a specific former revision after a unit change and template removal, then start it exactly once', async () => {
  const quantity = { kind: 'quantity' as const, unit: '°C' }
  const temp = await field('温度', quantity)
  const actual = await field('温度', quantity, 'actual')
  const mode = await field('模式', { kind: 'single', options: ['甲', '乙'] })
  const flags = await field('条件', { kind: 'multiple', options: ['甲', '乙', '丙'] })
  const note = await field('说明', { kind: 'text' })
  const pending = await field('未定', quantity)
  const { templateId } = (await send('/record-templates', 201, {
    action: 'create', ...layout(temp),
  })).json<TemplateVersion>()
  const source = (await send('/sources', 201, { kind: 'text', text: '仅属原实验的合成证据' })).json<SourceReceipt>()
  const sourceRefs = [{ sourceId: source.sourceId, version: 1 }]
  const zero = { ...quantity, raw: '0.00' }
  const single = { kind: 'single' as const, raw: '乙' }
  const multiple = { kind: 'multiple' as const, raw: ['丙', '甲'] }
  const bindings = {
    template: { templateId, version: 1 },
    fields: [
      slot(temp, zero, sourceRefs), slot(actual, { ...quantity, raw: '38.91' }), slot(mode, single),
      slot(flags, multiple), slot(note, { kind: 'text', raw: '上次样品编号' }), slot(pending, null),
    ],
  }
  const record = {
    kind: 'experiment', execution: 'ended', confirmExecution: true, body: '旧正文', sourceRefs,
    occurred: { precision: 'day', localDate: '2026-12-20' },
    sections: { plan: '旧样品', result: '实际结果', interpretation: '历史结论' },
  }
  const old = (await send('/records', 201, { record, bindings })).json<RecordReceipt>()
  const original = '/records/' + old.recordId
  const second = (await send(original, 200, {
    baseVersion: 1, reason: '本版清空字段', bindings: null,
  })).json<RecordReceipt>()
  expect(second.version).toBe(2)
  expect((await send(original + '/fields', 200)).json()).toMatchObject({ bindings: null, definitions: [] })
  const kelvin = (await send('/field-definitions', 201, {
    fieldId: temp.fieldId, baseVersion: 1, definition: { ...temp.definition, input: { ...quantity, unit: 'K' } },
  })).json<FieldVersion>()
  await send('/record-templates', 201, { action: 'revise', templateId, baseVersion: 1, ...layout(kelvin) })
  await send('/record-templates', 201, { action: 'remove', templateId, baseVersion: 2 })
  const history = (await send(original + '/fields?version=1', 200)).json()
  expect(history).toEqual({ recordId: old.recordId, revisionId: old.revisionId, version: 1,
    bindings, definitions: [temp, actual, mode, flags, note, pending] })
  const copy = command(old, select(flags), select(temp), select(actual, false), select(mode), select(pending, false))
  const key = randomUUID()
  await send('/records', 404, copy, key, f.beta)
  await send('/records', 409, command({ ...old, revisionId: second.revisionId }, select(temp)), key)
  for (const unsafe of [actual, pending, note, kelvin]) {
    await send('/records', 400, command(old, select(unsafe)), key)
  }
  await send('/records', 400, command(old, select(temp), select(temp, false)), key)
  await send('/records', 400, { ...copy, bindings }, key)
  await checkTotals(1, 1)
  const plan = (await send('/records', 201, copy, key)).json<RecordReceipt>()
  expect(plan.recordId).not.toBe(old.recordId)
  expect(plan.revisionId).not.toBe(old.revisionId)
  expect(plan).not.toHaveProperty('runId')
  expect((await send('/records', 201, copy, key)).json()).toEqual(plan)
  await send('/records', 409, command(old), key)
  await checkTotals(2, 1)
  const path = '/records/' + plan.recordId
  const detail = (await send(path, 200)).json<RecordDetail>()
  expect(detail).toMatchObject({
    kind: 'plan', execution: 'planned', version: 1, body: '', sourceRefs: [], sections: {}, events: [],
    relatedIds: [old.recordId], occurred: { precision: 'unknown', localDate: null }, filing: 'unfiled',
  })
  expect(detail).not.toHaveProperty('runId')
  const expected = { fields: [slot(flags, multiple), slot(temp, zero), { fieldVersionId: actual.fieldVersionId },
    slot(mode, single), { fieldVersionId: pending.fieldVersionId }] }
  const definitions = [flags, temp, actual, mode, pending]
  expect((await send(path + '/fields', 200)).json()).toEqual({ ...plan, bindings: expected, definitions })
  const blank = (await send('/records', 201, command(old))).json<RecordReceipt>()
  expect((await send('/records/' + blank.recordId + '/fields', 200)).json())
    .toEqual({ ...blank, bindings: null, definitions: [] })
  const start = randomUUID()
  await send(path, 400, { baseVersion: 1, changes: { execution: 'running' } }, start)
  await checkTotals(3, 1)
  const action = { baseVersion: 1, changes: { execution: 'running', confirmExecution: true } }
  const started = (await send(path, 200, action, start)).json<RecordReceipt>()
  expect(started.runId).toBeTruthy()
  expect(started.runId).not.toBe(old.runId)
  expect((await send(path, 200, action, start)).json()).toEqual(started)
  await checkTotals(3, 2)
  expect((await send(path + '/fields', 200)).json()).toEqual({
    recordId: plan.recordId, revisionId: started.revisionId, version: 2, bindings: expected, definitions,
  })
  expect((await send(original + '/fields?version=1', 200)).json()).toEqual(history)
})

test('a hidden record cannot be copied and a purged bound plan cannot be resurrected by retry', async () => {
  async function hide({ recordId: id, version }: RecordReceipt) {
    const preview = (await send('/trash/preview', 200, { kind: 'record', id, version })).json()
    return '/trash/' + (await send('/trash', 201, { preview, confirm: true })).json().trashId
  }
  const duration = await field('时长', { kind: 'quantity', unit: 's' })
  const entry = slot(duration, { kind: 'quantity', raw: '1.50', unit: 's' })
  const original = (await send('/records', 201, {
    record: { kind: 'plan', execution: 'planned' }, bindings: { fields: [entry] },
  })).json<RecordReceipt>()
  const key = randomUUID()
  const copy = command(original, select(duration))
  const hidden = await hide(original)
  await send('/records', 404, copy, key)
  await send(hidden + '/restore', 200, { confirm: true })
  const saved = (await send('/records', 201, copy, key)).json<RecordReceipt>()
  const fields = '/records/' + saved.recordId + '/fields'
  expect((await send(fields, 200)).json().bindings).toEqual({ fields: [entry] })
  const path = await hide(saved)
  const preview = (await send(path + '/holds', 200)).json()
  expect(preview.holds).toEqual([])
  await send(path + '/purge', 200, { preview, confirmPermanent: true, acknowledgeCopies: true })
  expect((await send('/records', 409, copy, key)).json().error.code).toBe('OPERATION_REUSED')
  await send(fields, 404)
  await send('/records/' + saved.recordId, 404)
  expect((await send('/records/' + original.recordId + '/fields', 200)).json().bindings).toEqual({ fields: [entry] })
  await checkTotals(1, 0)
})
