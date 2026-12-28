import { createHash } from 'node:crypto'
import type { PoolClient } from 'pg'
import { expect, test, vi } from 'vitest'
import { Check } from '@sinclair/typebox/value'
import { handoffChoices, handoffPreview } from '../../../../contracts/handoff-export.ts'
import type { RecordDetail } from '../../../../contracts/records.ts'
import type { WorkflowDetail } from '../../../../contracts/workflows.ts'
import {
  buildSelectedHandoff, previewHandoffSelection, readHandoffChoices, type HandoffBuildRequest,
} from './selection.ts'

type Expected = { bytes: number, sha256: string }
type Write = (chunk: Uint8Array) => Promise<void>
const files = vi.hoisted(() => ({
  present: vi.fn<(space: string, id: string, expected: Expected, observe?: (chunk: Uint8Array) => void) => Promise<boolean>>(),
  read: vi.fn<(space: string, id: string, expected: Expected) => Promise<Buffer>>(),
  stream: vi.fn<(space: string, id: string, expected: Expected, write: Write) => Promise<void>>(),
}))
vi.mock('../../storage/originals.ts', () => ({ originals: () => files }))

const id = (n: number) => '00000000-0000-4000-a000-' + String(n).padStart(12, '0')
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const target = { workflowId: id(90), version: 4 }
const selected = [{ selectionCode: 'S-02', version: 1, slot: 1 }]
const command = (preview: string): HandoffBuildRequest =>
  ({ selection: target, selected, preview, confirmed: true, allowMissing: true })
const asOf = '2025-03-04T00:00:00.123456Z', created = '2025-03-01T00:00:00.000Z'

function chunks(bytes: Buffer) {
  return [bytes.subarray(0, 1), bytes.subarray(1)]
}

async function streamChunks(bytes: Buffer, write: Write) {
  for (const chunk of chunks(bytes)) await write(chunk)
}

function expectNoTransfer() {
  expect(files.stream).not.toHaveBeenCalled()
  expect(files.read).not.toHaveBeenCalled()
}

