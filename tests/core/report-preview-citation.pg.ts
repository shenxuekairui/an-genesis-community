import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { AnalysisEvent } from '../../contracts/analyses.ts'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { Measurement } from '../../contracts/measurements.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { ReportReceipt } from '../../contracts/report-history.ts'
import type { TrashEntry } from '../../contracts/trash.ts'
import type { TrashPreview } from '../../contracts/trash-preview.ts'
import { transaction } from '../../server/src/platform/database.ts'
import { sourceFixture } from './source-fixture.ts'

type Session = { cookie: string, csrf: string }
const lifetime = new AbortController()
const keys = new Set<string>()
const endpoint = '/reports/preview/citations/'
let f: Awaited<ReturnType<typeof sourceFixture>>
let pending = Promise.resolve()

// Drain any outstanding request before cleaning the exclusive synthetic spaces.
function phase(run: () => Promise<void>) {
  return () => {
    const work = pending.then(() => {
      lifetime.signal.throwIfAborted()
      return run()
    })
    pending = work.catch(() => {})
    return work
  }
}
beforeAll(phase(async () => { f = await sourceFixture() }))
afterAll(async () => {
  lifetime.abort()
  await pending
  if (!f) return
  try {
    await transaction(f.owner, async db => {
      const spaces = [f.alpha.spaceId, f.beta.spaceId]
      for (const table of ['trash_entries', 'report_pins', 'report_revisions', 'report_baselines',
        'analysis_events', 'measurements', 'record_sources', 'runs', 'revisions', 'records', 'source_versions', 'sources']) {
        await db.query('DELETE FROM ' + table + ' WHERE space_id IN ($1,$2)', spaces)
      }
      await db.query('DELETE FROM operations WHERE space_id IN ($1,$2) AND operation_id=ANY($3::uuid[])',
        [...spaces, [...keys]])
    })
  } finally { await f.close() }
})

async function send(path: string, status: number, payload?: object, key?: string, actor: Session | null = f.alpha) {
  lifetime.signal.throwIfAborted()
  if (key) keys.add(key)
  const reply = await f.app.inject({
    method: !payload ? 'GET' : path.startsWith('/records/') ? 'PATCH' : 'POST',
    url: '/api/v1' + path, ...(payload && { payload }),
    headers: { origin: f.origin, ...(actor && { cookie: actor.cookie, 'x-csrf-token': actor.csrf }),
      ...(key && { 'idempotency-key': key }) },
  })
  expect(reply.statusCode, path).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  if (path.startsWith(endpoint)) {
    expect(reply.headers['x-report-operation']).toBeUndefined()
    expect(reply.body).not.toMatch(/recordId|revisionId|runId|analysisId|measurementId|sourceId|operationId/)
    if (status !== 200) expect(reply.body).not.toMatch(/合成原文|合成测量|合成分析/)
  }
  return reply
}

async function preview(recordIds: string[]) {
  const reply = await send('/reports/preview', 200, { recordIds })
  expect(reply.json()).not.toHaveProperty('sourceKind')
  const operationId = reply.headers['x-report-operation']
  if (typeof operationId !== 'string') throw new Error('Missing preview operation')
  keys.add(operationId)
  return { operationId, recordIds }
}

const experiment = { kind: 'experiment', execution: 'ended', confirmExecution: true }

