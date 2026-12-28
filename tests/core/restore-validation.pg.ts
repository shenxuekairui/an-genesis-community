import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { cluster } from '../../infra/local/cluster.ts'
import { migrate } from '../../infra/local/database.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { claimValidation, issueValidation } from '../../server/src/recovery/restore-validation.ts'
import { sourceFixture } from './source-fixture.ts'

let fixture: Awaited<ReturnType<typeof sourceFixture>>
beforeAll(async () => { fixture = await sourceFixture() })
afterAll(async () => { await fixture?.close() })

const missing = /^RESTORE_VALIDATION_MISSING$/
const invalid = /^INVALID_RESTORE_REQUEST$/
const busy = /^RESTORE_TARGET_NOT_EMPTY$/
const token = (who: { cookie: string }) => who.cookie.slice(who.cookie.indexOf('=') + 1)
const receipt = () => ({ id: randomUUID(), bytes: 124, sha256: 'a'.repeat(64) })

async function issue(who = fixture.alpha) {
  const archive = receipt()
  const ticket = await authorized(fixture.pool, token(who), 'web', async (db, actor) => {
    await enterBusiness(db)
    return issueValidation(db, actor, archive)
  })
  expect(ticket).toStrictEqual({
    validationId: expect.stringMatching(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/),
    expiresAt: expect.any(String),
  })
  expect(ticket.validationId).not.toBe(archive.id)
  expect(Date.parse(ticket.expiresAt)).toBeGreaterThan(Date.now())
  return { archive, request: { validationId: ticket.validationId, confirmEmpty: true as const } }
}

function claim(request: unknown, session = token(fixture.alpha)) {
  return authorized(fixture.pool, session, 'web', async (db, actor) => {
    await enterBusiness(db)
    return claimValidation(db, actor, request as Parameters<typeof claimValidation>[2])
  })
}

test('restore requires explicit confirmation and binds the validated archive to the same space and session', async () => {
  const { app, admin, origin, alpha, beta } = fixture
  const { archive, request } = await issue()
  const { validationId } = request
  const login = await app.inject({ method: 'POST', url: '/api/v1/sessions', headers: { origin }, payload: admin })
  expect(login.statusCode).toBe(200)
  expect(login.json<{ spaceId: string }>().spaceId).toBe(alpha.spaceId)
  const otherSession = login.cookies[0]!.value
  expect(otherSession !== token(alpha)).toBe(true)
  await expect(claim(request, token(beta))).rejects.toThrow(missing)
  await expect(claim(request, otherSession)).rejects.toThrow(missing)
  await expect(claim({ ...request, validationId: randomUUID() })).rejects.toThrow(missing)
  for (const payload of [
    null, [], {}, { validationId }, { confirmEmpty: true }, { ...request, validationId: 'bad-id' },
    { validationId, confirmEmpty: false }, { validationId, confirmEmpty: 'true' }, { validationId, confirmEmpty: 1 },
    { ...request, spaceId: beta.spaceId }, { ...request, id: randomUUID() }, { ...request, sha256: 'b'.repeat(64) },
  ]) await expect(claim(payload)).rejects.toThrow(invalid)
  await expect(claim(request)).resolves.toStrictEqual(archive)
  await expect(claim(request)).rejects.toThrow(missing)
})

test('a failed restore rolls back consumption, then only one racing transaction can claim it', async () => {
  const { archive, request } = await issue()
  const rollback = new Error('synthetic failure after claim')
  await expect(authorized(fixture.pool, token(fixture.alpha), 'web', async (db, actor) => {
    await enterBusiness(db)
    expect(await claimValidation(db, actor, request)).toStrictEqual(archive)
    throw rollback
  })).rejects.toBe(rollback)
  const results = await Promise.allSettled([claim(request), claim(request)])
  expect(results.filter(row => row.status === 'fulfilled')).toEqual([{ status: 'fulfilled', value: archive }])
  expect(results.filter(row => row.status === 'rejected')).toMatchObject([
    { status: 'rejected', reason: { message: 'RESTORE_VALIDATION_MISSING' } },
  ])
  await expect(claim(request)).rejects.toThrow(missing)
})