// Only the database and physical storage are synthetic. Exercise real owner
// checks, renumbering, lineage, file grants, every D06 document and the ZIP.
function fixture() {
  const actor = { id: id(80), spaceId: id(81), sessionId: id(82) }
  const storage = { root: 'synthetic', quotaBytes: 2 ** 30, freeReserveBytes: 0, maxFileBytes: 2 ** 27 }
  const discussion: RecordDetail = {
    recordId: id(1), revisionId: id(11), version: 1, kind: 'discussion', execution: 'draft',
    body: '私密讨论', sections: {}, occurred: { precision: 'unknown', localDate: null }, filing: 'unfiled',
    createdAt: created, modifiedAt: created, relatedIds: [], mergedIds: [], mergedInto: null,
    sourceRefs: [{ sourceId: id(21), version: 1 }], events: [],
  }
  const note: RecordDetail = {
    ...discussion, recordId: id(2), revisionId: id(12), body: '核准文本', kind: 'note',
    sourceRefs: [{ sourceId: id(22), version: 1 }],
    events: [{ id: id(20), kind: 'return', body: '事件正文', recordedAt: created, occurred: discussion.occurred,
      sourceRefs: [{ sourceId: id(23), version: 1 }] }],
  }
  const records = [discussion, note]
  const flow: WorkflowDetail = {
    ...target, code: 'WF-12', title: '合成流程', question: '核对', gaps: [], todos: [],
    steps: records.map(({ recordId, version }, i) => ({ id: id(30 + i), order: i + 1,
      state: 'done', action: '核对', recordRefs: [{ recordId, version }] })),
  }
  const originals = [Buffer.from('abc'), Buffer.from('def')]
  const manifest = originals.map((bytes, i) => ({
    localFileId: id(40 + i), name: '私密' + i + '.raw', mediaType: 'application/octet-stream',
    sha256: digest(bytes), bytes: bytes.length,
  }))
  const absent = new Set([id(51)])
  const stored = new Map(originals.map((bytes, i) => [id(50 + i), bytes] as const))
  function original(space: string, fileId: string, expected: Expected) {
    const bytes = stored.get(fileId)
    if (space !== id(81) || !bytes || absent.has(fileId) ||
        bytes.length !== expected.bytes || digest(bytes) !== expected.sha256) throw new Error('ATTACHMENT_MISSING')
    return bytes
  }
  files.present.mockReset().mockImplementation(async (space, fileId, expected, observe) => {
    if (absent.has(fileId)) return false
    const bytes = original(space, fileId, expected)
    if (observe) for (const chunk of chunks(bytes)) observe(chunk)
    return true
  })
  files.read.mockReset().mockImplementation(async (space, fileId, expected) => original(space, fileId, expected))
  files.stream.mockReset().mockImplementation(async (space, fileId, expected, write) => {
    await streamChunks(original(space, fileId, expected), write)
  })
  const db = { async query(sql: string, params: unknown[]) {
    if (sql.includes('CASE WHEN r.field_bindings IS NOT NULL')) return { rows: [
      { revisionId: note.revisionId, snapshot: null },
    ] }
    if (sql.includes('FROM space_authors')) return { rows:
      params[2] === id(81) && params[3] === id(80) && params[0] === target.workflowId &&
        params[1] === target.version ? [{ asOf }] : [] }
    if (sql.includes('FROM workflow_versions')) return { rows: [{ version: 4, committedAt: asOf, snapshot: flow }] }
    if (sql.includes('FROM workflow_pins')) return { rows: records.map((snapshot, i) => ({
      recordId: snapshot.recordId, revisionId: snapshot.revisionId, version: 1, snapshot, positions: [[i + 1, 1]],
    })) }
    if (sql.includes('FROM measurements m') || sql.includes('array_agg(other.id')) return { rows: [] }
    const managed = params[0] === id(22)
    if (sql.includes('FROM sources s JOIN source_versions')) {
      const source = managed ? { kind: 'managed', files: manifest }
        : { kind: 'external', locator: '私密外部位置', device: '私密设备' }
      return { rows: [{ version: 1, source, parent_version: null, created_at: new Date(created), note: null }] }
    }
    if (sql.includes('FROM source_files sf')) return { rows: !managed ? [] : manifest.map((file, position) => ({
      position, local_file_id: file.localFileId, name: file.name, relative_path: null,
      media_type: file.mediaType, captured_at: null, bytes: file.bytes, sha256: file.sha256,
      id: id(50 + position), verified: true,
    })) }
    if (sql.includes('FROM files f') && params[0] === id(50)) {
      return { rows: [{ id: id(50), verified: true, ...manifest[0] }] }
    }
    throw new Error('Unexpected query')
  } } as unknown as PoolClient
  return { ctx: { actor, storage, db }, absent, flow, note, manifest, originals }
}

test('owner choices use full-version codes and no text, paths, grant IDs or file reads', async () => {
  const { ctx } = fixture()
  const menu = await readHandoffChoices(ctx, target)
  expect(Check(handoffChoices, menu)).toBe(true)
  expect(menu.workflow).toEqual({ code: 'WF-12', version: 4, asOf })
  expect(menu.methodVersion).toBeNull()
  expect(menu.steps.map(step => step.records)).toEqual([['R-01'], ['R-02']])
  expect(menu.discussions).toEqual(['R-01'])
  expect(menu.records[1]).toMatchObject({ code: 'R-02', kind: 'note', sources: [{ code: 'S-02', version: 1 }],
    events: [{ order: 1, kind: 'return', sources: [{ code: 'S-03', version: 1 }] }] })
  expect(menu.sources[1]).toEqual({ code: 'S-02', version: 1, kind: 'managed', files: 2 })
  expect(JSON.stringify(menu)).not.toMatch(/00000000-|私密|核准文本|事件正文/)
  expect(files.present).not.toHaveBeenCalled()
  await expect(readHandoffChoices(ctx, { ...target, version: 5 })).rejects.toThrow('NOT_FOUND')
  const explicit = await previewHandoffSelection(ctx, { selection: { ...target, excludeRefs: [] } })
  expect(explicit.counts.discussions).toBe(1)
  expect(explicit.privateWarnings.join('')).toContain('R-01')
  expectNoTransfer()
})

