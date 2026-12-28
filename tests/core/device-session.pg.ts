import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Ajv } from 'ajv'
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest'
import { session, type Session, type SourceReceipt } from '../../contracts/core.ts'
import {
  deviceReceipt, sessionList, type DeviceReceipt, type InvitationReceipt, type SessionList,
} from '../../contracts/identity.ts'
import { sourceFixture } from './source-fixture.ts'

const ajv = new Ajv()
const validReceipt = ajv.compile<DeviceReceipt>(deviceReceipt)
const validSession = ajv.compile<Session>(session)
const validList = ajv.compile<SessionList>(sessionList)
const bearer = (token: string) => ({ authorization: 'Bearer ' + token })
let fixture: Awaited<ReturnType<typeof sourceFixture>>
let client = 0
beforeAll(async () => { fixture = await sourceFixture() })
beforeEach(() => { client++ })
afterAll(async () => { await fixture?.close() })

type Headers = Record<string, string>
function web(browser = fixture.alpha) {
  return { origin: fixture.origin, cookie: browser.cookie, 'x-csrf-token': browser.csrf }
}

async function send(method: 'GET' | 'POST' | 'PUT', path: string, headers: Headers, status: number, payload?: object) {
  const response = await fixture.app.inject({
    method, url: '/api/v1' + path, headers, remoteAddress: '192.0.2.' + client,
    ...(payload ? { payload } : {}),
  })
  const where = method + ' ' + path
  expect(response.statusCode, where).toBe(status)
  expect(response.headers['cache-control'], where).toBe('no-store')
  if (path === '/device-sessions' || headers.authorization !== undefined) {
    expect(response.cookies.length, where).toBe(0)
    expect(response.headers['x-csrf-token'] === undefined, where).toBe(true)
  }
  // Keep credentials out of assertion diagnostics even if the API echoes one by mistake.
  const secrets = [headers.authorization?.split(' ')[1], headers.cookie?.split('=')[1], headers['x-csrf-token']]
  for (const [key, value] of Object.entries(payload ?? {})) {
    if (/password|token/i.test(key) && typeof value === 'string') secrets.push(value)
  }
  expect(secrets.some(value => value && response.body.includes(value)), where).toBe(false)
  if (status >= 400) {
    const { error } = response.json<{ error: { code: string } }>()
    expect(typeof error?.code, where).toBe('string')
    expect(response.body.includes('"token"') || response.body.includes('"session"'), where).toBe(false)
    if (status === 401) expect(error.code === 'SESSION_EXPIRED', where).toBe(true)
  }
  return response
}

async function signIn(credentials = fixture.admin) {
  const reply = await send('POST', '/device-sessions', {}, 201, credentials)
  const result = reply.json<DeviceReceipt>()
  expect(validReceipt(result)).toBe(true)
  expect(Date.parse(result.expiresAt)).toBeGreaterThan(Date.now())
  return result
}

async function current(headers: Headers) {
  const response = await send('GET', '/session', headers, 200)
  const view = response.json<Session>()
  expect(validSession(view)).toBe(true)
  return view
}

async function sessions(headers: Headers) {
  const reply = await send('GET', '/sessions', headers, 200)
  const list = reply.json<SessionList>()
  expect(validList(list)).toBe(true)
  expect(list.items.filter(item => item.current).length).toBe(1)
  return list.items
}

async function newGuest() {
  const credentials = { login: 'lab-' + randomUUID(), password: randomUUID() }
  const invite = await send('POST', '/invitations', web(), 201, {})
  const { token } = invite.json<InvitationReceipt>()
  const claim = await send('POST', '/invitations/claim', { origin: fixture.origin }, 201, { ...credentials, token })
  const cookie = claim.cookies[0]!
  const browser = web({
    cookie: cookie.name + '=' + cookie.value, csrf: String(claim.headers['x-csrf-token']),
    spaceId: claim.json<Session>().spaceId,
  })
  return { credentials, browser }
}

