import { randomUUID } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { FieldDefinition, FieldVersion } from '../../contracts/field-definition.ts'
import { bindingDetail } from '../../contracts/record-bindings.ts'
import { exampleBlankStarterTemplate } from '../../contracts/record-template-fixture.ts'
import { recordDetail, recordReceipt, type RecordReceipt } from '../../contracts/records.ts'
import type { TemplateVersion } from '../../contracts/template-version.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type Browser = Fixture['alpha']
type Options = { payload?: object, actor?: Browser, key?: string }
let f: Fixture
let second: Browser
const record = { kind: 'experiment', body: '合成录入' }
const definition: FieldDefinition = {
  label: '温度', meaning: '温度', method: '合成探头', subject: '合成浴槽',
  role: 'planned', input: { kind: 'quantity', unit: '°C' },
}

beforeAll(async () => {
  f = await sourceFixture()
  const login = await f.app.inject({
    method: 'POST', url: '/api/v1/sessions', headers: { origin: f.origin }, payload: f.admin,
  })
  expect(login.statusCode).toBe(200)
  const cookie = login.cookies[0]!
  second = { cookie: cookie.name + '=' + cookie.value, csrf: String(login.headers['x-csrf-token']), spaceId: f.alpha.spaceId }
  expect(second.cookie !== f.alpha.cookie).toBe(true)
})

afterAll(async () => {
  if (!f) return
  try {
    const spaces = [f.alpha.spaceId, f.beta.spaceId]
    await f.owner.query('UPDATE revisions SET field_bindings=NULL WHERE space_id IN ($1,$2) AND field_bindings IS NOT NULL', spaces)
    await f.owner.query('DELETE FROM template_versions WHERE space_id IN ($1,$2)', spaces)
    await f.owner.query('DELETE FROM field_versions WHERE space_id IN ($1,$2)', spaces)
  } finally { await f.close() }
})

async function send(path: string, status: number | number[], options: Options = {}) {
  const { actor = f.alpha, key = randomUUID(), payload } = options
  const method = !payload ? 'GET' : path.startsWith('/records/') ? 'PATCH' : 'POST'
  const reply = await f.app.inject({
    method, url: '/api/v1' + path,
    headers: {
      origin: f.origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
      ...(payload && key ? { 'idempotency-key': key } : {}),
    }, ...(payload ? { payload } : {}),
  })
  expect([status].flat(), method + ' ' + path).toContain(reply.statusCode)
  expect(reply.headers['cache-control']).toBe('no-store')
  if (reply.statusCode >= 400) {
    expect(reply.json()).toMatchObject({ error: { code: expect.any(String), requestId: expect.any(String) } })
  } else if (payload && (path === '/records' || method === 'PATCH')) {
    expect(Check(recordReceipt, reply.json())).toBe(true)
  }
  return reply
}

async function field(payload: object = { definition }, actor = f.alpha) {
  return (await send('/field-definitions', 201, { payload, actor })).json<FieldVersion>()
}

function layout({ fieldId, fieldVersionId, version, definition }: FieldVersion) {
  const key = 'temperature'
  return {
    content: { key: 'synthetic', title: '合成模板', modules: [{
      key: 'conditions', label: '设定', hidden: false,
      fields: [{ key, definition, hidden: true, archivePrompt: true, compare: true }],
    }] },
    pins: [{ key, fieldId, fieldVersionId, version }],
  }
}

function quantity({ fieldVersionId }: FieldVersion, raw: string, unit = '°C') {
  return { fieldVersionId, entry: {
    fieldVersionId, role: 'planned', status: 'confirmed', disputed: false, evidence: [],
    value: { kind: 'quantity', raw, unit },
  } }
}

async function verify(receipt: RecordReceipt, bindings: object | null, definitions: FieldVersion[], current = false) {
  const path = '/records/' + receipt.recordId + '/fields' + (current ? '' : '?version=' + receipt.version)
  const response = (await send(path, 200)).json()
  expect(Check(bindingDetail, response)).toBe(true)
  expect(response).toEqual({ ...receipt, bindings, definitions })
}

