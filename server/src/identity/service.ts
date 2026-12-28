import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import type { Session } from '../../../contracts/core.ts'
import type { Claim, Credentials, EditPreferences, Preferences } from '../../../contracts/identity.ts'
import { transaction } from '../platform/database.ts'
import { digest, hashPassword, issueToken, verifyPassword } from './secrets.ts'
import { insertAccount } from './admin.ts'
import { modelElapsedMsSql } from '../jobs/model-time.ts'
import { canUseModels, editSelection } from '../ai/policy.ts'
import { createDeployments, type Deployments } from '../ai/deployments.ts'

const noModels = createDeployments()

export class Failure extends Error {
  status: number
  details?: object
  constructor(status: number, code: string, details?: object) {
    super(code)
    this.status = status
    if (details) this.details = details
  }
}

const invalid = () => new Failure(400, 'INVALID_INPUT')
const expired = () => new Failure(401, 'SESSION_EXPIRED')
const missing = () => new Failure(404, 'NOT_FOUND')
type User = { id: string, spaceId: string, canInvite: boolean }
type Actor = User & { sessionId: string }
export type Limits = { promptBytes: number, maxFileBytes: number, inviteDays: number }
const userFields = 'id, space_id AS "spaceId", can_invite AS "canInvite"'

async function grant(db: PoolClient, user: User, kind: 'web' | 'device') {
  const token = issueToken()
  const sessionId = randomUUID()
  const { rows: [row] } = await db.query(`INSERT INTO sessions(id,user_id,kind,token_hash,expires_at)
    VALUES ($1,$2,$3,$4,clock_timestamp()+interval '7 days') RETURNING expires_at`, [sessionId, user.id, kind, digest(token)])
  return { token, expiresAt: row.expires_at.toISOString(), actor: { ...user, sessionId } }
}

export async function login(db: PoolClient, credentials: Credentials, kind: 'web' | 'device') {
  const { rows: [user] } = await db.query(`SELECT ${userFields}, password_hash FROM users WHERE login=$1 FOR UPDATE`,
    [credentials.login.toLowerCase()])
  if (!await verifyPassword(user?.password_hash ?? null, credentials.password)) throw expired()
  return grant(db, { id: user.id, spaceId: user.spaceId, canInvite: user.canInvite }, kind)
}

export async function claim(db: PoolClient, input: Claim) {
  const hash = await hashPassword(input.password)
  const used = await db.query(`UPDATE invitations SET claimed_at=clock_timestamp() WHERE token_hash=$1
    AND revoked_at IS NULL AND claimed_at IS NULL AND expires_at>clock_timestamp()`, [digest(input.token)])
  if (!used.rowCount) throw invalid()
  try {
    return await grant(db, await insertAccount(db, input.login, hash), 'web')
  } catch (error) {
    if ((error as { code?: string }).code === '23505') throw invalid()
    throw error
  }
}

// Serialize mutations and revocations on the account, then recheck the session after the lock.
export async function authorized<T>(pool: Pool, token: string, kind: 'web' | 'device',
  work: (db: PoolClient, actor: Actor & { sessionDeadline: number }) => Promise<T>) {
  return transaction(pool, async db => {
    const hash = digest(token)
    const { rows: [user] } = await db.query<User>(`SELECT ${userFields} FROM users WHERE id=(
      SELECT user_id FROM sessions WHERE token_hash=$1 AND kind=$2) FOR UPDATE`, [hash, kind])
    if (!user) throw expired()
    // Start the monotonic budget before the DB round trip. Never extend a
    // session by the time spent reading originals or committing a transaction.
    const started = performance.now()
    const { rows: [session] } = await db.query(`SELECT id,
      floor(1000*extract(epoch FROM expires_at-clock_timestamp()))::float8 AS remaining
      FROM sessions WHERE user_id=$1 AND token_hash=$2
      AND kind=$3 AND revoked_at IS NULL AND expires_at>clock_timestamp()`, [user.id, hash, kind])
    if (!session || !Number.isFinite(session.remaining) || session.remaining <= 0) throw expired()
    await db.query("SELECT set_config('eln.space_id',$1,true)", [user.spaceId])
    return work(db, { ...user, sessionId: session.id, sessionDeadline: started + session.remaining })
  })
}

