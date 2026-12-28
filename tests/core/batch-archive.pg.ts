import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import type { BackupReady, RestoreCompleted, RestoreValidated } from '../../contracts/recovery.ts'
import type { SamplePage } from '../../contracts/samples.ts'
import { cluster } from '../../infra/local/cluster.ts'
import type { BatchHistory } from '../../server/src/batches/history.ts'
import { readBackupBatches } from '../../server/src/batches/ledger.ts'
import { prepareInventory, readInventory, type Inventory } from '../../server/src/recovery/recovery-inventory.ts'
import { buildRestoreEvidence } from '../../server/src/recovery/restore-evidence.ts'
import { requireMatchingVersions } from '../../server/src/recovery/restore-probe.ts'
import { batch, business, clearLedger, write, type Fixture } from './batch-fixture.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')

// This synthetic account owns the new test cluster's records. Preserve the
// backup access catalog and remove only data operations belonging to this test.
async function empty(f: Fixture, keys: string[]) {
  await clearLedger(f)
  await f.owner.query('DELETE FROM runs WHERE space_id=$1', [f.alpha.spaceId])
  await clearSynthetic(f, keys)
}

function checkUndoHistory(input: Inventory, batchId: string) {
  const { plan, mapped } = prepareInventory(input, new Map())
  const copy = structuredClone(input)
  const [first, middle, last] = copy.batches!.find(b => b.batchId === batchId)!.groups
  const invalid = () => expect(() => prepareInventory(copy, new Map())).toThrow('INVALID_RECOVERY_INVENTORY')
  const key = last!.undoOperationId!
  delete last!.undoOperationId
  invalid() // The middle group cannot be undone while the last is live.
  last!.undoOperationId = key
  for (const collision of [batchId, first!.rows[0]!.rowId, first!.operationId, first!.rows[0]!.childOperationId,
    key, input.sampleEvents!.at(-1)!.operationId]) {
    middle!.undoOperationId = collision
    invalid()
  }
  // Dropping the first compensation in the suffix still leaves a legal
  // suffix. Only comparison against the source can expose that lost fact.
  const altered = structuredClone(mapped)
  const history = altered.batches!.find(b => b.batchId === plan.privateId('batch', batchId))!
  delete history.groups[1]!.undoOperationId
  const evidence = buildRestoreEvidence(plan, input, altered, [])
  expect(() => requireMatchingVersions(evidence)).toThrow('RESTORE_READBACK_MISMATCH')
}