test('review pins cropped originals, missing consent, external citations, documents and exact ZIP metadata', async () => {
  const { ctx, originals } = fixture()
  const result = await previewHandoffSelection(ctx, { selection: target, selected })
  const { seal, ...display } = result
  expect(Check(handoffPreview, display)).toBe(true)
  expect(Check(handoffPreview, { ...display, ...seal() })).toBe(false)
  const { preview, snapshotId, generatedAt } = result
  expect(result).toMatchObject({ counts: { records: 1, steps: 1, events: 1, discussions: 0, distinctRuns: 0,
    sources: 2, measurements: 0, analysisVersions: 0 }, external: 1, missing: 1, byteScope: 'content' })
  expect(preview.stepOrders).toEqual([2])
  expect(preview.items[0]).toMatchObject({ ...selected[0], code: 'S-01', status: 'included' })
  expect(JSON.stringify(result)).not.toMatch(/私密|00000000-0000-|核准文本|attachmentToken|seal|sha256/)
  expect(JSON.stringify(result)).not.toContain(result.seal().attachmentToken)
  expectNoTransfer()
  const request = command(preview.token)
  await expect(buildSelectedHandoff(ctx, { ...request, allowMissing: false }, result.seal()))
    .rejects.toMatchObject({ status: 409, message: 'ATTACHMENT_MISSING',
      details: { missing: [{ code: 'S-01', version: 1, slot: 2 }] } })
  expectNoTransfer()
  const built = await buildSelectedHandoff(ctx, request, result.seal())
  expect(built.entries.get('files/000001.bin')).toEqual(originals[0])
  expect(built.entries.size).toBe(8)
  const manifest = built.entries.get('manifest.json')!
  expect(JSON.parse(manifest.toString())).toMatchObject({ snapshotId, generatedAt, asOf,
    entries: expect.arrayContaining([
      expect.objectContaining({ code: 'S-01', slot: 2, status: 'missing' }),
      expect.objectContaining({ code: 'S-02', status: 'external' }),
    ]) })
  expect(built.entries.get('README.md')!.toString()).toContain('缺失 1 件')
  expect(built.zip.toString()).not.toMatch(/私密|00000000-0000-/)
  expect(result.bytes).toBe([...built.entries.values()].reduce((sum, b) => sum + b.length, 0) - manifest.length)
  expect(built.bytes).toBe(built.zip.length)
  expect(built.sha256).toBe(digest(built.zip))
  expect(files.stream).toHaveBeenCalledTimes(1)
  expect(files.stream).toHaveBeenCalledWith(ctx.actor.spaceId, id(50),
    expect.objectContaining({ bytes: originals[0]!.length, sha256: digest(originals[0]!) }), expect.any(Function))
  expect(files.read).not.toHaveBeenCalled()
})

test('event and source exclusions drop dependent slots and citations before review or I/O', async () => {
  const { ctx } = fixture()
  const selection = { ...target, steps: [2], excludeEvents: [{ record: 'R-02', order: 1 }],
    excludeSources: [{ code: 'S-02', version: 1 }] }
  const result = await previewHandoffSelection(ctx, { selection })
  expect(result).toMatchObject({ missing: 0, external: 0, counts: { sources: 0, events: 0 } })
  const request = { ...command(result.preview.token), selection, selected: [], allowMissing: false }
  const { entries } = await buildSelectedHandoff(ctx, request, result.seal())
  expect(entries.size).toBe(7)
  expect(entries.get('workflow.json')!.toString()).toContain('核准文本')
  expect(entries.get('workflow.json')!.toString()).not.toMatch(/私密|事件正文/)
  expect(files.present).not.toHaveBeenCalled()
  expectNoTransfer()
})

test('a blank method requires its exact version and does not implicitly select any original', async () => {
  const { ctx, flow } = fixture()
  flow.graph = [{ dependsOn: [] }, { dependsOn: [1] }]
  flow.method = {
    kind: 'plan', code: 'WF-11', groups: 1, experiments: [{ templateId: id(88), version: 2 }],
    snapshot: {
      scope: 'method', execution: 'planned', title: '通用方法', version: 3,
      steps: [{ action: '观察', inputs: [], outputs: [], fields: [], dependsOn: [], optional: false,
        experiment: { title: '通用实验', version: 2 } }],
    },
  }
  expect((await readHandoffChoices(ctx, target)).methodVersion).toBe(3)
  expect((await previewHandoffSelection(ctx, { selection: target })).methodVersion).toBeNull()
  await expect(previewHandoffSelection(ctx, { selection: { ...target, methodVersion: 2 } })).rejects.toThrow('NOT_FOUND')
  const selection = { ...target, methodVersion: 3 }
  const result = await previewHandoffSelection(ctx, { selection })
  expect(result.methodVersion).toBe(3)
  expect(result.preview.totals).toMatchObject({ included: 0, unselected: 1, missing: 1, external: 1 })
  const request = { ...command(result.preview.token), selection, selected: [] }
  const { entries } = await buildSelectedHandoff(ctx, request, result.seal())
  expect(entries.size).toBe(7)
  expect(entries.get('template.md')!.toString()).toContain('通用方法')
  expect(entries.get('template.md')!.toString()).not.toMatch(/核准文本|私密|事件正文|00000000-/)
  expectNoTransfer()
})