export async function enterBusiness(db: PoolClient) {
  await db.query('SET LOCAL ROLE eln_app')
}

export async function sessionView(db: PoolClient, actor: Actor, limits: Limits, deployments = noModels): Promise<Session> {
  await enterBusiness(db)
  // The login and invitation paths establish context here as well.
  await db.query("SELECT set_config('eln.space_id',$1,true)", [actor.spaceId])
  const { rows: [pref] } = await db.query<Preferences>('SELECT ' + fields + ' FROM preferences')
  if (!pref) throw missing()
  return {
    userId: actor.id, spaceId: actor.spaceId, canInvite: actor.canInvite, aiEnabled: canUseModels(deployments, pref),
    promptBytes: limits.promptBytes, maxFileBytes: limits.maxFileBytes,
  }
}

export async function invite(db: PoolClient, actor: Actor, days: number) {
  if (!actor.canInvite) throw new Failure(403, 'FORBIDDEN')
  const token = issueToken()
  const invitationId = randomUUID()
  const { rows: [row] } = await db.query(`INSERT INTO invitations(id,issuer_id,token_hash,expires_at)
    VALUES ($1,$2,$3,clock_timestamp()+$4::int*interval '1 day') RETURNING expires_at`,
  [invitationId, actor.id, digest(token), days])
  return { token, invitationId, expiresAt: row.expires_at.toISOString() }
}

export async function invitations(db: PoolClient, actor: Actor) {
  if (!actor.canInvite) throw new Failure(403, 'FORBIDDEN')
  const { rows } = await db.query(`SELECT id, expires_at AS "expiresAt",
    CASE WHEN revoked_at IS NOT NULL THEN 'revoked' WHEN claimed_at IS NOT NULL THEN 'claimed'
      WHEN expires_at <= now() THEN 'expired' ELSE 'active' END AS status
    FROM invitations WHERE issuer_id=$1 ORDER BY expires_at DESC, id`, [actor.id])
  return { items: rows.map(row => ({ ...row, expiresAt: row.expiresAt.toISOString() })) }
}

export async function revokeInvitation(db: PoolClient, actor: Actor, id: string) {
  if (!actor.canInvite) throw new Failure(403, 'FORBIDDEN')
  const result = await db.query(`UPDATE invitations SET revoked_at=clock_timestamp() WHERE id=$1
    AND issuer_id=$2 AND claimed_at IS NULL AND revoked_at IS NULL`, [id, actor.id])
  if (!result.rowCount) throw missing()
}

export async function sessions(db: PoolClient, actor: Actor) {
  const result = await db.query(`SELECT id, id=$2 AS current, kind, expires_at AS "expiresAt"
    FROM sessions WHERE user_id=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp()
    ORDER BY created_at DESC, id`, [actor.id, actor.sessionId])
  return { items: result.rows.map(row => ({ ...row, expiresAt: row.expiresAt.toISOString() })) }
}

// Called inside the same identity transaction that revoked the session.
// Keep password recovery functional during an older-schema rollback drill.
async function retireAttempts(db: PoolClient, spaceId: string, sessionId?: string) {
  if (!(await db.query("SELECT to_regclass('public.model_jobs') IS NOT NULL AS ready")).rows[0].ready) return
  await db.query("SELECT set_config('eln.space_id',$1,true)", [spaceId])
  await db.query('SET LOCAL ROLE eln_app')
  // The deadline may have passed without a poll (e.g. after a host restart).
  await db.query(`UPDATE model_jobs SET status='failed',
    failure=CASE WHEN deadline<=statement_timestamp() THEN 'timeout' ELSE 'scope_changed' END,
    elapsed_ms=${modelElapsedMsSql}
    WHERE status='running' AND ($1::uuid IS NULL OR session_id=$1)`, [sessionId ?? null])
}

