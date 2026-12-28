import { randomBytes, randomUUID } from 'node:crypto'
import { Ajv } from 'ajv'
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest'
import { session, type Session } from '../../contracts/core.ts'
import {
  invitationReceipt, preferences, sessionList, type Credentials, type EditPreferences,
  type InvitationReceipt, type Preferences, type SessionList,
} from '../../contracts/identity.ts'
import { initialize, issueReset } from '../../server/src/identity/admin.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { localTls } from '../../infra/local/tls.ts'
import { secureApi } from '../../server/src/platform/secure-api.ts'
import { pairedAccounts, testClient } from './paired-accounts.ts'
import { identityFixture } from './identity-fixture.ts'
import { createSessionClient } from '../../web/src/platform/session-client.ts'

type Browser = { cookie: string, csrf: string, identity: Session }
const ajv = new Ajv()
const validSession = ajv.compile<Session>(session)
const validInvite = ajv.compile<InvitationReceipt>(invitationReceipt)
const validList = ajv.compile<SessionList>(sessionList)
const validPrefs = ajv.compile<Preferences>(preferences)
const foreign = 'https://foreign.invalid'
const password = () => 'Az9!' + randomBytes(12).toString('hex')
const account = () => ({ login: 'lab' + randomBytes(6).toString('hex'), password: password() })
let fixture: Awaited<ReturnType<typeof identityFixture>>
let admin: Browser
let address = 1

beforeAll(async () => {
  fixture = await identityFixture()
  admin = await login(fixture.admin)
  expect(admin.identity.canInvite).toBe(true)
})
beforeEach(() => { address++ })
afterAll(async () => { await fixture?.close() })

// Each case has a separate synthetic client address so rate limits never depend on execution order.
async function send(method: 'GET' | 'POST' | 'PATCH', path: string, browser?: Browser, payload?: object,
  origin: string | null = fixture.origin, key?: string) {
  const response = await fixture.app.inject({
    method, url: '/api/v1' + path, remoteAddress: '192.0.2.' + address,
    headers: {
      ...(origin ? { origin } : {}),
      ...(browser ? { cookie: browser.cookie } : {}),
      ...(method !== 'GET' && browser?.csrf ? { 'x-csrf-token': browser.csrf } : {}),
      ...(key ? { 'idempotency-key': key } : {}),
    },
    ...(payload ? { payload } : {}),
  })
  const context = method + ' ' + path + ' (' + response.statusCode + ')'
  expect(response.headers['cache-control'], context).toBe('no-store')
  // Assert on booleans only. Even a failed assertion must not print a credential.
  const secrets = [browser?.csrf, browser?.cookie.split('=')[1], fixture.admin.password]
  for (const [key, value] of Object.entries(payload ?? {})) {
    if (/password|token/i.test(key) && typeof value === 'string') secrets.push(value)
  }
  expect(secrets.some(value => value && response.body.includes(value)), context).toBe(false)
  if (response.statusCode >= 400) {
    expect(response.cookies.some(cookie => cookie.value)).toBe(false)
    const error = response.json<{ error: { code: string, retryable: boolean, requestId: string } }>().error
    expect(typeof error?.code).toBe('string')
    expect(typeof error?.requestId).toBe('string')
    expect(typeof error?.retryable).toBe('boolean')
  }
  return response
}

type Reply = Awaited<ReturnType<typeof send>>
function browserFrom(response: Reply, status: number): Browser {
  expect(response.statusCode).toBe(status)
  const identity = response.json<Session>()
  expect(validSession(identity)).toBe(true)
  const csrf = response.headers['x-csrf-token']
  expect(typeof csrf === 'string' && csrf.length > 0).toBe(true)
  expect(response.cookies.length).toBe(1)
  const cookie = response.cookies[0]!
  expect(cookie.secure && cookie.httpOnly && cookie.sameSite?.toLowerCase() === 'lax').toBe(true)
  expect(Boolean(cookie.value) && cookie.value !== csrf && !response.body.includes(cookie.value)).toBe(true)
  return { cookie: cookie.name + '=' + cookie.value, csrf: String(csrf), identity }
}

