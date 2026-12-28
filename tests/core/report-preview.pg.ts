import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { AnalysisEvent } from '../../contracts/analyses.ts'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { FieldDefinition, FieldVersion } from '../../contracts/field-definition.ts'
import type { FieldValue } from '../../contracts/field-value.ts'
import type { Measurement } from '../../contracts/measurements.ts'
import type { RecordBindings } from '../../contracts/record-bindings.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import { isReportSnapshot, type ReportSnapshot } from '../../contracts/report.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type Browser = Fixture['alpha']
const endpoint = '/reports/preview'
const experiment = { kind: 'experiment', execution: 'ended', confirmExecution: true }
let f: Fixture
let peer: Browser

beforeAll(async () => {
  f = await sourceFixture()
  const login = await f.app.inject({
    method: 'POST', url: '/api/v1/sessions', headers: { origin: f.origin }, payload: f.admin,
  })
  expect(login.statusCode).toBe(200)
  const cookie = login.cookies[0]!
  peer = { cookie: cookie.name + '=' + cookie.value, csrf: String(login.headers['x-csrf-token']), spaceId: f.alpha.spaceId }
  expect(peer.cookie !== f.alpha.cookie).toBe(true)
})

afterAll(async () => {
  if (!f) return
  try {
    const space = [f.alpha.spaceId]
    await f.owner.query('DELETE FROM analysis_events WHERE space_id=$1', space)
    await f.owner.query('DELETE FROM measurements WHERE space_id=$1', space)
    await f.owner.query('UPDATE revisions SET field_bindings=NULL WHERE space_id=$1 AND field_bindings IS NOT NULL', space)
    await f.owner.query('DELETE FROM field_versions WHERE space_id=$1', space)
  } finally { await f.close() }
})

async function send(path: string, payload: object, status: number, actor: Browser | null = f.alpha) {
  const method = path.startsWith('/records/') ? 'PATCH' : 'POST'
  const reply = await f.app.inject({
    method, url: '/api/v1' + path, payload,
    headers: {
      origin: f.origin, ...(actor && { cookie: actor.cookie, 'x-csrf-token': actor.csrf }),
      ...(path !== endpoint && { 'idempotency-key': randomUUID() }),
    },
  })
  expect(reply.statusCode, method + ' ' + path).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  return reply
}

async function preview(records: RecordReceipt[], actor = peer): Promise<ReportSnapshot> {
  const reply = await send(endpoint, { recordIds: records.map(r => r.recordId) }, 200, actor)
  const body: unknown = reply.json()
  if (!isReportSnapshot(body)) throw new Error('Invalid public report snapshot or citation graph')
  return body
}

async function field(label: string, subject: string, unit: string, role: FieldDefinition['role'] = 'actual') {
  const definition: FieldDefinition = { label, meaning: label, subject, role, method: '合成方法', input: { kind: 'quantity', unit } }
  return (await send('/field-definitions', { definition }, 201)).json<FieldVersion>()
}

function quantity(pin: FieldVersion, raw: string | null, options: Partial<Pick<FieldValue, 'status' | 'detection' | 'reference'>> = {}) {
  const { fieldVersionId, definition: { role, input } } = pin
  if (input.kind !== 'quantity') throw new Error('Expected a numeric field')
  const entry: FieldValue = {
    fieldVersionId, role, evidence: [], status: 'confirmed', disputed: options.status === 'disputed', ...options,
    value: raw === null ? null : { kind: 'quantity', raw, unit: input.unit },
  }
  return { fieldVersionId, entry }
}

async function run(body: string, fields: RecordBindings['fields'], extra: object = {}) {
  return (await send('/records', {
    record: { ...experiment, body, ...extra }, bindings: { fields },
  }, 201)).json<RecordReceipt>()
}

