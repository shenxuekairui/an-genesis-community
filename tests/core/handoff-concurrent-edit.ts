// Observe the real database ordering, independent of browser interception
// and service workers. Run only in the exclusive synthetic test cluster.
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import type { Pool } from 'pg'

export async function withConcurrentEdit<T, U>(owner: Pool, build: () => Promise<T>, edit: () => Promise<U>) {
  const gate = await owner.connect()
  const pending: Promise<unknown>[] = []
  let building: Promise<T>, editing: Promise<U>
  async function blocker(sql: string, params: number[], stage: string) {
    const deadline = performance.now() + 1200
    do {
      const { rows } = await gate.query<{ pid: number }>(sql, params)
      if (rows.length) {
        assert.equal(rows.length, 1, stage)
        return rows[0]!.pid
      }
      await delay(20)
    } while (performance.now() < deadline)
    throw new Error('Unobserved test lock: ' + stage)
  }
  try {
    await gate.query('BEGIN')
    await gate.query('LOCK TABLE workflow_pins IN ACCESS EXCLUSIVE MODE NOWAIT')
    building = build()
    pending.push(Promise.allSettled([building]))
    // The approved build is waiting for this transaction to release the pins.
    const builder = await blocker(`SELECT p.pid FROM pg_locks p
      WHERE p.relation='workflow_pins'::regclass AND p.mode='AccessShareLock' AND NOT p.granted
        AND pg_backend_pid()=ANY(pg_blocking_pids(p.pid))
        AND EXISTS (SELECT FROM pg_locks h WHERE h.pid=p.pid AND h.granted
          AND h.relation='handoff_exports'::regclass AND h.mode='RowExclusiveLock')`, [], 'build')
    editing = edit()
    pending.push(Promise.allSettled([editing]))
    // The second session must be waiting on the builder's account lock.
    await blocker(`SELECT p.pid FROM pg_locks p
      WHERE p.locktype='transactionid' AND NOT p.granted AND $1::int=ANY(pg_blocking_pids(p.pid))
        AND EXISTS (SELECT FROM pg_locks u WHERE u.pid=p.pid AND u.granted
          AND u.relation='users'::regclass AND u.mode='RowShareLock')`, [builder], 'edit')
  } finally {
    try { await gate.query('ROLLBACK') } finally {
      gate.release(true)
      await Promise.all(pending)
    }
  }
  return Promise.all([building, editing] as const)
}