async function login(credentials: Credentials) {
  return browserFrom(await send('POST', '/sessions', undefined, credentials), 200)
}

async function issue() {
  const response = await send('POST', '/invitations', admin, {})
  expect(response.statusCode).toBe(201)
  const invitation = response.json<InvitationReceipt>()
  expect(validInvite(invitation)).toBe(true)
  return invitation
}

async function guest() {
  const credentials = account()
  const { token } = await issue()
  const first = browserFrom(await send('POST', '/invitations/claim', undefined, { ...credentials, token }), 201)
  expect(first.identity.canInvite).toBe(false)
  expect(first.identity.spaceId).not.toBe(admin.identity.spaceId)
  return { credentials, first }
}

async function devices(browser: Browser) {
  const response = await send('GET', '/sessions', browser)
  expect(response.statusCode).toBe(200)
  const list = response.json<SessionList>()
  expect(validList(list)).toBe(true)
  const { items } = list
  expect(items.filter(item => item.current).length).toBe(1)
  for (const item of items) {
    expect(Date.parse(item.expiresAt)).toBeGreaterThan(Date.now())
  }
  return items
}

async function counts() {
  const { rows: [row] } = await fixture.owner.query<{ users: number, spaces: number, preferences: number }>(`
    SELECT (SELECT count(*) FROM users)::int AS users,
           (SELECT count(*) FROM spaces)::int AS spaces,
           (SELECT count(*) FROM preferences)::int AS preferences`)
  return [row!.users, row!.spaces, row!.preferences]
}

test('initialization cannot be replayed to grant a second invitation manager', async () => {
  const before = await counts()
  const { login, password } = account()
  await expect(initialize(fixture.owner, login, password)).rejects.toThrow('Already initialized')
  expect(await counts()).toEqual(before)
})

test('origin and session-specific CSRF checks precede private mutations', async () => {
  for (const origin of [foreign, null]) {
    expect((await send('POST', '/sessions', undefined, fixture.admin, origin)).statusCode).toBe(403)
    expect((await send('POST', '/invitations', admin, {}, origin)).statusCode).toBe(403)
  }
  expect((await send('GET', '/session')).statusCode).toBe(401)
  const { first } = await guest()
  for (const csrf of ['', first.csrf]) {
    expect((await send('POST', '/invitations', { ...admin, csrf }, {})).statusCode).toBe(403)
  }
  expect((await send('POST', '/invitations', first, {})).statusCode).toBe(403)
  expect((await send('GET', '/invitations', first)).statusCode).toBe(403)
  const issued = await issue()
  const metadata = await send('GET', '/invitations', admin)
  expect(metadata.statusCode).toBe(200)
  expect(metadata.json().items).toContainEqual({
    id: issued.invitationId, status: 'active', expiresAt: issued.expiresAt,
  })
  expect(metadata.body.includes(issued.token)).toBe(false)
  expect((await send('POST', '/invitations', admin, { spaceId: first.identity.spaceId })).statusCode).toBe(400)
  const me = await send('GET', '/session', first)
  expect(me.statusCode).toBe(200)
  expect(Boolean(me.headers['x-csrf-token'])).toBe(true)
  const identity = me.json<Session>()
  expect(validSession(identity)).toBe(true)
  expect(identity).toEqual(first.identity)
})

