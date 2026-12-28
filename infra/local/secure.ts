import { identityPool } from './database.ts'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { trialDeployments } from '../../server/src/ai/trial-deployments.ts'
import { secureApi } from '../../server/src/platform/secure-api.ts'
import { cluster } from './cluster.ts'
import { photoTrial, trialBudget } from './trial-budget.ts'
import { localTls } from './tls.ts'

function positive(value: string | undefined, fallback: number, max: number) {
  const n = Number(value ?? fallback)
  if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new Error('Invalid service limits')
  return n
}
const limits = {
  inviteDays: positive(process.env.ELN_INVITE_DAYS, 7, 30),
  promptBytes: positive(process.env.ELN_PROMPT_MIB, 25, 1024) * 1048576,
  maxFileBytes: positive(process.env.ELN_MAX_FILE_MIB, 100, 1024) * 1048576,
}
const local = cluster('dev')
const approved = process.env.ELN_C03_APPROVED_PNG_SHA256
const deployments = trialDeployments(process.env, fetch, trialBudget(dirname(local.data)),
  approved === undefined ? undefined : { photoTrial: photoTrial(dirname(local.data), approved) })
const port = local.app.port === 55441 ? 8443 : 8444
const origin = 'https://localhost:' + port
const pool = identityPool(local, phase => console.warn('Database connection lost', phase))
await pool.query('SELECT 1 FROM users LIMIT 0')
const storage = { root: local.blobs, maxFileBytes: limits.maxFileBytes, freeReserveBytes: 256 * 1048576,
  quotaBytes: positive(process.env.ELN_QUOTA_MIB, 2048, 1048576) * 1048576 }
// The dev instance has a dedicated per-user ACL. Never serve this directory as web assets.
const backupRoot = join(dirname(local.data), 'private-backups')
mkdirSync(backupRoot, { recursive: true, mode: 0o700 })
function restoreDirectory(name: string) {
  const path = join(dirname(local.data), name)
  mkdirSync(path, { recursive: true, mode: 0o700 })
  return path
}
const backup = {
  restore: { uploadRoot: restoreDirectory('restore-uploads'), stagingRoot: restoreDirectory('restore-staging'),
    journalRoot: restoreDirectory('restore-journal'), quotaBytes: 2048 * 1048576 },
  backupRoot, quotaBytes: 2048 * 1048576,
  limits: { maxPackedBytes: 512 * 1048576, maxExpandedBytes: 512 * 1048576,
    maxEntries: 50000, maxManifestBytes: 32 * 1048576 },
}
const app = secureApi({ pool, origin, limits, storage, backup, deployments }, localTls('dev'))
app.addHook('onClose', () => pool.end())
if (process.argv[2] === '--web') {
  const { attachWeb } = await import('./web.ts')
  const instance = readFileSync(join(dirname(local.data), 'public-instance.txt'), 'utf8').trim()
  await attachWeb(app, instance)
}
await app.listen({ host: '127.0.0.1', port })
console.log('Synthetic HTTPS development API', origin)
