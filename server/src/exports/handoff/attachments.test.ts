import { createHash } from 'node:crypto'
import type { PoolClient } from 'pg'
import { expect, test, vi } from 'vitest'
import type { RecordDetail } from '../../../../contracts/records.ts'
import type { WorkflowDetail } from '../../../../contracts/workflows.ts'
import { renderHandoffDocuments } from '../../../../modules/render/handoff/documents.ts'
import { buildHandoffArchive } from './index.ts'
import {
  confirmHandoffAttachments, previewHandoffAttachments, type AttachmentConfirmation, type AttachmentRef,
} from './attachments.ts'

// Exercise the real scope, lineage, download authorization and D06/ZIP plan.
// Only PostgreSQL and physical storage are synthetic.
type Expected = { bytes: number, sha256: string }
type Write = (chunk: Uint8Array) => Promise<void>
const files = vi.hoisted(() => ({
  present: vi.fn<(space: string, id: string, expected: Expected, observe?: (chunk: Uint8Array) => void) => Promise<boolean>>(),
  stream: vi.fn<(space: string, id: string, expected: Expected, write: Write) => Promise<void>>(),
  read: vi.fn<(space: string, id: string, expected: Expected) => Promise<Buffer>>(),
}))
vi.mock('../../storage/originals.ts', () => ({ originals: () => files }))

function expectNoPayloadReads() {
  expect(files.stream).not.toHaveBeenCalled()
  expect(files.read).not.toHaveBeenCalled()
}

const id = (n: number) => '00000000-0000-4000-a000-' + String(n).padStart(12, '0')
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const target = { workflowId: id(90), version: 4 }
const asOf = '2026-03-04T00:00:00.123456Z'
const created = '2026-03-02T00:00:00.000Z'
const first = { selectionCode: 'S-02', version: 1, slot: 1 }
const second = { selectionCode: 'S-02', version: 2, slot: 3 }
const confirm = (preview: string, ...selected: AttachmentRef[]): AttachmentConfirmation =>
  ({ selected, preview, confirmed: true })