test('only one concurrent claim creates an account, a space and fresh preferences', async () => {
  const before = await counts()
  const { token, expiresAt } = await issue()
  expect(Math.round((Date.parse(expiresAt) - Date.now()) / 86_400_000)).toBe(7)
  const requests = [account(), account()]
  const claim = (credentials: Credentials, origin?: string) =>
    send('POST', '/invitations/claim', undefined, { ...credentials, token }, origin)
  expect((await claim(requests[0]!, foreign)).statusCode).toBe(403)
  const results = await Promise.all(requests.map(credentials => claim(credentials)))
  expect(results.map(r => r.statusCode).sort()).toEqual([201, 400])
  const winner = results.findIndex(r => r.statusCode === 201)
  const claimed = browserFrom(results[winner]!, 201)
  expect(claimed.identity.canInvite || claimed.identity.aiEnabled).toBe(false)
  expect(claimed.identity.spaceId).not.toBe(admin.identity.spaceId)
  expect((await claim(account())).statusCode).toBe(400)
  expect((await send('POST', '/sessions', undefined, requests[1 - winner]!)).statusCode).toBe(401)
  expect(await counts()).toEqual(before.map(n => n + 1))
  const { rows } = await fixture.owner.query(`
    SELECT p.version, p.home, u.password_hash LIKE '$argon2id$%' AS hashed
      FROM users u JOIN preferences p USING (space_id)
      WHERE u.id = $1 AND u.login = $2 AND p.space_id = $3`,
    [claimed.identity.userId, requests[winner]!.login, claimed.identity.spaceId])
  expect(rows).toEqual([{ version: 1, home: 'workbench', hashed: true }])
})

test('revoked and expired invitations cannot create even partial accounts', async () => {
  const before = await counts()
  const revoked = await issue()
  const expired = await issue()
  expect((await send('POST', '/invitations/' + revoked.invitationId + '/revoke', admin)).statusCode).toBe(204)
  const update = await fixture.owner.query(
    "UPDATE invitations SET expires_at = now() - interval '1 minute' WHERE id = $1", [expired.invitationId],
  )
  expect(update.rowCount).toBe(1)
  for (const { token } of [revoked, expired]) {
    expect((await send('POST', '/invitations/claim', undefined, { ...account(), token })).statusCode).toBe(400)
  }
  expect(await counts()).toEqual(before)
})

test('a duplicate login rolls back both the new space and the invitation claim', async () => {
  const before = await counts()
  const { token } = await issue()
  const claim = (login: string) => send('POST', '/invitations/claim', undefined, { login, password: password(), token })
  expect((await claim(fixture.admin.login.toUpperCase())).statusCode).toBe(400)
  expect(await counts()).toEqual(before)
  expect((await claim(account().login)).statusCode).toBe(201)
  expect(await counts()).toEqual(before.map(n => n + 1))
})

test('only the owner can list and revoke their other device, logout invalidates the remaining cookie', async () => {
  const { first, credentials } = await guest()
  const second = await login(credentials)
  const list = await devices(first)
  expect(list.length).toBe(2)
  const target = list.find(device => !device.current)!.id
  expect((await devices(second)).find(device => device.current)!.id).toBe(target)
  expect((await devices(admin)).some(item => list.some(device => device.id === item.id))).toBe(false)
  const path = '/sessions/' + target + '/revoke'
  for (const id of [target, randomUUID()]) {
    const denied = await send('POST', '/sessions/' + id + '/revoke', admin)
    expect(denied.statusCode).toBe(404)
    expect(denied.body.includes(target) || denied.body.includes(first.identity.userId)).toBe(false)
  }
  expect((await send('GET', '/session', second)).statusCode).toBe(200)
  expect((await send('POST', path, first)).statusCode).toBe(204)
  expect((await send('GET', '/session', second)).statusCode).toBe(401)
  expect((await send('POST', '/sessions/logout', first)).statusCode).toBe(204)
  expect((await send('GET', '/session', first)).statusCode).toBe(401)
})

test('an expired session cannot be used for reads or changes', async () => {
  const { first } = await guest()
  const expired = await fixture.owner.query(
    "UPDATE sessions SET expires_at = now() - interval '1 minute' WHERE user_id = $1", [first.identity.userId],
  )
  expect(expired.rowCount).toBe(1)
  expect((await send('GET', '/sessions', first)).statusCode).toBe(401)
  expect((await send('POST', '/invitations', first, {})).statusCode).toBe(401)
})

