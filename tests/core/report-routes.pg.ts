import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest'
import type { AnalysisEvent } from '../../contracts/analyses.ts'
import type { FieldVersion } from '../../contracts/field-definition.ts'
import { id } from '../../contracts/identity.ts'
import type { Measurement } from '../../contracts/measurements.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import { isReportSnapshot } from '../../contracts/report.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { transaction } from '../../server/src/platform/database.ts'
import { readBackupReports } from '../../server/src/recovery/restore-reports.ts'
import type { ReportReceipt } from '../../server/src/reports/history.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
const uuid = new RegExp(id.pattern!)
const previewPath = '/reports/preview'
const keys = new Set<string>()
let lifetime = new AbortController()
let f: Fixture
let pending = Promise.resolve()

// A timed-out test can still have an in-flight request. Stop new work and
// wait for its transaction before removing any synthetic rows it could pin.
function phase(run: () => Promise<void>) {
  return () => {
    pending = pending.then(() => {
      lifetime.signal.throwIfAborted()
      return run()
    })
    return pending
  }
}

beforeAll(phase(async () => { f = await sourceFixture() }))

// Each case starts with an empty report inventory, regardless of test order.
afterEach(async () => {
  lifetime.abort()
  await Promise.allSettled([pending])
  if (!f) return
  // These two freshly initialized spaces are exclusive to this fixture.
  // Clean even a successful write whose response assertion failed.
  await transaction(f.owner, async db => {
    const spaces = [f.alpha.spaceId, f.beta.spaceId]
    for (const table of ['report_pins', 'report_revisions', 'report_baselines', 'analysis_events',
      'measurements', 'runs', 'revisions', 'records', 'field_versions']) {
      await db.query('DELETE FROM ' + table + ' WHERE space_id IN ($1,$2)', spaces)
    }
    await db.query('DELETE FROM operations WHERE space_id IN ($1,$2) AND operation_id=ANY($3::uuid[])',
      [...spaces, [...keys]])
  })
  keys.clear()
  pending = Promise.resolve()
  lifetime = new AbortController()
})

afterAll(async () => {
  lifetime.abort()
  await Promise.allSettled([pending])
  await f?.close()
})

async function send(path: string, status: number, payload?: object, key?: string | null, user = f.alpha) {
  lifetime.signal.throwIfAborted()
  const method = !payload ? 'GET' : path.startsWith('/records/') ? 'PATCH' : 'POST'
  const operation = payload && path !== previewPath && key !== null ? key ?? randomUUID() : undefined
  if (operation) keys.add(operation)
  const reply = await f.app.inject({
    method, url: '/api/v1' + path, ...(payload && { payload }),
    headers: { origin: f.origin, cookie: user.cookie, 'x-csrf-token': user.csrf,
      ...(operation && { 'idempotency-key': operation }) },
  })
  expect(reply.statusCode, method + ' ' + path).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  return reply
}

async function denied(path: string, status: number, code: string, payload?: object, key?: string | null, user = f.alpha) {
  const reply = await send(path, status, payload, key, user)
  expect(reply.json()).toMatchObject({ error: { code, retryable: false } })
  expect(reply.headers['x-report-operation']).toBeUndefined()
  expect(reply.body).not.toMatch(/冻结时的正文|采用的分析|手写判断|0\.100 M|17\.20 %/)
  return reply
}

async function preview(selection: { recordIds: string[] }) {
  const reply = await send(previewPath, 200, selection)
  const operation = reply.headers['x-report-operation']
  if (typeof operation !== 'string') throw new Error('Missing preview operation')
  expect(operation).toMatch(uuid)
  const snapshot: unknown = reply.json()
  if (!isReportSnapshot(snapshot)) throw new Error('Invalid report preview')
  expect(reply.body).not.toContain(operation)
  return { operation, snapshot }
}

function inventory(user = f.alpha) {
  lifetime.signal.throwIfAborted()
  return authorized(f.pool, user.cookie.split('=')[1]!, 'web', async db => {
    await enterBusiness(db)
    return readBackupReports(db)
  })
}