export async function revoke(db: PoolClient, actor: Actor, id: string) {
  const result = await db.query(`UPDATE sessions SET revoked_at=clock_timestamp()
    WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL`, [id, actor.id])
  if (!result.rowCount) throw missing()
  await retireAttempts(db, actor.spaceId, id)
}

async function replacePassword(db: PoolClient, id: string, password: string) {
  const { rows: [owner] } = await db.query('UPDATE users SET password_hash=$1 WHERE id=$2 RETURNING space_id',
    [await hashPassword(password), id])
  await db.query('UPDATE sessions SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL', [id])
  await db.query('UPDATE reset_tokens SET used_at=clock_timestamp() WHERE user_id=$1 AND used_at IS NULL', [id])
  await retireAttempts(db, owner.space_id)
  return owner.space_id as string
}

export async function changePassword(db: PoolClient, actor: Actor, oldPassword: string, password: string) {
  const { rows: [row] } = await db.query('SELECT password_hash FROM users WHERE id=$1', [actor.id])
  if (!await verifyPassword(row.password_hash, oldPassword)) throw new Failure(403, 'FORBIDDEN')
  return replacePassword(db, actor.id, password)
}

export async function resetPassword(db: PoolClient, token: string, password: string) {
  const hash = digest(token)
  const { rows: [user] } = await db.query(`SELECT id FROM users WHERE id=(
    SELECT user_id FROM reset_tokens WHERE token_hash=$1) FOR UPDATE`, [hash])
  if (!user) throw invalid()
  const result = await db.query(`UPDATE reset_tokens SET used_at=clock_timestamp() WHERE user_id=$1 AND token_hash=$2
    AND used_at IS NULL AND expires_at>clock_timestamp()`, [user.id, hash])
  if (!result.rowCount) throw invalid()
  return replacePassword(db, user.id, password)
}

const fields = 'version, home, pins, ai_enabled AS "aiEnabled", text_model_id AS "textModelId", vision_model_id AS "visionModelId"'
export async function preferences(db: PoolClient, actor: Actor, input?: EditPreferences, operationId?: string,
  deployments: Deployments = noModels) {
  await enterBusiness(db)
  const { rows: [current] } = await db.query<Preferences>('SELECT ' + fields + ' FROM preferences FOR UPDATE')
  if (!current) throw missing()
  if (!input) return current
  if (!operationId) throw invalid()
  const previous = await db.query(`SELECT route='PATCH /preferences' AND payload=$2::jsonb AS same, result
    FROM operations WHERE operation_id=$1`, [operationId, input])
  if (previous.rowCount) {
    if (!previous.rows[0].same) throw new Failure(409, 'OPERATION_REUSED')
    return previous.rows[0].result.current as Preferences
  }
  // A partial model edit only describes a valid selection on its own baseline.
  if (input.baseVersion !== current.version) {
    const { rows: [prior] } = await db.query(`SELECT result->'base' AS base FROM operations
      WHERE route='PATCH /preferences' AND payload->>'baseVersion'=$1 LIMIT 1`, [String(input.baseVersion)])
    throw new Failure(409, 'VERSION_CONFLICT', {
      targetId: actor.spaceId, baseVersion: input.baseVersion, currentVersion: current.version,
      base: prior?.base ?? null, current, actions: ['reload'],
    })
  }
  const selection = editSelection(deployments, current, input)
  if (!selection) throw invalid()
  const result = await db.query<Preferences>(`UPDATE preferences SET version=version+1, home=$1, pins=$2,
    ai_enabled=$4, text_model_id=$5, vision_model_id=$6 WHERE space_id=$3 RETURNING ${fields}`,
  [input.home ?? current.home, input.pins ?? current.pins, actor.spaceId,
    selection.aiEnabled, selection.textModelId, selection.visionModelId])
  // Grants pin the entire preference version. Retire older work even after
  // restart or on a different host. Replayed operations already returned above.
  await retireAttempts(db, actor.spaceId)
  await db.query("INSERT INTO operations VALUES ($1,$2,'PATCH /preferences',$3,$4)",
    [actor.spaceId, operationId, input, { base: current, current: result.rows[0] }])
  return result.rows[0]!
}