test('changing the password expires every session of that user only', async () => {
  const { first, credentials } = await guest()
  const second = await login(credentials)
  const newPassword = password()
  const change = { oldPassword: credentials.password, newPassword }
  const token = await issueReset(fixture.owner, credentials.login)
  expect((await send('POST', '/password/change', { ...first, csrf: '' }, change)).statusCode).toBe(403)
  expect((await send('POST', '/password/change', first, { ...change, oldPassword: password() })).statusCode).toBe(403)
  expect((await send('POST', '/password/change', first, change)).statusCode).toBe(204)
  expect((await send('POST', '/password/reset', undefined, { token, newPassword: password() })).statusCode).toBe(400)
  for (const browser of [first, second]) expect((await send('GET', '/session', browser)).statusCode).toBe(401)
  expect((await send('POST', '/sessions', undefined, credentials)).statusCode).toBe(401)
  const fresh = await login({ login: credentials.login, password: newPassword })
  expect(fresh.identity).toEqual(first.identity)
  expect((await send('GET', '/session', admin)).statusCode).toBe(200)
})

test('replaced or expired reset tokens leave the account and current cookie intact', async () => {
  const { first, credentials } = await guest()
  const old = await issueReset(fixture.owner, credentials.login)
  const current = await issueReset(fixture.owner, credentials.login)
  const reset = (token: string) => send('POST', '/password/reset', undefined, { token, newPassword: password() })
  expect((await reset(old)).statusCode).toBe(400)
  const expired = await fixture.owner.query(
    "UPDATE reset_tokens SET expires_at = now() - interval '1 minute' WHERE user_id = $1 AND used_at IS NULL",
    [first.identity.userId],
  )
  expect(expired.rowCount).toBe(1)
  expect((await reset(current)).statusCode).toBe(400)
  expect((await send('GET', '/session', first)).statusCode).toBe(200)
  expect((await login(credentials)).identity).toEqual(first.identity)
})

test('reset tokens are single use under concurrent submission and credentials stay out of stored rows', async () => {
  const { first, credentials } = await guest()
  const second = await login(credentials)
  const invitation = await issue()
  const token = await issueReset(fixture.owner, credentials.login)
  const { rows } = await fixture.owner.query(`
    SELECT EXISTS (
      SELECT FROM (
        SELECT to_jsonb(u)::text AS content FROM users u
        UNION ALL SELECT to_jsonb(s)::text FROM sessions s
        UNION ALL SELECT to_jsonb(i)::text FROM invitations i
        UNION ALL SELECT to_jsonb(t)::text FROM reset_tokens t
      ) stored, unnest($1::text[]) AS secrets(secret)
      WHERE strpos(content, secret) > 0
    ) AS leaked`, [[credentials.password, first.cookie.split('=')[1], invitation.token, token]])
  expect(rows).toEqual([{ leaked: false }])
  const reset = (newPassword: string, origin?: string) =>
    send('POST', '/password/reset', undefined, { token, newPassword }, origin)
  expect((await reset(password(), foreign)).statusCode).toBe(403)
  const candidates = [password(), password()]
  const results = await Promise.all(candidates.map(candidate => reset(candidate)))
  expect(results.map(r => r.statusCode).sort()).toEqual([204, 400])
  expect((await reset(password())).statusCode).toBe(400)
  for (const browser of [first, second]) expect((await send('GET', '/session', browser)).statusCode).toBe(401)
  expect((await send('POST', '/sessions', undefined, credentials)).statusCode).toBe(401)
  const winner = results.findIndex(response => response.statusCode === 204)
  const fresh = await login({ login: credentials.login, password: candidates[winner]! })
  expect(fresh.identity).toEqual(first.identity)
  expect((await send('GET', '/session', admin)).statusCode).toBe(200)
})

