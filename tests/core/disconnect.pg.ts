import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { expect, test } from 'vitest'
import { cluster } from '../../infra/local/cluster.ts'
import { transaction } from '../../server/src/platform/database.ts'

test('an active socket loss between statements rolls back once and the same pool can reconnect', async () => {
  const local = cluster('test')
  const name = 'synthetic-' + randomUUID()
  const worker = new pg.Pool({ ...local.owner, application_name: name, max: 1 })
  const supervisor = new pg.Pool({ ...local.owner, max: 1 })
  const space = randomUUID()
  let calls = 0, pid = 0
  try {
    await expect(transaction(worker, async db => {
      calls++
      pid = (await db.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
      await db.query('INSERT INTO spaces(space_id) VALUES($1)', [space])
      const disconnected = new Promise<void>(resolve => db.once('end', resolve))
      const result = await supervisor.query(`SELECT pg_terminate_backend(pid) AS stopped FROM pg_stat_activity
        WHERE datname=current_database() AND pid=$1 AND application_name=$2 AND pid<>pg_backend_pid()`, [pid, name])
      expect(result.rows).toEqual([{ stopped: true }])
      await disconnected
    })).rejects.toThrow('Database connection lost')
    expect(calls).toBe(1)
    expect((await supervisor.query('SELECT 1 FROM spaces WHERE space_id=$1', [space])).rowCount).toBe(0)
    const next = await transaction(worker, async db => (await db.query('SELECT pg_backend_pid() AS pid')).rows[0].pid)
    expect(next).not.toBe(pid)
    // Consecutive checkouts never accumulate active socket listeners.
    for (let i = 0; i < 12; i++) await transaction(worker, async db => {
      expect(db.listenerCount('error')).toBe(1)
    })
  } finally { await Promise.all([worker.end(), supervisor.end()]) }
})