function fixture() {
  const actor = { id: id(80), spaceId: id(81), sessionId: id(82) }
  const storage = { root: 'synthetic', quotaBytes: 2 ** 30, freeReserveBytes: 0, maxFileBytes: 2 ** 27 }
  const discussion: RecordDetail = {
    recordId: id(1), revisionId: id(11), version: 1, kind: 'discussion', execution: 'draft',
    body: '私密讨论', sections: {}, occurred: { precision: 'unknown', localDate: null }, filing: 'unfiled',
    createdAt: created, modifiedAt: created, relatedIds: [], mergedIds: [], mergedInto: null,
    sourceRefs: [{ sourceId: id(21), version: 1 }], events: [],
  }
  const retained: RecordDetail = {
    ...discussion, kind: 'note', body: '核对', recordId: id(2), revisionId: id(12),
    sourceRefs: [{ sourceId: id(22), version: 1 }, { sourceId: id(23), version: 1 }],
    events: [{ id: id(20), kind: 'return', body: '回传', recordedAt: created, occurred: discussion.occurred,
      sourceRefs: [{ sourceId: id(22), version: 2 }] }],
  }
  const records = [discussion, retained]
  const flow: WorkflowDetail = {
    ...target, code: 'WF-12', title: '合成流程', question: '核对', gaps: [], todos: [],
    steps: records.map(({ recordId, version }, i) => ({ id: id(30 + i), order: i + 1,
      state: 'done', action: '核对', recordRefs: [{ recordId, version }] })),
  }
  const data = [Buffer.from('abc'), Buffer.from('wxyz'), Buffer.from('12345')]
  const manifest = data.map((entry, i) => ({
    localFileId: id(40 + i), name: '私密同名.raw', relativePath: i + '/私密同名.raw',
    mediaType: 'application/octet-stream', sha256: sha(entry), bytes: entry.length,
  }))
  const fileIds = data.map((_, i) => id(50 + i))
  const missing = new Set<string>()
  const chunks = (fileId: string) => {
    const bytes = data[fileIds.indexOf(fileId)]!
    return [bytes.subarray(0, 1), bytes.subarray(1)]
  }
  files.present.mockReset().mockImplementation(async (_, fileId, _expected, observe) => {
    if (missing.has(fileId)) return false
    if (observe) for (const chunk of chunks(fileId)) observe(chunk)
    return true
  })
  files.stream.mockReset().mockImplementation(async (_, fileId, _expected, write) => {
    if (missing.has(fileId)) throw new Error('ATTACHMENT_MISSING')
    for (const chunk of chunks(fileId)) await write(chunk)
  })
  files.read.mockReset().mockImplementation(async (_, fileId) => data[fileIds.indexOf(fileId)]!)
  const db = { async query(sql: string, params: unknown[]) {
    if (sql.includes('FROM space_authors')) return { rows:
      params[2] === id(81) && params[3] === id(80) && params[0] === target.workflowId &&
        params[1] === target.version ? [{ asOf }] : [] }
    if (sql.includes('FROM workflow_versions')) return { rows: [{ version: 4, committedAt: asOf, snapshot: flow }] }
    if (sql.includes('FROM workflow_pins')) return { rows: records.map((snapshot, i) => ({
      recordId: snapshot.recordId, revisionId: snapshot.revisionId, version: 1, snapshot, positions: [[i + 1, 1]],
    })) }
    if (sql.includes('FROM measurements m') || sql.includes('array_agg(other.id')) return { rows: [] }
    if (sql.includes('FROM files f')) {
      expect(sql).toContain("NOT is_trashed('source',f.source_id)")
      const i = fileIds.indexOf(String(params[0]))
      return { rows: i < 0 || i > 1 ? [] : [{ id: fileIds[i], verified: true, ...manifest[i] }] }
    }
    const version = Number(params[1])
    const list = version === 1 ? manifest : [manifest[2]!, manifest[0]!, manifest[1]!]
    if (sql.includes('FROM sources s JOIN source_versions')) {
      expect(params[0]).not.toBe(id(21))
      const source = params[0] === id(22) ? { kind: 'managed', files: list }
        : { kind: 'external', locator: '私密外部位置', device: '私密设备' }
      return { rows: [{ version, source, parent_version: version - 1 || null, created_at: new Date(created), note: null }] }
    }
    if (sql.includes('FROM source_files sf')) return { rows: params[0] !== id(22) ? [] : list.map((file, position) => ({
      position, local_file_id: file.localFileId, name: file.name, relative_path: file.relativePath,
      media_type: file.mediaType, captured_at: null, bytes: file.bytes, sha256: file.sha256,
      id: fileIds[manifest.indexOf(file)], verified: file !== manifest[2],
    })) }
    throw new Error('Unexpected query')
  } } as unknown as PoolClient
  return { ctx: { actor, storage, db }, manifest, missing, data }
}

async function archive(ready: Awaited<ReturnType<typeof confirmHandoffAttachments>>) {
  return buildHandoffArchive({ ...ready, documents: renderHandoffDocuments(ready.input),
    generatedAt: '2026-03-04T01:00:00.000Z', snapshotId: 'sample' })
}

test('default is metadata only, with every retained version, pending slot and external citation visible', async () => {
  const { ctx } = fixture()
  const { preview, input } = await previewHandoffAttachments(ctx, target)
  expect(preview.workflow).toEqual({ code: 'WF-12', version: 4, asOf })
  expect(preview.stepOrders).toEqual([2])
  expect(preview.totals).toEqual({ included: 0, includedBytes: 0, unselected: 4, unselectedBytes: 14,
    missing: 2, missingBytes: 10, external: 1 })
  expect(preview.items).toHaveLength(7)
  expect(preview.items[0]).toEqual({ ...first, code: 'S-01', status: 'unselected', bytes: 3, name: '原件 1' })
  expect(preview.items[3]).toEqual({ selectionCode: 'S-03', code: 'S-02', version: 1, status: 'external' })
  expect(preview.items[4]).toMatchObject({ ...second, slot: 1, status: 'missing', bytes: 5 })
  expect(JSON.stringify({ preview, input })).not.toMatch(/私密|00000000-|fileId|sourceId|sha256|relativePath/)
  expect(files.present.mock.calls.map(call => call[1])).toEqual([id(50), id(51)])
  const ready = await confirmHandoffAttachments(ctx, target, confirm(preview.token))
  const { entries } = await archive(ready)
  expect(entries.size).toBe(7)
  expectNoPayloadReads()
})