test('private archive restores ordered batches and compensated rows with fresh IDs and no replay keys', async () => {
  const root = await realpath(await mkdtemp(join(dirname(cluster('test').blobs), 'batches-restore-')))
  const limits = { maxPackedBytes: 1048576, maxExpandedBytes: 1048576, maxEntries: 32, maxManifestBytes: 65536 }
  const quotaBytes = 4194304
  const backupRoot = join(root, 'backup')
  const restore = { uploadRoot: join(root, 'upload'), stagingRoot: join(root, 'stage'),
    journalRoot: join(root, 'journal'), quotaBytes }
  let fixture: Fixture | undefined
  const keys: string[] = []
  try {
    for (const dir of [backupRoot, restore.uploadRoot, restore.stagingRoot, restore.journalRoot]) await mkdir(dir)
    const f = fixture = await sourceFixture({ backupRoot, limits, quotaBytes, restore })
    const { app, origin, alpha, beta, owner } = f
    const audit = (account = alpha) => business(f, account, ({ db }) =>
      readBackupBatches(db, new AbortController().signal))
    async function send(path: string, status: number, payload?: object, actor = alpha, operation = randomUUID()) {
      const reply = await app.inject({
        method: !payload ? 'GET' : path.startsWith('/records/') ? 'PATCH' : 'POST', url: '/api/v1' + path,
        headers: {
          origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf, ...(payload && { 'idempotency-key': operation }),
          ...(Buffer.isBuffer(payload) && { 'content-type': 'application/octet-stream',
            'content-length': String(payload.length), 'x-backup-sha256': digest(payload) }),
        }, ...(payload && { payload }),
      })
      expect(reply.statusCode, path).toBe(status)
      return reply
    }
    async function checkVisible(batches: BatchHistory[]) {
      const groups = batches.find(b => b.rowKind === 'sample' && b.groups.length === 3)!.groups
      expect(groups.map(g => g.undoOperationId !== undefined)).toEqual([false, true, true])
      const [live, middle, last] = groups.map(g => g.rows[0]!.targetId)
      expect((await send('/samples/' + live, 200)).json()).toMatchObject({ label: '合成尾段0' })
      await send('/samples/' + middle, 404)
      await send('/samples/' + last, 404)
      const page = (await send('/samples', 200)).json<SamplePage>()
      const unchanged = batches.find(b => b.rowKind === 'sample' && b.groups.length === 1)!
      const visible = [...unchanged.groups[0]!.rows.map(r => r.targetId), live!]
      expect(page.items.map(s => s.sampleId).sort()).toEqual(visible.sort())
      expect(page.next).toBeNull()
    }
    const sampleBatch = batch('sample')
    const extraSample = randomUUID()
    const sampleRequest = { ...sampleBatch.request, sourceRowIds: [...sampleBatch.request.selectedRowIds, extraSample] }
    const samples = await write(f, alpha, { request: sampleRequest })
    const base = { sampleId: samples.rows[0]!.targetId, version: 1 }
    const run = batch('run'), reading = batch('reading')
    run.request.rows[1]!.changes = { body: '使用样品', sample: base }
    const first = reading.request.rows[0]!.changes
    if (!('reading' in first)) throw new Error('Expected a reading fixture')
    reading.request.rows[0]!.changes = { ...first, sample: base }
    const key = randomUUID()
    const created = await write(f, alpha, run, key)
    expect(await write(f, alpha, run, key)).toEqual(created)
    await expect(write(f, alpha, run)).rejects.toMatchObject({ status: 409, message: 'STALE_PREVIEW' })
    // A third reading remains unsubmitted when the shared execution is edited.
    const skipped = randomUUID()
    reading.request.rows.push({ rowId: skipped, changes: { reading: { label: '合成补交', status: 'pending' } } })
    const sourceRowIds = [...reading.request.selectedRowIds, skipped]
    function readingGroup(index: number, afterOperationId?: string) {
      const row = reading.request.rows[index]!
      const selectedRowIds = [row.rowId]
      return {
        request: { ...reading.request, rows: [row], selectedRowIds,
          ...(afterOperationId ? { afterOperationId } : { sourceRowIds }) },
        execution: { ...reading.execution!, confirmedRowIds: selectedRowIds },
      }
    }
    const firstKey = randomUUID(), secondKey = randomUUID()
    const initial = await write(f, alpha, readingGroup(0), firstKey)
    const follow = await write(f, alpha, readingGroup(1, firstKey), secondKey)
    expect(follow.counts).toEqual({ addedRuns: 0, addedSamples: 0, addedReadings: 1 })
    const original = await audit()
    expect(original).toHaveLength(3)
    expect(await audit(beta)).toEqual([])
    const readingHistory = original.find(b => b.rowKind === 'reading')!
    expect(readingHistory.groups).toMatchObject([
      { operationId: firstKey, rowCount: 1, rows: initial.rows },
      { operationId: secondKey, rowCount: 1, rows: follow.rows },
    ])
    expect(JSON.stringify(original)).not.toContain(skipped)
    expect(JSON.stringify(original)).not.toContain(extraSample)
    const anchor = readingHistory.readingRun!
    await send('/records/' + anchor.recordId, 200, { baseVersion: 1, reason: '补录', changes: { body: '后续正文' } })
    const stale = await send('/batches', 409, readingGroup(2, secondKey))
    expect(stale.json()).toMatchObject({ error: { code: 'STALE_PREVIEW' } })
    expect(await write(f, alpha, readingGroup(1, firstKey), secondKey)).toEqual(follow)
    expect(await audit()).toEqual(original)
    // Leave the original sample batch untouched for the no-replay check.
    const batchId = randomUUID()
    const ids = [randomUUID(), randomUUID(), randomUUID()]
    const operations = ids.map(() => randomUUID())
    const targets: string[] = []
    for (const [i, rowId] of ids.entries()) {
      const result = await write(f, alpha, { request: {
        batchId, rowKind: 'sample', selectedRowIds: [rowId],
        rows: [{ rowId, changes: { label: '合成尾段' + i, state: '初始' } }],
        ...(i === 0 ? { sourceRowIds: ids } : { afterOperationId: operations[i - 1]! }),
      } }, operations[i]!)
      targets.push(result.rows[0]!.targetId)
    }
    const undoKeys = [undefined, randomUUID(), randomUUID()]
    for (const i of [2, 1]) {
      const operationId = operations[i]!
      const reply = await send('/batches/undo', 201, { batchId, operationId, confirmed: true }, alpha, undoKeys[i]!)
      expect(reply.json()).toMatchObject({ batchId, operationId, undoOperationId: undoKeys[i], ordinal: i + 1,
        rowKind: 'sample', rows: [{ rowId: ids[i], targetId: targets[i] }], blockers: [],
        counts: { runs: 0, samples: 1, readings: 0 } })
    }
    const bundled = await audit()
    expect(bundled).toHaveLength(4)
    expect(bundled.find(b => b.batchId === batchId)!.groups.map(g => g.undoOperationId)).toEqual(undoKeys)
    await checkVisible(bundled)
    await send('/sample-events', 201, { action: 'transfer', base, value: { label: '合成组0', state: '已转移' }, reason: '转移' })
    checkUndoHistory(await business(f, alpha, ({ db }) => readInventory(db, f.root, new AbortController().signal)), batchId)
    const receipts = await owner.query('SELECT operation_id FROM operations WHERE space_id=$1', [alpha.spaceId])
    keys.push(...receipts.rows.map(r => r.operation_id))
    const job = (await send('/backups', 201, {})).json<BackupReady>()
    const data = (await send('/backups/' + job.jobId + '/download', 200)).rawPayload
    expect(digest(data)).toBe(job.sha256)
    await send('/restores/validate', 404, data, beta)
    await empty(f, keys)
    const probe = (await send('/restores/validate', 201, data)).json<RestoreValidated>()
    // Three records, four revisions, three runs, five samples, two readings
    // and one historical author. The edited record and moved sample add
    // two versions. Compensated samples retain their original facts.
    expect(probe.counts).toMatchObject({ objects: 18, versions: 20, files: 0, external: 0 })
    expect(await audit()).toEqual([])
    const done = (await send('/restores', 201, { validationId: probe.validationId, confirmEmpty: true }))
      .json<RestoreCompleted>()
    expect(done).toMatchObject({ stage: 'verified', counts: probe.counts, remapped: probe.counts.objects })
    const restored = await audit()
    expect(restored).toHaveLength(4)
    await checkVisible(restored)
    expect(await audit(beta)).toEqual([])
    for (const old of JSON.stringify(bundled).match(/[a-f0-9-]{36}/g)!) expect(JSON.stringify(restored)).not.toContain(old)
    const imported = restored.find(b => b.rowKind === 'sample' && b.groups.length === 1)!
    const sampleId = imported.groups[0]!.rows[0]!.targetId
    const input = restored.find(b => b.rowKind === 'run')!.groups[0]!.rows[1]!
    const link = await owner.query(`SELECT run_id,sample_id,sample_version FROM run_samples
      WHERE space_id=$1 AND event_id=$2`, [alpha.spaceId, input.useEventId])
    expect(link.rows).toEqual([{ run_id: input.targetId, sample_id: sampleId, sample_version: 1 }])
    expect((await send('/samples/' + sampleId, 200)).json()).toMatchObject({ state: '已转移', version: 2 })
    const recovered = restored.find(b => b.rowKind === 'reading')!
    expect(recovered.groups.map(g => g.rowCount)).toEqual([1, 1])
    const runPin = recovered.readingRun!
    expect(runPin.version).toBe(1)
    expect((await send('/records/' + runPin.recordId, 200)).json()).toMatchObject({ body: '后续正文', version: 2 })
    const readings = await owner.query(`SELECT m.snapshot FROM batch_rows b JOIN measurements m USING(space_id,measurement_id)
      WHERE b.space_id=$1 ORDER BY b.ordinal,b.position`, [alpha.spaceId])
    expect(readings.rows.map(r => r.snapshot)).toMatchObject([
      { record: runPin, sample: { sampleId, version: 1 }, readings: [{ raw: '0.00' }] },
      { record: runPin, readings: [{ raw: '1.20' }] },
    ])
    const importedKeys = restored.flatMap(b => b.groups.flatMap(g =>
      [g.operationId, ...(g.undoOperationId ? [g.undoOperationId] : []), ...g.rows.map(r => r.childOperationId)]))
    expect((await owner.query('SELECT FROM operations WHERE space_id=$1 AND operation_id=ANY($2::uuid[])',
      [alpha.spaceId, [...keys, ...importedKeys]])).rowCount).toBe(0)
    // Use samples here so a stale execution version cannot mask leaked replay authority.
    const denied = await send('/batches', 409, { request: {
      batchId: imported.batchId, rowKind: 'sample', afterOperationId: imported.groups[0]!.operationId,
      rows: [{ rowId: extraSample, changes: { label: '合成补交', state: '初始' } }], selectedRowIds: [extraSample],
    } })
    expect(denied.json()).toMatchObject({ error: { code: 'STALE_PREVIEW' } })
    expect(await audit()).toEqual(restored)
    await send('/backups', 201, {})
  } finally {
    try { if (fixture) await empty(fixture, keys) } finally {
      try { await fixture?.close() } finally { await rm(root, { recursive: true }) }
    }
  }
})