test('login attempts are throttled before a valid password can open another session', async () => {
  const credentials = account()
  for (let attempt = 0; attempt < 20; attempt++) {
    expect((await send('POST', '/sessions', undefined, credentials)).statusCode).toBe(401)
  }
  const limited = await send('POST', '/sessions', undefined, fixture.admin)
  expect(limited.statusCode).toBe(429)
  expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0)
  expect((await send('GET', '/session', admin)).statusCode).toBe(200)
})

async function readPreferences(browser: Browser) {
  const response = await send('GET', '/preferences', browser)
  expect(response.statusCode).toBe(200)
  const prefs = response.json<Preferences>()
  expect(validPrefs(prefs)).toBe(true)
  return prefs
}

const patch = (browser: Browser, edit: EditPreferences, key: string = randomUUID()) =>
  send('PATCH', '/preferences', browser, edit, fixture.origin, key)

test('bound preference client verifies a real conflict, replay and replacement of the browser cookie', async () => {
  const { first, credentials } = await guest()
  const second = await login(credentials)
  let active = first
  const client = createSessionClient(async (url, init) => {
    const headers = Object.fromEntries(new Headers(init?.headers).entries())
    const response = await fixture.app.inject({
      url: String(url), method: init?.method === 'PATCH' ? 'PATCH' : 'GET',
      headers: { ...headers, origin: fixture.origin, cookie: active.cookie },
      ...(typeof init?.body === 'string' ? { payload: init.body } : {}),
    })
    const token = response.headers['x-csrf-token']
    return new Response(response.body, {
      status: response.statusCode, headers: typeof token === 'string' ? { 'x-csrf-token': token } : {},
    })
  })
  const account = await client.current()
  const bound = client.bindPreferences(account)
  const initial = await bound.read()
  const edit = { baseVersion: initial.version, home: 'library' } as const
  const key = randomUUID()
  const saved = await bound.save(edit, key)
  expect(await bound.save(edit, key)).toEqual(saved)
  const remote = await patch(second, { baseVersion: saved.version, pins: ['inbox'] })
  expect(remote.statusCode).toBe(200)
  const current = remote.json<Preferences>()
  const pending = bound.save({ baseVersion: saved.version, home: 'find' }, randomUUID())
  await expect(pending).rejects.toMatchObject({
    code: 'VERSION_CONFLICT', details: { baseVersion: saved.version, currentVersion: current.version, current },
  })
  await expect(bound.save(edit, key)).rejects.toMatchObject({ code: 'STALE_RESPONSE' })
  expect(await bound.read()).toEqual(current)
  const before = await readPreferences(admin)
  active = admin
  // Mismatched cookie and CSRF token: writes are forbidden, reads expire the old binding.
  await expect(bound.save({ baseVersion: before.version, pins: ['foreign'] }, randomUUID()))
    .rejects.toMatchObject({ status: 403, code: 'FORBIDDEN', details: undefined })
  await expect(bound.read()).rejects.toMatchObject({ status: 401, code: 'SESSION_EXPIRED', details: undefined })
  await expect(bound.read()).rejects.toMatchObject({ code: 'STALE_SESSION' })
  await expect(client.current()).rejects.toMatchObject({ code: 'SESSION_LOCKED' })
  expect(await readPreferences(admin)).toEqual(before)
})

test('preferences reject missing keys, absent CSRF and undeployed models without modifying the account', async () => {
  const { first } = await guest()
  const before = await readPreferences(first)
  const edit = { baseVersion: before.version, pins: ['synth'] }
  expect((await send('PATCH', '/preferences', first, edit)).statusCode).toBe(400)
  expect((await patch({ ...first, csrf: '' }, edit)).statusCode).toBe(403)
  for (const extra of [{ textModelId: 'absent' }, { visionModelId: 'absent' }, { aiEnabled: true }]) {
    const failure = await patch(first, { ...edit, ...extra })
    expect(failure.statusCode).toBe(400)
    expect(failure.json<{ error: { code: string } }>().error.code === 'INVALID_INPUT').toBe(true)
  }
  expect(await readPreferences(first)).toEqual(before)
})

