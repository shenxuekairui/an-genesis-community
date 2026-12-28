import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import { isProcessSnapshot } from '../../contracts/process.ts'
import type { RecordDetail, RecordReceipt } from '../../contracts/records.ts'
import type { BackupReady, RestoreCompleted, RestoreValidated } from '../../contracts/recovery.ts'
import {
  isWorkflowDetail, type CreateWorkflow, type WorkflowDetail, type WorkflowList, type WorkflowReceipt,
} from '../../contracts/workflows.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

function requests({ app, origin, alpha }: Fixture) {
  return async (path: string, status: number, payload?: object, key = randomUUID(), actor = alpha) => {
    const method = !payload ? 'GET' : /^\/(?:records|workflows)\//.test(path) ? 'PATCH' : 'POST'
    const reply = await app.inject({
      method, url: '/api/v1' + path, ...(payload && { payload }),
      headers: {
        origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf, ...(payload && { 'idempotency-key': key }),
        ...(Buffer.isBuffer(payload) && { 'content-type': 'application/octet-stream',
          'content-length': String(payload.length), 'x-backup-sha256': digest(payload) }),
      },
    })
    expect(reply.statusCode, method + ' ' + path).toBe(status)
    expect(reply.headers['cache-control']).toBe('no-store')
    if (status === 400) expect(reply.json()).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    return reply
  }
}
type Send = ReturnType<typeof requests>

async function snapshots(send: Send, path: string) {
  const versions: WorkflowDetail[] = []
  for (const version of [1, 2, 3, 4]) {
    const query = '?version=' + version
    const flow = (await send(path + query, 200)).json<WorkflowDetail>()
    expect(isWorkflowDetail(flow)).toBe(true)
    expect(flow.version).toBe(version)
    const shown: unknown = (await send(path + '/process' + query, 200)).json()
    if (!isProcessSnapshot(shown) || shown.scope !== 'workflow') throw new Error('Invalid workflow projection')
    expect(shown.version).toBe(version)
    expect(shown.distinctRunCount).toBe(1)
    expect(shown.records).toMatchObject([{ body: '合成原始读数', version: 1 }])
    const join = version === 4 ? 3 : 2
    expect(flow.steps[join]!.action).toBe('汇合')
    expect(shown.steps[join]!.action).toBe(version === 1 ? '汇合' :
      version === 4 ? '汇合（前置步骤 3、2）' : '汇合（前置步骤 1、2）')
    if (version >= 2) {
      expect(shown.steps[version === 4 ? 2 : 0]!.action).toBe('甲路（输入角色 原件，产出角色 读数）')
      expect(shown.steps[1]!.action).toBe('乙路（可选步骤）')
    }
    if (version >= 3) {
      const retry = version === 3 ? 3 : 0
      expect(shown.steps[retry]!.action).toBe('再次汇合（重做自第 ' + (join + 1) + ' 步）')
      expect(shown.steps[retry]!.records).toEqual([])
      expect(flow.graph![retry]!.retryOf).toBe(join + 1)
    }
    versions.push(flow)
  }
  expect((await send(path, 200)).json()).toEqual(versions[3])
  return versions
}

async function saveVersions(send: Send, recordId: string) {
  const recordRefs = [{ recordId, version: 1 }]
  const base: CreateWorkflow = {
    question: '合成并行核对', steps: [
      { id: randomUUID(), order: 1, action: '甲路', state: 'done', recordRefs },
      { id: randomUUID(), order: 2, action: '乙路', state: 'done', recordRefs },
      { id: randomUUID(), order: 3, action: '汇合', state: 'aborted', reason: '缺一份读数', recordRefs },
    ],
  }
  const { workflowId } = (await send('/workflows', 201, base)).json<WorkflowReceipt>()
  const path = '/workflows/' + workflowId
  const a = { dependsOn: [], inputs: ['原件'], outputs: ['读数'] }
  const b = { dependsOn: [], optional: true }
  const branch = { ...base, graph: [a, b, { dependsOn: [1, 2] }] }
  const cycle = { ...branch, graph: [{ dependsOn: [3] }, b, { dependsOn: [1, 2] }] }
  await send(path, 400, { baseVersion: 1, changes: cycle })
  await send(path, 200, { baseVersion: 1, changes: branch })
  const retry: CreateWorkflow['steps'][number] = {
    id: randomUUID(), order: 4, action: '再次汇合', state: 'planned', recordRefs: [],
  }
  const attempt = { ...branch, steps: [...base.steps, retry], graph: [...branch.graph, { dependsOn: [], retryOf: 3 }] }
  await send(path, 200, { baseVersion: 2, changes: attempt })
  // A dependency back to the new retry would close a cycle through retryOf.
  const loop = structuredClone(attempt)
  loop.graph[2] = { dependsOn: [1, 2, 4] }
  await send(path, 400, { baseVersion: 3, changes: loop })
  const changed = structuredClone(attempt)
  changed.steps[2]!.reason = '改写旧原因'
  await send(path, 400, { baseVersion: 3, changes: changed })
  await send(path, 400, { baseVersion: 3, changes: branch })
  const reordered: CreateWorkflow = {
    ...base, steps: [{ ...retry, order: 1, state: 'running' }, base.steps[1]!,
      { ...base.steps[0]!, order: 3 }, { ...base.steps[2]!, order: 4 }],
    graph: [{ dependsOn: [], retryOf: 4 }, b, a, { dependsOn: [3, 2] }],
  }
  const patch = { baseVersion: 3, changes: reordered }, key = randomUUID()
  for (let i = 0; i < 2; i++) {
    expect((await send(path, 200, patch, key)).json()).toEqual({ workflowId, version: 4 })
  }
  await send('/records/' + recordId, 200, { baseVersion: 1, changes: { body: '后续改版' } })
  const before = await snapshots(send, path)
  expect(before[0]).not.toHaveProperty('graph')
  expect(before).toMatchObject([base, branch, attempt, reordered])
  return { workflowId, before }
}