test('preview uses the signed-in selection only, rejects foreign and malformed selections atomically', async () => {
  const own = (await send('/records', { ...experiment, body: 'PRIVATE_ALPHA' }, 201)).json<RecordReceipt>()
  const other = (await send('/records', { kind: 'discussion', body: 'PRIVATE_BETA' }, 201, f.beta)).json<RecordReceipt>()
  const selection = { recordIds: [own.recordId] }
  await send(endpoint, selection, 401, null)
  await send(endpoint, selection, 403, { ...peer, csrf: f.beta.csrf })
  for (const payload of [
    {}, { recordIds: [] }, { recordIds: ['invalid'] }, { recordIds: Array(101).fill(own.recordId) },
    { ...selection, asOf: '2026-12-23T00:00:00Z' }, { ...selection, comparisons: [] }, { ...selection, spaceId: f.beta.spaceId },
  ]) {
    expect((await send(endpoint, payload, 400)).json()).toMatchObject({ error: { code: 'INVALID_INPUT' } })
  }
  for (const actor of [f.alpha, f.beta]) {
    for (const recordIds of [[own.recordId, other.recordId], [randomUUID()]]) {
      const denied = await send(endpoint, { recordIds }, 404, actor)
      expect(denied.json()).toEqual({ error: {
        code: 'NOT_FOUND', retryable: false, message: expect.any(String), requestId: expect.any(String),
      } })
      for (const text of [...recordIds, 'PRIVATE_ALPHA', 'PRIVATE_BETA']) expect(denied.body).not.toContain(text)
    }
  }
  const report = await preview([own, own])
  expect(report.citations).toEqual([{ code: 'R-1', version: 1, label: expect.stringContaining('实验') }])
  expect(report.selection).toContain('手选 1 条')
  expect(report.statements[0]?.text).toContain('共开展 1 次')
  expect((await preview([other], f.beta)).statements[0]?.text).toContain('共开展 0 次')
})

test('AC26 combines pinned M and mM for the same substance while separating other substances and references', async () => {
  const molar = await field('浓度', '苹果酸', 'M')
  const potential = await field('电位', '工作电极', 'V')
  const a = await run('甲', [quantity(molar, '0.1'), quantity(potential, '−1.40', { reference: 'Ag/AgCl' })])
  const milli = (await send('/field-definitions', {
    fieldId: molar.fieldId, baseVersion: molar.version,
    definition: { ...molar.definition, label: '改名后浓度', input: { kind: 'quantity', unit: 'mM' } },
  }, 201)).json<FieldVersion>()
  const b = await run('乙', [quantity(milli, '100'), quantity(potential, '−1.40', { reference: 'RHE' })])
  const c = await run('丙', [quantity(await field('浓度', '柠檬酸', 'mM'), '100'), quantity(potential, '−1.40')])
  const report = await preview([a, b, c, a])
  const concentrations = report.comparisons.filter(group => group.unit === 'mM')
  expect(concentrations).toHaveLength(2)
  expect(concentrations[0]).toMatchObject({
    metric: '浓度', context: expect.stringContaining('苹果酸'), rows: [
      { refs: ['R-1'], result: { state: 'quantified', value: 100, original: '0.1 M' } },
      { refs: ['R-2'], result: { state: 'quantified', value: 100, original: '100 mM' } },
    ],
  })
  expect(concentrations[1]).toMatchObject({ context: expect.stringContaining('柠檬酸'), rows: [{ refs: ['R-3'] }] })
  const potentials = report.comparisons.filter(group => group.metric === '电位')
  expect(potentials).toMatchObject([
    { context: expect.stringContaining('Ag/AgCl'), rows: [{ refs: ['R-1'], result: { state: 'quantified' } }] },
    { context: expect.stringContaining('RHE'), rows: [{ refs: ['R-2'], result: { state: 'quantified' } }] },
    { rows: [{ refs: ['R-3'], result: { state: 'excluded', reason: expect.stringContaining('参比未知') } }] },
  ])
})

