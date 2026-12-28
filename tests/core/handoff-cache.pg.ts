import { randomUUID } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { HandoffBuildRequest, HandoffResult } from '../../contracts/handoff-export.ts'
import { workflowReceipt, type CreateWorkflow, type WorkflowReceipt } from '../../contracts/workflows.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { migrate } from '../../infra/local/database.ts'
import { handoffPreviews } from '../../server/src/exports/handoff/previews.ts'
import { confirm, download, history } from '../../server/src/exports/handoff/results.ts'
import { previewHandoffSelection } from '../../server/src/exports/handoff/selection.ts'
import { command } from '../../server/src/records/store.ts'
import { prepareInventory, readInventory } from '../../server/src/recovery/recovery-inventory.ts'
import { create } from '../../server/src/workflows/store.ts'
import { business, type Fixture } from './batch-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

// Exclusive synthetic PG suite. Drain a timed-out operation before cleanup,
// especially if a migration has already acquired its transaction locks.
let f: Fixture
let pending: Promise<void>
const lifetime = new AbortController()
const { signal } = lifetime
const operations: string[] = []
beforeAll(() => {
  pending = sourceFixture().then(fixture => { f = fixture })
  return pending
})

afterAll(async () => {
  lifetime.abort()
  await Promise.allSettled([pending])
  if (!f) return
  try {
    const spaces = [f.alpha.spaceId, f.beta.spaceId]
    if ((await f.owner.query("SELECT to_regclass('handoff_exports') AS present")).rows[0].present) {
      await f.owner.query('DELETE FROM handoff_exports WHERE space_id IN ($1,$2)', spaces)
    }
    // This one planned step has no record pins, files or other dependencies.
    await f.owner.query('DELETE FROM workflow_versions WHERE space_id=$1 AND operation_id=ANY($2::uuid[])',
      [f.alpha.spaceId, operations])
    await f.owner.query('DELETE FROM operations WHERE space_id=$1 AND operation_id=ANY($2::uuid[])',
      [f.alpha.spaceId, operations])
  } finally { await f.close() }
})

async function workflow() {
  const input: CreateWorkflow = {
    question: '合成计划的交接期限',
    steps: [{ id: randomUUID(), order: 1, action: '核对合成步骤', state: 'planned', recordRefs: [] }],
  }
  return business(f, f.alpha, async ctx => {
    operations.push(ctx.operation)
    const target = await command(ctx, 'POST /workflows', input, () => create(ctx, input))
    if (!Check(workflowReceipt, target)) throw new Error('Invalid workflow receipt')
    return target
  })
}

const inventory = () => business(f, f.alpha, ({ db }) => readInventory(db, f.root, signal))

async function checkProtection(target: WorkflowReceipt, result: HandoffResult) {
  // No application-level account predicate here: exercise the grants and
  // row policies of 028 directly under the two real authorized roles.
  const { snapshotId, bytes, sha256 } = result
  const read = (user: Fixture['alpha']) => business(f, user, async ({ db }) => (await db.query(
    "SELECT current_user AS role, bytes, sha256, expires_at-created_at=interval '24 hours' AS ttl " +
    'FROM handoff_exports WHERE snapshot_id=$1', [snapshotId])).rows)
  expect(await read(f.alpha)).toEqual([{ role: 'eln_app', bytes, sha256, ttl: true }])
  expect(await read(f.beta)).toEqual([])
  const actorId = await business(f, f.alpha, async ({ actor }) => actor.id)
  await expect(business(f, f.beta, ({ db }) => db.query(
    "INSERT INTO handoff_exports(space_id,actor_id,snapshot_id,operation_id,workflow_id,version,selection," +
    "lineage,generated_at,missing,content,sha256) VALUES($1,$2,$3,$4,$5,$6,$7,repeat('a',64)," +
    "statement_timestamp(),0,$8,encode(sha256($8::bytea),'hex'))",
    [f.alpha.spaceId, actorId, randomUUID(), randomUUID(), target.workflowId, target.version, target, Buffer.from('fixture')]
  ))).rejects.toMatchObject({ code: '42501' })
  await expect(business(f, f.alpha, ({ db }) => db.query(
    "UPDATE handoff_exports SET content=$2,sha256=encode(sha256($2::bytea),'hex') WHERE snapshot_id=$1",
    [snapshotId, Buffer.from('replacement')]
  ))).rejects.toMatchObject({ code: '42501' })
  const removed = await business(f, f.alpha, ({ db }) => db.query(
    'DELETE FROM handoff_exports WHERE snapshot_id=$1', [snapshotId]))
  expect(removed.rowCount).toBe(0)
}

