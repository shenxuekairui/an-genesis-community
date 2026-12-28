import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { CreateSource, SourceReceipt, TextParent } from '../../contracts/core.ts'
import type { RecordDetail, RecordReceipt } from '../../contracts/records.ts'
import type { BackupReady, RestoreCompleted, RestoreValidated } from '../../contracts/recovery.ts'
import type { SourceDetail } from '../../contracts/sources.ts'
import { cluster } from '../../infra/local/cluster.ts'
import type { Inventory } from '../../server/src/recovery/recovery-inventory.ts'
import { buildRestoreEvidence } from '../../server/src/recovery/restore-evidence.ts'
import { planRestoreIds } from '../../server/src/recovery/restore-ids.ts'
import { checkBackup } from '../portability/backup.ts'
import type { Fixture } from './batch-fixture.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

type Ids = [string, string, string]
const texts = ['合成 A 🧪 原始记录，电位 −1.40 V。', '合成 B 📔 转述 A，电位 −1.40 V 🟢。', '合成 C 📝 转述 B 的数值 −1.40 V。']
const excerpts = ['电位 −1.40 V', '电位 −1.40 V 🟢', '转述 B 的数值 −1.40 V']
const newA = '合成 A 二版', newB = '合成 B 三版'
const noteB = '已复核纸本', noteC = '保留原始定位'
const dataKeys: string[] = [], packageKeys: string[] = []
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
let fx: Fixture, root: string, ids: Ids, original: RecordDetail
const lifetime = new AbortController()
let pending = Promise.resolve()

// Never start synthetic cleanup while a timed-out request is publishing.
function phase(work: () => Promise<void>) {
  return () => {
    pending = pending.then(() => {
      lifetime.signal.throwIfAborted()
      return work()
    })
    return pending
  }
}

async function send(path: string, status: number, payload?: object, actor = fx.alpha, key = randomUUID()) {
  lifetime.signal.throwIfAborted()
  const method = payload ? 'POST' : 'GET'
  if (payload && actor === fx.alpha) {
    const keys = path === '/backups' || path.startsWith('/restores') ? packageKeys : dataKeys
    keys.push(key)
  }
  const reply = await fx.app.inject({
    method, url: '/api/v1' + path, headers: {
      origin: fx.origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
      ...(payload && { 'idempotency-key': key }),
      ...(Buffer.isBuffer(payload) && { 'content-type': 'application/octet-stream',
        'content-length': String(payload.length), 'x-backup-sha256': digest(payload) }),
    }, ...(payload && { payload }),
  })
  expect(reply.statusCode, method + ' ' + path).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  if (status === 404) {
    expect(reply.json().error.code).toBe('NOT_FOUND')
    for (const text of texts) expect(reply.body).not.toContain(text)
  }
  return reply
}

function pin(sourceId: string, i: number): TextParent {
  const text = texts[i]!, excerpt = excerpts[i]!
  const offset = text.indexOf(excerpt)
  expect(offset).toBeGreaterThan(0)
  const start = Array.from(text.slice(0, offset)).length
  return { sourceId, version: i === 1 ? 2 : 1, locator: { kind: 'text', start, end: start + Array.from(excerpt).length } }
}

function text(value: string, derivedFrom?: TextParent): CreateSource {
  return { kind: 'text', text: value, ...(derivedFrom && { derivedFrom }) }
}

function history([a, b, c]: Ids) {
  function row(sourceId: string, version: number, source: CreateSource, note: string | null = null) {
    return { sourceId, version, parentVersion: version === 1 ? null : version - 1, source, note, files: [] }
  }
  return [
    row(a, 1, text(texts[0]!)), row(a, 2, text(newA)),
    row(b, 1, text(texts[1]!, pin(a, 0))), row(b, 2, text(texts[1]!, pin(a, 0)), noteB),
    row(b, 3, text(newB, pin(a, 0))),
    row(c, 1, text(texts[2]!, pin(b, 1))), row(c, 2, text(texts[2]!, pin(b, 1)), noteC),
  ]
}

