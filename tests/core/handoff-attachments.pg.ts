import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, realpath, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { Session, SourceReceipt } from '../../contracts/core.ts'
import { handoffDocuments, type HandoffInput } from '../../contracts/handoff-input.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { WorkflowReceipt } from '../../contracts/workflows.ts'
import { renderHandoffDocuments } from '../../modules/render/handoff/documents.ts'
import {
  confirmHandoffAttachments, previewHandoffAttachments, type AttachmentConfirmation, type AttachmentRef,
} from '../../server/src/exports/handoff/attachments.ts'
import { buildHandoffArchive } from '../../server/src/exports/handoff/index.ts'
import type { HandoffSelection } from '../../server/src/exports/handoff/scope.ts'
import { inspectHandoffZip } from '../inspect/handoff/index.ts'
import { business, type Fixture } from './batch-fixture.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

const lifetime = new AbortController()
const { signal } = lifetime
let pending = Promise.resolve()
function phase(work: () => Promise<void>) {
  return () => {
    pending = pending.then(() => {
      signal.throwIfAborted()
      return work()
    })
    return pending
  }
}

let f: Fixture
let target: WorkflowReceipt
let stamp: { code: string, asOf: string }
let secondId: string
const keys: string[] = []
const forbidden = ['PRIVATE_PATH', 'private.raw']
const mediaType = 'application/octet-stream'
const markers = ['SYNTHETIC_A', 'SYNTHETIC_B']
const originals = markers.map(marker =>
  Buffer.concat([Buffer.from(marker), Buffer.from([0, 255, 13, 10])]))
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const occurred = { precision: 'day' as const, localDate: '2026-01-02' }
const body = '两个同名的合成原件', question = '核对固定版本的附件', action = '复核槽位'
const first = { selectionCode: 'S-01', version: 1, slot: 1 }
const second = { ...first, slot: 2 }
const paths = ['files/000001.bin', 'files/000002.bin'] as const

async function write<T>(url: string, payload: object) {
  signal.throwIfAborted()
  const operation = randomUUID(), upload = Buffer.isBuffer(payload)
  keys.push(operation)
  const reply = await f.app.inject({
    method: upload ? 'PUT' : 'POST', url: '/api/v1' + url, payload, headers: {
      origin: f.origin, cookie: f.alpha.cookie, 'x-csrf-token': f.alpha.csrf, 'idempotency-key': operation,
      ...(upload && { 'content-type': mediaType }),
    },
  })
  expect(reply.statusCode, url).toBe(upload ? 200 : 201)
  return reply.json<T>()
}

beforeAll(phase(async () => {
  f = await sourceFixture()
  const files = originals.map((data, i) => ({
    name: 'private.raw', relativePath: 'PRIVATE_PATH/' + i + '/private.raw', localFileId: randomUUID(),
    bytes: data.length, sha256: digest(data), mediaType,
  }))
  const { sourceId, version, files: slots } = await write<SourceReceipt>('/sources', { kind: 'managed', files })
  expect(version).toBe(1)
  expect(slots.map(s => s.localFileId)).toEqual(files.map(s => s.localFileId))
  const ids = slots.map(s => s.fileId)
  expect(new Set(ids).size).toBe(2)
  secondId = ids[1]!
  const base = '/sources/' + sourceId
  for (const [i, id] of ids.entries()) {
    const saved = await write<SourceReceipt>(base + '/files/' + id, originals[i]!)
    expect(saved.files[i]).toMatchObject({ fileId: id, localFileId: files[i]!.localFileId, state: 'verified' })
  }
  const record = await write<RecordReceipt>('/records', {
    kind: 'note', body, occurred, sourceRefs: [{ sourceId, version }],
  })
  const step = randomUUID()
  target = await write<WorkflowReceipt>('/workflows', {
    question, steps: [{ id: step, order: 1, state: 'done', action,
      recordRefs: [{ recordId: record.recordId, version: record.version }] }],
  })
  expect([record.version, target.version]).toEqual([1, 1])
  forbidden.push(f.alpha.spaceId, f.beta.spaceId, sourceId, ...ids, ...files.map(file => file.localFileId),
    record.recordId, record.revisionId, target.workflowId, step)
  stamp = await business(f, f.alpha, async ({ db }) => {
    const { rows } = await db.query<typeof stamp>(`SELECT code,
      to_char(committed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "asOf"
      FROM workflow_versions WHERE space_id=current_space() AND workflow_id=$1 AND version=$2`,
    [target.workflowId, target.version])
    expect(rows).toHaveLength(1)
    return rows[0]!
  })
  // The live source now has the same two names and lengths in opposite slots.
  const reordered = await write<SourceReceipt>(base + '/versions', {
    baseVersion: version, change: { kind: 'reorder', fileIds: ids.toReversed() },
  })
  expect(reordered.version).toBe(2)
  expect(reordered.files.map(file => file.fileId)).toEqual(ids.toReversed())
}))

