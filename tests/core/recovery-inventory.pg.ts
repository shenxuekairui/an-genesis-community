import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { Folder } from '../../contracts/catalog.ts'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { WorkflowReceipt } from '../../contracts/workflows.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { prepareInventory, readInventory } from '../../server/src/recovery/recovery-inventory.ts'
import { sourceFixture } from './source-fixture.ts'

let fixture: Awaited<ReturnType<typeof sourceFixture>>
beforeAll(async () => { fixture = await sourceFixture() })
afterAll(async () => { await fixture?.close() })

async function send(path: string, payload: object, status: number, key = randomUUID()) {
  const { origin, app, alpha } = fixture
  const upload = Buffer.isBuffer(payload)
  const response = await app.inject({
    method: upload ? 'PUT' : path.startsWith('/workflows/') ? 'PATCH' : 'POST',
    url: '/api/v1' + path, payload,
    headers: {
      origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf, 'idempotency-key': key,
      ...(upload ? { 'content-type': 'application/octet-stream' } : {}),
    },
  })
  expect(response.statusCode, path).toBe(status)
  return response
}

function inventory(who = fixture.alpha) {
  return authorized(fixture.pool, who.cookie.split('=')[1]!, 'web', async (db, actor) => {
    await enterBusiness(db)
    const input = await readInventory(db, fixture.root, new AbortController().signal)
    return { input, authorId: actor.id }
  })
}

