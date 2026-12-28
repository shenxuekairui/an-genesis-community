// Same AC28 inputs as report-preview.pg.ts. Only the synthetic sources, records,
// measurements and analysis are seeded. All report actions belong to the Web UI.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { AnalysisEvent } from '../../contracts/analyses.ts'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { FieldDefinition, FieldVersion } from '../../contracts/field-definition.ts'
import type { FieldValue } from '../../contracts/field-value.ts'
import type { Measurement } from '../../contracts/measurements.ts'
import type { RecordBindings } from '../../contracts/record-bindings.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
const experiment = { kind: 'experiment', execution: 'ended', confirmExecution: true }

function quantity(pin: FieldVersion, raw: string | null, options: Partial<Pick<FieldValue, 'status' | 'detection' | 'reference'>> = {}) {
  const { fieldVersionId, definition: { role, input } } = pin
  if (input.kind !== 'quantity') throw new Error('Expected a numeric field')
  const entry: FieldValue = {
    fieldVersionId, role, evidence: [], status: 'confirmed', disputed: options.status === 'disputed', ...options,
    value: raw === null ? null : { kind: 'quantity', raw, unit: input.unit },
  }
  return { fieldVersionId, entry }
}

export async function seedAc28({ alpha, app, origin }: Fixture) {
  async function write<T>(path: string, payload: object) {
    const patch = path.startsWith('records/')
    const reply = await app.inject({
      method: patch ? 'PATCH' : 'POST', url: '/api/v1/' + path, payload,
      headers: { origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf, 'idempotency-key': randomUUID() },
    })
    assert.equal(reply.statusCode, patch ? 200 : 201)
    return reply.json<T>()
  }
  async function source(payload: object) {
    const { sourceId, version } = await write<SourceReceipt>('sources', payload)
    return { sourceId, version }
  }
  function field(label: string, subject: string, unit: string, role: FieldDefinition['role'] = 'actual') {
    const definition: FieldDefinition = { label, meaning: label, subject, role, method: '合成方法', input: { kind: 'quantity', unit } }
    return write<FieldVersion>('field-definitions', { definition })
  }
  function run(body: string, fields: RecordBindings['fields'], extra: object) {
    return write<RecordReceipt>('records', { record: { ...experiment, body, ...extra }, bindings: { fields } })
  }

  const day = { localDate: '2026-12-22', precision: 'day' }
  const nextDay = { localDate: '2026-12-23', precision: 'day' }
  const sheet = await source({ kind: 'text', text: 'E-017、E-018、E-019 各 3 h，−1.40 V，Ag/AgCl。' })
  const ph = await field('pH', '苹果酸溶液', 'pH')
  const potential = await field('电位', '工作电极', 'V')
  const yieldPin = await field('产率', '电解产物', '%', 'result')
  const group = (body: string, value: string) => run(body, [
    quantity(ph, value), quantity(potential, '−1.40', { reference: 'Ag/AgCl' }),
    quantity(yieldPin, null, { detection: 'pending' }),
  ], { occurred: day, sourceRefs: [sheet] })
  const a = await group('E-017 A 组 T-17 L-17', '1.5')
  const b = await group('E-018 B 组 T-18 L-18 观察气泡', '2.5')
  const c = await group('E-019 C 组 T-19 L-19', '4.2')
  assert(a.runId && b.runId && c.runId)
  assert.equal(new Set([a.runId, b.runId, c.runId]).size, 3)
  const discussion = await write<RecordReceipt>('records', {
    kind: 'discussion', occurred: nextDay, body: 'B 组 −1.50 V，下次改变搅拌条件。', relatedIds: [b.recordId],
  })
  assert(!discussion.runId)
  const external = (filename: string) => source({
    kind: 'external', locator: 'NMR_L18/1/' + filename, details: { filename },
  })
  const fid = await external('fid')
  const acqus = await external('acqus')
  const event = { kind: 'return', occurred: nextDay, body: 'L-18 核磁回传', sourceRefs: [fid, acqus] }
  const path = 'records/' + b.recordId
  const returned = await write<RecordReceipt>(path, {
    baseVersion: b.version, changes: { event, sourceRefs: [sheet, fid, acqus] },
  })
  assert.equal(returned.version, 2)
  assert.equal(returned.runId, b.runId)
  const measurement = await write<Measurement>('measurements', {
    record: returned, label: 'L-18 核磁', readings: [{ label: '积分', status: 'received' }],
    assets: [{ role: 'original', ...fid }, { role: 'configuration', ...acqus }],
  })
  const latest = await write<RecordReceipt>(path, {
    baseVersion: returned.version, reason: '登记收到数据', bindings: { fields: [
      quantity(ph, '2.5'), quantity(potential, '−1.40', { reference: 'Ag/AgCl' }),
      quantity(yieldPin, null, { detection: 'received' }),
    ] },
  })
  assert.equal(latest.version, 3)
  assert.equal(latest.runId, b.runId)

  const analysis = {
    action: 'revise', baseSequence: 0, label: 'A 组对照分析', body: 'PRIVATE_ANALYSIS',
    inputs: { measurementIds: [measurement.measurementId], runs: [a] },
    readings: [{ label: '产率估计', status: 'quantified', raw: '17.20', unit: '%' }],
  }
  const { analysisId } = await write<AnalysisEvent>('analysis-events', analysis)
  await write<AnalysisEvent>('analysis-events', {
    action: 'select', analysisId, baseSequence: 1, version: 1, reason: '保留首版方法',
  })
  await write<AnalysisEvent>('analysis-events', {
    ...analysis, analysisId, baseSequence: 2, label: '未采用新版',
    readings: [{ label: '产率估计', status: 'quantified', raw: '88.30', unit: '%' }],
  })

  return {
    records: [a, latest, c, discussion],
    privateIds: [analysisId, measurement.measurementId, b.runId, latest.revisionId, fid.sourceId, acqus.sourceId],
  }
}