async function seed() {
  const { fieldVersionId } = (await send('/field-definitions', 201, { definition: {
    label: '浓度', meaning: '浓度', subject: '苹果酸', method: '合成配制', role: 'actual', input: { kind: 'quantity', unit: 'M' },
  } })).json<FieldVersion>()
  const bindings = (raw: string) => ({ fields: [{ fieldVersionId, entry: {
    fieldVersionId, role: 'actual', status: 'confirmed', disputed: false, evidence: [],
    value: { kind: 'quantity', raw, unit: 'M' },
  } }] })
  const run = (await send('/records', 201, {
    record: { kind: 'experiment', execution: 'ended', confirmExecution: true, body: '最初登记' },
    bindings: bindings('0.100'),
  })).json<RecordReceipt>()
  const measurement = (await send('/measurements', 201, {
    record: run, label: '合成测量', assets: [], readings: [{ label: '积分', status: 'received' }],
  })).json<Measurement>()
  const path = '/records/' + run.recordId
  const pinned = (await send(path, 200, { baseVersion: 1, changes: { body: '冻结时的正文' } })).json<RecordReceipt>()
  const analysis = {
    action: 'revise', baseSequence: 0, inputs: { measurementIds: [measurement.measurementId], runs: [] },
    label: '合成分析', body: '采用的分析', readings: [{ label: '估计值', status: 'quantified', raw: '17.20', unit: '%' }],
  }
  const { analysisId } = (await send('/analysis-events', 201, analysis)).json<AnalysisEvent>()
  const choice = { action: 'select', analysisId, baseSequence: 1, version: 1, reason: '初选' }
  await send('/analysis-events', 201, choice)
  const other = (await send('/records', 201, { kind: 'discussion', body: '另一个范围' })).json<RecordReceipt>()
  async function advance() {
    await send(path, 200, { baseVersion: 2, reason: '更正浓度', bindings: bindings('0.225') })
    const current = (await send(path, 200, { baseVersion: 3, changes: { body: '改后的正文' } })).json<RecordReceipt>()
    await send('/analysis-events', 201, { ...analysis, analysisId, baseSequence: 2, body: '改后的分析',
      readings: [{ label: '估计值', status: 'quantified', raw: '88.30', unit: '%' }] })
    await send('/analysis-events', 201, { ...choice, baseSequence: 3, version: 2, reason: '改选' })
    return current
  }
  async function checkOriginal(current: RecordReceipt) {
    // These unversioned endpoints must still point to the exact v4 revision.
    const head = { recordId: run.recordId, revisionId: current.revisionId, version: 4 }
    expect((await send(path, 200)).json()).toMatchObject({ ...head, runId: run.runId, body: '改后的正文' })
    const fields = (await send(path + '/fields', 200)).json()
    expect(fields).toMatchObject(head)
    expect(fields.bindings).toStrictEqual(bindings('0.225'))
  }
  return { run, measurement, pinned, analysis, analysisId, other, advance, checkOriginal }
}

async function confirmPreview(facts: Awaited<ReturnType<typeof seed>>) {
  const selection = { recordIds: [facts.run.recordId] }
  const changed = { recordIds: [facts.other.recordId] }
  await denied('/reports', 409, 'STALE_PREVIEW', selection)
  await denied('/reports', 400, 'INVALID_INPUT', selection, null)
  await denied(previewPath, 400, 'INVALID_INPUT', { ...selection, asOf: '2026-01-01T00:00:00.000Z' })
  const { operation, snapshot } = await preview(selection)
  expect(snapshot.citations).toMatchObject([
    { code: 'R-1', version: 2 }, { code: 'M-1', version: 1 }, { code: 'A-1', version: 2, analysisVersion: 1 },
  ])
  expect(snapshot.comparisons.flatMap(g => g.rows.map(r => r.result))).toEqual(expect.arrayContaining([
    expect.objectContaining({ state: 'quantified', value: 100, original: '0.100 M' }),
    expect.objectContaining({ state: 'excluded', original: '17.20 %' }),
  ]))
  await denied('/reports', 400, 'INVALID_INPUT', { ...selection, snapshot }, operation)
  await denied('/reports', 400, 'INVALID_INPUT', { ...selection, asOf: snapshot.asOf }, operation)
  await denied('/reports', 409, 'STALE_PREVIEW', selection)
  await denied('/reports', 409, 'STALE_PREVIEW', selection, operation, f.beta)
  await denied('/reports', 409, 'STALE_PREVIEW', changed, operation)
  expect((await send('/reports', 200)).json()).toStrictEqual({ items: [], next: null })
  expect(await inventory()).toStrictEqual([])

  // Change both the original record and the adopted analysis before saving.
  // No client snapshot or citation target is sent back to the server.
  const current = await facts.advance()
  const confirm = async () => (await send('/reports', 201, selection, operation)).json<ReportReceipt>()
  const receipt = await confirm()
  expect(receipt).toStrictEqual({ reportId: expect.stringMatching(uuid), version: 1 })
  expect(await confirm()).toStrictEqual(receipt)
  await denied('/reports', 409, 'OPERATION_REUSED', changed, operation)
  const live = await preview(selection)
  expect(live.operation).not.toBe(operation)
  expect(live.snapshot.citations).toMatchObject([
    { code: 'R-1', version: 4 }, { code: 'M-1', version: 1 }, { code: 'A-1', version: 4, analysisVersion: 2 },
  ])
  expect(live.snapshot.comparisons.flatMap(g => g.rows.map(r => r.result))).toEqual(expect.arrayContaining([
    expect.objectContaining({ value: 225, original: '0.225 M' }), expect.objectContaining({ original: '88.30 %' }),
  ]))
  const path = '/reports/' + receipt.reportId
  const first = { ...receipt, snapshot, body: '', restores: null }
  expect((await send(path, 200)).json()).toStrictEqual(first)
  return { operation, first, path, confirm, current }
}

