import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { AnalysisEvent } from '../../contracts/analyses.ts'
import type { FieldVersion } from '../../contracts/field-definition.ts'
import type { Measurement } from '../../contracts/measurements.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { RestoreEvidence } from '../../contracts/restore-snapshot.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { transaction } from '../../server/src/platform/database.ts'
import { command, type Context } from '../../server/src/records/store.ts'
import { makePrivateCopy, readPrivateCopy } from '../../server/src/recovery/private-copy.ts'
import { prepareInventory, readInventory, type Inventory } from '../../server/src/recovery/recovery-inventory.ts'
import { buildRestoreEvidence } from '../../server/src/recovery/restore-evidence.ts'
import { probeRestore, requireMatchingVersions } from '../../server/src/recovery/restore-probe.ts'
import { publishInventory } from '../../server/src/recovery/restore-publish.ts'
import { readBackupReports, type BackupReport } from '../../server/src/recovery/restore-reports.ts'
import { createReportHistory, type ReportReceipt } from '../../server/src/reports/history.ts'
import { pgReportHistoryStore } from '../../server/src/reports/history-store.ts'
import { reconcileRestoreEvidence } from '../inspect/restore/index.ts'
import { checkIssuedCopy } from './backup-portability.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type User = Fixture['alpha']
type Prepared = ReturnType<typeof prepareInventory>
const history = createReportHistory(pgReportHistoryStore)
const signal = new AbortController().signal
const limits = { maxPackedBytes: 1048576, maxExpandedBytes: 1048576, maxEntries: 32, maxManifestBytes: 262144 }
const keys: string[] = []
let f: Fixture

beforeAll(async () => { f = await sourceFixture() })

afterAll(async () => {
  if (!f) return
  try {
    // Both fresh spaces belong exclusively to this fixture. Remove the pins before
    // either their report or its cited objects, and retain both account authors.
    await transaction(f.owner, async db => {
      for (const table of ['report_pins', 'report_revisions', 'report_baselines', 'analysis_events', 'measurements',
        'runs', 'revisions', 'records', 'field_versions']) {
        await db.query('DELETE FROM ' + table + ' WHERE space_id IN ($1,$2)', [f.alpha.spaceId, f.beta.spaceId])
      }
      await db.query('DELETE FROM operations WHERE space_id=$1 AND operation_id=ANY($2::uuid[])', [f.alpha.spaceId, keys])
      await db.query('DELETE FROM restore_validations WHERE space_id=$1', [f.beta.spaceId])
      await db.query('DELETE FROM space_authors WHERE space_id=$1 AND account_id IS NULL', [f.beta.spaceId])
    })
  } finally { await f.close() }
})

const token = (user: User) => user.cookie.split('=')[1]!
function scoped<T>(user: User, work: (ctx: Context) => Promise<T>) {
  return authorized(f.pool, token(user), 'web', async (db, actor) => {
    await enterBusiness(db)
    return work({ db, actor, storage: f.storage, operation: randomUUID() })
  })
}
const inventory = (user: User) => scoped(user, ({ db }) => readInventory(db, f.root, signal))

async function seed<T>(path: string, payload: object) {
  const key = randomUUID()
  keys.push(key)
  const patch = path.startsWith('/records/')
  const reply = await f.app.inject({
    method: patch ? 'PATCH' : 'POST', url: '/api/v1' + path, payload,
    headers: { origin: f.origin, cookie: f.alpha.cookie, 'x-csrf-token': f.alpha.csrf, 'idempotency-key': key },
  })
  expect(reply.statusCode, path).toBe(patch ? 200 : 201)
  return reply.json<T>()
}

function write(path: string, payload: object, work: (ctx: Context) => Promise<ReportReceipt>) {
  return scoped(f.alpha, async ctx => {
    keys.push(ctx.operation)
    return await command(ctx, 'POST /api/v1/reports' + path, payload, () => work(ctx)) as ReportReceipt
  })
}