test('device login rejects browser headers and preexisting authorization before issuing any session', async () => {
  const { alpha, origin, admin } = fixture
  const before = await sessions(web())
  const blocked: Headers[] = [
    { origin }, { origin: 'https://foreign.invalid' }, { origin: 'null' }, { cookie: alpha.cookie },
    { cookie: 'other=1' }, { 'sec-fetch-site': 'same-origin' }, { 'sec-fetch-site': 'cross-site' },
    { referer: origin + '/' }, { 'sec-fetch-mode': 'cors' }, { 'x-csrf-token': alpha.csrf },
    bearer(randomBytes(32).toString('base64url')),
  ]
  for (const headers of blocked) await send('POST', '/device-sessions', headers, 403, admin)
  await send('POST', '/device-sessions', {}, 401, { ...admin, password: randomUUID() })
  expect(await sessions(web())).toEqual(before)
})

test('device login throttles repeated failures even when the next password is valid', async () => {
  const before = await sessions(web())
  const bad = { ...fixture.admin, password: randomUUID() }
  for (let i = 0; i < 20; i++) await send('POST', '/device-sessions', {}, 401, bad)
  const response = await send('POST', '/device-sessions', {}, 429, fixture.admin)
  expect(Number(response.headers['retry-after'])).toBeGreaterThan(0)
  expect(await sessions(web())).toEqual(before)
})

test('a device has the web account identity but only a token digest is kept in PostgreSQL', async () => {
  const { token, session: view, expiresAt } = await signIn()
  const native = bearer(token)
  expect(view).toEqual(await current(web()))
  expect(await current(native)).toEqual(view)
  const list = await sessions(native)
  const device = list.find(item => item.current)!
  expect(device.kind).toBe('device')
  expect(device.expiresAt).toBe(expiresAt)
  expect(list.some(item => !item.current && item.kind === 'web')).toBe(true)
  const { rows } = await fixture.owner.query<{ token_hash: string, stored: string }>(
    "SELECT token_hash, to_jsonb(s)::text AS stored FROM sessions s WHERE id=$1 AND user_id=$2 AND kind='device'",
    [device.id, view.userId],
  )
  expect(rows.length).toBe(1)
  expect(rows[0]!.stored.includes(token)).toBe(false)
  expect(rows[0]!.token_hash === createHash('sha256').update(token).digest('hex')).toBe(true)
})

test('web cookies and bearer tokens cannot be exchanged, mixed or used to skip web CSRF', async () => {
  const { token } = await signIn()
  const native = bearer(token)
  const { origin, alpha, beta } = fixture
  const [name, cookieValue] = alpha.cookie.split('=')
  await send('GET', '/session', bearer(cookieValue!), 401)
  await send('GET', '/session', { origin, cookie: name + '=' + token }, 401)
  await send('GET', '/session', bearer(randomBytes(32).toString('base64url')), 401)
  await send('GET', '/session', bearer('malformed'), 401)
  await send('POST', '/sessions', native, 403, fixture.admin)
  const mixed: Headers[] = [
    { ...native, ...web() }, { ...native, cookie: beta.cookie }, { ...native, origin },
    { ...native, 'sec-fetch-site': 'same-origin' }, { ...native, 'x-csrf-token': alpha.csrf },
  ]
  for (const headers of mixed) await send('GET', '/session', headers, 403)
  await send('POST', '/sessions/logout', { ...native, cookie: beta.cookie }, 403)
  await send('POST', '/sessions/logout', { origin, cookie: alpha.cookie }, 403)
  await send('POST', '/sessions/logout', { ...web(), 'x-csrf-token': beta.csrf }, 403)
  await send('POST', '/sessions/logout', { cookie: alpha.cookie, 'x-csrf-token': alpha.csrf }, 403)
  expect((await current(native)).spaceId).toBe(alpha.spaceId)
  expect((await current(web())).spaceId).toBe(alpha.spaceId)
  expect((await current(web(beta))).spaceId).toBe(beta.spaceId)
})

