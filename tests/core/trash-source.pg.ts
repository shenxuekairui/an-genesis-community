import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { create as note, history, patch, type Access } from '../../server/src/records/store.ts'
import { inspectImpact } from '../../server/src/recovery/trash-impact.ts'
import { create, detail, download, revise, upload } from '../../server/src/sources/service.ts'
import { sourceFixture } from './source-fixture.ts'

let fixture: Awaited<ReturnType<typeof sourceFixture>>
beforeAll(async () => { fixture = await sourceFixture() })
afterAll(async () => { await fixture?.close() })

function business<T>(work: (access: Access) => Promise<T>, who = fixture.alpha) {
  return authorized(fixture.pool, who.cookie.split('=')[1]!, 'web', async (db, actor) => {
    await enterBusiness(db)
    return work({ db, actor, storage: fixture.storage })
  })
}

function inspect(id: string, version = 1, who = fixture.alpha) {
  return business(({ db }) => inspectImpact(db, { kind: 'source', id, version }), who)
}

test('unlinking the head retains one historical record despite repeated pins and multiple revisions', async () => {
  const { sourceId, recordId } = await business(async access => {
    const { db, actor, storage } = access
    const { sourceId, version } = await create(db, actor, randomUUID(), { kind: 'text', text: '甲乙' }, storage)
    const sourceRefs = [0, 1].map(start => ({
      sourceId, version, locator: { kind: 'text' as const, start, end: start + 1 },
    }))
    const { recordId } = await note({ ...access, operation: randomUUID() },
      { kind: 'note', body: '记录', sourceRefs })
    await patch({ ...access, operation: randomUUID() }, recordId, { baseVersion: 1, changes: { body: '复核' } })
    return { sourceId, recordId }
  })
  expect(await inspect(sourceId)).toMatchObject({
    activeRecords: 1, historicalRecords: 1, files: 0, pendingFiles: 0, versions: 1,
  })
  await business(access => patch({ ...access, operation: randomUUID() }, recordId,
    { baseVersion: 2, changes: { sourceRefs: [] } }))
  expect(await inspect(sourceId)).toMatchObject({ activeRecords: 0, historicalRecords: 1 })
  const versions = await business(({ db }) => history(db, recordId))
  expect(versions.items.map(row => row.snapshot.sourceRefs.length)).toEqual([2, 2, 0])
})

test('an event remains active in later snapshots while separate edit evidence remains history only', async () => {
  const { sourceId, recordId } = await business(async access => {
    const { db, actor, storage } = access
    const { sourceId, version } = await create(db, actor, randomUUID(), { kind: 'text', text: '测量原文' }, storage)
    const { recordId } = await note({ ...access, operation: randomUUID() }, { kind: 'experiment', body: '实验' })
    await patch({ ...access, operation: randomUUID() }, recordId, {
      baseVersion: 1, changes: { body: '复核' }, evidence: [{ sourceId, version }],
    })
    return { sourceId, recordId }
  })
  expect(await inspect(sourceId)).toMatchObject({ activeRecords: 0, historicalRecords: 1 })
  const eventRecord = await business(async access => {
    const { recordId } = await note({ ...access, operation: randomUUID() }, { kind: 'experiment', body: '另一次' })
    await patch({ ...access, operation: randomUUID() }, recordId, {
      baseVersion: 1, changes: { event: { kind: 'measurement', occurred: { precision: 'unknown', localDate: null },
        body: '−1.40 V', sourceRefs: [{ sourceId, version: 1 }] } },
    })
    return recordId
  })
  expect(await inspect(sourceId)).toMatchObject({ activeRecords: 1, historicalRecords: 1 })
  // The event index row belongs only to the append. Later heads still include that event.
  await business(async access => {
    for (const id of [recordId, eventRecord]) {
      await patch({ ...access, operation: randomUUID() }, id, { baseVersion: 2, changes: { body: '第三版' } })
    }
    await revise(access.db, access.actor, randomUUID(), sourceId,
      { baseVersion: 1, change: { kind: 'note', note: '保留旧版定位' } }, access.storage)
  })
  expect(await inspect(sourceId, 2)).toMatchObject({ activeRecords: 1, historicalRecords: 2, versions: 2 })
  const saved = await business(({ db }) => history(db, recordId))
  expect(saved.items[1]!.evidence).toEqual([{ sourceId, version: 1 }])
  const events = await business(({ db }) => history(db, eventRecord))
  expect(events.items[2]!.snapshot.events).toMatchObject([{ sourceRefs: [{ sourceId, version: 1 }] }])
})

test('source impact distinguishes physical slots from repeated versions and never changes pending uploads', async () => {
  const bytes = Buffer.from([0, 7, 255, 8])
  const file = () => ({ name: '同名.bin', mediaType: 'application/octet-stream', localFileId: randomUUID(),
    bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') })
  async function* stream() { yield bytes }
  const { sourceId, files } = await business(async ({ db, actor, storage }) => {
    const source = await create(db, actor, randomUUID(), { kind: 'managed', files: [file(), file()] }, storage)
    await upload(db, actor, randomUUID(), source.sourceId, source.files[0]!.fileId, stream(), storage)
    return source
  })
  expect(await inspect(sourceId)).toMatchObject({ files: 2, pendingFiles: 1, versions: 1 })
  const slots = await business(({ db }) => detail(db, sourceId))
  expect(slots.files.map(slot => slot.state)).toEqual(['verified', 'pending'])
  await business(async ({ db, actor, storage }) => {
    await upload(db, actor, randomUUID(), sourceId, files[1]!.fileId, stream(), storage)
    await revise(db, actor, randomUUID(), sourceId,
      { baseVersion: 1, change: { kind: 'reorder', fileIds: files.map(f => f.fileId).reverse() } }, storage)
  })
  expect(await inspect(sourceId, 2)).toMatchObject({ files: 2, pendingFiles: 0, versions: 2 })
  await business(({ db, actor, storage }) => revise(db, actor, randomUUID(), sourceId, {
    baseVersion: 2, change: { kind: 'derive', source: { kind: 'managed', files: [file()] } },
  }, storage))
  expect(await inspect(sourceId, 3)).toMatchObject({ files: 3, pendingFiles: 1, versions: 3 })
  for (const slot of files) {
    expect(await business(({ db, actor, storage }) => download(db, actor, slot.fileId, false, storage))).toEqual(bytes)
  }
})

test('a stale source version is visible only to the owner, never to a different account', async () => {
  const sourceId = await business(async ({ db, actor, storage }) => {
    const { sourceId } = await create(db, actor, randomUUID(), { kind: 'text', text: '甲的独立来源' }, storage)
    await revise(db, actor, randomUUID(), sourceId, { baseVersion: 1, change: { kind: 'note', note: '更新' } }, storage)
    return sourceId
  })
  await expect(inspect(sourceId, 1)).rejects.toThrow('TARGET_STALE')
  await expect(inspect(sourceId, 1, fixture.beta)).rejects.toThrow('TARGET_MISSING')
  await expect(inspect(sourceId, 2, fixture.beta)).rejects.toThrow('TARGET_MISSING')
  await expect(inspect(randomUUID())).rejects.toThrow('TARGET_MISSING')
  expect(await inspect(sourceId, 2)).toMatchObject({ versions: 2, activeRecords: 0, historicalRecords: 0 })
})
