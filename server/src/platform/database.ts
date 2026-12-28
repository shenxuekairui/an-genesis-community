import type { Pool, PoolClient } from 'pg'

export async function transaction<T>(pool: Pool, work: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect()
  let discard = false
  // A checked-out pg client can emit an error between statements while
  // the caller is awaiting file I/O. Never return that socket to the pool.
  const lost = () => { discard = true }
  db.on('error', lost)
  try {
    await db.query('BEGIN')
    if (discard) throw new Error('Database connection lost')
    const value = await work(db)
    if (discard) throw new Error('Database connection lost')
    if ((await db.query('COMMIT')).command !== 'COMMIT') throw new Error('Transaction aborted')
    return value
  } catch (error) {
    if (!discard) {
      try { await db.query('ROLLBACK') } catch { discard = true }
    }
    throw error
  } finally {
    db.off('error', lost)
    db.release(discard)
  }
}

// Call only with a server-authorized space. Never forward a client-specified scope.
export async function inSpace<T>(pool: Pool, spaceId: string, work: (db: PoolClient) => Promise<T>) {
  return transaction(pool, async db => {
    await db.query("SELECT set_config('eln.space_id', $1::uuid::text, true)", [spaceId])
    return work(db)
  })
}
