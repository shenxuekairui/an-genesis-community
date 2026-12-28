import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { AnalysisEvent } from '../../contracts/analyses.ts'
import type { FieldVersion } from '../../contracts/field-definition.ts'
import type { Measurement } from '../../contracts/measurements.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import { isReportSnapshot } from '../../contracts/report.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { migrate } from '../../infra/local/database.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { transaction } from '../../server/src/platform/database.ts'
import { command, type Context } from '../../server/src/records/store.ts'
import { createReportHistory, type ReportReceipt } from '../../server/src/reports/history.ts'
import { pgReportHistoryStore } from '../../server/src/reports/history-store.ts'
import { readReportSnapshot } from '../../server/src/reports/read.ts'
import { readBackupAnalyses } from '../../server/src/recovery/restore-analyses.ts'
import { readBackupFields } from '../../server/src/recovery/restore-fields.ts'
import { readBackupMeasurements } from '../../server/src/recovery/restore-measurements.ts'
import { readBackupRecords } from '../../server/src/recovery/restore-records.ts'
import { readBackupReports } from '../../server/src/recovery/restore-reports.ts'
import { reportFactCheck } from '../../server/src/recovery/restore-reports-facts.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
const history = createReportHistory(pgReportHistoryStore)
const setupKeys = new Set<string>()
const reportKeys = new Set<string>()
const reportIds = new Set<string>()
let f: Fixture

beforeAll(async () => { f = await sourceFixture() })

afterAll(async () => {
  if (!f) return
  try {
    await transaction(f.owner, async db => {
      const reports = [f.alpha.spaceId, [...reportIds]]
      for (const table of ['report_pins', 'report_revisions', 'report_baselines']) {
        await db.query('DELETE FROM ' + table + ' WHERE space_id=$1 AND report_id=ANY($2::uuid[])', reports)
      }
      const own = ' WHERE space_id=$1 AND operation_id=ANY($2::uuid[])'
      await db.query('DELETE FROM operations' + own, [f.alpha.spaceId, [...reportKeys]])
      const setup = [f.alpha.spaceId, [...setupKeys]]
      await db.query('DELETE FROM analysis_events' + own, setup)
      await db.query('DELETE FROM measurements' + own, setup)
      await db.query('UPDATE revisions SET field_bindings=NULL' + own + ' AND field_bindings IS NOT NULL', setup)
      await db.query('DELETE FROM field_versions' + own, setup)
    })
  } finally { await f.close() }
})

// The supporting records go through their existing HTTP commands. Exercise
// the report port itself inside the real account lock, role and transaction.
async function seed<T>(path: string, payload: object) {
  const operation = randomUUID()
  setupKeys.add(operation)
  const patch = path.startsWith('/records/')
  const reply = await f.app.inject({
    method: patch ? 'PATCH' : 'POST', url: '/api/v1' + path, payload,
    headers: { origin: f.origin, cookie: f.alpha.cookie, 'x-csrf-token': f.alpha.csrf, 'idempotency-key': operation },
  })
  expect(reply.statusCode, path).toBe(patch ? 200 : 201)
  return reply.json<T>()
}

function scoped<T>(work: (ctx: Context) => Promise<T>, user = f.alpha, operation = randomUUID()) {
  return authorized(f.pool, user.cookie.split('=')[1]!, 'web', async (db, actor) => {
    await enterBusiness(db)
    return work({ db, actor, storage: f.storage, operation })
  })
}

function write(path: string, input: object, work: (ctx: Context) => Promise<ReportReceipt>, key = randomUUID()) {
  reportKeys.add(key)
  return scoped(async ctx => {
    const receipt = await command(ctx, 'POST /api/v1/reports' + path, input, () => work(ctx)) as ReportReceipt
    reportIds.add(receipt.reportId)
    return receipt
  }, f.alpha, key)
}

function freeze(record: RecordReceipt, key = randomUUID()) {
  const selection = { recordIds: [record.recordId] }
  return write('', selection, ctx => history.create(ctx, selection), key)
}