test('one scoped recovery inventory maps source, record, workflow and folder links without publishing anything', async () => {
  const data = Buffer.from([0, 255, 1, 7, 42])
  const pin = { bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') }
  const file = { localFileId: randomUUID(), name: '合成原件.bin', mediaType: 'application/octet-stream', ...pin }
  const managed = (await send('/sources', { kind: 'managed', files: [file] }, 201)).json<SourceReceipt>()
  const fileId = managed.files[0]!.fileId
  await send('/sources/' + managed.sourceId + '/files/' + fileId, data, 200)
  const link = {
    kind: 'external', locator: '合成设备/原始谱图.dat', device: '设备甲',
    details: { checkedAt: '2026-01-02T03:04:05.000Z', note: '仅历史核验' },
  }
  const reference = (await send('/sources', link, 201)).json<SourceReceipt>()
  const sourceRefs = [reference, managed].map(({ sourceId, version }) => ({ sourceId, version }))
  const body = '合成笔记，原文含编号 ' + managed.sourceId
  const operation = randomUUID()
  const record = (await send('/records', { kind: 'note', body, sourceRefs }, 201, operation)).json<RecordReceipt>()
  const folder = (await send('/folders', { action: 'create', label: '合成课题', kind: 'project' }, 200)).json<Folder>()
  const linked = (await send('/folders', {
    action: 'link', id: folder.id, baseVersion: folder.version, recordIds: [record.recordId],
  }, 200)).json<Folder>()
  const step = { id: randomUUID(), order: 1, action: '核对原件', state: 'planned',
    recordRefs: [{ recordId: record.recordId, version: record.version }] }
  const workflow = { question: '原件与笔记能否对照？', steps: [step] }
  const create = randomUUID()
  const edit = randomUUID()
  const { workflowId } = (await send('/workflows', workflow, 201, create)).json<WorkflowReceipt>()
  const done = { ...step, state: 'done', output: '两份引用均已记录' }
  await send('/workflows/' + workflowId, { baseVersion: 1, changes: { ...workflow, steps: [done] } }, 200, edit)

  const other = await inventory(fixture.beta)
  expect(other.input).toEqual({
    sources: { heads: [], versions: [], files: [] }, records: { heads: [], revisions: [] }, folders: [], workflows: [],
  })
  const { input, authorId } = await inventory()
  expect(input.folders).toEqual([linked])
  expect(input.sources.heads).toHaveLength(2)
  expect(input.records.heads).toMatchObject([{ ...record, body, sourceRefs }])
  expect(input.workflows).toHaveLength(2)
  const before = structuredClone(input)
  const verified = new Map([[fileId, pin]])
  for (const [kind, objectId] of [['source', managed.sourceId], ['record', record.recordId]] as const) {
    const trash = [{ kind, objectId, version: 1, deletedAt: '2026-12-25T00:12:11.123456Z' }]
    expect(() => prepareInventory({ ...input, trash }, verified)).toThrow('INVALID_RECOVERY_INVENTORY')
  }
  const { plan, mapped, external } = prepareInventory(input, verified)
  const newAuthor = plan.remap('actor', authorId)
  const newRecord = plan.remap('record', record.recordId)
  const newFile = plan.remap('file', fileId)
  const newSlot = plan.slot(fileId)
  const newManaged = plan.remap('source', managed.sourceId)
  const newExternal = plan.remap('source', reference.sourceId)
  expect(plan.count('actor')).toBe(1)
  expect(mapped.sources.files).toEqual([{ ...input.sources.files[0], ...pin, fileId: newFile }])
  expect(mapped.sources.heads).toHaveLength(2)
  for (const head of input.sources.heads) {
    expect(mapped.sources.heads).toContainEqual({ ...head, sourceId: plan.remap('source', head.sourceId) })
  }
  expect(mapped.sources.versions).toHaveLength(2)
  for (const row of input.sources.versions) {
    const isManaged = row.detail.sourceId === managed.sourceId
    expect(mapped.sources.versions).toContainEqual({
      authorId: newAuthor, detail: {
        ...row.detail, sourceId: isManaged ? newManaged : newExternal,
        source: isManaged ? { kind: 'managed', files: [{ ...file, localFileId: newSlot }] } : link,
        files: isManaged ? [{ fileId: newFile, localFileId: newSlot, state: 'verified' }] : [],
      },
    })
  }
  expect(external).toEqual([{ source: { alias: plan.after('source', newExternal).alias, version: 1 }, needsReview: true }])
  const head = {
    ...input.records.heads[0], body, recordId: newRecord, revisionId: plan.remap('revision', record.revisionId),
    sourceRefs: [{ sourceId: newExternal, version: 1 }, { sourceId: newManaged, version: 1 }],
  }
  expect(mapped.records.heads).toEqual([head])
  expect(mapped.records.revisions).toEqual([{
    ...input.records.revisions[0], authorId: newAuthor, operationId: plan.privateId('operation', operation), snapshot: head,
  }])
  expect(mapped.folders).toEqual([{ ...linked, id: plan.remap('folder', folder.id), recordIds: [newRecord] }])
  expect(mapped.workflows).toHaveLength(2)
  for (const [index, original] of [step, done].entries()) {
    const version = index + 1
    const row = input.workflows.find(value => value.snapshot.version === version)!
    expect(mapped.workflows).toContainEqual({
      authorId: newAuthor, committedAt: row.committedAt, operationId: plan.privateId('operation', index ? edit : create),
      snapshot: {
        ...row.snapshot, workflowId: plan.remap('workflow', workflowId), version,
        steps: [{ ...original, id: plan.privateId('step', step.id), recordRefs: [{ recordId: newRecord, version: 1 }] }],
      },
    })
  }

  const bad = new Map([[fileId, { ...pin, sha256: '0'.repeat(64) }]])
  const invalid = /^INVALID_RECOVERY_INVENTORY$/
  expect(() => prepareInventory(input, bad)).toThrow(invalid)
  for (const contaminated of [
    { ...input, spaceId: other.authorId },
    { ...input, records: { ...input.records, credentials: 'synthetic-secret' } },
    { ...input, sources: { ...input.sources, files: [{ ...input.sources.files[0]!, path: 'synthetic-path' }] } },
  ]) expect(() => prepareInventory(contaminated, verified)).toThrow(invalid)
  expect(input).toEqual(before)
  expect((await inventory()).input).toEqual(before)
})