test('D01 HTTP locks the reviewed facts, edits and restores prose, and reconciles exact K7 receipts', phase(async () => {
  const facts = await seed()
  const { operation, first, path, confirm, current } = await confirmPreview(facts)
  const { snapshot, reportId } = first
  const edit = { baseVersion: 1, body: '2026-12-23 手写判断，见 R-1、M-1 和 A-1。' }
  const editKey = randomUUID(), interimKey = randomUUID(), restoreKey = randomUUID()
  const interim = { baseVersion: 2, body: '暂存复核意见。' }
  const restore = { baseVersion: 3, fromVersion: 2 }
  const write = async (action: 'edit' | 'restore', input: object, key: string, version: number) => {
    expect((await send(path + '/' + action, 201, input, key)).json()).toStrictEqual({ reportId, version })
    await facts.checkOriginal(current)
  }
  await denied(path + '/edit', 400, 'INVALID_INPUT', { ...edit, snapshot })
  await denied(path + '/edit', 400, 'INVALID_INPUT', { ...edit, body: '不存在的 M-2。' })
  await write('edit', edit, editKey, 2)
  await denied(path + '/edit', 409, 'VERSION_CONFLICT', edit)
  await denied(path + '/edit', 409, 'OPERATION_REUSED', interim, editKey)
  await write('edit', interim, interimKey, 3)
  await write('restore', restore, restoreKey, 4)
  await denied(path + '/restore', 409, 'VERSION_CONFLICT', restore)
  await write('restore', restore, restoreKey, 4)
  await write('edit', edit, editKey, 2)
  expect(await confirm()).toStrictEqual({ reportId, version: 1 })
  await facts.checkOriginal(current)

  const revisions = [
    { version: 1, operationId: operation, body: '', restores: null },
    { version: 2, operationId: editKey, body: edit.body, restores: null },
    { version: 3, operationId: interimKey, body: interim.body, restores: null },
    { version: 4, operationId: restoreKey, body: edit.body, restores: 2 },
  ]
  for (const { version, body, restores } of revisions) {
    const expected = { reportId, version, body, restores, snapshot: { ...snapshot, version } }
    expect((await send(path + '?version=' + version, 200)).json()).toStrictEqual(expected)
    if (version === 4) expect((await send(path, 200)).json()).toStrictEqual(expected)
  }
  expect((await send('/reports', 200)).json()).toStrictEqual({
    items: [{ reportId, version: 4, title: snapshot.title, asOf: snapshot.asOf }], next: null,
  })
  const cite = path + '/versions/4/citations/'
  const record = {
    kind: 'record', code: 'R-1', version: 2, body: '冻结时的正文', sections: {},
    fields: [{ metric: '浓度', role: 'actual', unit: 'M', raw: '0.100',
      decision: 'confirmed', disputed: false, detection: 'quantified' }],
  }
  expect((await send(cite + 'R-1', 200)).json()).toStrictEqual(record)
  expect((await send(path + '/versions/1/citations/R-1', 200)).json()).toStrictEqual(record)
  const { measurement, analysis, analysisId, pinned, run } = facts
  expect((await send(cite + 'M-1', 200)).json()).toStrictEqual({
    kind: 'measurement', code: 'M-1', version: 1, recordVersion: 1, label: measurement.label, readings: measurement.readings,
  })
  expect((await send(cite + 'A-1', 200)).json()).toStrictEqual({
    kind: 'analysis', code: 'A-1', version: 2, selectedVersion: 1,
    label: analysis.label, body: analysis.body, readings: analysis.readings,
  })
  await denied(cite + 'R-2', 404, 'NOT_FOUND')
  await denied(path + '/versions/5/citations/R-1', 404, 'NOT_FOUND')
  expect((await send('/reports', 200, undefined, undefined, f.beta)).json()).toStrictEqual({ items: [], next: null })
  for (const url of [path, path + '?version=1', cite + 'R-1', cite + 'M-1', cite + 'A-1']) {
    await denied(url, 404, 'NOT_FOUND', undefined, undefined, f.beta)
  }
  await denied(path + '/edit', 404, 'NOT_FOUND', edit, editKey, f.beta)
  await denied(path + '/restore', 404, 'NOT_FOUND', restore, restoreKey, f.beta)
  expect(await inventory(f.beta)).toStrictEqual([])
  const reports = await inventory()
  expect(reports).toMatchObject([{ reportId, revisions }])
  expect(reports[0]!.baseline).toStrictEqual({ snapshot, targets: [
    { kind: 'record', code: 'R-1', record: pinned },
    { kind: 'measurement', code: 'M-1', measurementId: measurement.measurementId, record: run },
    { kind: 'analysis', code: 'A-1', analysisId, sequence: 2, selectedVersion: 1 },
  ] })
}))

