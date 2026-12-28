import { execFileSync } from 'node:child_process'
import { cluster } from './cluster.ts'
import { bootstrap, migrate } from './database.ts'
import { resetTest } from './reset.ts'

const [action, ...extra] = process.argv.slice(2)
if (extra.length || !action || !['start', 'stop', 'stop-test', 'test', 'reset'].includes(action)) {
  throw new Error('Unknown action')
}
const test = ['test', 'reset', 'stop-test'].includes(action)
const stop = action.startsWith('stop')
const local = cluster(test ? 'test' : 'dev', !stop)
if (stop) {
  local.control('stop')
} else {
  const started = local.control('start')
  try {
    if (test && !started) throw new Error('Test cluster already in use')
    await bootstrap(local)
    if (test) await resetTest()
    else await migrate(local)
    if (action === 'test') {
      execFileSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', '--config', 'vitest.pg.config.ts'],
        // PG suites share the same schema and rollback fixtures. Vitest applies
        // VITEST_MAX_WORKERS after fileParallelism, so isolate this child from
        // any ordinary unit-test parallelism configured by the caller.
        { stdio: 'inherit', env: { ...process.env, VITEST_MAX_WORKERS: '1' } })
    }
    console.log('Ready:', local.app.database, local.app.port)
  } finally {
    if (started && test) local.control('stop')
  }
}