beforeAll(phase(async () => {
  root = await mkdtemp(join(dirname(cluster('test').blobs), 'retelling-restore-'))
  root = await realpath(root)
  const backupRoot = join(root, 'backup'), quotaBytes = 4194304
  const limits = { maxPackedBytes: 1048576, maxExpandedBytes: 1048576, maxEntries: 32, maxManifestBytes: 65536 }
  const restore = { uploadRoot: join(root, 'upload'), stagingRoot: join(root, 'stage'),
    journalRoot: join(root, 'journal'), quotaBytes }
  for (const dir of [backupRoot, restore.uploadRoot, restore.stagingRoot, restore.journalRoot]) await mkdir(dir)
  fx = await sourceFixture({ backupRoot, limits, quotaBytes, restore })
  async function create(source: CreateSource) {
    return (await send('/sources', 201, source)).json<SourceReceipt>().sourceId
  }
  async function revise(sourceId: string, baseVersion: number, change: object) {
    const saved = await send('/sources/' + sourceId + '/versions', 201, { baseVersion, change })
    expect(saved.json()).toEqual({ sourceId, version: baseVersion + 1, files: [] })
  }
  const a = await create(text(texts[0]!))
  const b = await create(text(texts[1]!, pin(a, 0)))
  await revise(a, 1, { kind: 'derive', source: text(newA) })
  await revise(b, 1, { kind: 'note', note: noteB })
  // B2 is current but already cites historical A1. Both parents will be
  // historical at backup time, with texts too short for the old locators.
  const c = await create(text(texts[2]!, pin(b, 1)))
  await revise(b, 2, { kind: 'derive', source: text(newB, pin(a, 0)) })
  await revise(c, 1, { kind: 'note', note: noteC })
  ids = [a, b, c]
  const sourceRefs = ids.map(pin)
  const receipt = (await send('/records', 201, {
    kind: 'note', body: '合成多级转述核对', sourceRefs,
  })).json<RecordReceipt>()
  original = (await send('/records/' + receipt.recordId, 200)).json<RecordDetail>()
  expect(original.sourceRefs).toEqual(sourceRefs)
}))

afterAll(async () => {
  lifetime.abort()
  await Promise.allSettled([pending])
  try {
    if (!fx) return
    await clearSynthetic(fx, dataKeys)
    const args = [fx.alpha.spaceId, packageKeys]
    await fx.owner.query(`DELETE FROM restore_validations WHERE space_id=$1 AND package_id IN (
      SELECT package_id FROM private_backups WHERE space_id=$1 AND operation_id=ANY($2::uuid[]))`, args)
    await fx.owner.query('DELETE FROM private_backups WHERE space_id=$1 AND operation_id=ANY($2::uuid[])', args)
    await fx.owner.query('DELETE FROM operations WHERE space_id=$1 AND operation_id=ANY($2::uuid[])', args)
  } finally {
    try { await fx?.close() } finally { if (root) await rm(root, { recursive: true }) }
  }
})

async function backup(keys: Ids, record: RecordDetail) {
  const ready = (await send('/backups', 201, {})).json<BackupReady>()
  expect(ready).toMatchObject({ state: 'succeeded', stage: 'ready', downloadReady: true })
  const path = '/backups/' + ready.jobId + '/download'
  await send(path, 404, undefined, fx.beta)
  const bytes = (await send(path, 200)).rawPayload
  expect(bytes.length).toBe(ready.bytes)
  expect(digest(bytes)).toBe(ready.sha256)
  // Decode the actual download, independently of restore's mapping plan.
  const magic = Buffer.from('eln-backup/1\n')
  expect(bytes.subarray(0, magic.length)).toEqual(magic)
  const start = magic.length + 4, end = start + bytes.readUInt32BE(magic.length)
  expect(bytes.length).toBe(end + 32)
  expect(bytes.subarray(end).toString('hex')).toBe(digest(bytes.subarray(0, end)))
  const inventory: Inventory = JSON.parse(bytes.toString('utf8', start, end))
  const { heads, versions, files } = inventory.sources
  expect(files).toEqual([])
  expect(heads).toHaveLength(3)
  keys.forEach((sourceId, i) => expect(heads).toContainEqual(expect.objectContaining({
    sourceId, version: [2, 3, 2][i],
  })))
  expect(versions).toHaveLength(7)
  for (const expected of history(keys)) {
    const found = versions.find(({ detail }) => detail.sourceId === expected.sourceId && detail.version === expected.version)
    expect(found?.detail).toEqual({ ...expected, createdAt: expect.any(String) })
  }
  expect(inventory.records.heads).toEqual([record])
  expect(inventory.records.revisions).toMatchObject([{ snapshot: record }])
  expect(checkBackup(bytes, ready)).toMatchObject({
    status: 'copy-verified', sources: 3, sourceVersions: 7, reconciliation: 'not-supplied',
  })
  return { bytes, inventory, ready }
}

let first: Awaited<ReturnType<typeof backup>> | undefined
const validate = '/restores/validate'
test('K7 真实下载包保留三层转述的七个版本，异号和非空目标拒绝恢复', phase(async () => {
  first = await backup(ids, original)
  await send(validate, 404, first.bytes, fx.beta)
  expect((await send(validate, 409, first.bytes)).json().error.code).toBe('TARGET_NOT_EMPTY')
}), 5000)

