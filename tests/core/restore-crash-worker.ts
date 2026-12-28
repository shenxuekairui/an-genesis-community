import pg from 'pg'
import { cluster } from '../../infra/local/cluster.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { publishFiles } from '../../server/src/recovery/restore-journal.ts'

type Request = {
  ctx: Parameters<typeof publishFiles>[0]
  files: Parameters<typeof publishFiles>[1]
  token: string
}

// Forked only by the isolated PostgreSQL suite. Never send the synthetic
// credential to process arguments or logs. Parent kills us before COMMIT.
if (!process.send) throw new Error('Test IPC required')
process.once('disconnect', () => process.exit(1))
process.once('message', async ({ ctx, files, token }: Request) => {
  const pool = new pg.Pool(cluster('test').identity)
  try {
    await authorized(pool, token, 'web', async (db, actor) => {
      if (ctx.spaceId !== actor.spaceId) throw new Error('Test scope mismatch')
      await enterBusiness(db)
      await publishFiles(ctx, files, new AbortController().signal)
      await db.query("INSERT INTO operations VALUES(current_space(),$1,'POST /restores','{}','{}')", [ctx.operation])
      process.send!('awaiting-commit')
      await new Promise<never>(() => {})
    })
  } catch {
    process.send!('failed')
    process.exitCode = 1
  } finally { await pool.end() }
})