afterAll(async () => {
  // A Vitest timeout can leave a request or the file restoration in flight.
  lifetime.abort()
  await Promise.allSettled([pending])
  if (!f) return
  try {
    for (const table of ['workflow_pins', 'workflow_versions']) {
      await f.owner.query('DELETE FROM ' + table + ' WHERE space_id=$1', [f.alpha.spaceId])
    }
    await clearSynthetic(f, keys)
  } finally { await f.close() }
})

type Status = 'included' | 'unselected' | 'missing'
type Slots = [Status, Status]
type Ready = Awaited<ReturnType<typeof confirmHandoffAttachments>>

function attachment(slot: number, path: string) {
  const data = originals[slot - 1]!
  return { code: 'S-01', version: 1, slot, path, bytes: data.length, sha256: digest(data) }
}

// Build the expected facts from the original synthetic writes and database
// commit time. Neither the preview nor the generated documents supply a pin.
function expected(states: Slots): HandoffInput {
  let ordinal = 0
  return {
    format: 'an-genesis-handoff-input', version: 1, runs: [], measurements: [], analyses: [],
    process: {
      scope: 'workflow', ...stamp, version: 1, title: question, question, distinctRunCount: 0, gaps: [], todos: [],
      steps: [{ action, state: 'done', records: ['R-01'] }],
      records: [{ code: 'R-01', version: 1, kind: 'note', execution: 'draft', occurred, body, sections: {},
        evidence: [{ code: 'S-01', version: 1, status: 'unselected' }], events: [] }],
    },
    sources: [{ code: 'S-01', version: 1, kind: 'managed', files: states.map((status, i) => {
      const name = '原件 ' + (i + 1)
      const data = originals[i]!
      return status === 'included'
        ? { name, status, path: paths[ordinal++]!, bytes: data.length, sha256: digest(data) }
        : { name, status }
    }) }],
  }
}

function preview(selected: AttachmentRef[] = [], user = f.alpha) {
  return business(f, user, ctx => previewHandoffAttachments(ctx, target, selected, signal))
}

const approve = (preview: string, ...selected: AttachmentRef[]): AttachmentConfirmation =>
  ({ preview, selected, confirmed: true })

function confirm(command: AttachmentConfirmation, user = f.alpha, selection: HandoffSelection = target) {
  // Deliberately return no reader across the authorization boundary.
  return business(f, user, async ctx => { await confirmHandoffAttachments(ctx, selection, command, signal) })
}

function build(ready: Ready, snapshotId: string, generatedAt: string) {
  return buildHandoffArchive({ ...ready, snapshotId, generatedAt, documents: renderHandoffDocuments(ready.input), signal })
}

async function verify(command: AttachmentConfirmation, states: Slots) {
  const input = expected(states), snapshotId = randomUUID(), generatedAt = new Date().toISOString()
  const { entries, zip } = await business(f, f.alpha, async ctx => {
    const ready = await confirmHandoffAttachments(ctx, target, command, signal)
    expect(ready.input).toEqual(input)
    const denied = states.indexOf('unselected')
    if (denied !== -1) {
      const data = originals[denied]!
      await expect(ready.readAttachment({ code: 'S-01', version: 1, slot: denied + 1, path: paths[0],
        bytes: data.length, sha256: digest(data) }, signal)).rejects.toThrow('STALE_PREVIEW')
    }
    return build(ready, snapshotId, generatedAt)
  })
  const included = originals.filter((_, i) => states[i] === 'included')
  expect([...entries.keys()]).toEqual([...handoffDocuments, ...paths.slice(0, included.length)])
  included.forEach((data, i) => expect(entries.get(paths[i]!)).toEqual(data))
  const refs = (status: Status) => states.flatMap((s, i) => s === status ? [{ code: 'S-01', version: 1, slot: i + 1 }] : [])
  const excluded = originals.flatMap((data, i) => states[i] === 'included' ? [] : [markers[i]!, digest(data)])
  const receipt = { snapshotId, generatedAt, forbidden: [...forbidden, ...excluded] }
  const audit = inspectHandoffZip(zip, { input, ...receipt })
  expect(audit).toMatchObject({
    ok: true, issues: [], fullyVerified: false, unpinned: handoffDocuments.slice(0, 5),
    missing: refs('missing'), unselected: refs('unselected'), external: [],
  })
  // Negative control for two equal-length, same-name files. Keep the ZIP
  // untouched and supply the wrong original's digest for the second slot.
  if (included.length === 2) {
    const wrong = structuredClone(input)
    const source = wrong.sources[0]!
    if (source.kind !== 'managed' || source.files[1]?.status !== 'included') throw new Error('Invalid test pins')
    source.files[1].sha256 = digest(originals[0]!)
    const rejected = inspectHandoffZip(zip, { input: wrong, ...receipt })
    expect(rejected.ok).toBe(false)
    expect(rejected.issues).toContainEqual({ code: 'DIGEST', at: paths[1] + '/sha256' })
  }
  return entries
}

