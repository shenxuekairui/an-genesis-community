import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { Folder } from '../../contracts/catalog.ts'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { WorkflowReceipt } from '../../contracts/workflows.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { prepareInventory, readInventory, type Inventory } from '../../server/src/recovery/recovery-inventory.ts'
import { buildRestoreEvidence, readPendingExternal } from '../../server/src/recovery/restore-evidence.ts'
import { verifyRestoreIndexes } from '../../server/src/recovery/restore-indexes.ts'
import { publishInventory } from '../../server/src/recovery/restore-publish.ts'
import { create as createSource } from '../../server/src/sources/service.ts'
import { reconcileRestoreEvidence } from '../inspect/restore/index.ts'
import { sourceFixture } from './source-fixture.ts'

let fixture: Awaited<ReturnType<typeof sourceFixture>>
beforeAll(async () => { fixture = await sourceFixture() })
afterAll(async () => { await fixture?.close() })

const signal = new AbortController().signal
const rollback = new Error('end synthetic publication probe')
const token = (who: typeof fixture.alpha) => who.cookie.slice(who.cookie.indexOf('=') + 1)

async function send(path: string, payload: object, status = 200) {
  const { app, origin, alpha } = fixture
  const reply = await app.inject({
    method: /^\/(records|workflows)\/[^/]+$/.test(path) ? 'PATCH' : 'POST', url: '/api/v1' + path, payload,
    headers: { origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf, 'idempotency-key': randomUUID() },
  })
  expect(reply.statusCode, path).toBe(status)
  return reply
}

async function seed() {
  const { sourceId } = (await send('/sources', {
    kind: 'text', text: '合成来源甲段乙段', title: 'Z:/synthetic-private/marker-731.txt',
  }, 201)).json<SourceReceipt>()
  await send('/sources/' + sourceId + '/versions', { baseVersion: 1, change: { kind: 'note', note: '复核' } }, 201)
  const first = { sourceId, version: 1 }
  const second = { sourceId, version: 2, locator: { kind: 'text', start: 4, end: 6 } }
  const note = (await send('/records', { kind: 'note', body: '甲段', sourceRefs: [first] }, 201)).json<RecordReceipt>()
  const event = { kind: 'return', body: '乙段回传', sourceRefs: [second],
    occurred: { localDate: '2026-12-24', precision: 'day' } }
  const added = (await send('/records/' + note.recordId, {
    baseVersion: 1, evidence: [second, first], changes: { body: '补记', event },
  })).json<RecordReceipt>()
  await send('/revisions/' + note.revisionId + '/restore', { baseVersion: 2, reason: '保留回传，恢复首版' })
  const run = (await send('/records', {
    kind: 'experiment', execution: 'ended', confirmExecution: true, relatedIds: [note.recordId],
  }, 201)).json<RecordReceipt>()
  const folder = (await send('/folders', { action: 'create', kind: 'project', label: '合成项目' })).json<Folder>()
  await send('/folders', { action: 'link', id: folder.id, baseVersion: 1, recordIds: [note.recordId, run.recordId] })
  const step = { id: randomUUID(), order: 1, action: '核对回传', state: 'planned',
    recordRefs: [{ recordId: note.recordId, version: 2 }] }
  const workflow = { question: '回传如何归属？', steps: [step] }
  const { workflowId } = (await send('/workflows', workflow, 201)).json<WorkflowReceipt>()
  const done = { ...step, state: 'done', recordRefs: [{ recordId: run.recordId, version: 1 }, ...step.recordRefs] }
  await send('/workflows/' + workflowId, { baseVersion: 1, changes: { ...workflow, steps: [done] } })
  return { note, added, run, workflowId, sourceId, second, event }
}

function account(who: typeof fixture.alpha) {
  return authorized(fixture.pool, token(who), 'web', async (db, actor) => {
    await enterBusiness(db)
    return {
      id: actor.id, inventory: await readInventory(db, fixture.root, signal),
      authors: (await db.query('SELECT id, account_id FROM space_authors ORDER BY id')).rows,
      receipts: (await db.query('SELECT operation_id FROM operations ORDER BY operation_id')).rows,
    }
  })
}