const prose = '待复测。见 R-1、M-1 和 A-1。'
const interim = '仅供小组复核。'

async function seedHistory() {
  const { fieldVersionId } = await seed<FieldVersion>('/field-definitions', { definition: {
    label: '浓度', meaning: '浓度', subject: '苹果酸', method: '合成配制', role: 'actual', input: { kind: 'quantity', unit: 'M' },
  } })
  const bindings = (raw: string) => ({ fields: [{ fieldVersionId, entry: {
    fieldVersionId, role: 'actual', status: 'confirmed', disputed: false, evidence: [],
    value: { kind: 'quantity', raw, unit: 'M' },
  } }] })
  const run = await seed<RecordReceipt>('/records', {
    record: { kind: 'experiment', execution: 'ended', confirmExecution: true, body: '最初登记' }, bindings: bindings('0.100'),
  })
  const { measurementId } = await seed<Measurement>('/measurements', {
    record: run, label: '合成测量', assets: [], readings: [{ label: '积分', status: 'received' }],
  })
  const path = '/records/' + run.recordId
  const pinned = await seed<RecordReceipt>(path, { baseVersion: 1, changes: { body: '冻结时的记录' } })
  const analysis = {
    action: 'revise', baseSequence: 0, inputs: { measurementIds: [measurementId], runs: [] },
    label: '合成分析', body: '当时采用的分析', readings: [{ label: '估计值', status: 'quantified', raw: '17.20', unit: '%' }],
  }
  const { analysisId } = await seed<AnalysisEvent>('/analysis-events', analysis)
  const choice = { action: 'select', analysisId, baseSequence: 1, version: 1, reason: '初选' }
  await seed('/analysis-events', choice)
  await seed('/analysis-events', {
    ...analysis, analysisId, baseSequence: 2, body: '后续分析',
    readings: [{ label: '估计值', status: 'quantified', raw: '88.30', unit: '%' }],
  })
  const input = { recordIds: [run.recordId] }
  const { reportId } = await write('', input, ctx => history.create(ctx, input))
  // Freeze R at v2, M at record v1 and A at event 3 (adopted revision 1).
  // All of these differ from at least one relevant current version.
  await seed(path, { baseVersion: 2, reason: '更正浓度', bindings: bindings('0.225') })
  await seed('/analysis-events', { ...choice, baseSequence: 3, version: 2, reason: '改选' })
  for (const change of [{ baseVersion: 1, body: prose }, { baseVersion: 2, body: interim }]) {
    await write('/' + reportId + '/edit', change, ctx => history.edit(ctx, reportId, change))
  }
  const restore = { baseVersion: 3, fromVersion: 2 }
  await write('/' + reportId + '/restore', restore, ctx => history.restore(ctx, reportId, restore))
  return { run, pinned, measurementId, analysisId, reportId }
}

function evidence(pair: RestoreEvidence) {
  requireMatchingVersions(pair)
  expect(reconcileRestoreEvidence(pair)).toMatchObject({ ok: true, status: 'reconciled', discrepancies: [] })
  for (const side of [pair.before, pair.after]) {
    const reports = side.objects.filter(row => row.kind === 'report')
    expect(reports).toMatchObject([{ current: 4, versions: [1, 2, 3, 4].map(version => ({ version })) }])
    const { alias } = reports[0]!
    const links = side.links.filter(link => link.from.alias === alias)
    const kinds = new Map(side.objects.map(obj => [obj.alias, obj.kind]))
    const pins = links.filter(link => link.relation === 'dependency').sort((a, b) => a.position - b.position)
    expect(pins.map(p => [p.from.version, p.position, kinds.get(p.to.alias), p.to.version])).toEqual([
      [1, 0, 'record', 2], [1, 1, 'measurement', 1], [1, 2, 'analysis', 1],
    ])
    expect(links.filter(link => link.relation === 'restore')).toMatchObject([
      { from: { version: 4 }, to: { alias, version: 2 } },
    ])
  }
  expect(JSON.stringify(pair)).not.toMatch(/[\u4e00-\u9fff]|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i)
}

