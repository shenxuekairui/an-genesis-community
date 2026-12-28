import { randomBytes } from 'node:crypto'
import pg from 'pg'
import { cluster } from '../../infra/local/cluster.ts'
import { createServer } from '../../server/src/app.ts'
import { initialize } from '../../server/src/identity/admin.ts'
import { identityRoutes } from '../../server/src/identity/routes.ts'

import type { BackupOptions } from '../../server/src/recovery/backup-routes.ts'
import type { Storage } from '../../server/src/sources/service.ts'
import { resetTest } from '../../infra/local/reset.ts'

export async function identityFixture(storage?: Storage, backup?: BackupOptions) {
  if (!storage) await resetTest()
  const local = cluster('test')
  const pool = new pg.Pool(local.identity)
  const owner = new pg.Pool(local.owner)
  const admin = { login: 'synthetic-admin', password: randomBytes(24).toString('hex') }
  const app = createServer()
  const origin = 'https://localhost:8443'
  const limits = { promptBytes: 25 * 1048576, maxFileBytes: 100 * 1048576, inviteDays: 7 }
  async function close() {
    await app.close()
    await Promise.all([pool.end(), owner.end()])
  }
  try {
    await initialize(owner, admin.login, admin.password)
    await app.register(identityRoutes, {
      prefix: '/api/v1', pool, origin, limits, ...(storage ? { storage } : {}), ...(backup ? { backup } : {}),
    })
    await app.ready()
    return { app, owner, pool, limits, admin, origin, close }
  } catch (error) {
    await close()
    throw error
  }
}