test('preview R/M/A keep the original revisions, including no analysis choice, without consuming save or replay', phase(async () => {
  const run = (await send('/records', 201, { ...experiment, body: '合成原文一' }, randomUUID())).json<RecordReceipt>()
  const reading = { label: '积分', status: 'received' }
  const measurement = (await send('/measurements', 201, {
    record: run, label: '合成测量', assets: [], readings: [reading],
  }, randomUUID())).json<Measurement>()
  const path = '/records/' + run.recordId
  await send(path, 200, { baseVersion: 1, changes: { body: '合成原文二' } }, randomUUID())
  const revision = { action: 'revise', label: '合成分析', body: '早期结果', readings: [],
    inputs: { measurementIds: [measurement.measurementId], runs: [] } }
  const { analysisId } = (await send('/analysis-events', 201, { ...revision, baseSequence: 0 },
    randomUUID())).json<AnalysisEvent>()
  const undecided = await preview([run.recordId])
  const select = { action: 'select', analysisId, reason: '人工复核' }
  await send('/analysis-events', 201, { ...select, baseSequence: 1, version: 1 }, randomUUID())
  const chosen = await preview([run.recordId])
  await send(path, 200, { baseVersion: 2, changes: { body: '后来正文' } }, randomUUID())
  await send('/analysis-events', 201, { ...revision, analysisId, baseSequence: 2, body: '后来结果' }, randomUUID())
  await send('/analysis-events', 201, { ...select, baseSequence: 3, version: 2 }, randomUUID())

  expect((await send(endpoint + 'A-1', 200, undecided)).json()).toStrictEqual({
    kind: 'analysis', code: 'A-1', version: 1, selectedVersion: null,
  })
  const expected = [
    { kind: 'record', code: 'R-1', version: 2, body: '合成原文二', sections: {}, fields: [] },
    { kind: 'measurement', code: 'M-1', version: 1, recordVersion: 1, label: '合成测量', readings: [reading] },
    { kind: 'analysis', code: 'A-1', version: 2, selectedVersion: 1, label: '合成分析', body: '早期结果', readings: [] },
  ]
  for (const row of expected) expect((await send(endpoint + row.code, 200, chosen)).json()).toStrictEqual(row)
  expect((await send('/reports', 200)).json()).toEqual({ items: [], next: null })
  const operations = await f.owner.query('SELECT FROM operations WHERE space_id=$1 AND operation_id=ANY($2::uuid[])',
    [f.alpha.spaceId, [chosen.operationId, undecided.operationId]])
  expect(operations.rowCount).toBe(0)
  const save = async () => (await send('/reports', 201, { recordIds: chosen.recordIds }, chosen.operationId)).json<ReportReceipt>()
  const receipt = await save()
  expect((await send(endpoint + 'R-1', 409, chosen)).json()).toMatchObject({ error: { code: 'STALE_PREVIEW' } })
  expect(await save()).toStrictEqual(receipt)
  for (const row of expected) {
    const url = '/reports/' + receipt.reportId + '/versions/1/citations/' + row.code
    expect((await send(url, 200)).json()).toStrictEqual(row)
  }
}))

test('same IDs cannot change or drop the preview source on citation, first save or replay', phase(async () => {
  const request = (path: string, status: number, payload?: object, key?: string) =>
    send(path, status, payload, key, f.beta)
  const note = (await request('/records', 201, { kind: 'note', body: '合成原文丙' }, randomUUID())).json<RecordReceipt>()
  const manual = { recordIds: [note.recordId] }
  const selection = { ...manual, sourceKind: 'date-project' }
  const reply = await request('/reports/preview', 200, selection)
  const operationId = reply.headers['x-report-operation']
  if (typeof operationId !== 'string') throw new Error('Missing preview operation')
  const snapshot: unknown = reply.json()
  expect(snapshot).toMatchObject({ sourceKind: selection.sourceKind })
  const url = endpoint + 'R-1'
  const changed = { ...manual, sourceKind: 'view' }
  const stale = { error: { code: 'STALE_PREVIEW' } }
  for (const wrong of [manual, changed]) {
    expect((await request(url, 409, { operationId, ...wrong })).json()).toMatchObject(stale)
    expect((await request('/reports', 409, wrong, operationId)).json()).toMatchObject(stale)
  }
  expect((await request(url, 200, { operationId, ...selection })).json()).toMatchObject({ body: '合成原文丙' })
  const save = async () => (await request('/reports', 201, selection, operationId)).json<ReportReceipt>()
  const receipt = await save()
  const saved = (await request('/reports/' + receipt.reportId, 200)).json()
  expect(saved).toStrictEqual({ ...receipt, snapshot, body: '', restores: null })
  for (const wrong of [manual, changed]) {
    const replay = await request('/reports', 409, wrong, operationId)
    expect(replay.json()).toMatchObject({ error: { code: 'OPERATION_REUSED' } })
  }
  expect(await save()).toStrictEqual(receipt)
}))

