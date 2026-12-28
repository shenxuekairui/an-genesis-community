import { afterEach, expect, test, vi } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import { createSessionClient } from '../platform/session-client.ts'
import { addressOf, type Database, type Key, type Pending } from './outbox-db.ts'
import { sendRevision } from './outbox-send.ts'
import { checkpointReplay, startReplay } from './source-replay.ts'

const now = Date.UTC(2026, 11, 24)
afterEach(() => vi.restoreAllMocks())

// The synthetic transaction port clones on get and put. Exercise the actual
// lease, HTTP error mapping, checkpoint validation and release path.
async function fixture(notBefore: number, failures = 0) {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const { userId, spaceId } = exampleSession
  const owner = { instanceId: 'fixture', userId, spaceId, generation: crypto.randomUUID() }
  const draftId = crypto.randomUUID()
  const key: Key = [owner.instanceId, userId, spaceId, draftId, 1]
  const input = { draftId, expectedVersion: 0, text: '合成测试', files: [], external: [] }
  const operation = crypto.randomUUID()
  const checkpoint = await checkpointReplay(addressOf(key), startReplay(input, [operation]))
  let row: Pending = { notBefore, checkpoint, failures }
  const db = {
    transaction: () => ({
      done: Promise.resolve(),
      abort() {},
      objectStore: (store: string) => ({
        get: async (key: string) => structuredClone(store !== 'identity' ? row : key === 'active' ? owner : undefined),
        put: async (next: Pending) => { row = structuredClone(next) },
      }),
    }),
  } as unknown as Database
  const writes: (string | null)[] = []
  async function send(status: number, code: string, retryAfter: string) {
    const client = createSessionClient(async (path, init) => {
      if (path === '/api/v1/session') return Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'test' } })
      writes.push(new Headers(init?.headers).get('Idempotency-Key'))
      return Response.json({ error: { code, retryable: true } }, { status, headers: { 'Retry-After': retryAfter } })
    })
    const host = { account: await client.current(), client, signal: new AbortController().signal }
    return sendRevision(db, owner, key, host, async () => ({ checkpoint, blobs: new Map() }))
  }
  return { send, writes, operation, saved: () => row, checkpoint }
}

test.each([
  [429, 'RATE_LIMITED', '9'.repeat(350)],
  [503, 'TEMPORARY_FAILURE', '2147484'],
  [503, 'TEMPORARY_FAILURE', new Date(now + 2147484000).toUTCString()],
  [507, 'QUOTA_EXCEEDED', '600'],
  [409, 'VERSION_CONFLICT', '600'],
] as const)('invalid or inapplicable retry hint cannot lock %i %s', async (status, code, hint) => {
  const t = await fixture(0)
  await expect(t.send(status, code, hint)).rejects.toMatchObject({ status, code })
  expect(t.saved()).toEqual({ notBefore: now, failures: 1, checkpoint: t.checkpoint })
  await expect(t.send(429, 'RATE_LIMITED', '30')).rejects.toMatchObject({ status: 429 })
  expect(t.writes).toEqual([t.operation, t.operation])
  expect(t.saved().notBefore).toBe(now + 30000)
})

test('a manual attempt recovers a legacy overflow without bypassing the next real minimum', async () => {
  const t = await fixture(Number.MAX_SAFE_INTEGER, 3)
  await expect(t.send(503, 'TEMPORARY_FAILURE', '15')).rejects.toMatchObject({ status: 503 })
  expect(t.saved()).toEqual({ notBefore: now + 15000, failures: 3, checkpoint: t.checkpoint })
  await expect(t.send(429, 'RATE_LIMITED', '1')).rejects.toThrow('RETRY_LATER')
  expect(t.writes).toEqual([t.operation])
})

test.each([Infinity, NaN, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])('corrupt deadline %s cannot grant a lease', async deadline => {
  const t = await fixture(deadline)
  await expect(t.send(429, 'RATE_LIMITED', '1')).rejects.toThrow()
  expect(t.writes).toEqual([])
  expect(t.saved().notBefore).toBe(deadline)
})