function edit(id: string, baseVersion: number, body: string, key = randomUUID()) {
  const input = { baseVersion, body }
  return write('/' + id + '/edit', input, ctx => history.edit(ctx, id, input), key)
}

test('027 freezes the selected revision, older measurement and adopted analysis across later edits', async () => {
  const { fieldVersionId } = await seed<FieldVersion>('/field-definitions', { definition: {
    label: '浓度', meaning: '浓度', subject: '苹果酸', method: '合成配制', role: 'actual', input: { kind: 'quantity', unit: 'M' },
  } })
  const bindings = (raw: string) => ({ fields: [{ fieldVersionId, entry: {
    fieldVersionId, role: 'actual', status: 'confirmed', disputed: false, evidence: [],
    value: { kind: 'quantity', raw, unit: 'M' },
  } }] })
  const run = await seed<RecordReceipt>('/records', {
    record: { kind: 'experiment', execution: 'ended', confirmExecution: true, body: '最初登记' },
    bindings: bindings('0.100'),
  })
  const measurement = await seed<Measurement>('/measurements', {
    record: run, label: '合成测量', readings: [{ label: '积分', status: 'received' }], assets: [],
  })
  const path = '/records/' + run.recordId
  const pinned = await seed<RecordReceipt>(path, { baseVersion: 1, changes: { body: '冻结时的记录' } })
  const analysis = {
    action: 'revise', baseSequence: 0, inputs: { measurementIds: [measurement.measurementId], runs: [] },
    label: '合成分析', body: '当时采用的分析', readings: [{ label: '估计值', status: 'quantified', raw: '17.20', unit: '%' }],
  }
  const { analysisId } = await seed<AnalysisEvent>('/analysis-events', analysis)
  const choice = { action: 'select', analysisId, baseSequence: 1, version: 1, reason: '初选' }
  await seed('/analysis-events', choice)
  await seed('/analysis-events', {
    ...analysis, analysisId, baseSequence: 2, body: '后来采用的分析',
    readings: [{ label: '估计值', status: 'quantified', raw: '88.30', unit: '%' }],
  })

  const key = randomUUID()
  const receipt = await freeze(pinned, key)
  const { reportId } = receipt
  expect(receipt).toEqual({ reportId: expect.any(String), version: 1 })
  const first = await scoped(ctx => history.read(ctx, reportId))
  expect(first).toMatchObject({ reportId, version: 1, body: '', restores: null })
  expect(isReportSnapshot(first.snapshot)).toBe(true)
  expect(first.snapshot.citations).toMatchObject([
    { code: 'R-1', version: 2 }, { code: 'M-1', version: 1 }, { code: 'A-1', version: 3, analysisVersion: 1 },
  ])
  const results = first.snapshot.comparisons.flatMap(g => g.rows.map(r => r.result))
  expect(results).toEqual(expect.arrayContaining([
    expect.objectContaining({ state: 'quantified', value: 100, original: '0.100 M' }),
    expect.objectContaining({ state: 'excluded', original: '17.20 %' }),
  ]))
  expect(JSON.stringify(first.snapshot)).not.toMatch(/冻结时的记录|当时采用的分析|后来采用的分析|88\.30/)
  const pins = await scoped(({ db }) => db.query(
    'SELECT code,revision_id,measurement_id,analysis_id,sequence,selected_version FROM report_pins WHERE report_id=$1 ORDER BY position',
    [reportId]))
  expect(pins.rows).toMatchObject([
    { code: 'R-1', revision_id: pinned.revisionId },
    { code: 'M-1', revision_id: run.revisionId, measurement_id: measurement.measurementId },
    { code: 'A-1', analysis_id: analysisId, sequence: 3, selected_version: 1 },
  ])

  await seed(path, { baseVersion: 2, reason: '合成更正', bindings: bindings('0.225') })
  await seed(path, { baseVersion: 3, changes: { body: '最新正文' } })
  await seed('/analysis-events', { ...choice, baseSequence: 3, version: 2, reason: '改选' })
  const live = await scoped(ctx => readReportSnapshot(ctx, { recordIds: [run.recordId] }))
  expect(live.citations).toMatchObject([
    { code: 'R-1', version: 4 }, { code: 'M-1', version: 1 }, { code: 'A-1', version: 4, analysisVersion: 2 },
  ])
  expect(live.comparisons.flatMap(g => g.rows.map(r => r.result))).toEqual(expect.arrayContaining([
    expect.objectContaining({ value: 225, original: '0.225 M' }), expect.objectContaining({ original: '88.30 %' }),
  ]))
  expect(await freeze(pinned, key)).toEqual(receipt)
  const body = '2026-12-23 第 2 次核对 R-1、M-1 和 A-1，M1 组拟复测 0.200 M。'
  await expect(edit(reportId, 1, body + '参照 M-1.5。')).rejects.toThrow('INVALID_INPUT')
  await edit(reportId, 1, body)
  expect(await scoped(ctx => history.read(ctx, reportId, 1))).toEqual(first)
  expect(await scoped(ctx => history.read(ctx, reportId))).toEqual({
    reportId, version: 2, body, restores: null, snapshot: { ...first.snapshot, version: 2 },
  })
  const open = (code: string) => scoped(ctx => history.citation(ctx, reportId, 2, code))
  expect(await open('R-1')).toStrictEqual({
    kind: 'record', code: 'R-1', version: 2, body: '冻结时的记录', sections: {},
    fields: [{ metric: '浓度', role: 'actual', unit: 'M', raw: '0.100',
      decision: 'confirmed', disputed: false, detection: 'quantified' }],
  })
  expect(await open('M-1')).toStrictEqual({
    kind: 'measurement', code: 'M-1', version: 1, recordVersion: 1, label: '合成测量', readings: measurement.readings,
  })
  expect(await open('A-1')).toStrictEqual({
    kind: 'analysis', code: 'A-1', version: 3, selectedVersion: 1,
    label: analysis.label, body: analysis.body, readings: analysis.readings,
  })
  // Check the physical index and the actual K7 readers independently.
  // A newer head, measurement or selection must never be substituted.
  await scoped(async ({ db }) => {
    const stored = (await readBackupReports(db)).find(row => row.reportId === reportId)!
    expect(stored.baseline.snapshot).toStrictEqual(first.snapshot)
    expect(stored.revisions.map(row => row.body)).toStrictEqual(['', body])
    const check = reportFactCheck({
      records: await readBackupRecords(db), fields: await readBackupFields(db),
      analysisEvents: await readBackupAnalyses(db), measurements: await readBackupMeasurements(db),
    })
    check(stored.baseline)
    expect(() => check({ ...stored.baseline, snapshot: live })).toThrow()
  })
  expect(await scoped(({ db }) => readBackupReports(db), f.beta)).toEqual([])
})

