import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import {
  isPinnedSource, isSourcePage, type SourceCatalogPort, type SourceKey,
} from '../../contracts/source-catalog.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { withSourceCatalog } from '../../server/src/query/source-catalog.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type Account = Fixture['alpha']
let fixture: Fixture
const ids: string[] = []
let location: SourceKey
let foreign: SourceKey
const old = { kind: 'external', locator: '合成目录/读数一.csv', details: { device: '甲仪器' } }
const updated = { kind: 'external', locator: '合成目录/读数二.csv', details: { device: '乙仪器' } }

async function write(account: Account, payload: object, target?: string): Promise<SourceKey> {
  const reply = await fixture.app.inject({
    method: 'POST', url: '/api/v1/sources' + (target ? '/' + target + '/versions' : ''),
    headers: { origin: fixture.origin, cookie: account.cookie, 'x-csrf-token': account.csrf,
      'idempotency-key': randomUUID() },
    payload,
  })
  expect(reply.statusCode).toBe(201)
  const { sourceId, version } = reply.json<SourceReceipt>()
  return { sourceId, version }
}

function inspect<T>(account: Account, work: (port: SourceCatalogPort, pid: number) => Promise<T>) {
  return authorized(fixture.pool, account.cookie.split('=')[1]!, 'web', async (db, actor) => {
    await enterBusiness(db)
    const { rows } = await db.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
    return withSourceCatalog({ db, actor, storage: fixture.storage }, port => work(port, rows[0]!.pid))
  })
}

beforeAll(async () => {
  fixture = await sourceFixture()
  const { alpha, beta } = fixture
  location = await write(alpha, old)
  const next = await write(alpha, {
    baseVersion: 1, change: { ...updated, kind: 'location' },
  }, location.sourceId)
  expect(next).toEqual({ ...location, version: 2 })
  ids.push(location.sourceId)
  for (let i = 0; i < 30; i++) {
    const pin = await write(alpha, { kind: 'text', text: '甲的合成文字 🧪 ' + i })
    ids.push(pin.sourceId)
  }
  ids.sort()
  foreign = await write(beta, { kind: 'text', text: '乙的合成记录' })
  await write(beta, { kind: 'text', text: '乙的另一份记录' })
})
afterAll(async () => { await fixture?.close() })

test('current revisions page once per source while fixed reads preserve external history', async () => {
  await inspect(fixture.alpha, async port => {
    const first = await port.list({})
    expect(isSourcePage(first, {})).toBe(true)
    expect(first.items).toHaveLength(30)
    expect(first.nextCursor).toBeTruthy()
    const query = { after: first.nextCursor! }
    const last = await port.list(query)
    expect(isSourcePage(last, query)).toBe(true)
    expect(last.nextCursor).toBeNull()
    const all = [...first.items, ...last.items]
    expect(all.map(row => row.sourceId)).toEqual(ids)
    expect((await port.list({ limit: 100 })).items).toEqual(all)
    expect(all.find(row => row.sourceId === location.sourceId)).toMatchObject({
      version: 2, files: [], source: updated,
    })
    for (const [i, source] of [old, updated].entries()) {
      const pin = { ...location, version: i + 1 }
      const row = await port.read(pin)
      expect(isPinnedSource(row, pin)).toBe(true)
      expect(row).toMatchObject({ ...pin, parentVersion: i || null, source, files: [] })
    }
    expect(await port.read({ ...location, version: 3 })).toBeNull()
    expect(await port.read(foreign)).toBeNull()
  })
})

test('a cursor and port cannot outlive their authorized callback or cross accounts', async () => {
  const { alpha, beta } = fixture
  const { stale, after } = await inspect(alpha, async port => {
    const first = await port.list({ limit: 1 })
    expect(first.nextCursor).toBeTruthy()
    return { stale: port, after: first.nextCursor! }
  })
  await expect(stale.list({})).rejects.toThrow('STALE_SESSION')
  await expect(stale.read(location)).rejects.toThrow('STALE_SESSION')
  for (const account of [beta, alpha]) {
    await inspect(account, async port => {
      await expect(port.list({ after, limit: 1 })).rejects.toThrow('INVALID_INPUT')
      if (account === beta) {
        expect(await port.read(location)).toBeNull()
        expect(await port.read({ ...location, version: 2 })).toBeNull()
        expect(await port.read(foreign)).toMatchObject({ source: { kind: 'text', text: '乙的合成记录' } })
        const page = await port.list({})
        expect(page.items).toHaveLength(2)
        expect(page.items.every(row => !ids.includes(row.sourceId))).toBe(true)
      }
    })
  }
})

