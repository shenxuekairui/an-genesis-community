import { createHash, randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { SourceDetail } from '../../contracts/sources.ts'
import { isTraceSnapshot, type TraceRef } from '../../contracts/trace.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { migrate } from '../../infra/local/database.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { sampleTracePort } from '../../server/src/lineage/sample-trace.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

const downgrade = 'Cannot roll back directory or missing source metadata'
const mediaType = 'application/octet-stream'
const bytes = [Buffer.from('synthetic A'), Buffer.from('synthetic B')]
const sourceRef = (id: string, version: number): TraceRef => ({ kind: 'source', id, version })
const fileRef = (id: string): TraceRef => ({ kind: 'file', id, version: 1 })
const download = (id: string) => '/files/' + id + '/content'

function entry(relativePath?: string, i = 0) {
  const data = bytes[i]!
  return {
    name: 'fid', localFileId: randomUUID(), mediaType,
    bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'),
    ...(relativePath === undefined ? {} : { relativePath }),
  }
}

async function fixture() {
  const f = await sourceFixture()
  const keys: string[] = []
  async function send(path: string, status: number, payload?: object, actor = f.alpha, key: string = randomUUID()) {
    const method = Buffer.isBuffer(payload) ? 'PUT' : payload ? 'POST' : 'GET'
    if (payload) keys.push(key)
    const reply = await f.app.inject({
      method, url: '/api/v1' + path, headers: {
        origin: f.origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
        ...(payload && { 'idempotency-key': key }), ...(method === 'PUT' && { 'content-type': mediaType }),
      }, ...(payload && { payload }),
    })
    expect(reply.statusCode, method + ' ' + path).toBe(status)
    expect(reply.headers['cache-control']).toBe('no-store')
    if (status >= 400) expect(reply.json()).toMatchObject({ error: { code: expect.any(String) } })
    return reply
  }
  const read = (root: TraceRef, actor = f.alpha) =>
    authorized(f.pool, actor.cookie.split('=')[1]!, 'web', async db => {
      await enterBusiness(db)
      return sampleTracePort(db, f.storage).read(root)
    })
  return {
    ...f, send, read,
    async close() {
      try { await clearSynthetic(f, keys) } finally { await f.close() }
    },
  }
}

test('directory slots preserve distinct fid bytes and exact relative paths through retries, reorder and trash', async () => {
  const f = await fixture()
  const { alpha, beta, owner, send, read } = f
  try {
    const invalid = [
      '../fid', 'a/../fid', '/fid', 'a//fid', 'a/./fid', 'C:/data/fid', 'dir\\fid',
      'dir/fid:stream/fid', 'dir./fid', 'dir /fid', 'NUL/fid', 'com1.dat/fid', 'dir/other',
    ]
    for (const path of invalid) await send('/sources', 400, { kind: 'managed', files: [entry(path)] })
    for (const [left, right] of [
      ['A/fid', undefined], ['A/fid', 'A/fid'], ['A/fid', 'a/fid'], ['é/fid', 'e\u0301/fid'],
      ['A/fid', 'A/fid/fid'], ['A/fid/fid', 'A/fid'],
    ]) {
      await send('/sources', 400, { kind: 'managed', files: [entry(left), entry(right, 1)] })
    }
    expect((await owner.query('SELECT FROM sources WHERE space_id=$1', [alpha.spaceId])).rowCount).toBe(0)
    const files = [entry('PRIVATE_甲/原始/fid'), entry('PRIVATE_乙/原始/fid', 1)]
    const manifest = { kind: 'managed', files }
    const key = randomUUID()
    const receipt = (await send('/sources', 201, manifest, alpha, key)).json<SourceReceipt>()
    expect((await send('/sources', 201, manifest, alpha, key)).json()).toEqual(receipt)
    const renamed = [{ ...files[0], relativePath: 'PRIVATE_丙/fid' }, files[1]]
    await send('/sources', 409, { ...manifest, files: renamed }, alpha, key)
    const path = '/sources/' + receipt.sourceId
    const versions = path + '/versions'
    const ids = receipt.files.map(file => file.fileId)
    expect(new Set(ids).size).toBe(2)
    for (const [i, id] of ids.entries()) {
      const slot = path + '/files/' + id
      const op = randomUUID()
      const saved = (await send(slot, 200, bytes[i]!, alpha, op)).json<SourceReceipt>()
      expect(saved.files[i]).toMatchObject({ fileId: id, state: 'verified' })
      expect((await send(slot, 200, bytes[i]!, alpha, op)).json()).toEqual(saved)
      expect((await send(download(id), 200)).rawPayload).toEqual(bytes[i])
      await send(download(id), 404, undefined, beta)
      expect(await read(fileRef(id), beta)).toBeNull()
    }
    await send(versions, 400, { baseVersion: 1, change: { kind: 'missing' } })
    const reorder = { baseVersion: 1, change: { kind: 'reorder', fileIds: ids.toReversed() } }
    await send(versions, 404, reorder, beta)
    const next = (await send(versions, 201, reorder)).json<SourceReceipt>()
    expect(next.files.map(file => file.fileId)).toEqual(ids.toReversed())
    await send(path, 404, undefined, beta)
    const current = (await send(path, 200)).json<SourceDetail>()
    expect(current.source).toEqual({ kind: 'managed', files: files.toReversed() })
    expect((await send(path + '?version=1', 200)).json<SourceDetail>().source).toEqual(manifest)
    const root = sourceRef(receipt.sourceId, 2)
    const graph = (await read(root))!
    expect(isTraceSnapshot(graph, root)).toBe(true)
    expect(JSON.stringify(graph)).not.toContain('PRIVATE_')
    for (const id of ids) {
      expect(graph.nodes).toContainEqual({ ...fileRef(id), availability: 'managed', label: 'fid' })
      for (const version of [1, 2]) {
        expect(graph.edges).toContainEqual(expect.objectContaining({
          from: sourceRef(receipt.sourceId, version), to: fileRef(id),
        }))
      }
    }
    const preview = (await send('/trash/preview', 200, root)).json()
    expect(preview.counts).toMatchObject({ versions: 2, files: 2, pendingFiles: 0 })
    const { trashId } = (await send('/trash', 201, { preview, confirm: true })).json()
    try {
      await send(path + '?version=1', 404)
      expect(await read(root)).toBeNull()
      for (const id of ids) await send(download(id), 404)
    } finally { await send('/trash/' + trashId + '/restore', 200, { confirm: true }) }
    expect((await send(path, 200)).json()).toEqual(current)
    expect(await read(root)).toEqual(graph)
    // Corrupt one index row only. Both the historical and the reordered
    // manifest must still agree with its precise slot, even for equal names.
    const replace = (relativePath: string) => owner.query(
      'UPDATE files SET relative_path=$1 WHERE space_id=$2 AND id=$3', [relativePath, alpha.spaceId, ids[0]])
    try {
      expect((await replace('PRIVATE_丙/fid')).rowCount).toBe(1)
      for (const version of [1, 2]) {
        const error = (await send(path + '?version=' + version, 409)).json()
        expect(error.error.code).toBe('ATTACHMENT_MISSING')
      }
    } finally { await replace(files[0]!.relativePath!) }
    expect((await send(path, 200)).json()).toEqual(current)
    await expect(migrate(cluster('test'), 20)).rejects.toThrow(downgrade)
  } finally { await f.close() }
})

test('missing external references and later relocations stay separate historical versions without file slots', async () => {
  const f = await fixture()
  const { alpha, beta, send, read } = f
  try {
    const original = {
      kind: 'external', locator: 'PRIVATE_原站点/目录/fid',
      details: { filename: 'fid', note: 'PRIVATE_说明', checkedAt: '2026-12-20T10:00:00+08:00' },
    }
    await send('/sources', 400, { ...original, details: { missing: false } })
    const { sourceId } = (await send('/sources', 201, original)).json<SourceReceipt>()
    const path = '/sources/' + sourceId
    const versions = path + '/versions'
    const key = randomUUID()
    const lost = { baseVersion: 1, change: { kind: 'missing' } }
    await send(versions, 404, lost, beta)
    const marked = (await send(versions, 201, lost, alpha, key)).json<SourceReceipt>()
    expect(marked).toEqual({ sourceId, version: 2, files: [] })
    expect((await send(versions, 201, lost, alpha, key)).json()).toEqual(marked)
    const missing = (await send(path, 200)).json<SourceDetail>()
    expect(missing.source).toEqual({ ...original, details: { ...original.details, missing: true } })
    await send(versions, 400, { ...lost, baseVersion: 2 })
    const locator = 'PRIVATE_新站点/另一目录/fid'
    const change = { kind: 'location', locator }
    await send(versions, 400, { baseVersion: 2, change: { ...change, details: { missing: true } } })
    await send(versions, 409, { baseVersion: 1, change })
    await send(versions, 201, { baseVersion: 2, change })
    expect((await send(path, 200)).json<SourceDetail>().source).toEqual({
      kind: 'external', locator, details: { filename: 'fid', note: original.details.note },
    })
    expect((await send(path + '?version=1', 200)).json<SourceDetail>().source).toEqual(original)
    expect((await send(path + '?version=2', 200)).json()).toEqual(missing)
    await send(path + '?version=2', 404, undefined, beta)
    for (const version of [1, 2, 3]) {
      const root = sourceRef(sourceId, version)
      const graph = (await read(root))!
      expect(graph.nodes).toEqual([{ ...root, availability: version === 2 ? 'missing' : 'external', label: 'fid' }])
      expect(JSON.stringify(graph)).not.toContain('PRIVATE_')
      expect(await read(root, beta)).toBeNull()
    }
    expect((await f.owner.query('SELECT FROM files WHERE space_id=$1', [alpha.spaceId])).rowCount).toBe(0)
    await expect(migrate(cluster('test'), 20)).rejects.toThrow(downgrade)
  } finally { await f.close() }
})