test('027 serializes competing edits, replays only exact requests and restores by appending', async () => {
  const record = await seed<RecordReceipt>('/records', { kind: 'discussion', body: '合成讨论' })
  const { reportId } = await freeze(record)
  const read = (at?: number) => scoped(ctx => history.read(ctx, reportId, at))
  const first = await read()
  const contenders = ['甲的判断，见 R-1。', '乙的判断，见 R-1。'].map(body => ({ body, key: randomUUID() }))
  const results = await Promise.allSettled(contenders.map(c => edit(reportId, 1, c.body, c.key)))
  const i = results.findIndex(r => r.status === 'fulfilled')
  expect(results[i]).toEqual({ status: 'fulfilled', value: { reportId, version: 2 } })
  expect(results[1 - i]).toMatchObject({ status: 'rejected', reason: { status: 409, message: 'VERSION_CONFLICT' } })
  const winner = contenders[i]!, loser = contenders[1 - i]!
  const second = await read()
  expect(second).toEqual({ reportId, version: 2, body: winner.body, restores: null, snapshot: { ...first.snapshot, version: 2 } })
  await expect(edit(reportId, 1, loser.body, winner.key)).rejects.toMatchObject({ status: 409, message: 'OPERATION_REUSED' })
  expect(await edit(reportId, 2, loser.body, loser.key)).toEqual({ reportId, version: 3 })
  const third = await read()
  expect(third).toMatchObject({ version: 3, body: loser.body, restores: null })
  const input = { baseVersion: 3, fromVersion: 2 }
  const key = randomUUID()
  const restore = () => write('/' + reportId + '/restore', input, ctx => history.restore(ctx, reportId, input), key)
  expect(await restore()).toEqual({ reportId, version: 4 })
  expect(await restore()).toEqual({ reportId, version: 4 })
  expect(await edit(reportId, 1, winner.body, winner.key)).toEqual({ reportId, version: 2 })
  await expect(scoped(ctx => history.restore(ctx, reportId, input)))
    .rejects.toMatchObject({ status: 409, message: 'VERSION_CONFLICT' })
  expect(await read()).toEqual({
    reportId, version: 4, body: winner.body, restores: 2, snapshot: { ...first.snapshot, version: 4 },
  })
  expect(await read(1)).toEqual(first)
  expect(await read(2)).toEqual(second)
  expect(await read(3)).toEqual(third)
  const ledger = await scoped(({ db, actor }) => db.query(
    'SELECT version,operation_id,author_id=$2 AS own FROM report_revisions WHERE report_id=$1 ORDER BY version',
    [reportId, actor.id]))
  expect(ledger.rows).toEqual([expect.objectContaining({ version: 1, own: true }),
    { version: 2, operation_id: winner.key, own: true }, { version: 3, operation_id: loser.key, own: true },
    { version: 4, operation_id: key, own: true }])
})