test('D03 previews omit grants and default to no originals, even after source reordering', phase(async () => {
  const proposed = await preview()
  expect(Object.keys(proposed).sort()).toEqual(['input', 'preview'])
  expect(proposed).not.toHaveProperty('readAttachment')
  expect(proposed.input).toEqual(expected(['unselected', 'unselected']))
  const { items, totals, token } = proposed.preview
  expect(items).toEqual([first, second].map((ref, i) => ({
    ...ref, code: 'S-01', name: '原件 ' + ref.slot, bytes: originals[i]!.length, status: 'unselected',
  })))
  expect(totals).toEqual({ included: 0, includedBytes: 0, external: 0, missing: 0, missingBytes: 0,
    unselected: 2, unselectedBytes: originals[0]!.length + originals[1]!.length })
  await expect(confirm(approve(token, first))).rejects.toThrow('STALE_PREVIEW')
  await verify(approve(token), ['unselected', 'unselected'])
}))

test('D03 reauthorizes exact slots and sessions and archives only the new choice', phase(async () => {
  const a = await preview([first])
  const b = await preview([second])
  expect(a.preview.token).not.toBe(b.preview.token)
  expect(b.input).toEqual(expected(['unselected', 'included']))
  expect(b.preview.totals).toMatchObject({ included: 1, includedBytes: originals[1]!.length, unselected: 1 })
  await expect(confirm(approve(a.preview.token, second))).rejects.toThrow('STALE_PREVIEW')
  await expect(preview([{ ...second, version: 2 }])).rejects.toThrow('STALE_PREVIEW')
  const decision = approve(b.preview.token, second)
  const unconfirmed = { ...decision, confirmed: false } as unknown as AttachmentConfirmation
  await expect(confirm(unconfirmed)).rejects.toMatchObject({ status: 400, message: 'INVALID_INPUT' })
  const cut = { ...target, excludeSources: [{ code: 'S-01', version: 1 }] }
  await expect(confirm(decision, f.alpha, cut)).rejects.toThrow('STALE_PREVIEW')
  await expect(preview([second], f.beta)).rejects.toMatchObject({ status: 404, message: 'NOT_FOUND' })
  await expect(confirm(decision, f.beta)).rejects.toMatchObject({ status: 404, message: 'NOT_FOUND' })

  signal.throwIfAborted()
  const reply = await f.app.inject({
    method: 'POST', url: '/api/v1/sessions', headers: { origin: f.origin }, payload: f.admin,
  })
  expect(reply.statusCode).toBe(200)
  const cookie = reply.cookies[0]!
  const peer = { spaceId: reply.json<Session>().spaceId, cookie: cookie.name + '=' + cookie.value,
    csrf: String(reply.headers['x-csrf-token']) }
  expect(peer.spaceId).toBe(f.alpha.spaceId)
  const own = await preview([second], peer)
  expect(own.preview.token).not.toBe(b.preview.token)
  await expect(confirm(decision, peer)).rejects.toThrow('STALE_PREVIEW')
  await confirm(approve(own.preview.token, second), peer)
  await verify(decision, ['unselected', 'included'])
}))