// Reassignment can change record order. Preserve all ordered evidence, pins and history.
function ordered(input: Inventory) {
  const copy = structuredClone(input)
  copy.records.heads.sort((a, b) => a.recordId.localeCompare(b.recordId))
  copy.records.revisions.sort(({ snapshot: a }, { snapshot: b }) =>
    a.recordId.localeCompare(b.recordId) || a.version - b.version)
  return copy
}

function totals(values: string[]) {
  const counts: Record<string, number> = {}
  for (const key of values) counts[key] = (counts[key] ?? 0) + 1
  return counts
}

function checkEvidence(plan: ReturnType<typeof prepareInventory>['plan'], before: Inventory, after: Inventory) {
  const evidence = buildRestoreEvidence(plan, before, after, [])
  const report = reconcileRestoreEvidence(evidence)
  const counts = { objects: 11, versions: 15, files: 0, links: 27, external: 0 }
  expect(report).toMatchObject({
    ok: true, status: 'reconciled', exitCode: 0, discrepancies: [],
    summary: { beforeCounts: counts, afterCounts: counts, mappedRefs: 11, discrepancyCount: 0 },
  })
  expect(evidence.mapping).toHaveLength(11)
  expect(evidence.mapping).toEqual(expect.arrayContaining(plan.mapping()))
  for (const side of [evidence.before, evidence.after]) {
    expect(totals(side.objects.map(row => row.kind)))
      .toEqual({ source: 1, actor: 1, workflow: 1, folder: 1, run: 1, record: 2, revision: 4 })
    expect(totals(side.links.map(row => row.relation))).toEqual({
      author: 8, revision: 4, member: 2, execution: 1, related: 1, derived: 1, restore: 1, step: 3, evidence: 6,
    })
    const kinds = new Map(side.objects.map(row => [row.alias, row.kind]))
    for (const { from, to, relation } of side.links) {
      if (relation === 'author') expect(kinds.get(to.alias)).toBe('actor')
      if (relation === 'evidence') expect(kinds.get(to.alias)).toBe('source')
      if (relation === 'member') expect([kinds.get(from.alias), kinds.get(to.alias)]).toEqual(['folder', 'record'])
    }
  }
  const redacted = JSON.stringify({ evidence, report })
  expect(redacted).not.toMatch(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i)
  expect(redacted).not.toMatch(/[\u4e00-\u9fff]|synthetic-private|marker-731|WF-\d+|2026-12-24/)

  // Change a historical body without changing the restored head. Both sides
  // still have the same counts, IDs and relation endpoints.
  const changed = structuredClone(after)
  changed.records.revisions.find(row => row.action === 'event')!.snapshot.body = '另一条补记'
  const text = reconcileRestoreEvidence(buildRestoreEvidence(plan, before, changed, []))
  expect(text.status).toBe('discrepancy')
  expect(text.discrepancies).toContainEqual(expect.objectContaining({ code: 'OBJECT_VERSION_DIGEST_MISMATCH' }))

  // Retarget one valid workflow pin to another real version of the same record.
  const retargeted = structuredClone(after)
  const first = retargeted.workflows.find(row => row.snapshot.version === 1)!.snapshot
  first.steps[0]!.recordRefs[0]!.version = 1
  const links = reconcileRestoreEvidence(buildRestoreEvidence(plan, before, retargeted, []))
  expect(links.status).toBe('discrepancy')
  for (const code of ['LINK_MISSING_AFTER', 'LINK_UNEXPECTED_AFTER']) {
    expect(links.discrepancies).toContainEqual(expect.objectContaining({ code }))
  }
}

