import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import type { RecordDetail, RecordReceipt } from '../../contracts/records.ts'
import type { BackupReady, RestoreCompleted, RestoreValidated } from '../../contracts/recovery.ts'
import type { SampleUse, SampleUsePage } from '../../contracts/run-samples.ts'
import type { SampleEvent } from '../../contracts/samples.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type Revision = { authorId: string, snapshot: RecordDetail }
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')

async function clear(f: Fixture, keys: string[]) {
  for (const table of ['run_samples', 'sample_parents', 'sample_states', 'sample_events', 'runs']) {
    await f.owner.query('DELETE FROM ' + table + ' WHERE space_id=$1', [f.alpha.spaceId])
  }
  await clearSynthetic(f, keys)
}

test('restored run inputs and outputs pin different revisions without adopting a later sample transfer', async () => {
  const root = await realpath(await mkdtemp(join(dirname(cluster('test').blobs), 'run-samples-restore-')))
  const limits = { maxPackedBytes: 1048576, maxExpandedBytes: 1048576, maxEntries: 32, maxManifestBytes: 65536 }
  const quotaBytes = 4194304
  const backupRoot = join(root, 'backup')
  const restore = { uploadRoot: join(root, 'upload'), stagingRoot: join(root, 'stage'),
    journalRoot: join(root, 'journal'), quotaBytes }
  let fixture: Fixture | undefined
  const keys: string[] = []
  try {
    for (const dir of [backupRoot, restore.uploadRoot, restore.stagingRoot, restore.journalRoot]) await mkdir(dir)
    fixture = await sourceFixture({ backupRoot, limits, quotaBytes, restore })
    const { app, origin, alpha, beta, owner } = fixture
    async function send(path: string, status: number, payload?: object, actor = alpha) {
      const key = randomUUID()
      if (payload && !['/backups', '/restores/validate', '/restores'].includes(path)) keys.push(key)
      const reply = await app.inject({
        method: !payload ? 'GET' : path.startsWith('/records/') ? 'PATCH' : 'POST', url: '/api/v1' + path,
        headers: {
          origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf, ...(payload && { 'idempotency-key': key }),
          ...(Buffer.isBuffer(payload) && { 'content-type': 'application/octet-stream',
            'content-length': String(payload.length), 'x-backup-sha256': digest(payload) }),
        }, ...(payload && { payload }),
      })
      expect(reply.statusCode, path).toBe(status)
      expect(reply.headers['cache-control']).toBe('no-store')
      return reply
    }
    const input = { label: '同名样品', state: '运行时' }
    const output = { ...input, state: '产出时' }
    const original = (await send('/sample-events', 201, { action: 'create', value: input })).json<SampleEvent>()
    const sample = { sampleId: original.outputs[0]!.sampleId, version: 1 }
    const run = (await send('/records', 201, {
      kind: 'experiment', body: '合成运行', execution: 'running', confirmExecution: true,
    })).json<RecordReceipt>()
    const before = (await send('/run-samples', 201, { role: 'input', run, sample })).json<SampleUse>()
    const moved = (await send('/sample-events', 201, {
      action: 'transfer', base: sample, reason: '转移', value: { ...input, state: '转移后' },
    })).json<SampleEvent>()
    const edited = (await send('/records/' + run.recordId, 200, {
      baseVersion: 1, reason: '补充说明', changes: { body: '已补充' },
    })).json<RecordReceipt>()
    const result = (await send('/sample-events', 201, { action: 'create', value: output })).json<SampleEvent>()
    const after = (await send('/run-samples', 201, { role: 'output', run: edited,
      sample: { sampleId: result.outputs[0]!.sampleId, version: 1 } })).json<SampleUse>()
    const audit = async () => (await owner.query(`SELECT u.author_id,a.account_id,u.operation_id,u.role,
      to_char(u.committed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS stamp
      FROM run_samples u JOIN space_authors a ON a.space_id=u.space_id AND a.id=u.author_id
      WHERE u.space_id=$1 ORDER BY u.role`, [alpha.spaceId])).rows
    const prior = await audit()
    expect(prior).toHaveLength(2)
    const job = (await send('/backups', 201, {})).json<BackupReady>()
    const data = (await send('/backups/' + job.jobId + '/download', 200)).rawPayload
    expect(digest(data)).toBe(job.sha256)
    await send('/restores/validate', 404, data, beta)
    await clear(fixture, keys)
    const probe = (await send('/restores/validate', 201, data)).json<RestoreValidated>()
    expect(await audit()).toEqual([])
    const done = (await send('/restores', 201, { validationId: probe.validationId, confirmEmpty: true }))
      .json<RestoreCompleted>()
    expect(done).toMatchObject({ stage: 'verified', counts: probe.counts, remapped: probe.counts.objects })
    const records = (await send('/records', 200)).json<{ items: RecordDetail[], distinctRunCount: number }>()
    expect(records.distinctRunCount).toBe(1)
    expect(records.items).toHaveLength(1)
    const head = records.items[0]!
    const path = '/records/' + head.recordId
    const history = (await send(path + '/revisions', 200)).json<{ items: Revision[] }>().items
    expect(history.map(r => r.snapshot.body)).toEqual(['合成运行', '已补充'])
    const restored = await audit()
    expect(restored.map(r => [r.role, r.stamp])).toEqual(prior.map(r => [r.role, r.stamp]))
    const author = history[0]!.authorId
    expect(author).not.toBe(prior[0].author_id)
    for (const row of restored) {
      expect(row).toMatchObject({ author_id: author, account_id: null })
      expect(keys).not.toContain(row.operation_id)
    }
    await send('/records/' + run.recordId + '/samples', 404)
    await send(path + '/samples', 404, undefined, beta)
    const first = (await send(path + '/samples?limit=1', 200)).json<SampleUsePage>()
    expect(first.items).toHaveLength(1)
    expect(first.next).toBe(first.items[0]!.use.eventId)
    const second = (await send(path + '/samples?limit=1&after=' + first.next, 200)).json<SampleUsePage>()
    expect(second.next).toBeNull()
    expect(second.items).toHaveLength(1)
    const items = [...first.items, ...second.items]
    const old = [run.recordId, run.runId, run.revisionId, edited.revisionId, before.eventId, after.eventId,
      original.eventId, moved.eventId, result.eventId, sample.sampleId, result.outputs[0]!.sampleId]
    const fresh = [head.recordId, head.runId, ...history.map(r => r.snapshot.revisionId),
      ...items.flatMap(i => [i.use.eventId, i.state.sampleId, i.state.eventId])]
    expect(new Set(fresh).size).toBe(fresh.length)
    for (const id of fresh) {
      expect(id).toBeTruthy()
      expect(old).not.toContain(id)
    }
    for (const [role, value, version] of [['input', input, 1], ['output', output, 2]] as const) {
      const { use, state } = items.find(i => i.use.role === role)!
      expect(use.run).toEqual({ recordId: head.recordId, runId: head.runId, version,
        revisionId: history[version - 1]!.snapshot.revisionId })
      expect(use.sample).toEqual({ sampleId: state.sampleId, version: 1 })
      expect(state).toMatchObject({ ...value, version: 1, consumed: false })
      const url = '/samples/' + state.sampleId
      expect((await send(url + '?version=1', 200)).json()).toEqual(state)
      if (role === 'input') expect((await send(url, 200)).json()).toMatchObject({ version: 2, state: '转移后' })
    }
  } finally {
    try { if (fixture) await clear(fixture, keys) } finally {
      try { await fixture?.close() } finally { await rm(root, { recursive: true }) }
    }
  }
})