async function exercise() {
  const local = cluster('test')
  const target = await workflow()
  const baseline = await inventory()
  expect(baseline.workflows).toMatchObject([{ snapshot: target }])
  const cache = handoffPreviews()
  const { operation, body } = await business(f, f.alpha, async ctx => {
    const request = { selection: target }
    const review = await previewHandoffSelection(ctx, request, signal)
    const operation = cache.issue(ctx.actor, request, review)
    const body: HandoffBuildRequest = {
      ...request, selected: [], preview: review.preview.token, confirmed: true, allowMissing: false,
    }
    return { operation, body }
  })
  operations.push(operation)
  const save = () => business(f, f.alpha, ctx => confirm({ ...ctx, operation }, body, cache, signal))
  const result = await save().finally(() => cache.release(operation))
  const readZip = () => business(f, f.alpha, ctx => download(ctx, result.snapshotId, signal))
  await checkProtection(target, result)

  // Compare the entire live K7 inventory, not just the ZIP bytes or a name.
  const live = await inventory()
  expect(live).toStrictEqual(baseline)
  const { mapped, plan } = prepareInventory(live, new Map())
  expect(mapped.workflows).toMatchObject([{ snapshot: { workflowId: plan.remap('workflow', target.workflowId) } }])
  const contaminated = { ...live, handoff_exports: [result] }
  expect(() => prepareInventory(contaminated, new Map())).toThrow('INVALID_RECOVERY_INVENTORY')

  const schema = async () => (await f.owner.query(
    "SELECT max(version) AS version, to_regclass('handoff_exports') IS NOT NULL AS present FROM migrations"
  )).rows[0]
  const latest = await schema()
  expect(latest.present).toBe(true)
  try {
    await expect(migrate(local, 27)).rejects.toThrow('Cannot roll back active handoff downloads')
    expect(await schema()).toEqual(latest)
    expect(await readZip()).toHaveLength(result.bytes)

    // Advance only this fixture's cache age. The service must reject the
    // expired ZIP and receipt even though the physical row still exists.
    const expired = await f.owner.query(
      "UPDATE handoff_exports SET created_at=statement_timestamp()-interval '24 hours', expires_at=statement_timestamp() " +
      'WHERE space_id=$1 AND snapshot_id=$2', [f.alpha.spaceId, result.snapshotId])
    expect(expired.rowCount).toBe(1)
    const denied = { status: 404, message: 'NOT_FOUND' }
    await expect(readZip()).rejects.toMatchObject(denied)
    await expect(save()).rejects.toMatchObject(denied)
    expect(await business(f, f.alpha, ctx => history(ctx, target, signal))).toEqual({ items: [] })
    expect((await f.owner.query('SELECT 1 FROM handoff_exports WHERE space_id=$1 AND snapshot_id=$2',
      [f.alpha.spaceId, result.snapshotId])).rowCount).toBe(1)

    signal.throwIfAborted()
    await migrate(local, 27)
    expect(await schema()).toEqual({ version: 27, present: false })
    expect(await inventory()).toStrictEqual(baseline)
  } finally { await migrate(local) }
  expect(await schema()).toEqual(latest)
  expect(await inventory()).toStrictEqual(baseline)
  await expect(readZip()).rejects.toMatchObject({ status: 404, message: 'NOT_FOUND' })
}

test('028 protects live handoff downloads, expires them outside K7 and rolls back only after expiry', () => {
  pending = exercise()
  return pending
})
