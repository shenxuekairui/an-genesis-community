import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { FieldVersion } from '../../contracts/field-definition.ts'
import type { FieldValue } from '../../contracts/field-value.ts'
import type { BindingDetail } from '../../contracts/record-bindings.ts'
import type { RecordDetail, RecordReceipt, SourceRef } from '../../contracts/records.ts'
import type { Fixture } from './batch-fixture.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

let fx: Fixture
let fieldVersionId: string
let s2: SourceRef, s4: SourceRef, s5: SourceRef
let retoldConflict: SourceRef, retoldSupport: SourceRef
const keys = new Set<string>()
const lifetime = new AbortController()
let pending = Promise.resolve()

// A timed-out request can still be completing a transaction. Join it before cleanup.
function phase(work: () => Promise<void>) {
  return () => {
    const job = pending.then(() => {
      lifetime.signal.throwIfAborted()
      return work()
    })
    pending = job.catch(() => {})
    return job
  }
}

async function send(method: 'GET' | 'POST' | 'PATCH', path: string, status: number, payload?: object) {
  lifetime.signal.throwIfAborted()
  const key = method === 'GET' ? undefined : randomUUID()
  if (key) keys.add(key)
  const response = await fx.app.inject({
    method, url: '/api/v1' + path, headers: {
      origin: fx.origin, cookie: fx.alpha.cookie, 'x-csrf-token': fx.alpha.csrf,
      ...(key && { 'idempotency-key': key }),
    }, ...(payload && { payload }),
  })
  expect(response.statusCode, method + ' ' + path).toBe(status)
  expect(response.headers['cache-control']).toBe('no-store')
  if (status === 400) expect(response.json().error.code).toBe('INVALID_INPUT')
  return response
}

// The locator contains only the signed number. In particular, neither the
// attribution nor the unit is available by looking at the excerpt alone.
async function material(text: string, number: string) {
  const { sourceId, version } = (await send('POST', '/sources', 201, { kind: 'text', text })).json<SourceReceipt>()
  const points = Array.from(text)
  function at(offset: number): SourceRef {
    expect(offset).toBeGreaterThanOrEqual(0)
    const start = Array.from(text.slice(0, offset)).length
    const end = start + Array.from(number).length
    expect(points.slice(start, end).join('')).toBe(number)
    return { sourceId, version, locator: { kind: 'text', start, end } }
  }
  return { first: at(text.indexOf(number)), last: at(text.lastIndexOf(number)) }
}

beforeAll(phase(async () => {
  fx = await sourceFixture()
  const definition = { subject: 'B 组', method: '纸本与日志核对', label: '电位', meaning: '电位',
    role: 'actual', input: { kind: 'quantity', unit: 'V' }, reference: 'Ag/AgCl' }
  fieldVersionId = (await send('POST', '/field-definitions', 201, { definition })).json<FieldVersion>().fieldVersionId
  s2 = (await material('S2 🧪 B 组纸本，3 h，−1.40 V，Ag/AgCl。', '−1.40')).first
  s4 = (await material('S4 B 组讨论摘要，−1.50 V。下次计划调整搅拌条件。', '−1.50')).first
  s5 = (await material('S5 人工复核。核对原始日志，B 组维持 −1.40 V。', '−1.40')).first
  retoldConflict = (await material('转述：B 组电位为 −1.50 V。', '−1.50')).first
  retoldSupport = (await material('转述：B 组维持 −1.40 V。', '−1.40')).first
}))

afterAll(async () => {
  lifetime.abort()
  await pending
  if (!fx) return
  try {
    // Both review commands also register a separate K3 child operation.
    const space = [fx.alpha.spaceId]
    const children = await fx.owner.query<{ operation_id: string }>(
      'SELECT operation_id FROM revisions WHERE space_id=$1', space)
    for (const row of children.rows) keys.add(row.operation_id)
    await fx.owner.query('UPDATE revisions SET field_bindings=NULL WHERE space_id=$1 AND field_bindings IS NOT NULL',
      space)
    await fx.owner.query('DELETE FROM field_versions WHERE space_id=$1', space)
    await fx.owner.query('DELETE FROM runs WHERE space_id=$1', space)
    await clearSynthetic(fx, [...keys])
  } finally {
    await fx.close()
  }
})

async function reading(sourceRefs: SourceRef[]) {
  const first = (await send('POST', '/records', 201, {
    kind: 'experiment', execution: 'ended', confirmExecution: true, body: 'B 组合成试验', sourceRefs,
  })).json<RecordReceipt>()
  expect(first.runId).toBeTruthy()
  const entry: FieldValue = {
    fieldVersionId, role: 'actual', status: 'confirmed', disputed: false, runId: first.runId!, reference: 'Ag/AgCl',
    value: { kind: 'quantity', raw: '−1.40', unit: 'V' }, evidence: [],
  }
  const target = (await send('PATCH', '/records/' + first.recordId, 200, {
    baseVersion: first.version, reason: '登记 B 组已确认电位', bindings: { fields: [{ fieldVersionId, entry }] },
  })).json<RecordReceipt>()
  expect(target.version).toBe(2)
  const detail = (await send('GET', '/records/' + target.recordId, 200)).json<RecordDetail>()
  expect(detail.sourceRefs).toEqual(sourceRefs)
  return target
}