test('AC27 only a confirmed zero qualifies among missing, disputed, pending and unreviewed numeric values', async () => {
  const pin = await field('产率', '合成产物', '%', 'result')
  const confirmed = await run('确认零', [quantity(pin, '0.00')])
  const pending = await run('尚待核定', [quantity(pin, '98', { status: 'pending' })])
  const disputed = await run('争议值', [quantity(pin, '99', { status: 'disputed' })])
  const states = ['unrecorded', 'pending', 'received', 'not_detected', 'failed', 'below_loq'] as const
  await send('/measurements', {
    record: confirmed, label: '补充读数', assets: [], readings: [
      ...states.map(status => ({ label: '产率', status })),
      { label: '产率', status: 'quantified', raw: '0', unit: '%' },
    ],
  }, 201)
  const report = await preview([confirmed, pending, disputed])
  const results = report.comparisons.flatMap(group => group.rows.map(row => row.result))
  expect(results).toEqual([
    { state: 'quantified', value: 0, original: '0.00 %', role: 'result', decision: 'confirmed', disputed: false },
    { state: 'excluded', original: '98 %', reason: expect.stringContaining('待确认') },
    { state: 'excluded', original: '99 %', reason: expect.stringContaining('争议') },
    ...states.map(state => ({ state })),
    { state: 'excluded', original: '0 %', reason: expect.stringContaining('缺少已确认') },
  ])
  expect(report.statements.some(s => s.kind === 'exception' && s.text.includes('检测失败'))).toBe(true)
  expect(report.statements.some(s => s.text.includes('缺少已确认的定量结果'))).toBe(false)
})

async function source(payload: object) {
  const { sourceId, version } = (await send('/sources', payload, 201)).json<SourceReceipt>()
  return { sourceId, version }
}

