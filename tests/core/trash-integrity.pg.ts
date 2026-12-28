import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { TrashPreviewRequest } from '../../contracts/trash-preview.ts'
import { enterBusiness } from '../../server/src/identity/service.ts'
import { inspectImpact } from '../../server/src/recovery/trash-impact.ts'
import { sourceFixture } from './source-fixture.ts'

let f: Awaited<ReturnType<typeof sourceFixture>>
beforeAll(async () => { f = await sourceFixture() })
afterAll(async () => { await f?.close() })

async function write(path: string, payload: object, method: 'POST' | 'PATCH' = 'POST') {
  const res = await f.app.inject({
    method, url: '/api/v1' + path, payload,
    headers: { origin: f.origin, cookie: f.alpha.cookie, 'x-csrf-token': f.alpha.csrf, 'idempotency-key': randomUUID() },
  })
  expect(res.statusCode, path).toBe(method === 'PATCH' ? 200 : 201)
  return res
}

// Only the isolated synthetic fixture owner may break a persisted invariant.
// Read the same uncommitted state as the restricted role; always roll it back.
async function probe(target: TrashPreviewRequest, fault?: [string, string[]]) {
  const db = await f.owner.connect()
  try {
    await db.query('BEGIN')
    await db.query("SELECT set_config('eln.space_id',$1,true)", [f.alpha.spaceId])
    if (fault) expect((await db.query(fault[0], fault[1])).rowCount).toBe(1)
    await enterBusiness(db)
    if (fault) await expect(inspectImpact(db, target)).rejects.toThrow(/^INVALID_RESTORE_INDEXES$/)
    else return await inspectImpact(db, target)
  } finally {
    try { await db.query('ROLLBACK') } finally { db.release() }
  }
}

test('a missing historical file link, altered slot metadata or orphan cannot understate source impact', async () => {
  const bytes = Buffer.from([42])
  const { sourceId: id, files } = (await write('/sources', { kind: 'managed', files: [{
    name: '原件.bin', localFileId: randomUUID(), bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'), mediaType: 'application/octet-stream',
  }] })).json<SourceReceipt>()
  const upload = await f.app.inject({
    method: 'PUT', url: '/api/v1/sources/' + id + '/files/' + files[0]!.fileId, payload: bytes,
    headers: { origin: f.origin, cookie: f.alpha.cookie, 'x-csrf-token': f.alpha.csrf,
      'idempotency-key': randomUUID(), 'content-type': 'application/octet-stream' },
  })
  expect(upload.statusCode).toBe(200)
  await write('/sources/' + id + '/versions', { baseVersion: 1, change: { kind: 'note', note: '新版' } })
  const target = { kind: 'source' as const, id, version: 2 }
  expect(await probe(target)).toMatchObject({ versions: 2, files: 1, pendingFiles: 0 })
  await probe(target, ['DELETE FROM source_files WHERE source_id=$1 AND version=1', [id]])
  await probe(target, ["UPDATE files SET name='错件.bin' WHERE source_id=$1", [id]])
  await probe(target, [`INSERT INTO files SELECT space_id,$2,source_id,$3,name,media_type,bytes,sha256,now()
    FROM files WHERE source_id=$1`, [id, randomUUID(), randomUUID()]])
  expect(await probe(target)).toMatchObject({ versions: 2, files: 1, pendingFiles: 0 })
})

test('a local edit receipt independently protects the last evidence row, its source and locator', async () => {
  const source = async () => (await write('/sources', { kind: 'text', text: '甲乙' })).json<SourceReceipt>()
  const { sourceId: id } = await source()
  const other = await source()
  const { recordId } = (await write('/records', { kind: 'note', body: '证据' })).json<RecordReceipt>()
  const { revisionId } = (await write('/records/' + recordId, {
    baseVersion: 1, changes: { body: '核对' },
    evidence: [{ sourceId: id, version: 1, locator: { kind: 'text', start: 0, end: 1 } }],
  }, 'PATCH')).json<RecordReceipt>()
  const target = { kind: 'source' as const, id, version: 1 }
  expect(await probe(target)).toMatchObject({ historicalRecords: 1 })
  await probe(target, ['DELETE FROM record_sources WHERE revision_id=$1', [revisionId]])
  await probe(target, ['UPDATE record_sources SET source_id=$2 WHERE revision_id=$1', [revisionId, other.sourceId]])
  await probe(target, ['UPDATE record_sources SET locator=NULL WHERE revision_id=$1', [revisionId]])
  expect(await probe(target)).toMatchObject({ historicalRecords: 1 })
})

test('removed or initial folder members and cross-record history pointers fail closed', async () => {
  const note = async () => (await write('/records', { kind: 'note', body: '合成记录' })).json<RecordReceipt>()
  const first = await note()
  const second = await note()
  const target = { kind: 'record' as const, id: first.recordId, version: 1 }
  for (const [version, removed] of [[1, false], [3, true]] as const) {
    await probe(target, [`WITH f AS (
      INSERT INTO folders VALUES(current_space(),$1,${version},'project','合成',${removed}) RETURNING id
    ) INSERT INTO folder_records SELECT current_space(),id,$2 FROM f`, [randomUUID(), first.recordId]])
  }
  for (const field of ['undoes', 'restores']) {
    await probe(target, [`UPDATE revisions SET ${field}=$2 WHERE id=$1`, [second.revisionId, first.revisionId]])
  }
  expect(await probe(target)).toMatchObject({ folders: 0, versions: 1 })
})
