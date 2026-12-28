import { text } from 'node:stream/consumers'
import pg from 'pg'
import { initialize, issueReset } from '../../server/src/identity/admin.ts'
import { cluster } from './cluster.ts'

const [action, login, ...extra] = process.argv.slice(2)
if (!login || extra.length || !action || !['init', 'reset'].includes(action)) {
  throw new Error('Expected init or reset and a synthetic login')
}
const owner = new pg.Pool(cluster('dev').owner)
try {
  if (action === 'init') {
    if (process.stdin.isTTY) throw new Error('Read password from protected stdin only')
    const password = (await text(process.stdin)).replace(/\r?\n$/, '')
    await initialize(owner, login, password)
    console.log('Initialized synthetic account')
  } else {
    if (!process.stdout.isTTY) throw new Error('Reset token requires a private interactive terminal')
    process.stdout.write((await issueReset(owner, login)) + '\n')
  }
} catch {
  console.error('Account operation refused. Check input, initialization and database state.')
  process.exitCode = 1
} finally {
  await owner.end()
}