test('AC28 counts three runs and one return, pins measurement and chosen analysis, and invents no yield', async () => {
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
  expect(new Set([a.runId, b.runId, c.runId]).size).toBe(3)
  const discussion = (await send('/records', {
    kind: 'discussion', occurred: nextDay, body: 'B 组 −1.50 V，下次改变搅拌条件。', relatedIds: [b.recordId],
  }, 201)).json<RecordReceipt>()
  const external = (filename: string) => source({
    kind: 'external', locator: 'NMR_L18/1/' + filename, details: { filename },
  })
  const fid = await external('fid')
  const acqus = await external('acqus')
  const event = { kind: 'return', occurred: nextDay, body: 'L-18 核磁回传', sourceRefs: [fid, acqus] }
  const path = '/records/' + b.recordId
  const returned = (await send(path, {
    baseVersion: b.version, changes: { event, sourceRefs: [sheet, fid, acqus] },
  }, 200)).json<RecordReceipt>()
  const measurement = (await send('/measurements', {
    record: returned, label: 'L-18 核磁', readings: [{ label: '积分', status: 'received' }],
    assets: [{ role: 'original', ...fid }, { role: 'configuration', ...acqus }],
  }, 201)).json<Measurement>()
  const latest = (await send(path, {
    baseVersion: returned.version, reason: '登记收到数据', bindings: { fields: [
      quantity(ph, '2.5'), quantity(potential, '−1.40', { reference: 'Ag/AgCl' }),
      quantity(yieldPin, null, { detection: 'received' }),
    ] },
  }, 200, peer)).json<RecordReceipt>()
  expect(latest).toMatchObject({ runId: b.runId, version: 3 })

  const analysis = {
    action: 'revise', baseSequence: 0, label: 'A 组对照分析', body: 'PRIVATE_ANALYSIS',
    inputs: { measurementIds: [measurement.measurementId], runs: [a] },
    readings: [{ label: '产率估计', status: 'quantified', raw: '17.20', unit: '%' }],
  }
  const { analysisId } = (await send('/analysis-events', analysis, 201)).json<AnalysisEvent>()
  await send('/analysis-events', {
    action: 'select', analysisId, baseSequence: 1, version: 1, reason: '保留首版方法',
  }, 201)
  await send('/analysis-events', {
    ...analysis, analysisId, baseSequence: 2, label: '未采用新版',
    readings: [{ label: '产率估计', status: 'quantified', raw: '88.30', unit: '%' }],
  }, 201)
  for (const subset of [[a, c], [latest, c, discussion]]) {
    const partial = await preview(subset)
    expect(partial.citations.some(citation => citation.code.startsWith('A-'))).toBe(false)
    expect(JSON.stringify(partial)).not.toContain('17.20 %')
  }

  const report = await preview([a, b, c, discussion, latest])
  expect(report.citations).toMatchObject([
    { code: 'R-1', version: 1 }, { code: 'R-2', version: latest.version, label: '实验 · 2026-12-22' },
    { code: 'R-3', version: 1 }, { code: 'R-4', version: 1, label: '讨论 · 2026-12-23' },
    { code: 'M-1', label: '测量 · L-18 核磁（关联记录第 2 版）' },
    { code: 'A-1', label: '分析 · A 组对照分析', version: 3, analysisVersion: 1 },
  ])
  const summary = report.statements[0]!
  expect(summary).toMatchObject({ kind: 'executed', refs: ['R-1', 'R-2', 'R-3', 'R-4'] })
  expect(summary.text).toContain('共开展 3 次')
  expect(summary.text).toContain('已结束 3')
  expect(summary.text).toContain('按回传事件去重共 1 次')
  expect(report.statements).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'executed', refs: ['R-2'], text: expect.stringContaining('已登记检测回传') }),
    expect.objectContaining({ kind: 'pending', refs: ['R-4'] }),
    expect.objectContaining({ kind: 'gap', text: expect.stringContaining('缺少已确认的定量结果') }),
  ]))
  expect(report.statements.some(s => s.kind === 'conclusion' || s.kind === 'hypothesis')).toBe(false)
  const rows = (metric: string) => report.comparisons.find(group => group.metric === metric)?.rows
  expect(rows('产率')?.map(r => r.result.state)).toEqual(['pending', 'received', 'pending'])
  expect(rows('pH')?.map(r => r.result)).toMatchObject([{ value: 1.5 }, { value: 2.5 }, { value: 4.2 }])
  expect(rows('积分')).toMatchObject([{ refs: ['M-1', 'R-2'], result: { state: 'received' } }])
  expect(rows('产率估计')).toMatchObject([{
    refs: expect.arrayContaining(['A-1', 'M-1', 'R-1', 'R-2']),
    result: { state: 'excluded', original: '17.20 %' },
  }])
  expect(report.comparisons.flatMap(g => g.rows).some(({ result }) =>
    result.state === 'quantified' && result.role === 'result')).toBe(false)
  for (const hidden of [analysisId, measurement.measurementId, b.recordId, b.runId!, latest.revisionId, fid.sourceId,
    'NMR_L18', 'PRIVATE_ANALYSIS', '未采用新版', '88.30 %', '搅拌条件', 'E-018', '排名']) {
    expect(JSON.stringify(report)).not.toContain(hidden)
  }
})

test('a record spanning multiple measurement and analysis pages is reported in full without adopting unchosen results', async () => {
  const record = (await send('/records', { ...experiment, body: '跨页合成实验' }, 201)).json<RecordReceipt>()
  const labels: string[] = []
  for (let n = 1; n <= 17; n++) {
    const label = '重测 ' + n
    const { measurementId } = (await send('/measurements', {
      record, label, assets: [], readings: [{ label, status: 'pending' }],
    }, 201)).json<Measurement>()
    labels.push(label)
    await send('/analysis-events', {
      action: 'revise', baseSequence: 0, label: '未采纳分析', body: '待核查',
      inputs: { measurementIds: [measurementId], runs: [] },
      readings: [{ label: '未采纳读数', status: 'quantified', raw: String(n), unit: 's' }],
    }, 201)
  }
  const report = await preview([record, record])
  expect(report.citations).toHaveLength(1 + 2 * labels.length)
  expect(report.citations.filter(c => c.label === '分析 · 未选版')).toHaveLength(labels.length)
  expect(report.comparisons.map(g => g.metric).sort()).toEqual(labels.sort())
  expect(report.comparisons.flatMap(g => g.rows.map(row => row.result.state))).toEqual(labels.map(() => 'pending'))
  expect(report.statements[0]?.text).toContain('共开展 1 次')
})