test('expiry hides the receipt like an unknown validation, without affecting a fresh ticket', async () => {
  const { owner, alpha } = fixture
  const { request } = await issue()
  const expired = await owner.query(`UPDATE restore_validations
    SET created_at=created_at-interval '2 days', expires_at=expires_at-interval '2 days'
    WHERE space_id=$1 AND validation_id=$2 RETURNING expires_at < clock_timestamp() AS expired`,
  [alpha.spaceId, request.validationId])
  expect(expired.rows).toEqual([{ expired: true }])
  await expect(claim(request)).rejects.toThrow(missing)
  const fresh = await issue()
  await expect(claim(fresh.request)).resolves.toStrictEqual(fresh.archive)
})

test('a committed write after validation closes the restore window for that space', async () => {
  const { app, beta, origin } = fixture
  const { request } = await issue(beta)
  const created = await app.inject({
    method: 'POST', url: '/api/v1/sources', payload: { kind: 'text', text: '确认前写入的合成来源' },
    headers: { origin, cookie: beta.cookie, 'x-csrf-token': beta.csrf, 'idempotency-key': randomUUID() },
  })
  expect(created.statusCode).toBe(201)
  await expect(claim(request, token(beta))).rejects.toThrow(busy)
  await expect(issue(beta)).rejects.toThrow(busy)
  const { sourceId } = created.json<{ sourceId: string }>()
  const result = await app.inject({
    method: 'GET', url: '/api/v1/sources/' + sourceId, headers: { origin, cookie: beta.cookie },
  })
  expect(result.statusCode).toBe(200)
  expect(result.json()).toMatchObject({ sourceId, version: 1, source: { kind: 'text', text: '确认前写入的合成来源' } })
})

test('the application cannot rewrite package metadata or undo a claim, and downgrade expires outstanding tickets', async () => {
  const { request, archive } = await issue()
  const { alpha, beta, pool } = fixture
  async function attempt(sql: string) {
    return authorized(pool, token(alpha), 'web', async db => {
      await enterBusiness(db)
      return db.query(sql, [request.validationId])
    })
  }
  // Beta may have its own unspent preflight from an earlier rollback.
  // Compare the unfiltered application view with the exact owner-side set.
  const own = await fixture.owner.query(
    'SELECT validation_id FROM restore_validations WHERE space_id=$1 ORDER BY validation_id', [beta.spaceId])
  await authorized(pool, token(beta), 'web', async db => {
    await enterBusiness(db)
    const visible = await db.query('SELECT validation_id FROM restore_validations ORDER BY validation_id')
    expect(visible.rows).toEqual(own.rows)
    expect(visible.rows).not.toContainEqual({ validation_id: request.validationId })
    expect((await db.query('SELECT 1 FROM restore_validations WHERE validation_id=$1', [request.validationId])).rows)
      .toEqual([])
  })
  await expect(attempt('UPDATE restore_validations SET bytes=bytes+1 WHERE validation_id=$1'))
    .rejects.toMatchObject({ code: '42501' })
  await expect(attempt('UPDATE restore_validations SET expires_at=now() WHERE validation_id=$1'))
    .rejects.toMatchObject({ code: '42501' })
  expect((await attempt('DELETE FROM restore_validations WHERE validation_id=$1')).rowCount).toBe(0)
  expect(await claim(request)).toEqual(archive)
  expect((await attempt('UPDATE restore_validations SET consumed_at=NULL WHERE validation_id=$1')).rowCount).toBe(0)
  const unused = await issue()
  const local = cluster('test')
  try {
    await migrate(local, 9)
    await authorized(pool, token(alpha), 'web', async db => {
      await enterBusiness(db)
      expect((await db.query('SELECT id FROM space_authors')).rowCount).toBe(1)
    })
  } finally { await migrate(local) }
  await expect(claim(unused.request)).rejects.toThrow(missing)
  const fresh = await issue()
  expect(await claim(fresh.request)).toEqual(fresh.archive)
})