test('D03 opens only the selected original and rechecks the grant and cancellation while streaming', phase(async () => {
  const proposed = await preview([second])
  expect(JSON.stringify(proposed)).not.toMatch(/"crc"|"fileId"|"openAttachment"/)
  expect(proposed).not.toHaveProperty('openAttachment')
  const command = approve(proposed.preview.token, second)
  const ref = attachment(2, paths[0])
  const chunks: Buffer[] = []
  const write = async (chunk: Uint8Array) => { chunks.push(Buffer.from(chunk)) }
  await business(f, f.alpha, async ctx => {
    const scope = { ...ctx, actor: { ...ctx.actor } }
    const ready = await confirmHandoffAttachments(scope, target, command, signal)
    await expect(ready.openAttachment(attachment(1, paths[0]))).rejects.toThrow('STALE_PREVIEW')
    await expect(ready.openAttachment({ ...ref, sha256: digest(originals[0]!) })).rejects.toThrow('STALE_PREVIEW')
    const interrupted = new AbortController()
    const cancelled = await ready.openAttachment(ref, interrupted.signal)
    interrupted.abort(new Error('cancelled'))
    await expect(ready.openAttachment(ref, interrupted.signal)).rejects.toThrow('cancelled')
    await expect(cancelled.stream(write)).rejects.toThrow('cancelled')
    const changed = { ...ref }
    const prior = await ready.openAttachment(changed)
    changed.slot = 1
    await expect(prior.stream(write)).rejects.toThrow('STALE_PREVIEW')
    expect(chunks).toHaveLength(0)

    const opened = await ready.openAttachment(ref, signal)
    expect(opened.crc).toBe(crc32(originals[1]!))
    await opened.stream(write)
    expect(Buffer.concat(chunks)).toEqual(originals[1])
    await expect(ready.readAttachment(ref, signal)).resolves.toEqual(originals[1])
    const stop = new AbortController()
    const active = await ready.openAttachment(ref, stop.signal)
    await expect(active.stream(async () => { stop.abort(new Error('cancelled during write')) }))
      .rejects.toThrow('cancelled during write')

    chunks.length = 0
    const bound = await ready.openAttachment(ref)
    scope.actor.spaceId = f.beta.spaceId
    await expect(ready.openAttachment(ref)).rejects.toThrow('STALE_PREVIEW')
    await expect(bound.stream(write)).rejects.toThrow('STALE_PREVIEW')
    expect(chunks).toHaveLength(0)
  })
}))

test('D03 physical loss stops the confirmed ZIP and requires fresh review even for the surviving slot', phase(async () => {
  const keep = (await preview([first])).preview
  const both = (await preview([second, first])).preview
  const decision = approve(both.token, first, second)
  await verify(decision, ['included', 'included'])
  expect(secondId).toMatch(/^[0-9a-f-]{36}$/)
  const file = join(f.root, f.alpha.spaceId, secondId)
  let removed = false
  try {
    await business(f, f.alpha, async ctx => {
      const ready = await confirmHandoffAttachments(ctx, target, decision, signal)
      const opened = await ready.openAttachment(attachment(2, paths[1]), signal)
      const stat = await lstat(file)
      expect(stat.isFile() && stat.nlink === 1 && await realpath(file) === file).toBe(true)
      expect(await readFile(file)).toEqual(originals[1])
      signal.throwIfAborted()
      await unlink(file)
      removed = true
      let written = 0
      await expect(opened.stream(async chunk => { written += chunk.byteLength })).rejects.toThrow('STALE_PREVIEW')
      expect(written).toBe(0)
      await expect(build(ready, randomUUID(), new Date().toISOString())).rejects.toMatchObject({
        code: 'HANDOFF_ATTACHMENT_UNAVAILABLE', ref: { code: 'S-01', version: 1, slot: 2 },
      })
    })
    await expect(confirm(decision)).rejects.toThrow('STALE_PREVIEW')
    await expect(preview([second])).rejects.toThrow('STALE_PREVIEW')
    await expect(confirm(approve(keep.token, first))).rejects.toThrow('STALE_PREVIEW')
    const next = (await preview([first])).preview
    expect(next.token).not.toBe(keep.token)
    expect(next.totals).toMatchObject({ included: 1, missing: 1, missingBytes: originals[1]!.length, unselected: 0 })
    expect(next.items[1]).toMatchObject({ ...second, status: 'missing' })
    const entries = await verify(approve(next.token, first), ['included', 'missing'])
    expect(entries.get('README.md')!.toString()).toContain('已附 1 件，缺失 1 件，未选 0 件')
    expect(entries.get('sources.md')!.toString()).toContain('槽 2 · 原件 2 · 缺失')
  } finally {
    if (removed) await writeFile(file, originals[1]!, { flag: 'wx', mode: 0o600 })
  }
}))