test('G31 R citations reveal only confirmed undisputed text hypotheses from the frozen record version', phase(async () => {
  const body = '正文只描述灯箱位置。'
  const metric = '色差成因'
  const original = '色差可能与光照有关。'
  const revised = '色差可能与背景有关。'
  async function slot(label: string, raw: string, status: 'confirmed' | 'pending', disputed: boolean,
    role: 'hypothesis' | 'observation' = 'hypothesis', kind: 'text' | 'single' = 'text') {
    const input = kind === 'single' ? { kind, options: [raw] } : { kind }
    const { fieldVersionId } = (await send('/field-definitions', 201, { definition: {
      label, meaning: label, subject: '合成色卡', method: '目视', role, input,
    } })).json<FieldVersion>()
    return { fieldVersionId, entry: { fieldVersionId, role, status, disputed, evidence: [], value: { kind, raw } } }
  }
  const fields = [
    await slot('待核假设', '可能与湿度有关。', 'pending', false),
    await slot(metric, original, 'confirmed', false),
    await slot('争议假设', '可能与角度有关。', 'confirmed', true),
    await slot('观察结果', '色卡偏蓝。', 'confirmed', false, 'observation'),
    await slot('备选因素', '照射时长', 'confirmed', false, 'hypothesis', 'single'),
  ]
  const { recordId } = (await send('/records', 201, {
    record: { kind: 'note', body }, bindings: { fields },
  })).json<RecordReceipt>()
  const selection = { recordIds: [recordId] }
  const { operation, snapshot } = await preview(selection)
  const request = { ...selection, operationId: operation }
  const open = previewPath + '/citations/R-1'
  const expected = (version: number, text: string) => ({
    kind: 'record', code: 'R-1', version, body, sections: {}, fields: [], hypotheses: [{ metric, text }],
  })
  const privateText = [body, revised, ...fields.map(field => field.entry.value.raw)]
  function excludesText(content: string) {
    for (const text of privateText) expect(content).not.toContain(text)
  }
  excludesText(JSON.stringify(snapshot))
  excludesText((await denied(open, 409, 'STALE_PREVIEW', request, null, f.beta)).body)

  // Advance the same field before opening the preview or saving the report.
  const changed = structuredClone(fields)
  changed[1]!.entry.value.raw = revised
  await send('/records/' + recordId, 200, { baseVersion: 1, reason: '修订解释', bindings: { fields: changed } })
  expect((await send(open, 200, request, null)).json()).toStrictEqual(expected(1, original))
  const saved = (await send('/reports', 201, selection, operation)).json<ReportReceipt>()
  const path = '/reports/' + saved.reportId
  const cite = path + '/versions/1/citations/R-1'
  expect((await send(path, 200)).json()).toStrictEqual({ ...saved, body: '', restores: null, snapshot })
  excludesText((await denied(cite, 404, 'NOT_FOUND', undefined, undefined, f.beta)).body)
  const current = await preview(selection)
  excludesText(JSON.stringify(current.snapshot))
  expect((await send(open, 200, { ...selection, operationId: current.operation }, null)).json())
    .toStrictEqual(expected(2, revised))
  expect((await send(cite, 200)).json()).toStrictEqual(expected(1, original))
}))
