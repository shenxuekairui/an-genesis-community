import { createHash, randomUUID } from 'node:crypto'
import { Ajv } from 'ajv'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { sourceReceipt, type CreateSource, type SourceReceipt, type TextParent } from '../../contracts/core.ts'
import { sourceDetail, type SourceDetail, type SourceVersion } from '../../contracts/sources.ts'
import type { TrashPreview } from '../../contracts/trash-preview.ts'
import type { TrashEntry } from '../../contracts/trash.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type Options = { actor?: Fixture['alpha'], key?: string, code?: string }
const ajv = new Ajv()
const validReceipt = ajv.compile<SourceReceipt>(sourceReceipt)
const validDetail = ajv.compile<SourceDetail>(sourceDetail)
const original = { kind: 'text', title: '合成原始记录', text: '🧪 \t−1.40 V' } as const
const keys = new Set<string>()
let fx: Fixture
let pending = Promise.resolve()
const lifetime = new AbortController()

// A timeout must not let cleanup race a transaction still completing in inject().
function phase(work: () => Promise<void>) {
  return () => {
    const job = pending.then(() => {
      lifetime.signal.throwIfAborted()
      return work()
    })
    pending = job.catch(() => {})
    return job
  }
}

beforeAll(phase(async () => { fx = await sourceFixture() }))
afterAll(async () => {
  lifetime.abort()
  await pending
  if (!fx) return
  try {
    await fx.owner.query('DELETE FROM trash_entries WHERE space_id=$1', [fx.alpha.spaceId])
    for (const alpha of [fx.alpha, fx.beta]) {
      await clearSynthetic({ alpha, owner: fx.owner, root: fx.root }, [...keys])
    }
  } finally { await fx.close() }
})

async function request(path: string, status: number, payload?: object, options: Options = {}) {
  lifetime.signal.throwIfAborted()
  const { actor = fx.alpha, key = randomUUID() } = options
  const method = !payload ? 'GET' : Buffer.isBuffer(payload) ? 'PUT' : 'POST'
  if (payload) keys.add(key)
  const reply = await fx.app.inject({
    method, url: '/api/v1' + path, headers: {
      origin: fx.origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
      ...(payload && { 'idempotency-key': key }),
      ...(method === 'PUT' && { 'content-type': 'application/octet-stream' }),
    }, ...(payload && { payload }),
  })
  expect(reply.statusCode, method + ' ' + path).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  if (status >= 400) {
    const expected = status === 400 ? 'INVALID_INPUT' : status === 404 ? 'NOT_FOUND' : 'STALE_PREVIEW'
    expect(reply.json().error.code).toBe(options.code ?? expected)
  }
  return reply
}

async function write(source: CreateSource | SourceVersion, options?: Options, id?: string) {
  const path = id ? '/sources/' + id + '/versions' : '/sources'
  const result = (await request(path, 201, source, options)).json<SourceReceipt>()
  expect(validReceipt(result)).toBe(true)
  return result
}

async function read(id: string, version?: number) {
  const path = '/sources/' + id + (version ? '?version=' + version : '')
  const result = (await request(path, 200)).json<SourceDetail>()
  expect(validDetail(result)).toBe(true)
  expect(result.sourceId).toBe(id)
  if (version) expect(result.version).toBe(version)
  return result
}

function pin({ sourceId, version }: Pick<SourceReceipt, 'sourceId' | 'version'>, start = 3, end = 8): TextParent {
  return { sourceId, version, locator: { kind: 'text', start, end } }
}

function retelling(derivedFrom: TextParent) {
  return { kind: 'text' as const, title: '合成讨论摘要', text: 'B 组电位为 −1.40 V。', derivedFrom }
}

async function counts(actor = fx.alpha) {
  return (await fx.owner.query(
    'SELECT (SELECT count(*) FROM sources WHERE space_id=$1) AS sources,' +
    ' (SELECT count(*) FROM source_versions WHERE space_id=$1) AS versions,' +
    ' (SELECT count(*) FROM files WHERE space_id=$1) AS files,' +
    ' (SELECT count(*) FROM operations WHERE space_id=$1) AS operations', [actor.spaceId])).rows[0]
}

test('a retelling points to the exact historical excerpt after either source advances and writes replay', phase(async () => {
  const parent = await write(original)
  const source = retelling(pin(parent))
  const key = randomUUID()
  const child = await write(source, { key })
  const first = await read(child.sourceId)
  expect(first).toEqual({ ...child, source, parentVersion: null, note: null, createdAt: expect.any(String) })
  expect(child).toMatchObject({ version: 1, files: [] })
  expect(child.sourceId).not.toBe(parent.sourceId)
  await request('/sources', 409, retelling(pin(parent, 3, 10)), { key, code: 'OPERATION_REUSED' })

  // The old locator is out of range in v2. Looking up the head would lose the evidence.
  const updated = await write({ baseVersion: 1, change: { kind: 'derive',
    source: { kind: 'text', text: '新' } } }, {}, parent.sourceId)
  expect(updated).toEqual({ ...parent, version: 2 })
  await request('/sources', 409, source)
  await request('/sources', 409, retelling(pin({ ...parent, version: 3 }, 0, 1)))
  const note = '派生者核对原文'
  const noteKey = randomUUID()
  const edit = { baseVersion: 1, change: { kind: 'note', note } } as const
  const second = await write(edit, { key: noteKey }, child.sourceId)
  expect(second).toEqual({ ...child, version: 2 })
  const revised = { ...source, text: 'B 组讨论中引用电位 −1.40 V。' }
  const third = await write({ baseVersion: 2, change: { kind: 'derive', source: revised, note } }, {}, child.sourceId)
  expect(third).toEqual({ ...child, version: 3 })
  const beforeReplay = await counts()
  expect(await write(source, { key })).toEqual(child)
  expect(await write(edit, { key: noteKey }, child.sourceId)).toEqual(second)
  expect(await counts()).toEqual(beforeReplay)
  expect((await request('/sources/' + child.sourceId + '/receipt?version=1', 200)).json()).toEqual(child)
  expect(await read(child.sourceId, 1)).toEqual(first)
  expect(await read(child.sourceId, 2)).toMatchObject({ ...second, parentVersion: 1, note, source })
  const latest = await read(child.sourceId)
  expect(latest).toMatchObject({ ...third, parentVersion: 2, note, source: revised })
  if (latest.source.kind !== 'text' || !latest.source.derivedFrom) throw new Error('Missing text parent')
  const { sourceId, version, locator } = latest.source.derivedFrom
  const evidence = await read(sourceId, version)
  expect(evidence.source).toEqual(original)
  if (evidence.source.kind !== 'text') throw new Error('Expected historical text')
  expect(Array.from(evidence.source.text).slice(locator.start, locator.end).join('')).toBe('−1.40')
}), 5000)

