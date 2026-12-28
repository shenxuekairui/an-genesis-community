import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import pg from 'pg'
import { transaction } from '../../server/src/platform/database.ts'
import { cluster, type Mode } from './cluster.ts'

export const spaces = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'] as const
type Local = ReturnType<typeof cluster>

// pg rejects the interrupted query AND emits a socket error on the checked-out
// client. Idle disconnects are forwarded by pg-pool instead. Observe both
// without logging the error, credentials or query and never replay a write.
export function identityPool(local: Local, report: (phase: 'active' | 'idle') => void) {
  const pool = new pg.Pool(local.identity)
  const lost = () => report('active')
  pool.on('acquire', client => { client.on('error', lost) })
  pool.on('release', (_error, client) => { client.off('error', lost) })
  pool.on('error', () => report('idle'))
  return pool
}

export async function localPool(mode: Mode, max = 8) {
  return new pg.Pool({ ...cluster(mode).app, max })
}

async function checkServer(db: pg.PoolClient, local: Local, expected: string) {
  const { rows: [server] } = await db.query(`SELECT current_database() AS db, inet_server_port() AS port,
    host(inet_server_addr()) AS host, current_setting('data_directory') AS path,
    current_setting('server_version_num')::int / 10000 AS major`)
  if (server.db !== expected || server.port !== local.owner.port || server.host !== '127.0.0.1' ||
    server.major !== 17 || resolve(server.path) !== local.data) throw new Error('Wrong PostgreSQL instance')
}

export async function bootstrap(local: Local) {
  const pool = new pg.Pool({ ...local.owner, database: 'postgres' })
  try {
    const db = await pool.connect()
    try {
      await checkServer(db, local, 'postgres')
      const { database } = local.owner
      if ((await db.query('SELECT 1 FROM pg_database WHERE datname=$1', [database])).rowCount) return
      // Identifiers and passwords are generated internally and restricted to constants / hex.
      await db.query("CREATE ROLE eln_app LOGIN PASSWORD '" + local.app.password + "'")
      await db.query('CREATE DATABASE ' + database)
      await db.query('REVOKE ALL ON DATABASE ' + database + ' FROM PUBLIC')
      await db.query('GRANT CONNECT ON DATABASE ' + database + ' TO eln_app')
    } finally { db.release() }
  } finally { await pool.end() }

  const owner = new pg.Pool(local.owner)
  try {
    await transaction(owner, async db => {
      await checkServer(db, local, local.owner.database)
      await db.query(`REVOKE CREATE ON SCHEMA public FROM PUBLIC;
        CREATE TABLE local_instance (id text PRIMARY KEY);
        CREATE TABLE migrations (version int PRIMARY KEY, checksum text NOT NULL)`)
      await db.query('INSERT INTO local_instance VALUES ($1)', [local.id])
    })
  } finally { await owner.end() }
}

function scripts() {
  return readdirSync('db').filter(f => /^\d{3}\.up\.sql$/.test(f)).sort().map((file, i) => {
    const version = i + 1
    if (Number(file.slice(0, 3)) !== version) throw new Error('Migration gap')
    const up = readFileSync('db/' + file, 'utf8')
    const down = readFileSync('db/' + file.replace('.up.', '.down.'), 'utf8')
    return { version, up, down, checksum: createHash('sha256').update(up).update('\0').update(down).digest('hex') }
  })
}

export async function migrate(local: Local, target = scripts().length, seed = false) {
  const migrations = scripts()
  if (!Number.isInteger(target) || target < 0 || target > migrations.length) throw new Error('Invalid target')
  const pool = new pg.Pool(local.owner)
  try {
    await transaction(pool, async db => {
      await checkServer(db, local, local.owner.database)
      await db.query('LOCK TABLE migrations IN EXCLUSIVE MODE')
      const marker = await db.query('SELECT id FROM local_instance')
      if (marker.rowCount !== 1 || marker.rows[0].id !== local.id) throw new Error('Instance marker mismatch')
      const { rows } = await db.query('SELECT * FROM migrations ORDER BY version')
      if (rows.some((r, i) => r.version !== i + 1 || r.checksum !== migrations[i]?.checksum)) {
        throw new Error('Unexpected schema history')
      }
      if ((target < rows.length || seed) && (local.mode !== 'test' || local.owner.database !== 'eln_test' ||
        cluster('test').id !== local.id)) throw new Error('Only synthetic test databases can be reset')
      for (const migration of migrations.slice(target, rows.length).reverse()) {
        await db.query(migration.down)
        await db.query('DELETE FROM migrations WHERE version=$1', [migration.version])
      }
      for (const migration of migrations.slice(rows.length, target)) {
        if (migration.version === 2) {
          if (!(await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'eln_identity'")).rowCount) {
            await db.query("CREATE ROLE eln_identity LOGIN NOINHERIT PASSWORD '" + local.identity.password + "'")
          }
          await db.query('GRANT CONNECT ON DATABASE ' + local.owner.database + ' TO eln_identity')
        }
        await db.query(migration.up)
        await db.query('INSERT INTO migrations VALUES ($1,$2)', [migration.version, migration.checksum])
      }
      if (seed) {
        for (const id of spaces) {
          await db.query('INSERT INTO spaces(space_id) VALUES ($1)', [id])
          await db.query('INSERT INTO preferences(space_id) VALUES ($1)', [id])
        }
      }
    })
  } finally { await pool.end() }
}
