import { mkdtemp, readdir, realpath, rmdir, statfs, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, parse, sep } from 'node:path'
import type { PoolClient } from 'pg'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { reserveStage } from './staging-budget.ts'

let root: string
beforeAll(async () => { root = await realpath(await mkdtemp(join(tmpdir(), 'eln-stage-budget-'))) })
afterAll(async () => { if (root) await rmdir(root) })

const quota = /^QUOTA_EXCEEDED$/
const cancelled = /^ARCHIVE_CANCELLED$/
const signal = () => new AbortController().signal
const lock = 'SELECT pg_try_advisory_xact_lock(134717, 1) AS held'
const check = 'SELECT can_reserve($1,$2) AS fits'

// Exercise the real filesystem. Stub only the two database decisions.
function database(decide: (query: string) => object = () => ({ held: true, fits: true })) {
  const calls: { query: string, args: unknown[] }[] = []
  const db = {
    async query(query: string, args: unknown[] = []) {
      calls.push({ query, args })
      return { rows: [decide(query)] }
    },
  } as unknown as PoolClient
  return { db, calls }
}

test('locks before measuring and subtracts the reserve once from available filesystem blocks', async () => {
  const { db, calls } = database()
  const { bsize } = await statfs(root, { bigint: true })
  const files = Object.freeze([{ bytes: 12 }, { bytes: 0 }, { bytes: 31 }])
  await reserveStage(db, root, files, 17, signal())
  expect(calls.map(row => row.query)).toEqual([lock, check])
  const [total, capacity] = calls[1]!.args
  expect(total).toBe(43)
  expect(capacity).toMatch(/^\d+$/)
  // Other processes may allocate blocks while the test runs.
  expect((BigInt(String(capacity)) + 17n) % bsize).toBe(0n)
  expect(await readdir(root)).toEqual([])
})

test('invalid amounts and overflow are refused before acquiring any lock', async () => {
  const { db, calls } = database()
  for (const bytes of [-1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    await expect(reserveStage(db, root, [{ bytes }], 0, signal())).rejects.toThrow(quota)
    await expect(reserveStage(db, root, [], bytes, signal())).rejects.toThrow(quota)
  }
  const overflow = [{ bytes: Number.MAX_SAFE_INTEGER }, { bytes: 1 }]
  await expect(reserveStage(db, root, overflow, 0, signal())).rejects.toThrow(quota)
  expect(calls).toEqual([])
})

test('staging and reserve each need real capacity, even when the database would allow them', async () => {
  const { db, calls } = database()
  const max = Number.MAX_SAFE_INTEGER
  await expect(reserveStage(db, root, [{ bytes: max }], 0, signal())).rejects.toThrow(quota)
  await expect(reserveStage(db, root, [], max, signal())).rejects.toThrow(quota)
  expect(calls.map(row => row.query)).toEqual([lock, lock])
})

test('respects pending uploads across spaces and requires an explicit positive decision', async () => {
  for (const fits of [false, null, undefined, 'true']) {
    const { db, calls } = database(() => ({ held: true, fits }))
    await expect(reserveStage(db, root, [{ bytes: 1 }], 0, signal())).rejects.toThrow(quota)
    expect(calls.map(row => row.query)).toEqual([lock, check])
  }
  const { db, calls } = database()
  await reserveStage(db, root, [], 0, signal())
  expect(calls[1]!.args[0]).toBe(0)
})

test('rejects unsafe, missing and non-directory roots without exposing paths or staging data', async () => {
  const { db, calls } = database()
  const file = join(root, 'synthetic-private-file')
  await writeFile(file, '', { flag: 'wx' })
  try {
    for (const path of ['', '.', parse(root).root, root + sep + '.', join(root, 'synthetic-missing'), file]) {
      await expect(reserveStage(db, path, [], 0, signal())).rejects.toThrow(quota)
    }
    expect(calls.every(row => row.query === lock)).toBe(true)
    expect(await readdir(root)).toEqual(['synthetic-private-file'])
  } finally { await unlink(file) }
})

test('retries a contended transaction lock, then measures and checks only once', async () => {
  let tries = 0
  const { db, calls } = database(query => query === lock ? { held: ++tries > 1 } : { fits: true })
  await reserveStage(db, root, [], 0, signal())
  expect(calls.map(row => row.query)).toEqual([lock, lock, check])
})

test('cancels before work, during lock contention and before returning an approved result', async () => {
  for (const point of ['before', 'wait', 'locked', 'checked']) {
    const abort = new AbortController()
    const stop = () => abort.abort(new Error('synthetic-private-reason'))
    if (point === 'before') stop()
    const { db, calls } = database(query => {
      if (point === 'wait') setImmediate(stop)
      if (point === 'locked' || query === check) stop()
      return { held: point !== 'wait', fits: true }
    })
    await expect(reserveStage(db, root, [], 0, abort.signal)).rejects.toThrow(cancelled)
    expect(calls.map(row => row.query)).toEqual(point === 'before' ? [] : point === 'checked' ? [lock, check] : [lock])
  }
})