test('only a nonblank half-open range in Unicode code points may identify a text parent', phase(async () => {
  const parent = await write(original)
  const length = Array.from(original.text).length
  expect(length + 1).toBe(original.text.length)
  const before = await counts()
  for (const [start, end] of [[1, 3], [3, 3], [8, 3], [-1, 2], [3, length + 1], [0.5, 2]] as const) {
    await request('/sources', 400, retelling(pin(parent, start, end)))
  }
  await request('/sources', 400, { ...retelling(pin(parent)), derivedFrom: { ...pin(parent), locator: { kind: 'whole' } } })
  expect(await counts()).toEqual(before)
  // Index 3 is the minus sign, but a UTF-16 slice here would contain only a tab.
  for (const range of [pin(parent, 3, 4), pin(parent, length - 1, length)]) {
    const source = retelling(range)
    const child = await write(source)
    expect((await read(child.sourceId)).source).toEqual(source)
  }
}), 5000)

test('a new version cannot add, move, replace or strip the attribution by changing type', phase(async () => {
  const parent = await write(original)
  const other = await write(original)
  const source = retelling(pin(parent))
  const child = await write(source)
  const current = await write({ baseVersion: 1, change: { kind: 'note', note: '补记' } }, {}, parent.sourceId)
  const before = await counts()
  for (const replacement of [
    { kind: 'text', title: source.title, text: source.text },
    retelling(pin(parent, 3, 10)), retelling(pin(other)), retelling(pin(current)),
    { kind: 'external', locator: '合成位置/讨论' }, managed,
  ]) {
    await request('/sources/' + child.sourceId + '/versions', 400, {
      baseVersion: 1, change: { kind: 'derive', source: replacement },
    })
  }
  await request('/sources/' + other.sourceId + '/versions', 400, {
    baseVersion: 1, change: { kind: 'derive', source: retelling(pin(current)) },
  })
  expect(await counts()).toEqual(before)
  expect(await read(child.sourceId)).toMatchObject({ ...child, source })
  expect(await read(other.sourceId)).toMatchObject({ ...other, source: original })
}), 5000)

const bytes = Buffer.from('synthetic source')
const managed = { kind: 'managed' as const, files: [{ localFileId: randomUUID(), name: 'synthetic.bin',
  mediaType: 'application/octet-stream', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }] }

test('neither a verified managed file nor an external location supplies a text locator', phase(async () => {
  const file = await write(managed)
  const verified = await request('/sources/' + file.sourceId + '/files/' + file.files[0]!.fileId, 200, bytes)
  expect(verified.json<SourceReceipt>().files[0]!.state).toBe('verified')
  const external = await write({ kind: 'external', locator: '合成位置/原始记录' })
  const before = await counts()
  for (const parent of [file, external]) await request('/sources', 400, retelling(pin(parent)))
  expect(await counts()).toEqual(before)
}), 5000)

test('another space cannot create or replay a retelling with a foreign parent or read the child', phase(async () => {
  const parent = await write(original)
  const key = randomUUID()
  const source = retelling(pin(parent))
  const child = await write(source, { key })
  const actor = fx.beta
  const foreign = await write(original, { actor })
  const before = await counts()
  const foreignBefore = await counts(actor)
  await request('/sources', 404, source, { actor, key })
  await request('/sources/' + child.sourceId, 404, undefined, { actor })
  for (const candidate of [pin(foreign), pin({ ...foreign, version: 2 }), pin({ ...foreign, sourceId: randomUUID() })]) {
    const denied = await request('/sources', 404, retelling(candidate))
    expect(denied.body).not.toContain(candidate.sourceId)
  }
  expect(await counts()).toEqual(before)
  expect(await counts(actor)).toEqual(foreignBefore)
}), 5000)

test('a hidden parent becomes eligible only after an explicit restore', phase(async () => {
  const parent = await write(original)
  const target = { kind: 'source', id: parent.sourceId, version: parent.version }
  const preview = (await request('/trash/preview', 200, target)).json<TrashPreview>()
  const entry = (await request('/trash', 201, { preview, confirm: true })).json<TrashEntry>()
  const source = retelling(pin(parent))
  const key = randomUUID()
  const before = await counts()
  await request('/sources', 404, source, { key })
  expect(await counts()).toEqual(before)
  await request('/trash/' + entry.trashId + '/restore', 200, { confirm: true })
  const child = await write(source, { key })
  expect((await read(child.sourceId)).source).toEqual(source)
}), 5000)