test('preference updates serialize across browsers and replay by space before comparing versions', async () => {
  const { first, credentials } = await guest()
  const second = await login(credentials)
  const { first: other } = await guest()
  const initial = await readPreferences(first)
  const edits: EditPreferences[] = [
    { baseVersion: initial.version, home: 'library', pins: ['sample A'] },
    { baseVersion: initial.version, home: 'find', pins: ['sample B'] },
  ]
  const keys = [randomUUID(), randomUUID()]
  const results = await Promise.all([patch(first, edits[0]!, keys[0]), patch(second, edits[1]!, keys[1])])
  expect(results.map(r => r.statusCode).sort()).toEqual([200, 409])
  const winner = results.findIndex(r => r.statusCode === 200)
  const conflict = results[1 - winner]!.json<{ error: { code: string, details: { currentVersion: number } } }>()
  expect(conflict.error.code === 'VERSION_CONFLICT').toBe(true)
  expect(conflict.error.details).toMatchObject({ base: initial })
  expect(conflict.error.details.currentVersion).toBe(initial.version + 1)
  const saved = await readPreferences(second)
  const { home, pins, baseVersion } = edits[winner]!
  expect(saved).toEqual({ ...initial, version: baseVersion + 1, home, pins })
  const replay = await patch(second, edits[winner]!, keys[winner])
  expect(replay.statusCode).toBe(200)
  const replayed = replay.json<Preferences>()
  expect(validPrefs(replayed)).toBe(true)
  expect(replayed).toEqual(saved)
  const reused = await patch(first, edits[1 - winner]!, keys[winner])
  expect(reused.statusCode).toBe(409)
  expect(reused.json<{ error: { code: string } }>().error.code === 'OPERATION_REUSED').toBe(true)
  expect(await readPreferences(other)).toEqual(initial)
  expect((await patch(other, edits[1 - winner]!, keys[winner])).statusCode).toBe(200)
  expect((await readPreferences(other)).pins).toEqual(edits[1 - winner]!.pins)
  expect(await readPreferences(first)).toEqual(saved)
})

test('real TLS requires trust, binds CSRF on reads across account changes and rejects mixed credentials', async () => {
  const tls = localTls('test')
  const port = cluster('test').defaultPort === 55431 ? 18441 : 18442
  const origin = 'https://localhost:' + port
  const options = { pool: fixture.pool, origin, limits: fixture.limits }
  const api = secureApi(options, tls)
  try {
    await api.listen({ host: '127.0.0.1', port })
    await expect(testClient(origin).send('GET', '/session')).rejects.toMatchObject({
      code: 'DEPTH_ZERO_SELF_SIGNED_CERT',
    })
    const { alpha, beta, first, second } = await pairedAccounts(origin, tls.cert, fixture.admin)
    expect(first.spaceId).not.toBe(second.spaceId)
    expect(first.canInvite).toBe(true)
    expect(second.canInvite).toBe(false)
    expect((await alpha.send('GET', '/preferences')).status).toBe(200)
    expect((await beta.send('GET', '/preferences', undefined, alpha.binding())).status).toBe(401)
    expect((await beta.send('GET', '/session', undefined, beta.binding(), 'invalid')).status).toBe(403)
    expect((await beta.send('GET', '/session')).status).toBe(200)
    expect((await alpha.send('POST', '/sessions/logout')).status).toBe(204)
    expect((await alpha.send('GET', '/session')).status).toBe(401)
    expect((await beta.send('GET', '/session')).status).toBe(200)
  } finally {
    await api.close()
  }
})