async function fields(target: RecordReceipt) {
  const { recordId, version, revisionId } = target
  const detail = (await send('GET', '/records/' + recordId + '/fields', 200)).json<BindingDetail>()
  expect(detail).toMatchObject({ recordId, version, revisionId })
  return detail.bindings
}

function review(target: RecordReceipt, action: 'dispute' | 'uphold', evidence: SourceRef[], status: 200 | 400) {
  const reason = action === 'dispute' ? '发现与纸本电位不符的数值' : '核对后维持原电位'
  return send('POST', '/review/' + action, status, { target, fieldVersionId, evidence, reason })
}

async function reject(target: RecordReceipt, action: 'dispute' | 'uphold', evidence: SourceRef[]) {
  const history = async () => (await send('GET', '/records/' + target.recordId + '/revisions', 200))
    .json<{ items: { revisionId: string, version: number }[] }>().items
  const before = await fields(target)
  const revisions = await history()
  expect(revisions).toHaveLength(target.version)
  expect(revisions.at(-1)).toMatchObject({ revisionId: target.revisionId, version: target.version })
  await review(target, action, evidence, 400)
  expect(await history()).toEqual(revisions)
  expect(await fields(target)).toEqual(before)
}

async function accept(target: RecordReceipt, action: 'dispute' | 'uphold', ref: SourceRef) {
  const disputed = action === 'dispute'
  const evidence = disputed ? [s2, ref] : [ref]
  const saved = (await review(target, action, evidence, 200)).json<RecordReceipt>()
  expect(saved).toMatchObject({ recordId: target.recordId, runId: target.runId, version: target.version + 1 })
  expect(saved.revisionId).not.toBe(target.revisionId)
  expect(await fields(saved)).toEqual({ fields: [{ fieldVersionId, entry: {
    fieldVersionId, runId: target.runId, role: 'actual', status: 'confirmed', disputed,
    value: { kind: 'quantity', raw: '−1.40', unit: 'V' }, reference: 'Ag/AgCl',
    evidence: disputed ? evidence : [s2, s4, ref],
  } }] })
  return saved
}

test('AC24 转述中的数值可单独作为普通记录引用', phase(async () => {
  const note = (await send('POST', '/records', 201, {
    kind: 'note', body: '保留讨论中的转述', sourceRefs: [retoldConflict],
  })).json<RecordReceipt>()
  const detail = (await send('GET', '/records/' + note.recordId, 200)).json<RecordDetail>()
  expect(detail.sourceRefs).toEqual([retoldConflict])
}), 5000)

test('AC24 只截数值的转述不能与纸本构成争议，S4 讨论摘要可以', phase(async () => {
  const target = await reading([s2, retoldConflict, s4])
  await reject(target, 'dispute', [s2, retoldConflict])
  await accept(target, 'dispute', s4)
}), 5000)

test('AC24 只截数值的转述不能核准原值，S5 日志可以', phase(async () => {
  const target = await reading([s2, s4, retoldSupport, s5])
  const disputed = await accept(target, 'dispute', s4)
  await reject(disputed, 'uphold', [retoldSupport])
  await accept(disputed, 'uphold', s5)
}), 5000)

test('AC24 同份来源先转述后实测，仅后句可发起争议', phase(async () => {
  const { first, last } = await material('转述：B 组电位 −1.50 V。仪器实测 B 组电位 −1.50 V。', '−1.50')
  expect(first.locator).not.toEqual(last.locator)
  const target = await reading([s2, first, last])
  await reject(target, 'dispute', [s2, first])
  await accept(target, 'dispute', last)
}), 5000)

test('AC24 句尾标明转述出处，截去括号仍不可作为独立佐证', phase(async () => {
  const conflict = (await material('电位 −1.50 V（转述自 S4）。', '−1.50')).first
  const support = (await material('电位 −1.40 V（转述自 S2）。', '−1.40')).first
  const target = await reading([s2, s4, conflict, support])
  await reject(target, 'dispute', [s2, conflict])
  await reject(await accept(target, 'dispute', s4), 'uphold', [support])
}), 5000)

test('AC24 同份来源先实测后转述，仅前句可核准', phase(async () => {
  const { first, last } = await material('仪器实测 B 组电位 −1.40 V。转述：B 组电位 −1.40 V。', '−1.40')
  expect(first.locator).not.toEqual(last.locator)
  const target = await reading([s2, s4, first, last])
  const disputed = await accept(target, 'dispute', s4)
  await reject(disputed, 'uphold', [last])
  await accept(disputed, 'uphold', first)
}), 5000)

test('AC24 多次整理即使未写转述标签，也不能当作新的独立佐证', phase(async () => {
  async function retell(derivedFrom: SourceRef, text: string): Promise<SourceRef> {
    const { sourceId, version } = (await send('POST', '/sources', 201, {
      kind: 'text', text, derivedFrom,
    })).json<SourceReceipt>()
    return { sourceId, version, locator: { kind: 'text', start: 0, end: Array.from(text).length } }
  }
  const first = await retell(s2, 'B 组的读数是 −1.40 V')
  const next = await retell(first, '本组数值 −1.40 V')
  const target = await reading([s2, s4, first, next, s5])
  await reject(target, 'dispute', [s4, first])
  const disputed = await accept(target, 'dispute', s4)
  await reject(disputed, 'uphold', [first, next])
  await accept(disputed, 'uphold', s5)
}), 5000)