test('confirmation cannot substitute selection intent, review metadata, attachments, scope or session', async () => {
  const { ctx, note, absent, manifest } = fixture()
  const result = await previewHandoffSelection(ctx, { selection: target, selected })
  const request = command(result.preview.token), seal = result.seal()
  const build = (change: Partial<HandoffBuildRequest> = {}, metadata = seal) =>
    buildSelectedHandoff(ctx, { ...request, ...change }, metadata)
  await expect(build({ confirmed: false } as unknown as HandoffBuildRequest)).rejects.toThrow('INVALID_INPUT')
  await expect(build({ ...request, ...seal })).rejects.toThrow('INVALID_INPUT')
  await expect(build({ selection: { ...target, excludeRefs: ['R-01'] } })).rejects.toThrow('STALE_PREVIEW')
  await expect(build({ selected: [] })).rejects.toThrow('STALE_PREVIEW')
  await expect(build({ preview: seal.attachmentToken })).rejects.toThrow('STALE_PREVIEW')
  await expect(build({}, { ...seal, generatedAt: asOf })).rejects.toThrow('STALE_PREVIEW')
  await expect(build({}, { ...seal, snapshotId: id(91) })).rejects.toThrow('STALE_PREVIEW')
  const other = await previewHandoffSelection(ctx, { selection: target, selected })
  await expect(build({}, other.seal())).rejects.toThrow('STALE_PREVIEW')
  const body = note.body
  note.body = '已变更'
  await expect(build()).rejects.toThrow('STALE_PREVIEW')
  note.body = body
  absent.clear()
  await expect(build()).rejects.toThrow('STALE_PREVIEW')
  absent.add(id(51))
  const old = manifest[1]!.sha256
  manifest[1]!.sha256 = digest(Buffer.from('zzz'))
  await expect(build()).rejects.toThrow('STALE_PREVIEW')
  manifest[1]!.sha256 = old
  ctx.actor.sessionId = id(83)
  await expect(build()).rejects.toThrow('STALE_PREVIEW')
  ctx.actor.spaceId = id(84)
  await expect(build()).rejects.toThrow('NOT_FOUND')
  expectNoTransfer()
})

test('missing consent never covers a new loss, same-size replacement or interrupted read', async () => {
  const { ctx, absent, originals } = fixture()
  const { preview, seal } = await previewHandoffSelection(ctx, { selection: target, selected })
  const build = (signal?: AbortSignal) => buildSelectedHandoff(ctx, command(preview.token), seal(), signal)
  absent.add(id(50))
  await expect(build()).rejects.toThrow('STALE_PREVIEW')
  expectNoTransfer()
  absent.delete(id(50))
  files.stream.mockImplementationOnce((_space, _file, _expected, write) => streamChunks(Buffer.from('xyz'), write))
  await expect(build()).rejects.toMatchObject({ status: 409, message: 'ATTACHMENT_MISSING',
    details: { missing: [{ code: 'S-01', version: 1, slot: 1 }] } })
  expect(files.stream).toHaveBeenCalledTimes(1)
  expect(files.read).not.toHaveBeenCalled()
  const stop = new AbortController()
  files.stream.mockImplementationOnce(async (_space, _file, _expected, write) => {
    await write(originals[0]!.subarray(0, 1))
    stop.abort(new Error('cancelled'))
    await write(originals[0]!.subarray(1))
  })
  await expect(build(stop.signal)).rejects.toThrow('cancelled')
  expect(files.stream.mock.calls.map(([space, file]) => [space, file])).toEqual([[id(81), id(50)], [id(81), id(50)]])
  expect(files.read).not.toHaveBeenCalled()
})