test('selection uses the original code and exact slot after reorder, ZIP order follows the cropped source order', async () => {
  const { ctx, data } = fixture()
  const { preview } = await previewHandoffAttachments(ctx, target, [second, first])
  expect(preview.totals).toMatchObject({ included: 2, includedBytes: 7, missing: 2, external: 1 })
  expectNoPayloadReads()
  const decision = confirm(preview.token, { ...first }, { ...second })
  const pending = confirmHandoffAttachments(ctx, target, decision)
  decision.selected[0]!.slot = 2
  const ready = await pending
  const grant = { code: 'S-01', version: 1, slot: 1, path: 'files/000001.bin', bytes: 3, sha256: sha(data[0]!) }
  await expect(ready.readAttachment({ ...grant, version: 2 })).rejects.toThrow('STALE_PREVIEW')
  await expect(ready.readAttachment({ ...grant, path: 'files/000002.bin' })).rejects.toThrow('STALE_PREVIEW')
  expectNoPayloadReads()
  const { entries } = await archive(ready)
  expect(entries.get('files/000001.bin')).toEqual(data[0])
  expect(entries.get('files/000002.bin')).toEqual(data[1])
  expect(files.stream.mock.calls.map(([space, file, pin]) => [space, file, pin.bytes, pin.sha256])).toEqual([
    [id(81), id(50), 3, sha(data[0]!)], [id(81), id(51), 4, sha(data[1]!)],
  ])
  expect(files.read).not.toHaveBeenCalled()
  expect(entries.get('workflow.json')!.toString()).not.toMatch(/私密|00000000-/)
})

test('reject missing, excluded, external, duplicate and unconfirmed choices and reauthorize every confirmation', async () => {
  const { ctx, manifest } = fixture()
  const { preview } = await previewHandoffAttachments(ctx, target, [first])
  const command = confirm(preview.token, first)
  for (const choice of [{ ...first, selectionCode: 'S-01' }, { ...first, selectionCode: 'S-03' },
    { ...first, slot: 3 }, { ...first, version: 3 }]) {
    await expect(previewHandoffAttachments(ctx, target, [choice])).rejects.toThrow('STALE_PREVIEW')
  }
  await expect(previewHandoffAttachments(ctx, target, [first, first])).rejects.toThrow('INVALID_INPUT')
  const injected = { ...first, fileId: id(50), path: 'files/000001.bin' }
  await expect(previewHandoffAttachments(ctx, target, [injected])).rejects.toThrow('INVALID_INPUT')
  await expect(confirmHandoffAttachments(ctx, target, { ...command, confirmed: false } as unknown as AttachmentConfirmation))
    .rejects.toThrow('INVALID_INPUT')
  await expect(confirmHandoffAttachments(ctx, target, confirm(preview.token, second))).rejects.toThrow('STALE_PREVIEW')
  await expect(confirmHandoffAttachments(ctx, { ...target, excludeSources: [{ code: 'S-02', version: 2 }] }, command))
    .rejects.toThrow('STALE_PREVIEW')
  const old = manifest[0]!.sha256
  manifest[0]!.sha256 = sha(Buffer.from('xyz'))
  await expect(confirmHandoffAttachments(ctx, target, command)).rejects.toThrow('STALE_PREVIEW')
  manifest[0]!.sha256 = old
  ctx.actor.sessionId = id(83)
  await expect(confirmHandoffAttachments(ctx, target, command)).rejects.toThrow('STALE_PREVIEW')
  ctx.actor.spaceId = id(84)
  await expect(confirmHandoffAttachments(ctx, target, command)).rejects.toThrow('NOT_FOUND')
  expectNoPayloadReads()
})

