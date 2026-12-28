import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { SourceCatalogPort } from '../../contracts/source-catalog.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { withSourceCatalog } from '../../server/src/query/source-catalog.ts'
import { sourceFixture } from './source-fixture.ts'

let fixture: Awaited<ReturnType<typeof sourceFixture>>
let source: SourceReceipt
const pages = [Buffer.from('first'), Buffer.from('other')]
const manifest = pages.map(bytes => ({
  localFileId: randomUUID(), name: 'synthetic.csv', mediaType: 'text/csv',
  bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
}))

async function send(path: string, payload: object) {
  const { app, origin, alpha } = fixture
  const put = Buffer.isBuffer(payload)
  const reply = await app.inject({
    method: put ? 'PUT' : 'POST', url: '/api/v1/sources' + path, payload,
    headers: {
      origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf, 'idempotency-key': randomUUID(),
      ...(put ? { 'content-type': 'application/octet-stream' } : {}),
    },
  })
  expect(reply.statusCode).toBe(put ? 200 : 201)
  return reply.json<SourceReceipt>()
}

function inspect<T>(work: (port: SourceCatalogPort) => Promise<T>) {
  return authorized(fixture.pool, fixture.alpha.cookie.split('=')[1]!, 'web', async (db, actor) => {
    await enterBusiness(db)
    return withSourceCatalog({ db, actor, storage: fixture.storage }, work)
  })
}

beforeAll(async () => {
  fixture = await sourceFixture()
  source = await send('', { kind: 'managed', files: manifest })
  for (const [i, slot] of source.files.entries()) {
    await send('/' + source.sourceId + '/files/' + slot.fileId, pages[i]!)
  }
})
afterAll(async () => { await fixture?.close() })

test('pending receipt is not upgraded by reading and reordering preserves the pinned originals', async () => {
  const { sourceId, files } = await send('', { kind: 'managed', files: manifest })
  const upload = (i: number) => send('/' + sourceId + '/files/' + files[i]!.fileId, pages[i]!)
  await upload(1)
  await inspect(async port => {
    const { items } = await port.list({})
    const pending = items.find(row => row.sourceId === sourceId)!
    expect(pending.files.map(slot => slot.state)).toEqual(['pending', 'verified'])
    expect((await port.read({ sourceId, version: 1 }))?.files).toEqual(pending.files)
  })
  const first = await upload(0)
  const second = await send('/' + sourceId + '/versions', {
    baseVersion: 1, change: { kind: 'reorder', fileIds: files.map(file => file.fileId).reverse() },
  })
  await inspect(async port => {
    const page = await port.list({ limit: 1 })
    expect(page.nextCursor).toBeTruthy()
    expect(page.items).toHaveLength(1)
    const next = await port.list({ after: page.nextCursor!, limit: 1 })
    expect(next.nextCursor).toBeNull()
    const latest = [...page.items, ...next.items].find(row => row.sourceId === sourceId)
    expect(latest).toMatchObject({ ...second, source: { files: [...manifest].reverse() } })
    expect(await port.read({ sourceId, version: 1 })).toMatchObject({ ...first, source: { files: manifest } })
  })
})

test('a mismatched space or an escaped port cannot read through a reused connection', async () => {
  await authorized(fixture.pool, fixture.alpha.cookie.split('=')[1]!, 'web', async (db, actor) => {
    await enterBusiness(db)
    const ctx = { db, actor: { ...actor, spaceId: fixture.beta.spaceId }, storage: fixture.storage }
    await expect(withSourceCatalog(ctx, async port => port.list({}))).rejects.toThrow('FORBIDDEN')
  })
  let late!: Promise<unknown>
  await inspect(async port => {
    late = port.read({ sourceId: source.sourceId, version: 1 })
  })
  await expect(late).rejects.toThrow('STALE_SESSION')
})

test('pinned reads fail closed on a missing or same-length damaged original', async () => {
  const path = join(fixture.root, fixture.alpha.spaceId, source.files[1]!.fileId)
  const held = join(fixture.root, fixture.alpha.spaceId, randomUUID())
  const read = () => inspect(port => port.read({ sourceId: source.sourceId, version: 1 }))
  await rename(path, held)
  try {
    await expect(read()).rejects.toThrow('ATTACHMENT_MISSING')
    await writeFile(path, Buffer.from('wrong'), { flag: 'wx' })
    try { await expect(read()).rejects.toThrow('ATTACHMENT_MISSING') }
    finally { await unlink(path) }
  } finally { await rename(held, path) }
  expect((await read())?.files[1]!.state).toBe('verified')
})

test('catalog reads never finish an interrupted publication or remove a staging alias', async () => {
  const dir = join(fixture.root, fixture.alpha.spaceId)
  const path = join(dir, source.files[0]!.fileId)
  const temp = join(dir, randomUUID() + '.part')
  await link(path, temp)
  try {
    await expect(inspect(port => port.read({ sourceId: source.sourceId, version: 1 })))
      .rejects.toThrow('ATTACHMENT_MISSING')
    expect((await lstat(temp)).nlink).toBe(2)
  } finally {
    await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
})

test('a broken receipt-to-manifest relationship cannot be returned as a complete page', async () => {
  const fileId = source.files[0]!.fileId
  const change = (digest: string) => fixture.owner.query(
    'UPDATE files SET sha256=$1 WHERE id=$2 AND space_id=$3', [digest, fileId, fixture.alpha.spaceId])
  try {
    expect((await change('f'.repeat(64))).rowCount).toBe(1)
    await expect(inspect(port => port.list({}))).rejects.toThrow('ATTACHMENT_MISSING')
  } finally { await change(manifest[0]!.sha256) }
})