test('require a CSRF-checked original session, exact ordered scope and closed read-only request', phase(async () => {
  const note = async (body: string) => (await send('/records', 201, { kind: 'note', body }, randomUUID())).json<RecordReceipt>()
  const one = await note('合成原文甲'), two = await note('合成原文乙')
  const scope = await preview([one.recordId, two.recordId])
  const url = endpoint + 'R-1'
  const login = await send('/sessions', 200, f.admin, undefined, null)
  const cookie = login.cookies[0]!
  const peer = { cookie: cookie.name + '=' + cookie.value, csrf: String(login.headers['x-csrf-token']) }
  await send(url, 401, scope, undefined, null)
  await send(url, 403, scope, undefined, { ...f.alpha, csrf: peer.csrf })
  for (const actor of [peer, f.beta]) {
    expect((await send(url, 409, scope, undefined, actor)).json()).toMatchObject({ error: { code: 'STALE_PREVIEW' } })
  }
  for (const payload of [{ recordIds: scope.recordIds }, { ...scope, recordIds: [] }, { ...scope, operationId: 'bad' },
    { ...scope, version: 1 }, { ...scope, targets: [] }, { ...scope, code: 'R-2' }]) await send(url, 400, payload)
  for (const code of ['R-01', 'M-0', 'X-1', 'R-1?version=1']) await send(endpoint + code, 400, scope)
  await send(url, 400, scope, scope.operationId)
  await send(url, 400, { ...scope, sourceKind: 'manual' })
  await send(url, 409, { ...scope, sourceKind: 'date' })
  await send('/reports', 409, { recordIds: scope.recordIds, sourceKind: 'date' }, scope.operationId)
  for (const recordIds of [[two.recordId, one.recordId], [one.recordId], [...scope.recordIds, one.recordId]]) {
    await send(url, 409, { ...scope, recordIds })
  }
  await send(url, 409, { ...scope, operationId: randomUUID() })
  await send(endpoint + 'R-3', 404, scope)
  expect((await send(url, 200, scope)).json()).toMatchObject({ body: '合成原文甲' })
  const target = { kind: 'record', id: two.recordId, version: two.version }
  const impact = (await send('/trash/preview', 200, target)).json<TrashPreview>()
  await send('/trash', 201, { preview: impact, confirm: true }, randomUUID())
  await send(url, 404, scope)
}))

test('a hidden source on an older analysis input withholds every preview citation until restored', phase(async () => {
  const { sourceId } = (await send('/sources', 201, { kind: 'text', text: '旧依据' }, randomUUID())).json<SourceReceipt>()
  const run = (await send('/records', 201, { ...experiment, body: '合成原文', sourceRefs: [{ sourceId, version: 1 }] },
    randomUUID())).json<RecordReceipt>()
  await send('/records/' + run.recordId, 200, { baseVersion: 1, changes: { sourceRefs: [] } }, randomUUID())
  await send('/analysis-events', 201, { action: 'revise', baseSequence: 0, inputs: { runs: [run], measurementIds: [] },
    label: '合成分析', body: '待核对结果', readings: [] }, randomUUID())
  const scope = await preview([run.recordId])
  const url = endpoint + 'R-1'
  const expected = (await send(url, 200, scope)).json()
  const target = { kind: 'source', id: sourceId, version: 1 }
  const impact = (await send('/trash/preview', 200, target)).json<TrashPreview>()
  expect(impact.counts.snapshots).toBe(0)
  const moved = (await send('/trash', 201, { preview: impact, confirm: true }, randomUUID())).json<TrashEntry>()
  for (const code of ['R-1', 'A-1']) await send(endpoint + code, 404, scope)
  await send('/trash/' + moved.trashId + '/restore', 200, { confirm: true }, randomUUID())
  expect((await send(url, 200, scope)).json()).toStrictEqual(expected)
}))
