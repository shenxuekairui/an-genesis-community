import type { Pool, PoolClient } from 'pg'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { localPool, spaces } from '../../infra/local/database.ts'
import { inSpace } from '../../server/src/platform/database.ts'

const [a, b] = spaces
let pool: Pool
beforeAll(async () => { pool = await localPool('test', 1) })
afterAll(async () => { await pool?.end() })

// Deliberately omit WHERE clauses so application filtering cannot hide broken policies.
async function checkVisibility(db: Pool | PoolClient, spaceId?: string, version = 1) {
  const ids = await db.query('SELECT space_id FROM spaces')
  const prefs = await db.query('SELECT space_id, version, home FROM preferences')
  expect(ids.rows).toEqual(spaceId ? [{ space_id: spaceId }] : [])
  expect(prefs.rows).toEqual(spaceId ? [{ space_id: spaceId, version, home: 'workbench' }] : [])
  const { rows } = await db.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
  return rows[0]!.pid
}

test('the application role has active RLS and cannot own, truncate or administer the data', async () => {
  const { rows } = await pool.query(`
    SELECT relname, row_security_active(c.oid) AS scoped,
      relowner = r.oid OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
        OR has_table_privilege(c.oid, 'TRUNCATE,DELETE') AS elevated
    FROM pg_class c JOIN pg_roles r ON r.rolname = current_user
    WHERE c.oid IN ('spaces'::regclass, 'preferences'::regclass)
    ORDER BY relname`)
  expect(rows).toEqual([
    { relname: 'preferences', scoped: true, elevated: false },
    { relname: 'spaces', scoped: true, elevated: false },
  ])
  await expect(inSpace(pool, a, db => db.query(
    'UPDATE spaces SET created_at = created_at WHERE space_id = $1', [a],
  ))).rejects.toMatchObject({ code: '42501' })
})

test('a single backend alternates A, anonymous, B and A without inheriting scope', async () => {
  expect(a).not.toBe(b)
  const pid = await checkVisibility(pool)
  for (const id of [a, b, a]) {
    expect(await inSpace(pool, id, db => checkVisibility(db, id))).toBe(pid)
    expect(await checkVisibility(pool)).toBe(pid)
  }
})

test('without a space context updates touch no rows and inserts are rejected', async () => {
  const db = await pool.connect()
  try {
    await db.query('BEGIN')
    const updated = await db.query('UPDATE preferences SET version = version + 1')
    expect(updated.rowCount).toBe(0)
    await expect(db.query(
      'INSERT INTO preferences (space_id, version, home) VALUES ($1, 1, $2)', [a, 'workbench'],
    )).rejects.toMatchObject({ code: '42501' })
  } finally {
    try { await db.query('ROLLBACK') } finally { db.release() }
  }
})

test('a committed change survives checkout but never changes the other space', async () => {
  try {
    await inSpace(pool, a, async db => {
      const result = await db.query(
        'UPDATE preferences SET version = version + 1 WHERE space_id = $1 RETURNING version', [a],
      )
      expect(result.rows).toEqual([{ version: 2 }])
    })
    await inSpace(pool, b, db => checkVisibility(db, b))
    await inSpace(pool, a, db => checkVisibility(db, a, 2))
  } finally {
    await inSpace(pool, a, db => db.query(
      'UPDATE preferences SET version = 1 WHERE space_id = $1 AND version = 2', [a],
    ))
  }
  await inSpace(pool, a, db => checkVisibility(db, a))
})

test('foreign targets are invisible and WITH CHECK refuses a change of ownership', async () => {
  await inSpace(pool, a, async db => {
    const result = await db.query('UPDATE preferences SET version = version + 1 WHERE space_id = $1', [b])
    expect(result.rowCount).toBe(0)
  })
  await expect(inSpace(pool, a, db => db.query(
    'UPDATE preferences SET space_id = $1 WHERE space_id = $2', [b, a],
  ))).rejects.toMatchObject({ code: '42501' })
  await expect(inSpace(pool, a, db => db.query(
    'INSERT INTO preferences (space_id, version, home) VALUES ($1, 1, $2)', [b, 'workbench'],
  ))).rejects.toMatchObject({ code: '42501' })
  await checkVisibility(pool)
  await inSpace(pool, b, db => checkVisibility(db, b))
})

test('an exception after a visible write rolls back the row and the scope', async () => {
  const failure = new Error('synthetic interruption')
  await expect(inSpace(pool, b, async db => {
    await db.query('UPDATE preferences SET version = version + 1 WHERE space_id = $1', [b])
    await checkVisibility(db, b, 2)
    throw failure
  })).rejects.toBe(failure)
  await checkVisibility(pool)
  await inSpace(pool, a, db => checkVisibility(db, a))
  await inSpace(pool, b, db => checkVisibility(db, b))
})

test('parallel requests on two backends keep independent transaction scopes', async () => {
  const concurrent = await localPool('test', 2)
  try {
    await inSpace(concurrent, a, async first => {
      const pid = await checkVisibility(first, a)
      await inSpace(concurrent, b, async second => {
        const [firstPid, secondPid] = await Promise.all([
          checkVisibility(first, a),
          checkVisibility(second, b),
        ])
        expect(firstPid).toBe(pid)
        expect(secondPid).not.toBe(pid)
      })
      expect(await checkVisibility(first, a)).toBe(pid)
    })
  } finally {
    await concurrent.end()
  }
})