test('publish all text history under the empty account lock, validate indexes and roll it back', async () => {
  const { pool, root, alpha, beta } = fixture
  const { note, added, run, workflowId, sourceId, second, event } = await seed()
  const original = await account(alpha)
  const target = await account(beta)
  expect(target.inventory).toEqual({
    sources: { heads: [], versions: [], files: [] }, records: { heads: [], revisions: [] }, folders: [], workflows: [],
  })
  expect(target.authors).toEqual([{ id: target.id, account_id: target.id }])
  expect(target.receipts).toEqual([])
  expect(original.receipts.length).toBeGreaterThan(0)

  // The target can create its own source, but only inside this separate rollback probe.
  await expect(authorized(pool, token(beta), 'web', async (db, actor) => {
    await enterBusiness(db)
    const own = await createSource(db, actor, randomUUID(), { kind: 'text', text: '乙的独立来源' }, fixture.storage)
    const isolated = await readInventory(db, root, signal)
    expect(isolated.sources.heads).toMatchObject([{ sourceId: own.sourceId }])
    expect(isolated.sources.versions).toMatchObject([{ authorId: target.id }])
    await db.query('SET CONSTRAINTS ALL IMMEDIATE')
    throw rollback
  })).rejects.toBe(rollback)
  expect(await account(beta)).toEqual(target)

  const prepared = prepareInventory(original.inventory, new Map())
  const { plan } = prepared
  const expected = ordered(prepared.mapped)
  const author = plan.remap('actor', original.id)
  const source = plan.remap('source', sourceId)
  const record = plan.remap('record', note.recordId)
  const experiment = plan.remap('record', run.recordId)
  const revision = plan.remap('revision', added.revisionId)
  const workflow = plan.remap('workflow', workflowId)
  const entry = expected.records.heads.find(row => row.recordId === record)!.events[0]!
  expect(expected.records.revisions).toHaveLength(4)
  expect(expected.sources.versions).toHaveLength(2)
  expect(expected.folders).toMatchObject([{ recordIds: [record, experiment].sort() }])
  await expect(authorized(pool, token(alpha), 'web', async db => {
    await publishInventory(db, root, prepared, signal)
    throw rollback
  })).rejects.toThrow(/^RESTORE_TARGET_NOT_EMPTY$/)
  expect(await account(alpha)).toEqual(original)

  await expect(authorized(pool, token(beta), 'web', async db => {
    await publishInventory(db, root, prepared, signal)
    expect((await db.query('SELECT current_user AS role, current_space() AS space')).rows)
      .toEqual([{ role: 'eln_app', space: beta.spaceId }])
    const readback = await readInventory(db, root, signal)
    expect(ordered(readback)).toEqual(expected)
    checkEvidence(plan, original.inventory, readback)
    expect((await db.query('SELECT operation_id FROM operations')).rows).toEqual([])
    expect((await db.query('SELECT id, account_id FROM space_authors ORDER BY account_id NULLS LAST')).rows)
      .toEqual([{ id: target.id, account_id: target.id }, { id: author, account_id: null }])
    expect((await db.query('SELECT id, record_id, execution FROM runs')).rows)
      .toEqual([{ id: plan.remap('run', run.runId!), record_id: experiment, execution: 'ended' }])
    expect((await db.query('SELECT revision_id, target_id FROM record_links')).rows)
      .toEqual([{ revision_id: plan.remap('revision', run.revisionId), target_id: record }])
    expect((await db.query('SELECT id, revision_id, kind, body, occurred, recorded_at FROM events')).rows)
      .toEqual([{ id: entry.id, revision_id: revision, kind: event.kind, body: event.body,
        occurred: event.occurred, recorded_at: new Date(entry.recordedAt) }])
    const refs = await db.query(`SELECT r.record_id, r.version, s.usage, s.position, s.source_id, s.source_version, s.locator
      FROM record_sources s JOIN revisions r ON s.revision_id=r.id AND s.space_id=r.space_id
      ORDER BY r.version,s.usage,s.position`)
    const pin = { record_id: record, source_id: source, source_version: 1, locator: null }
    const slice = { record_id: record, source_id: source, source_version: 2, locator: second.locator }
    expect(refs.rows).toEqual([
      { version: 1, usage: 'record', position: 0, ...pin },
      { version: 2, usage: 'event', position: 0, ...slice },
      { version: 2, usage: 'evidence', position: 0, ...slice },
      { version: 2, usage: 'evidence', position: 1, ...pin },
      { version: 2, usage: 'record', position: 0, ...pin },
      { version: 3, usage: 'record', position: 0, ...pin },
    ])
    const pins = await db.query(`SELECT workflow_id, version, step_order, ref_order, record_id, record_version
      FROM workflow_pins ORDER BY version, step_order, ref_order`)
    const notePin = { workflow_id: workflow, step_order: 1, record_id: record, record_version: 2 }
    expect(pins.rows).toEqual([
      { ...notePin, version: 1, ref_order: 1 },
      { ...notePin, version: 2, ref_order: 1, record_id: experiment, record_version: 1 },
      { ...notePin, version: 2, ref_order: 2 },
    ])
    // Force an otherwise legal but spurious index row. Neither head
    // snapshots nor their logical comparison would detect this by itself.
    await verifyRestoreIndexes(db, expected.records.revisions)
    const partial = structuredClone(expected.records.revisions)
    partial.find(row => row.evidence.length)!.evidence.pop()
    await expect(verifyRestoreIndexes(db, partial)).rejects.toThrow(/^INVALID_RESTORE_INDEXES$/)
    for (const insert of [
      () => db.query('INSERT INTO record_links VALUES(current_space(),$1,$2)', [revision, experiment]),
      () => db.query("INSERT INTO record_sources VALUES(current_space(),$1,'record',5,$2,1,NULL)", [revision, source]),
      () => db.query("INSERT INTO record_sources VALUES(current_space(),$1,'evidence',6,$2,1,NULL)", [revision, source]),
      () => db.query("INSERT INTO events VALUES(current_space(),$1,$2,'note',$3,'额外事件',now())",
        [randomUUID(), revision, event.occurred]),
    ]) {
      await db.query('SAVEPOINT broken_index')
      await insert()
      await expect(verifyRestoreIndexes(db)).rejects.toThrow(/^INVALID_RESTORE_INDEXES$/)
      await db.query('ROLLBACK TO SAVEPOINT broken_index')
      await db.query('RELEASE SAVEPOINT broken_index')
    }
    // Check the identity table inside the same uncommitted transaction.
    await db.query('SET LOCAL ROLE NONE')
    expect((await db.query('SELECT id FROM users WHERE id=$1', [author])).rows).toEqual([])
    await enterBusiness(db)
    await db.query('SET CONSTRAINTS ALL IMMEDIATE')
    throw rollback
  })).rejects.toBe(rollback)
  expect(await account(beta)).toEqual(target)
  expect(await account(alpha)).toEqual(original)
})