test('K7 空库恢复后七个版本、固定摘录与再次下载的备份均使用重映射后的来源', phase(async () => {
  first ??= await backup(ids, original)
  lifetime.signal.throwIfAborted()
  await clearSynthetic(fx, dataKeys)
  for (const id of ids) await send('/sources/' + id, 404)
  const probe = (await send(validate, 201, first.bytes)).json<RestoreValidated>()
  // 7 source authors, 4 prior versions, 5 cross-source parents,
  // 1 record revision, 1 revision author and 3 record evidence links.
  const counts = { objects: 6, versions: 10, links: 21, files: 0, external: 0 }
  expect(probe).toMatchObject({ valid: true, targetSpaceEmpty: true, targetExistingCount: 0,
    packageBytes: first.bytes.length, counts, warnings: [], errors: [] })
  expect((await send('/records', 200)).json().items).toEqual([])
  const input = { validationId: probe.validationId, confirmEmpty: true }
  await send('/restores', 404, input, fx.beta)
  const key = randomUUID()
  const publish = async () => (await send('/restores', 201, input, fx.alpha, key)).json<RestoreCompleted>()
  const done = await publish()
  expect(done).toMatchObject({ state: 'succeeded', stage: 'verified', counts, remapped: 6, verifiedFiles: 0 })
  expect(await publish()).toEqual(done)
  const { items } = (await send('/records', 200)).json<{ items: RecordDetail[] }>()
  expect(items).toHaveLength(1)
  const record = items[0]!
  expect(record.recordId).not.toBe(original.recordId)
  expect(record.revisionId).not.toBe(original.revisionId)
  await send('/records/' + record.recordId, 404, undefined, fx.beta)
  const mapped = record.sourceRefs.map(ref => ref.sourceId)
  expect(mapped).toHaveLength(3)
  expect(new Set([...ids, ...mapped]).size).toBe(6)
  expect(record.sourceRefs).toEqual(mapped.map(pin))
  expect(record).toEqual({ ...original, recordId: record.recordId, revisionId: record.revisionId, sourceRefs: record.sourceRefs })
  expect((await send('/records', 200, undefined, fx.beta)).json().items).toEqual([])
  const keys: Ids = [mapped[0]!, mapped[1]!, mapped[2]!]
  const live = new Map<string, string>()
  for (const [i, key] of keys.entries()) {
    const head = (await send('/sources/' + key, 200)).json<SourceDetail>()
    expect(head.version).toBe([2, 3, 2][i])
  }
  for (const expected of history(keys)) {
    const path = '/sources/' + expected.sourceId + '?version=' + expected.version
    await send(path, 404, undefined, fx.beta)
    const detail = (await send(path, 200)).json<SourceDetail>()
    expect(detail).toEqual({ ...expected, createdAt: expect.any(String) })
    if (detail.source.kind !== 'text') throw new Error('Expected a text source')
    live.set(detail.sourceId + '/' + detail.version, detail.source.text)
  }
  expect(record.sourceRefs.map(ref => {
    const value = live.get(ref.sourceId + '/' + ref.version)
    if (!value || ref.locator?.kind !== 'text') throw new Error('Lost fixed text location')
    return Array.from(value).slice(ref.locator.start, ref.locator.end).join('')
  })).toEqual(excerpts)

  const second = await backup(keys, record)
  const old = first.inventory.records.revisions[0]!
  // Reconstruct the actual mapping from the two independently downloaded
  // archives and the record's ordered references, not from the issuer's map.
  const next = second.inventory.records.revisions[0]!
  const allocated = [next.authorId, record.recordId, record.revisionId, ...keys, next.operationId]
  const plan = planRestoreIds([
    { kind: 'actor', id: old.authorId }, { kind: 'record', id: original.recordId },
    { kind: 'revision', id: original.revisionId }, ...ids.map(id => ({ kind: 'source' as const, id })),
  ], () => allocated.shift()!, { operationIds: [old.operationId], eventIds: [] })
  expect(allocated).toHaveLength(0)
  const evidence = buildRestoreEvidence(plan, first.inventory, second.inventory, [])
  expect(evidence.after.counts).toEqual(done.counts)
  expect(evidence.mapping).toHaveLength(done.remapped)
  expect(evidence.before.links.filter(link => link.relation === 'dependency')).toHaveLength(5)
  expect(checkBackup(first.bytes, first.ready, Buffer.from(JSON.stringify(evidence)))).toMatchObject({
    status: 'copy-verified', sources: 3, sourceVersions: 7, reconciliation: 'evidence-matched',
  })
  for (const id of [...ids, original.recordId, original.revisionId, old.operationId, old.authorId]) {
    expect(second.bytes.includes(id)).toBe(false)
  }
  for (const { detail } of first.inventory.sources.versions) {
    const sourceId = keys[ids.indexOf(detail.sourceId)]
    const row = second.inventory.sources.versions.find(v => v.detail.sourceId === sourceId && v.detail.version === detail.version)
    expect(row?.detail.createdAt).toBe(detail.createdAt)
  }
}), 5000)
