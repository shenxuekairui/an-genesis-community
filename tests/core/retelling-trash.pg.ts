import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { SourceReceipt, TextParent } from '../../contracts/core.ts'
import type { SourceDetail } from '../../contracts/sources.ts'
import type { TrashEntry } from '../../contracts/trash.ts'
import { matchesTrashHolds } from '../../contracts/trash-holds.ts'
import { matchesTrashPreview, type TrashPreview } from '../../contracts/trash-preview.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

type Item = Awaited<ReturnType<typeof create>>
let fx: Awaited<ReturnType<typeof sourceFixture>>
let a: Item, b: Item, c: Item
const keys = new Set<string>()
const lifetime = new AbortController()
let pending = Promise.resolve()

// A timeout does not cancel an in-flight HTTP transaction. Join it before cleanup.
function phase(work: () => Promise<void>) {
  return () => {
    const current = pending.then(work)
    pending = current.catch(() => {})
    return current
  }
}

async function request(path: string, status = 200, payload?: object, key: string = randomUUID()) {
  lifetime.signal.throwIfAborted()
  const write = payload && path !== '/trash/preview'
  if (write) keys.add(key)
  const response = await fx.app.inject({
    method: payload ? 'POST' : 'GET', url: '/api/v1' + path,
    headers: { origin: fx.origin, cookie: fx.alpha.cookie, 'x-csrf-token': fx.alpha.csrf,
      ...(write ? { 'idempotency-key': key } : {}) },
    ...(payload ? { payload } : {}),
  })
  expect(response.statusCode, path).toBe(status)
  expect(response.headers['cache-control']).toBe('no-store')
  if (status === 409) expect(response.json().error.code).toBe('STALE_PREVIEW')
  if (status === 404) expect(response.json().error.code).toBe('NOT_FOUND')
  return response
}

async function create(text: string, derivedFrom?: TextParent) {
  const source = { kind: 'text' as const, text, ...(derivedFrom ? { derivedFrom } : {}) }
  const receipt = (await request('/sources', 201, source)).json<SourceReceipt>()
  const { sourceId, version } = receipt
  expect(receipt).toEqual({ sourceId, version: 1, files: [] })
  const path = '/sources/' + sourceId
  const first = (await request(path)).json<SourceDetail>()
  expect(first).toMatchObject({ ...receipt, parentVersion: null, note: null })
  expect(first.source).toEqual(source)
  const pin: TextParent = { sourceId, version, locator: { kind: 'text', start: 3, end: 10 } }
  expect(Array.from(text).slice(pin.locator.start, pin.locator.end).join('')).toBe('−1.40 V')
  return { path, first, head: first, pin }
}

async function annotate(item: Item) {
  const note = '合成补注'
  const receipt = (await request(item.path + '/versions', 201, {
    baseVersion: 1, change: { kind: 'note', note },
  })).json<SourceReceipt>()
  expect(receipt).toEqual({ sourceId: item.first.sourceId, version: 2, files: [] })
  item.head = (await request(item.path)).json<SourceDetail>()
  expect(item.head).toMatchObject({ ...receipt, parentVersion: 1, note })
  expect(item.head.source).toEqual(item.first.source)
}

beforeAll(phase(async () => {
  fx = await sourceFixture()
  a = await create('甲🧪：−1.40 V。')
  b = await create('乙记：−1.40 V。', a.pin)
  c = await create('丙记：−1.40 V。', b.pin)
  await annotate(b)
  await annotate(a)
}))

afterAll(async () => {
  lifetime.abort()
  await pending
  if (!fx) return
  try {
    await fx.owner.query('DELETE FROM trash_entries WHERE space_id=$1', [fx.alpha.spaceId])
    await clearSynthetic(fx, [...keys])
  } finally { await fx.close() }
})

async function preview(item: Item, child?: 'active' | 'retired') {
  const target = { kind: 'source' as const, id: item.head.sourceId, version: item.head.version }
  const value = (await request('/trash/preview', 200, target)).json<TrashPreview>()
  expect(matchesTrashPreview(target, value)).toBe(true)
  expect(value.counts).toEqual({
    versions: target.version, activeRecords: 0, historicalRecords: 0, activeWorkflows: 0, historicalWorkflows: 0,
    folders: 0, snapshots: 0, files: 0, pendingFiles: 0,
    ...(child === 'active' ? { activeRetellings: 1 } : {}),
    ...(child === 'retired' ? { retiredRetellings: 1 } : {}),
  })
  return value
}

async function bin(...entries: TrashEntry[]) {
  const items = entries.sort((x, y) => x.trashId.localeCompare(y.trashId))
  expect((await request('/trash')).json()).toEqual({ items, nextCursor: null })
}

async function move(item: Item, child?: 'retired') {
  const impact = await preview(item, child)
  const entry = (await request('/trash', 201, { preview: impact, confirm: true })).json<TrashEntry>()
  expect(entry.target).toEqual(impact.target)
  const held = (await request('/trash/' + entry.trashId + '/holds')).json()
  expect(matchesTrashHolds(entry, held)).toBe(true)
  expect(held).toEqual({ trashId: entry.trashId, ...impact, holds: child ? ['HISTORY'] : [] })
  return entry
}

async function restore(entry: TrashEntry, item: Item, status: 200 | 409, key: string) {
  const { trashId, target } = entry
  const reply = await request('/trash/' + trashId + '/restore', status, { confirm: true }, key)
  if (status === 409) {
    await request(item.path, 404)
    return
  }
  expect(reply.json()).toEqual({ trashId, target, restored: true })
  expect((await request(item.path)).json()).toEqual(item.head)
  expect((await request(item.path + '?version=1')).json()).toEqual(item.first)
}

test('a current preview blocks each ancestor on one direct child despite pinned old versions', phase(async () => {
  // B1 and B2 cite A1. C cites B1 and must not count as another child of A.
  for (const parent of [a, b]) {
    await request('/trash', 409, { preview: await preview(parent, 'active'), confirm: true })
    expect((await request(parent.path)).json()).toEqual(parent.head)
  }
  await bin()
}), 5000)

test('retire leaves first, retain history holds, then restore parents first without losing a failed handle', phase(async () => {
  const leaf = await move(c)
  const middle = await move(b, 'retired')
  const root = await move(a, 'retired')
  const leafKey = randomUUID(), middleKey = randomUUID()
  await restore(leaf, c, 409, leafKey)
  await restore(middle, b, 409, middleKey)
  await bin(root, middle, leaf)
  await request(a.path + '?version=1', 404)
  await restore(root, a, 200, randomUUID())
  await preview(a, 'retired')
  await restore(leaf, c, 409, leafKey)
  await bin(middle, leaf)
  // Reuse exactly the failed commands. Neither a deletion nor an operation
  // receipt may have survived either refused transaction.
  await restore(middle, b, 200, middleKey)
  await preview(a, 'active')
  await preview(b, 'retired')
  await restore(leaf, c, 200, leafKey)
  await preview(b, 'active')
  await bin()
}), 5000)