// Create a real, account-bound package under beta in an intentionally
// aborted publication. Never pass an alpha package to another account.
async function rehearse(prepared: Prepared) {
  const empty = await inventory(f.beta)
  expect(empty).not.toHaveProperty('reports')
  const root = await realpath(await mkdtemp(join(dirname(f.root), 'report-rehearsal-')))
  const copies = join(root, 'copies'), staging = join(root, 'staging')
  const rollback = new Error('roll back synthetic publication')
  try {
    await mkdir(copies)
    await mkdir(staging)
    let pin: Awaited<ReturnType<typeof makePrivateCopy>> | undefined
    await expect(authorized(f.pool, token(f.beta), 'web', async db => {
      await publishInventory(db, f.root, prepared, signal)
      expect(await readInventory(db, f.root, signal)).toStrictEqual(prepared.mapped)
      pin = await makePrivateCopy(db, f.root, copies, limits, signal)
      throw rollback
    })).rejects.toBe(rollback)
    expect(await inventory(f.beta)).toStrictEqual(empty)
    const result = await authorized(f.pool, token(f.beta), 'web', (db, actor) =>
      probeRestore(db, actor, copies, staging, pin!, limits, signal))
    evidence(result.evidence)
    expect(result.validation).toMatchObject({ valid: true, targetSpaceEmpty: true, counts: result.evidence.after.counts })
    expect(await readdir(staging)).toEqual([])
    expect(await inventory(f.beta)).toStrictEqual(empty)
    await scoped(f.beta, async ({ db }) => {
      for (const table of ['report_baselines', 'report_pins', 'report_revisions', 'operations']) {
        expect((await db.query('SELECT 1 FROM ' + table)).rowCount).toBe(0)
      }
      expect((await db.query('SELECT 1 FROM space_authors WHERE account_id IS NULL')).rowCount).toBe(0)
    })
  } finally { await rm(root, { recursive: true }) }
}

// Dedicated D07 compatibility run. Issue an unmodified private copy of
// alpha's unchanged history and pair it with the committed beta reread.
async function checkPortableReport(source: Inventory, pair: RestoreEvidence) {
  const root = await realpath(await mkdtemp(join(dirname(f.root), 'report-portability-')))
  try {
    const pin = await scoped(f.alpha, async ({ db }) => {
      const issued = await makePrivateCopy(db, f.root, root, limits, signal)
      expect(await readPrivateCopy(db, root, issued, limits, signal)).toStrictEqual(source)
      return issued
    })
    const path = join(root, 'report-history.elnbackup')
    await copyFile(join(root, f.alpha.spaceId, pin.id), path)
    const report = await checkIssuedCopy(path, pin, pair)
    expect(report).toMatchObject({
      status: 'copy-verified', reconciliation: 'evidence-matched', records: 1, revisions: 3,
      measurements: 1, verifiedFiles: 0, externalToCheck: 0, warnings: [],
    })
  } finally { await rm(root, { recursive: true }) }
}