test('a historical template survives unit revision, removal and a legacy edit without moving the record to a newer pin', async () => {
  const old = await field()
  const extra = await field({ definition: { ...definition, subject: '芯部' } })
  const created = (await send('/record-templates', 201, {
    payload: { action: 'create', ...layout(old) },
  })).json<TemplateVersion>()
  const { templateId, version } = created
  const slot = { fieldVersionId: extra.fieldVersionId }
  const bindings = { template: { templateId, version }, fields: [quantity(old, '0.00'), slot] }
  const payload = { record, bindings }
  for (const fields of [[slot], bindings.fields.toReversed(), [...bindings.fields, slot]]) {
    await send('/records', 400, { payload: { record, bindings: { ...bindings, fields } } })
  }
  const key = randomUUID()
  const first = (await send('/records', 201, { payload, key })).json<RecordReceipt>()
  await verify(first, bindings, [old, extra], true)
  const k = await field({ fieldId: old.fieldId, baseVersion: 1, definition: {
    ...definition, label: '新版温度', input: { kind: 'quantity', unit: 'K' },
  } })
  await send('/record-templates', 201, {
    payload: { action: 'revise', templateId, baseVersion: 1, ...layout(k) },
  })
  await send('/records', 409, { payload })
  await send('/record-templates', 201, { payload: { action: 'remove', templateId, baseVersion: 2 } })
  const latest = { template: { templateId, version: 2 }, fields: [quantity(k, '273.15', 'K')] }
  await send('/records', 409, { payload: { record, bindings: latest } })
  expect((await send('/records', 201, { payload, key, actor: second })).json()).toEqual(first)
  const path = '/records/' + first.recordId
  const replacement = { ...bindings, fields: [quantity(old, '0.0100'), slot] }
  const changed = (await send(path, 200, {
    payload: { baseVersion: 1, reason: '调整拟用温度', bindings: replacement },
  })).json<RecordReceipt>()
  expect(changed).toMatchObject({ recordId: first.recordId, version: 2 })
  const edited = (await send(path, 200, {
    payload: { baseVersion: 2, changes: { body: '旧客户端仅修改正文' } },
  })).json<RecordReceipt>()
  expect(edited.version).toBe(3)
  await verify(first, bindings, [old, extra])
  await verify(changed, replacement, [old, extra])
  await verify(edited, replacement, [old, extra], true)
  const detail = (await send(path, 200)).json()
  expect(Check(recordDetail, detail)).toBe(true)
  expect(detail.body).toBe('旧客户端仅修改正文')
  await send(path + '/fields?version=4', 404)
  for (const query of ['version=0', 'version=2.5', 'version=2147483648', 'spaceId=' + f.beta.spaceId]) {
    await send(path + '/fields?' + query, 400)
  }
})

test('two writers racing a single field cannot silently overwrite the winner or consume the losing key', async () => {
  const temp = await field()
  const first = (await send('/records', 201, { payload: record })).json<RecordReceipt>()
  const path = '/records/' + first.recordId
  await verify(first, null, [], true)
  const edits = [f.alpha, second].map((actor, i) => ({
    actor, key: randomUUID(), payload: { baseVersion: 1, reason: '填入温度', bindings: { fields: [quantity(temp, i + '.00')] } },
  }))
  const answers = await Promise.all(edits.map(options => send(path, [200, 409], options)))
  expect(answers.map(r => r.statusCode).sort()).toEqual([200, 409])
  const index = answers.findIndex(r => r.statusCode === 200)
  const winner = edits[index]!, loser = edits[1 - index]!
  expect(answers[1 - index]!.json().error.code).toBe('VERSION_CONFLICT')
  const receipt = answers[index]!.json<RecordReceipt>()
  expect(receipt.version).toBe(2)
  expect((await send(path, 200, { ...winner, actor: loser.actor })).json()).toEqual(receipt)
  const rejected = await send(path, 409, { ...loser, key: winner.key })
  expect(rejected.json().error.code).toBe('OPERATION_REUSED')
  await verify(receipt, winner.payload.bindings, [temp], true)
  const newer = (await send(path, 200, {
    ...loser, payload: { ...loser.payload, baseVersion: 2 },
  })).json<RecordReceipt>()
  expect(newer.version).toBe(3)
  await verify(newer, loser.payload.bindings, [temp], true)
  await verify(receipt, winner.payload.bindings, [temp])
  await verify(first, null, [])
  const impact = (await send('/revisions/' + receipt.revisionId + '/impact', 200)).json()
  expect(impact.blocked).toBeTruthy()
  await send('/revisions/' + receipt.revisionId + '/undo', 409, {
    payload: { preview: impact.preview, baseVersion: 3, reason: '防止覆盖后来修改', confirmCompensation: true },
  })
  await verify(newer, loser.payload.bindings, [temp], true)
})