test('invalid inputs and cancellations cannot broaden the scope or consume a cursor', async () => {
  await inspect(fixture.alpha, async port => {
    const injected = { limit: 1, spaceId: fixture.beta.spaceId }
    for (const query of [injected, { limit: 0 }, { limit: 101 }, { limit: 1.5 }, { after: 'unissued' }]) {
      await expect(port.list(query)).rejects.toThrow('INVALID_INPUT')
    }
    for (const key of [{ ...location, spaceId: fixture.beta.spaceId }, { ...location, version: 0 },
      { ...location, version: 2147483648 }, { ...location, sourceId: 'invalid' }]) {
      await expect(port.read(key)).rejects.toThrow('INVALID_INPUT')
    }
    const first = await port.list({ limit: 1 })
    const query = { limit: 1, after: first.nextCursor! }
    const cancelled = AbortSignal.abort()
    await expect(port.list(query, cancelled)).rejects.toMatchObject({ name: 'AbortError' })
    await expect(port.read(location, cancelled)).rejects.toMatchObject({ name: 'AbortError' })
    const controller = new AbortController()
    const pending = port.list(query, controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect((await port.list(query)).items.map(row => row.sourceId)).toEqual([ids[1]])
  })
})

test('a concurrent K2 edit waits for the authorized read, then appears on the next snapshot', async () => {
  const { beta, owner } = fixture
  let change: Promise<SourceKey> | undefined
  try {
    await inspect(beta, async (port, pid) => {
      const baseline = await port.list({})
      const first = await port.list({ limit: 1 })
      const last = baseline.items[1]!
      change = write(beta, { baseVersion: last.version, change: { kind: 'note', note: '分页中修改' } }, last.sourceId)
      // Observe the database lock instead of guessing when the writer reached it.
      await vi.waitFor(async () => {
        const { rows } = await owner.query(`SELECT 1 FROM pg_stat_activity
          WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid))`, [pid])
        expect(rows.length).toBeGreaterThan(0)
      }, { timeout: 3000 })
      const next = await port.list({ limit: 1, after: first.nextCursor! })
      expect(next.items).toEqual([last])
      expect(next.nextCursor).toBeNull()
    })
  } finally {
    if (change) {
      const pin = await change
      expect(await inspect(beta, port => port.read(pin))).toMatchObject({ ...pin, note: '分页中修改' })
    }
  }
})

async function browse(account: Account | undefined, suffix = '', status = 200) {
  const reply = await fixture.app.inject({
    method: 'GET', url: '/api/v1/sources' + suffix,
    headers: account ? { cookie: account.cookie, 'x-csrf-token': account.csrf } : {},
  })
  expect(reply.statusCode).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  return reply.json<unknown>()
}

test('browser listing spans requests and preserves the exact historical K2 detail', async () => {
  const { alpha, beta } = fixture
  const first = await browse(alpha)
  if (!isSourcePage(first, {}) || !first.nextCursor) throw new Error('Missing first page or cursor')
  expect(first.items).toHaveLength(30)
  const after = first.nextCursor
  const last = await browse(alpha, '?after=' + after)
  if (!isSourcePage(last, { after })) throw new Error('Invalid final page')
  expect(last.nextCursor).toBeNull()
  const all = [...first.items, ...last.items]
  expect(all.map(row => row.sourceId)).toEqual(ids)
  expect(all.find(row => row.sourceId === location.sourceId)).toMatchObject({ version: 2, source: updated })
  expect(await browse(alpha, '?limit=100')).toEqual({ items: all, nextCursor: null })

  const path = '/' + location.sourceId + '?version=1'
  const pinned = await browse(alpha, path)
  expect(isPinnedSource(pinned, location)).toBe(true)
  expect(pinned).toMatchObject({ source: old })
  await browse(alpha, '/' + location.sourceId + '?version=3', 404)
  await browse(beta, path, 404)
})

test('browser cursors are account-bound and invalid requests cannot broaden a page', async () => {
  const { alpha, beta } = fixture
  const page = await browse(alpha, '?limit=1')
  if (!isSourcePage(page, { limit: 1 }) || !page.nextCursor) throw new Error('Missing scoped cursor')
  expect(page.items.map(row => row.sourceId)).toEqual([ids[0]])
  const next = '?limit=1&after=' + page.nextCursor
  await browse(beta, next, 400)
  await browse(undefined, '', 401)
  await browse({ ...alpha, csrf: beta.csrf }, next, 401)
  for (const query of ['limit=0', 'limit=101', 'limit=1&limit=2', 'spaceId=' + beta.spaceId,
    'after=unissued', 'after=' + page.nextCursor + 'x']) {
    await browse(alpha, '?' + query, 400)
  }
  expect(await browse(alpha, next)).toMatchObject({ items: [{ sourceId: ids[1] }] })
  const other = await browse(beta)
  if (!isSourcePage(other, {})) throw new Error('Invalid second account page')
  expect(other.items).toHaveLength(2)
  expect(other.items.map(row => row.sourceId)).toContain(foreign.sourceId)
  expect(other.items.every(row => !ids.includes(row.sourceId))).toBe(true)
})