// Each fault stays in an owner savepoint. Read through the application role,
// and undo even an unexpectedly accepted mutation before leaving the probe.
async function checkReceipts({ reportId, revisions }: BackupReport) {
  const [created, edited, interim, restored] = revisions.map(row => row.operationId)
  await transaction(f.owner, async db => {
    await db.query("SELECT set_config('eln.space_id',$1,true)", [f.alpha.spaceId])
    async function fault(sql: string, id: string, full = false) {
      await db.query('SAVEPOINT damaged_report')
      try {
        const changed = await db.query(sql + ' WHERE space_id=current_space() AND operation_id=$1', [id])
        expect(changed.rowCount).toBe(1)
        await enterBusiness(db)
        const read = full ? readInventory(db, f.root, signal) : readBackupReports(db)
        await expect(read).rejects.toThrow('INVALID_REPORT_HISTORY')
      } finally {
        await db.query('ROLLBACK TO SAVEPOINT damaged_report')
        await db.query('RELEASE SAVEPOINT damaged_report')
      }
    }
    // Losing v4 leaves three perfectly valid versions. Only the receipt
    // can distinguish this from a report that was never restored.
    await fault('DELETE FROM report_revisions', restored!, true)
    await fault('DELETE FROM operations', edited!)
    await fault("UPDATE operations SET result=result||jsonb_build_object('version',3)", restored!)
    await fault("UPDATE operations SET payload=jsonb_build_object('recordIds',jsonb_build_array(result->>'reportId'))", created!)
    await fault("UPDATE operations SET route='POST /api/v1/reports/'||operation_id::text||'/edit'", edited!)
    await fault("UPDATE report_revisions SET body='替换过的旧文'", interim!)
    await fault("UPDATE operations SET payload=payload||jsonb_build_object('fromVersion',1)", restored!)
    await enterBusiness(db)
    expect(await readBackupReports(db)).toMatchObject([{ reportId, revisions }])
  })
  // A read starting only at report_baselines would lose even the last
  // remaining evidence of a report on this otherwise empty account.
  await expect(scoped(f.beta, async ({ db }) => {
    await db.query("INSERT INTO operations VALUES(current_space(),$1,'POST /api/v1/reports',$2,$3)",
      [created!, { recordIds: [randomUUID()] }, { reportId, version: 1 }])
    await readBackupReports(db)
    throw new Error('ORPHAN_REPORT_RECEIPT_ACCEPTED')
  })).rejects.toThrow('INVALID_REPORT_HISTORY')
}

async function checkImportedEdit(imported: BackupReport) {
  const rollback = new Error('discard synthetic follow-up edit')
  const { reportId, revisions } = imported
  await expect(scoped(f.beta, async ctx => {
    const edit = { baseVersion: 4, body: '导入后复核 R-1。' }
    await command(ctx, 'POST /api/v1/reports/' + reportId + '/edit', edit, () => history.edit(ctx, reportId, edit))
    // A future read-only command must not be mistaken for a missing edition.
    await ctx.db.query("INSERT INTO operations VALUES(current_space(),$1,'POST /api/v1/reports/preview','{}','{}')",
      [randomUUID()])
    expect(await readBackupReports(ctx.db)).toMatchObject([{ reportId, revisions: [
      ...revisions, { version: 5, body: edit.body, authorId: ctx.actor.id, operationId: ctx.operation },
    ] }])
    throw rollback
  })).rejects.toBe(rollback)
}