// Preserve the issuing account's backup catalog. All data belongs to this synthetic fixture.
async function empty(f: Fixture, keys: string[]) {
  for (const table of ['workflow_pins', 'workflow_versions', 'runs']) {
    await f.owner.query('DELETE FROM ' + table + ' WHERE space_id=$1', [f.alpha.spaceId])
  }
  await clearSynthetic(f, keys)
}

test('a linear workflow gains branches and a stable retry across reordering, K7 restore and further editing', async () => {
  const root = await realpath(await mkdtemp(join(dirname(cluster('test').blobs), 'workflow-graph-')))
  const backupRoot = join(root, 'backup'), quotaBytes = 4194304
  const limits = { maxPackedBytes: 1048576, maxExpandedBytes: 1048576, maxEntries: 32, maxManifestBytes: 65536 }
  const restore = { uploadRoot: join(root, 'upload'), stagingRoot: join(root, 'stage'),
    journalRoot: join(root, 'journal'), quotaBytes }
  let fixture: Fixture | undefined
  try {
    for (const dir of [backupRoot, restore.uploadRoot, restore.stagingRoot, restore.journalRoot]) await mkdir(dir)
    const f = fixture = await sourceFixture({ backupRoot, limits, quotaBytes, restore })
    const send = requests(f)
    const original = (await send('/records', 201, {
      kind: 'experiment', execution: 'ended', confirmExecution: true, body: '合成原始读数',
    })).json<RecordReceipt>()
    const { workflowId, before } = await saveVersions(send, original.recordId)
    await send('/workflows/' + workflowId + '/process?version=3', 404, undefined, undefined, f.beta)
    const keys = await f.owner.query<{ operation_id: string }>(
      'SELECT operation_id FROM operations WHERE space_id=$1', [f.alpha.spaceId])
    const job = (await send('/backups', 201, {})).json<BackupReady>()
    const bytes = (await send('/backups/' + job.jobId + '/download', 200)).rawPayload
    expect(digest(bytes)).toBe(job.sha256)
    await empty(f, keys.rows.map(row => row.operation_id))
    const probe = (await send('/restores/validate', 201, bytes)).json<RestoreValidated>()
    expect((await send('/workflows', 200)).json()).toEqual({ items: [] })
    const restored = (await send('/restores', 201, { validationId: probe.validationId, confirmEmpty: true }))
      .json<RestoreCompleted>()
    expect(restored).toMatchObject({ stage: 'verified', counts: probe.counts })
    const { items } = (await send('/workflows', 200)).json<WorkflowList>()
    expect(items).toHaveLength(1)
    const id = items[0]!.workflowId, path = '/workflows/' + id
    expect(id).not.toBe(workflowId)
    await send(path + '?version=4', 404, undefined, undefined, f.beta)
    const after = await snapshots(send, path)
    const head = after[3]!
    const recordId = head.steps[3]!.recordRefs[0]!.recordId
    expect(recordId).not.toBe(original.recordId)
    const record = (await send('/records/' + recordId, 200)).json<RecordDetail>()
    expect(record).toMatchObject({ version: 2, body: '后续改版', runId: expect.any(String) })
    expect(record.runId).not.toBe(original.runId)
    const remapped = new Map(before[2]!.steps.map((step, i) => [step.id, after[2]!.steps[i]!.id]))
    for (const old of remapped.keys()) expect([...remapped.values()]).not.toContain(old)
    expect(after).toEqual(before.map(flow => ({
      ...flow, workflowId: id, steps: flow.steps.map(step => ({
        ...step, id: remapped.get(step.id), recordRefs: step.recordRefs.map(ref => ({ ...ref, recordId })),
      })),
    })))

    // A different completed step is a valid graph target in isolation, but cannot replace this retry's source.
    const changes: CreateWorkflow = { question: head.question, steps: head.steps, graph: head.graph! }
    const wrong = structuredClone(changes)
    wrong.graph![0]!.retryOf = 2
    await send(path, 400, { baseVersion: 4, changes: wrong })
    const altered = structuredClone(changes)
    altered.steps[3]!.recordRefs = []
    await send(path, 400, { baseVersion: 4, changes: altered })
    expect((await send(path, 200)).json()).toEqual(head)
    const completed = structuredClone(changes)
    completed.steps[0]!.state = 'done'
    await send(path, 200, { baseVersion: 4, changes: completed })
    expect((await send(path, 200)).json()).toEqual({ ...head, version: 5, steps: completed.steps })
    expect((await send(path + '?version=4', 200)).json()).toEqual(head)
    expect((await send('/records', 200)).json().distinctRunCount).toBe(1)
    await send('/backups', 201, {})
  } finally {
    try { if (fixture) await empty(fixture, []) } finally {
      try { await fixture?.close() } finally { await rm(root, { recursive: true }) }
    }
  }
})