test('027 isolates history, refuses mutation privileges and rejects a nonempty downgrade', async () => {
  const record = await seed<RecordReceipt>('/records', { kind: 'discussion', body: '仅甲可见' })
  const { reportId } = await freeze(record)
  const before = await scoped(ctx => history.read(ctx, reportId))
  const missing = { status: 404, message: 'NOT_FOUND' }
  await expect(scoped(ctx => history.read(ctx, reportId), f.beta)).rejects.toMatchObject(missing)
  await expect(scoped(ctx => history.citation(ctx, reportId, 1, 'R-1'), f.beta)).rejects.toMatchObject(missing)
  await expect(scoped(ctx => history.edit(ctx, reportId, { baseVersion: 1, body: '异号' }), f.beta))
    .rejects.toMatchObject(missing)
  for (const table of ['report_baselines', 'report_revisions', 'report_pins']) {
    // Intentionally omit the space predicate. A service-side filter alone must not pass this check.
    const count = (user: Fixture['alpha']) => scoped(async ({ db }) => (await db.query(
      'SELECT report_id FROM ' + table + ' WHERE report_id=$1', [reportId])).rowCount, user)
    expect(await count(f.alpha)).toBe(1)
    expect(await count(f.beta)).toBe(0)
    const privileges = await scoped(({ db }) => db.query(
      "SELECT has_any_column_privilege(current_user,$1::text,'UPDATE') AS editable", [table]))
    expect(privileges.rows).toEqual([{ editable: false }])
    for (const sql of ['UPDATE ' + table + ' SET report_id=report_id', 'DELETE FROM ' + table]) {
      await expect(scoped(({ db }) => db.query(sql + ' WHERE report_id=$1', [reportId])))
        .rejects.toMatchObject({ code: '42501' })
    }
  }
  // All role-scoped transactions are closed before requesting the exclusive migration lock.
  const local = cluster('test')
  try {
    await expect(migrate(local, 26)).rejects.toThrow('Cannot roll back nonempty report history')
  } finally { await migrate(local) }
  expect(await scoped(ctx => history.read(ctx, reportId))).toEqual(before)
  expect(await scoped(ctx => history.citation(ctx, reportId, 1, 'R-1'))).toMatchObject({ body: '仅甲可见' })
})