test('clearing is explicit, undo restores the previous value and restoring the cleared revision does not erase history', async () => {
  const temp = await field()
  const bindings = { fields: [quantity(temp, '-0.000010')] }
  const first = (await send('/records', 201, { payload: { record, bindings } })).json<RecordReceipt>()
  const path = '/records/' + first.recordId
  const cleared = (await send(path, 200, { payload: {
    baseVersion: 1, reason: '明确清空', bindings: null,
  } })).json<RecordReceipt>()
  await verify(cleared, null, [], true)
  const revision = '/revisions/' + cleared.revisionId
  const { preview, blocked } = (await send(revision + '/impact', 200)).json()
  expect(blocked).toBeNull()
  const undo = (await send(revision + '/undo', 200, {
    payload: { baseVersion: 2, preview, reason: '撤销清空' },
  })).json<{ items: RecordReceipt[] }>()
  expect(undo.items).toHaveLength(1)
  const reverted = undo.items[0]!
  expect(reverted.version).toBe(3)
  await verify(reverted, bindings, [temp], true)
  const restored = (await send(revision + '/restore', 200, {
    payload: { baseVersion: 3, reason: '回到第二版' },
  })).json<RecordReceipt>()
  expect(restored.version).toBe(4)
  await verify(restored, null, [], true)
  await verify(first, bindings, [temp])
  await verify(cleared, null, [])
  await verify(reverted, bindings, [temp])
})

test('compensating an older body edit leaves a later field amendment intact', async () => {
  const temp = await field()
  const original = { fields: [quantity(temp, '1.0')] }
  const first = (await send('/records', 201, { payload: { record, bindings: original } })).json<RecordReceipt>()
  const path = '/records/' + first.recordId
  const body = (await send(path, 200, {
    payload: { baseVersion: 1, changes: { body: '仅此文字待撤销' } },
  })).json<RecordReceipt>()
  const amended = { fields: [quantity(temp, '2.00')] }
  await send(path, 200, { payload: { baseVersion: 2, reason: '更正字段', bindings: amended } })
  const revision = '/revisions/' + body.revisionId
  const impact = (await send(revision + '/impact', 200)).json()
  expect(impact).toMatchObject({ blocked: null, compensationRequired: true })
  const undo = (await send(revision + '/undo', 200, {
    payload: { baseVersion: 3, preview: impact.preview, reason: '仅撤销文字', confirmCompensation: true },
  })).json<{ items: RecordReceipt[] }>()
  expect((await send(path, 200)).json()).toMatchObject({ version: 4, body: record.body })
  await verify(undo.items[0]!, amended, [temp], true)
  await verify(body, original, [temp])
})

test('unowned definitions, missing pins and malformed values never commit or leak through a field read', async () => {
  const actor = f.beta
  const c = await field(), row = quantity(c, '0.00')
  const newer = await field({ fieldId: c.fieldId, baseVersion: 1, definition: { ...definition, label: '新版温度' } })
  const other = await field({ definition }, actor)
  const blank = { action: 'create', content: exampleBlankStarterTemplate(), pins: [] }
  const foreign = (await send('/record-templates', 201, { payload: blank, actor })).json<TemplateVersion>()
  const key = randomUUID()
  const count = async () => (await f.owner.query('SELECT count(*)::int AS n FROM revisions WHERE space_id=$1',
    [f.alpha.spaceId])).rows[0].n
  const before = await count()
  for (const templateId of [foreign.templateId, randomUUID()]) {
    const bindings = { template: { templateId, version: 1 }, fields: [] }
    await send('/records', 400, { payload: { record, bindings }, key })
  }
  for (const fields of [
    [], [{ fieldVersionId: randomUUID() }], [quantity(other, '8')], [row, quantity(newer, '9')], [row, row],
    [quantity(c, '1', 'K')], [{ ...row, fieldVersionId: newer.fieldVersionId }], [{ ...row, definition }],
    ...[{ role: 'actual' }, { value: null }, { status: 'disputed' }, { measurementId: randomUUID() },
      { runId: randomUUID() }, { subjectRef: { kind: 'sample', id: randomUUID(), version: 1 } },
      { evidence: [{ sourceId: randomUUID(), version: 1 }] }].map(change => [{ ...row, entry: { ...row.entry, ...change } }]),
  ]) await send('/records', 400, { payload: { record, bindings: { fields } }, key })
  expect(await count()).toBe(before)
  const bindings = { fields: [quantity(newer, '12')] }
  const first = (await send('/records', 201, { key, payload: { record, bindings } })).json<RecordReceipt>()
  expect(await count()).toBe(before + 1)
  const path = '/records/' + first.recordId
  for (const suffix of ['/fields', '/fields?version=1']) {
    const denied = await send(path + suffix, 404, { actor })
    expect(denied.body).not.toContain(newer.fieldVersionId)
    expect(denied.body).not.toContain(newer.definition.label)
  }
  const clear = { baseVersion: 1, reason: '清空', bindings: null }
  await send(path, 404, { actor, payload: clear })
  for (const payload of [{ ...clear, changes: { body: '混入旧格式' } }, { baseVersion: 1, bindings: null },
    { ...clear, bindings: { fields: [quantity(other, '9')] } }]) await send(path, 400, { payload })
  expect(await count()).toBe(before + 1)
  await verify(first, bindings, [newer], true)
})