test('external checks are derived from actual historical attribution, including past versions', async () => {
  const { pool, root, alpha, beta } = fixture
  const { sourceId } = (await send('/sources', {
    kind: 'external', locator: '合成设备/独立位置',
    details: { checkedAt: '2026-06-01T00:00:00.000Z' },
  }, 201)).json<SourceReceipt>()
  await send('/sources/' + sourceId + '/versions', { baseVersion: 1, change: { kind: 'note', note: '二版' } }, 201)
  const { inventory } = await account(alpha)
  const prepared = prepareInventory(inventory, new Map())
  const mappedId = prepared.plan.remap('source', sourceId)
  await authorized(pool, token(alpha), 'web', async db => {
    await enterBusiness(db)
    expect(await readPendingExternal(db)).toEqual([])
  })
  await expect(authorized(pool, token(beta), 'web', async db => {
    await publishInventory(db, root, prepared, signal)
    const pending = await readPendingExternal(db)
    expect(pending).toEqual([1, 2].map(version => ({ sourceId: mappedId, version })))
    const readback = await readInventory(db, root, signal)
    const pair = buildRestoreEvidence(prepared.plan, inventory, readback, pending)
    expect(reconcileRestoreEvidence(pair).ok).toBe(true)
    const incomplete = buildRestoreEvidence(prepared.plan, inventory, readback, pending.slice(1))
    expect(reconcileRestoreEvidence(incomplete).discrepancies.map(d => d.code)).toContain('EXTERNAL_REVIEW_MISSING')
    throw rollback
  })).rejects.toBe(rollback)
  expect((await account(beta)).inventory.sources.heads).toEqual([])
})
