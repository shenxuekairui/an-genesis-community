import { randomUUID } from 'node:crypto'
import { Ajv } from 'ajv'
import type { Pool, PoolClient } from 'pg'
import { credentials, login as loginName } from '../../../contracts/identity.ts'
import { transaction } from '../platform/database.ts'
import { digest, hashPassword, issueToken } from './secrets.ts'

const ajv = new Ajv()
export async function insertAccount(db: PoolClient, login: string, hash: string, canInvite = false) {
  const id = randomUUID()
  const spaceId = randomUUID()
  await db.query("SELECT set_config('eln.space_id',$1,true)", [spaceId])
  await db.query('INSERT INTO spaces(space_id) VALUES ($1)', [spaceId])
  await db.query('INSERT INTO preferences(space_id) VALUES ($1)', [spaceId])
  await db.query('INSERT INTO users(id,space_id,login,password_hash,can_invite) VALUES ($1,$2,$3,$4,$5)',
    [id, spaceId, login.toLowerCase(), hash, canInvite])
  return { id, spaceId, canInvite }
}

export async function initialize(owner: Pool, login: string, password: string) {
  if (!ajv.validate(credentials, { login, password })) throw new Error('Invalid initial credentials')
  const hash = await hashPassword(password)
  return transaction(owner, async db => {
    await db.query('LOCK TABLE users IN EXCLUSIVE MODE')
    if ((await db.query('SELECT 1 FROM users LIMIT 1')).rowCount) throw new Error('Already initialized')
    return insertAccount(db, login, hash, true)
  })
}

export async function issueReset(owner: Pool, login: string) {
  if (!ajv.validate(loginName, login)) throw new Error('Invalid login')
  return transaction(owner, async db => {
    const { rows: [user] } = await db.query('SELECT id FROM users WHERE login=$1 FOR UPDATE', [login.toLowerCase()])
    if (!user) throw new Error('Unknown account')
    await db.query('UPDATE reset_tokens SET used_at=now() WHERE user_id=$1 AND used_at IS NULL', [user.id])
    const token = issueToken()
    await db.query("INSERT INTO reset_tokens VALUES ($1,$2,now()+interval '30 minutes',NULL)", [digest(token), user.id])
    return token
  })
}