test('reference values, evidence and subject pins require exact registered targets throughout legacy edits', async () => {
  const target = (await send('/records', 201, { payload: { kind: 'note', body: '合成关联目标' } })).json<RecordReceipt>()
  const source = (await send('/sources', 201, { payload: { kind: 'text', text: '合成证据' } })).json<SourceReceipt>()
  const ref = { sourceId: source.sourceId, version: source.version }
  const linked = { ...record, sourceRefs: [ref], relatedIds: [target.recordId] }
  const recordPin = { kind: 'record', id: target.recordId, version: target.version }
  const sourcePin = { kind: 'source', id: ref.sourceId, version: ref.version }
  const pointer = await field({ definition: {
    ...definition, meaning: '所用依据', label: '关联记录', input: { kind: 'reference' },
  } })
  const { fieldVersionId } = pointer
  const entry = {
    role: 'planned', status: 'confirmed', disputed: false, fieldVersionId,
    subjectRef: sourcePin, evidence: [ref], value: { kind: 'reference', raw: recordPin },
  }
  const bind = (item: object) => ({ fields: [{ fieldVersionId, entry: item }] })
  for (const raw of [{ ...recordPin, version: 2 }, { ...sourcePin, version: 2 },
    { ...recordPin, kind: 'measurement' }, { ...recordPin, kind: 'sample' }]) {
    const bindings = bind({ ...entry, value: { kind: 'reference', raw } })
    await send('/records', 400, { payload: { record: linked, bindings } })
  }
  const bindings = bind(entry)
  for (const change of [{ relatedIds: [] }, { sourceRefs: [] }]) {
    await send('/records', 400, { payload: { record: { ...linked, ...change }, bindings } })
  }
  for (const change of [{ evidence: [{ ...ref, version: 2 }] }, { subjectRef: { ...sourcePin, version: 2 } }]) {
    await send('/records', 400, { payload: { record: linked, bindings: bind({ ...entry, ...change }) } })
  }
  const table = await field({ definition: {
    ...definition, input: { kind: 'table', columns: [{ key: 'link', label: '合成关联', input: { kind: 'reference' } }] },
  } })
  const nested = (raw: object) => ({ fields: [{ fieldVersionId: table.fieldVersionId, entry: {
    ...entry, fieldVersionId: table.fieldVersionId, value: { kind: 'table', rows: [
      [{ key: 'link', value: { kind: 'reference', raw: recordPin } }],
      [{ key: 'link', value: { kind: 'reference', raw } }],
    ] },
  } }] })
  await send('/records', 400, { payload: { record: linked, bindings: nested({ ...recordPin, id: randomUUID() }) } })
  const grid = (await send('/records', 201, { payload: { record: linked, bindings: nested(sourcePin) } })).json<RecordReceipt>()
  await verify(grid, nested(sourcePin), [table], true)
  const first = (await send('/records', 201, { payload: { record: linked, bindings } })).json<RecordReceipt>()
  const path = '/records/' + first.recordId
  for (const changes of [{ relatedIds: [] }, { sourceRefs: [] }]) {
    const denied = await send(path, 400, { payload: { baseVersion: 1, changes } })
    expect(denied.json().error.code).toBe('INVALID_INPUT')
    expect((await send(path, 200)).json()).toMatchObject({ ...linked, ...first })
    await verify(first, bindings, [pointer], true)
  }
  const cleared = (await send(path, 200, {
    payload: { baseVersion: 1, bindings: null, reason: '移除固定引用' },
  })).json<RecordReceipt>()
  const edited = (await send(path, 200, {
    payload: { baseVersion: cleared.version, changes: { relatedIds: [], sourceRefs: [] } },
  })).json<RecordReceipt>()
  await verify(edited, null, [], true)
  await verify(first, bindings, [pointer])
  async function blocked(revisionId: string, baseVersion: number) {
    const root = '/revisions/' + revisionId
    const impact = (await send(root + '/impact', 200)).json()
    expect(impact.blocked).toBe('FIELD_CHANGED')
    await send(root + '/undo', 409, { payload: {
      baseVersion, preview: impact.preview, reason: '拒绝产生悬空引用', confirmCompensation: true,
    } })
  }
  // Restoring fields after their references were removed must be blocked.
  await blocked(cleared.revisionId, edited.version)
  await verify(edited, null, [], true)
  // Likewise for removing references consumed by a later table revision.
  const added = (await send(path, 200, { payload: { baseVersion: edited.version,
    changes: { relatedIds: linked.relatedIds, sourceRefs: linked.sourceRefs } } })).json<RecordReceipt>()
  const used = (await send(path, 200, { payload: { baseVersion: added.version, reason: '增加表格',
    bindings: nested(sourcePin) } })).json<RecordReceipt>()
  await blocked(added.revisionId, used.version)
  await verify(used, nested(sourcePin), [table], true)
})