test('K7 restores the full frozen report, its revisions and its pinned citations in a fresh space', async () => {
  const { reportId, run, pinned, measurementId, analysisId } = await seedHistory()
  const source = await inventory(f.alpha)
  expect(source.reports).toMatchObject([{ reportId, revisions: [
    { version: 1, body: '' }, { version: 2, body: prose }, { version: 3, body: interim },
    { version: 4, body: prose, restores: 2 },
  ] }])
  const original = source.reports![0]!
  await checkReceipts(original)
  const { snapshot } = original.baseline
  const statements = snapshot.statements.map((s, i) => i ? s : { ...s, text: '这不是原先的统计。' })
  const broken = { ...source, reports: [{ ...original, baseline: { ...original.baseline, snapshot: { ...snapshot, statements } } }] }
  expect(() => prepareInventory(broken, new Map())).toThrow('INVALID_RECOVERY_INVENTORY')
  const prepared = prepareInventory(source, new Map())
  const { mapped, plan } = prepared
  const nextId = plan.remap('report', reportId)
  const next = mapped.reports![0]!
  expect(nextId).not.toBe(reportId)
  expect(next.reportId).toBe(nextId)
  expect(next.baseline.snapshot).toStrictEqual(original.baseline.snapshot)
  expect(Object.isFrozen(next.baseline.snapshot)).toBe(true)
  expect(Object.isFrozen(next.revisions[1])).toBe(true)
  const recordId = plan.remap('record', run.recordId), runId = plan.remap('run', run.runId!)
  expect(next.baseline.targets).toStrictEqual([
    { kind: 'record', code: 'R-1', record: { recordId, runId, version: 2, revisionId: plan.remap('revision', pinned.revisionId) } },
    { kind: 'measurement', code: 'M-1', measurementId: plan.remap('measurement', measurementId),
      record: { recordId, runId, version: 1, revisionId: plan.remap('revision', run.revisionId) } },
    { kind: 'analysis', code: 'A-1', analysisId: plan.remap('analysis', analysisId), sequence: 3, selectedVersion: 1 },
  ])
  expect(next.revisions).toStrictEqual(original.revisions.map(row => ({
    ...row, authorId: plan.remap('actor', row.authorId), operationId: plan.privateId('operation', row.operationId),
  })))
  await rehearse(prepared)

  // Commit the approved whole inventory, then inspect in a new transaction.
  // There is just one entity of each kind, so no sorting may mask a changed order.
  await authorized(f.pool, token(f.beta), 'web', db => publishInventory(db, f.root, prepared, signal))
  const restored = await inventory(f.beta)
  expect(restored).toStrictEqual(mapped)
  const pair = buildRestoreEvidence(plan, source, restored, [])
  evidence(pair)
  const changed = structuredClone(restored)
  const revisions = changed.reports![0]!.revisions
  revisions[2] = { ...revisions[2]!, body: '已改动的历史正文。' }
  const mismatch = buildRestoreEvidence(plan, source, changed, [])
  expect(() => requireMatchingVersions(mismatch)).toThrow('RESTORE_READBACK_MISMATCH')
  expect(reconcileRestoreEvidence(mismatch).discrepancies)
    .toContainEqual(expect.objectContaining({ code: 'OBJECT_VERSION_DIGEST_MISMATCH' }))

  await scoped(f.beta, async ctx => {
    expect((await ctx.db.query('SELECT 1 FROM operations')).rowCount).toBe(0)
    expect((await ctx.db.query('SELECT id FROM space_authors WHERE account_id IS NULL')).rows)
      .toEqual([{ id: next.revisions[0]!.authorId }])
    for (const { version, body, restores } of original.revisions) {
      expect(await history.read(ctx, nextId, version)).toStrictEqual({
        reportId: nextId, version, body, restores, snapshot: { ...original.baseline.snapshot, version },
      })
    }
    expect(await history.citation(ctx, nextId, 4, 'R-1')).toMatchObject({
      kind: 'record', version: 2, body: '冻结时的记录', fields: [{ metric: '浓度', raw: '0.100', unit: 'M' }],
    })
    expect(await history.citation(ctx, nextId, 4, 'M-1')).toMatchObject({
      kind: 'measurement', recordVersion: 1, label: '合成测量', readings: [{ label: '积分', status: 'received' }],
    })
    expect(await history.citation(ctx, nextId, 4, 'A-1')).toMatchObject({
      kind: 'analysis', version: 3, selectedVersion: 1, body: '当时采用的分析', readings: [{ raw: '17.20' }],
    })
  })
  await expect(scoped(f.beta, ctx => history.read(ctx, reportId))).rejects.toThrow('NOT_FOUND')
  await expect(scoped(f.alpha, ctx => history.read(ctx, nextId))).rejects.toThrow('NOT_FOUND')
  await expect(scoped(f.beta, ({ db }) => db.query(
    "UPDATE report_revisions SET body='改写' WHERE report_id=$1 AND version=2", [nextId])))
    .rejects.toMatchObject({ code: '42501' })
  await checkImportedEdit(next)
  expect(await inventory(f.beta)).toStrictEqual(mapped)
  expect(await inventory(f.alpha)).toStrictEqual(source)
  if (process.env.ELN_D07_REPORTS === '1') await checkPortableReport(source, pair)
})