test('web revocation immediately blocks device reads and writes, including replay', async () => {
  const native = bearer((await signIn()).token)
  const device = (await sessions(native)).find(item => item.current)!
  const path = '/sessions/' + device.id + '/revoke'
  const post = { ...native, 'idempotency-key': randomUUID() }
  const payload = { kind: 'text', text: '合成记录：等待核验' }
  await send('POST', '/sources', post, 201, payload)
  await send('POST', path, web(fixture.beta), 404)
  expect((await sessions(web())).some(item => item.id === device.id && !item.current)).toBe(true)
  await send('POST', path, web(), 204)
  await send('GET', '/session', native, 401)
  await send('POST', '/sources', post, 401, payload)
  expect((await sessions(web())).some(item => item.id === device.id)).toBe(false)
})

test('an expired device is denied without expiring its sibling, logout invalidates that sibling', async () => {
  const first = bearer((await signIn()).token)
  const second = bearer((await signIn()).token)
  const device = (await sessions(first)).find(item => item.current)!
  const update = await fixture.owner.query(
    "UPDATE sessions SET expires_at=now()-interval '1 minute' WHERE id=$1 AND kind='device'", [device.id],
  )
  expect(update.rowCount).toBe(1)
  await send('GET', '/sessions', first, 401)
  await send('GET', '/session', first, 401)
  expect((await sessions(second)).some(item => item.id === device.id)).toBe(false)
  await send('POST', '/sessions/logout', second, 204)
  await send('GET', '/session', second, 401)
  expect((await current(web())).spaceId).toBe(fixture.alpha.spaceId)
})

test('native upload is readable on the same web account but inaccessible after switching accounts', async () => {
  const native = bearer((await signIn()).token)
  const bytes = Buffer.from([0, 255, 13, 10, 1])
  const manifest = {
    kind: 'managed', files: [{
      localFileId: randomUUID(), name: '合成记录.bin', mediaType: 'application/octet-stream',
      sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length,
    }],
  }
  const key = { 'idempotency-key': randomUUID() }
  const created = await send('POST', '/sources', { ...native, ...key }, 201, manifest)
  const { sourceId, files } = created.json<SourceReceipt>()
  const file = '/files/' + files[0]!.fileId
  const source = '/sources/' + sourceId
  const upload = { ...native, 'idempotency-key': randomUUID(), 'content-type': 'application/octet-stream' }
  const verified = await send('PUT', source + file, upload, 200, bytes)
  expect(verified.json<SourceReceipt>().files[0]!.state).toBe('verified')
  const replay = await send('POST', '/sources', { ...web(), ...key }, 201, manifest)
  expect(replay.json<SourceReceipt>().sourceId).toBe(sourceId)
  const receipt = await send('GET', source + '/receipt', web(), 200)
  expect(receipt.json<SourceReceipt>()).toEqual(verified.json<SourceReceipt>())
  expect((await send('GET', file + '/content', web(), 200)).rawPayload).toEqual(bytes)
  await send('POST', '/sessions/logout', native, 204)
  const { credentials } = await newGuest()
  const other = bearer((await signIn(credentials)).token)
  expect((await current(other)).spaceId).not.toBe(fixture.alpha.spaceId)
  for (const path of [source, source + '/receipt', file + '/content']) {
    await send('GET', path, native, 401)
    await send('GET', path, other, 404)
  }
  expect((await send('GET', file + '/content', web(), 200)).rawPayload).toEqual(bytes)
})

test('a device can revoke its own other session and a password change locks both clients', async () => {
  const { browser, credentials } = await newGuest()
  const first = bearer((await signIn(credentials)).token)
  const second = bearer((await signIn(credentials)).token)
  const target = (await sessions(second)).find(item => item.current)!
  await send('POST', '/sessions/' + target.id + '/revoke', first, 204)
  await send('GET', '/session', second, 401)
  const newPassword = randomUUID()
  await send('POST', '/password/change', first, 204, { oldPassword: credentials.password, newPassword })
  await send('GET', '/session', first, 401)
  await send('GET', '/session', browser, 401)
  await send('POST', '/device-sessions', {}, 401, credentials)
  const fresh = await signIn({ login: credentials.login, password: newPassword })
  expect(fresh.session.canInvite).toBe(false)
  expect((await current(web())).spaceId).toBe(fixture.alpha.spaceId)
})