test('all unavailable chosen slots are identified without filenames, paths or unselected losses', async () => {
  const { ctx, missing } = fixture()
  const { preview } = await previewHandoffAttachments(ctx, target, [second, first])
  missing.add(id(50))
  missing.add(id(51))
  const error = await confirmHandoffAttachments(ctx, target, confirm(preview.token, first, second))
    .then(() => undefined, (cause: unknown) => cause)
  expect(error).toMatchObject({ status: 409, message: 'STALE_PREVIEW' })
  expect((error as { details: unknown }).details).toStrictEqual({ missing: [
    { code: 'S-01', version: 1, slot: 1 }, { code: 'S-01', version: 2, slot: 3 },
  ] })
  expectNoPayloadReads()
})

test('loss after review requires a new preview, loss during reads or a same-size replacement aborts the ZIP', async () => {
  const { ctx, missing, data } = fixture()
  const { preview } = await previewHandoffAttachments(ctx, target, [first])
  const command = confirm(preview.token, first)
  const ready = await confirmHandoffAttachments(ctx, target, command)
  files.stream.mockImplementationOnce(async (_, _fileId, _expected, write) => {
    await write(data[0]!.subarray(0, 1))
    throw new Error('ATTACHMENT_MISSING')
  })
  await expect(archive(ready)).rejects.toMatchObject({ code: 'HANDOFF_ATTACHMENT_UNAVAILABLE' })
  // Keep the original grant and manifest intact while replacing the physical bytes.
  data[0] = Buffer.from('xyz')
  await expect(archive(ready)).rejects.toMatchObject({ code: 'HANDOFF_ATTACHMENT_UNAVAILABLE' })
  missing.add(id(50))
  await expect(confirmHandoffAttachments(ctx, target, command)).rejects.toThrow('STALE_PREVIEW')
  const revised = await previewHandoffAttachments(ctx, target)
  expect(revised.preview.totals).toMatchObject({ missing: 4, missingBytes: 16, included: 0 })
  expect(revised.preview.token).not.toBe(preview.token)
  const accepted = await confirmHandoffAttachments(ctx, target, confirm(revised.preview.token))
  expect((await archive(accepted)).entries.get('README.md')!.toString()).toContain('缺失 4 件')
  expect(files.stream.mock.calls.map(([space, file]) => [space, file])).toEqual([[id(81), id(50)], [id(81), id(50)]])
  expect(files.read).not.toHaveBeenCalled()
})

test('reject excessive aggregate size before storage, and stop after cancellation or account change', async () => {
  const { ctx, manifest } = fixture()
  manifest[0]!.bytes = 34 * 1024 * 1024
  await expect(previewHandoffAttachments(ctx, target, [first, { ...second, slot: 2 }])).rejects.toThrow('FILE_TOO_LARGE')
  expect(files.present).not.toHaveBeenCalled()
  manifest[0]!.bytes = 3
  const cancel = new AbortController()
  files.present.mockImplementationOnce(async () => { cancel.abort(new Error('cancelled')); return true })
  await expect(previewHandoffAttachments(ctx, target, [first], cancel.signal)).rejects.toThrow('cancelled')
  expect(files.present).toHaveBeenCalledTimes(1)
  const { preview } = await previewHandoffAttachments(ctx, target, [first])
  const ready = await confirmHandoffAttachments(ctx, target, confirm(preview.token, first))
  ctx.actor.spaceId = id(83)
  await expect(archive(ready)).rejects.toMatchObject({ code: 'HANDOFF_ATTACHMENT_UNAVAILABLE' })
  expectNoPayloadReads()
})
