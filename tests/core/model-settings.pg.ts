import { randomBytes, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { Session } from '../../contracts/core.ts'
import type {
  DeviceReceipt, EditPreferences, InvitationReceipt, Preferences, SessionList,
} from '../../contracts/identity.ts'
import { createServer } from '../../server/src/app.ts'
import { createDeployments } from '../../server/src/ai/deployments.ts'
import { identityRoutes } from '../../server/src/identity/routes.ts'
import { identityFixture } from './identity-fixture.ts'

const items = [
  { modelId: 'text.a', service: '合成服务', name: '文字', text: true, vision: false },
  { modelId: 'image.b', service: '合成服务', name: '图片', text: false, vision: true },
  { modelId: 'both.c', service: '合成服务', name: '图文', text: true, vision: true },
]
const revision = 'internal-only-01'
let calls = 0
const app = createServer()
let fixture: Awaited<ReturnType<typeof identityFixture>>
type Headers = Record<string, string>
let admin: Headers

// Two hosts see the same persisted account, but only one has configured models.
beforeAll(async () => {
  fixture = await identityFixture()
  const { pool, origin, limits } = fixture
  const deployments = createDeployments(items.map(model => ({
    model, revision, adapter: async () => { calls++; throw new Error('UNEXPECTED_MODEL_CALL') },
  })))
  await app.register(identityRoutes, { prefix: '/api/v1', pool, origin, limits, deployments })
  await app.ready()
  admin = await establish('/sessions', fixture.admin, 200)
})

afterAll(async () => {
  await app.close()
  await fixture?.close()
  expect(calls).toBe(0)
})

async function send(host: typeof app, method: 'GET' | 'POST' | 'PATCH', path: string,
  headers: Headers, status: number, payload?: object) {
  const reply = await host.inject({
    method, url: '/api/v1' + path, headers, ...(payload ? { payload } : {}),
  })
  expect(reply.statusCode, method + ' ' + path).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  const privateValues = [revision, headers.authorization?.slice(7), headers.cookie?.split('=')[1],
    headers['x-csrf-token'], fixture.admin.password]
  expect(privateValues.some(v => v && reply.body.includes(v))).toBe(false)
  return reply
}

async function establish(path: string, payload: object, status: number): Promise<Headers> {
  const origin = fixture.origin
  const reply = await send(app, 'POST', path, { origin }, status, payload)
  const cookie = reply.cookies[0]!
  const csrf = reply.headers['x-csrf-token']
  expect(typeof csrf === 'string' && csrf.length > 0).toBe(true)
  return { origin, cookie: cookie.name + '=' + cookie.value, 'x-csrf-token': String(csrf) }
}

async function guest() {
  const invitation = await send(app, 'POST', '/invitations', admin, 201, {})
  const credentials = { login: 'synthetic-' + randomUUID(), password: randomBytes(20).toString('hex') }
  const headers = await establish('/invitations/claim',
    { ...credentials, token: invitation.json<InvitationReceipt>().token }, 201)
  return { credentials, headers }
}

async function read(headers: Headers, host = app) {
  return (await send(host, 'GET', '/preferences', headers, 200)).json<Preferences>()
}

async function enabled(headers: Headers, host = app) {
  return (await send(host, 'GET', '/session', headers, 200)).json<Session>().aiEnabled
}

function patch(headers: Headers, payload: EditPreferences, status = 200, key = randomUUID(), host = app) {
  return send(host, 'PATCH', '/preferences', { ...headers, 'idempotency-key': key }, status, payload)
}

test('catalog requires a valid session, exposes only public model capabilities and makes no calls', async () => {
  const { headers } = await guest()
  const anonymous = await send(app, 'GET', '/models', {}, 401)
  expect(anonymous.body.includes('text.a')).toBe(false)
  const stale = { ...headers, 'x-csrf-token': admin['x-csrf-token']! }
  await send(app, 'GET', '/models', stale, 401)
  expect((await send(app, 'GET', '/models', headers, 200)).json()).toStrictEqual({ items })
  expect((await send(fixture.app, 'GET', '/models', headers, 200)).json()).toStrictEqual({ items: [] })
})

test('unknown models, mismatched capabilities and enabling without a model fail atomically', async () => {
  const { headers } = await guest()
  const initial = await read(headers)
  expect(initial).toMatchObject({ aiEnabled: false, textModelId: null, visionModelId: null })
  const baseVersion = initial.version
  for (const edit of [
    { aiEnabled: true }, { textModelId: 'image.b' }, { visionModelId: 'text.a' },
    { aiEnabled: true, textModelId: 'text.a', visionModelId: 'unknown' },
    { aiEnabled: false, textModelId: 'https://synthetic.invalid' },
  ]) {
    const reply = await patch(headers, { baseVersion, home: 'find', ...edit }, 400)
    expect(reply.json()).toMatchObject({ error: { code: 'INVALID_INPUT' } })
  }
  await patch(headers, { baseVersion, aiEnabled: true, textModelId: 'text.a' }, 400, randomUUID(), fixture.app)
  expect(await read(headers)).toStrictEqual(initial)
  expect(await enabled(headers)).toBe(false)
})

test('concurrent model removals conflict before validating a patch against a different baseline', async () => {
  const { headers } = await guest()
  const initial = await read(headers)
  const base = (await patch(headers, {
    baseVersion: initial.version, aiEnabled: true, textModelId: 'text.a', visionModelId: 'image.b',
  })).json<Preferences>()
  const current = (await patch(headers, { baseVersion: base.version, visionModelId: null })).json<Preferences>()
  const stale = { baseVersion: base.version, textModelId: null }
  const key = randomUUID()
  const result = await patch(headers, stale, 409, key)
  expect(result.json()).toMatchObject({ error: { code: 'VERSION_CONFLICT', details: {
    base, current, currentVersion: current.version, baseVersion: base.version,
  } } })
  expect(await read(headers)).toStrictEqual(current)
  await patch(headers, { ...stale, baseVersion: current.version }, 400)
  expect(await read(headers)).toStrictEqual(current)
  const disabled = (await patch(headers, { baseVersion: current.version, aiEnabled: false }, 200, key)).json<Preferences>()
  expect(disabled.aiEnabled).toBe(false)
  expect((await patch(headers, stale, 409, key)).json().error.code).toBe('OPERATION_REUSED')
  expect(await read(headers)).toStrictEqual(disabled)
})

test('model choices are per account, partial edits preserve them and a replay cannot undo opt-out', async () => {
  const { headers: first } = await guest()
  const { headers: second } = await guest()
  const initial = await read(first)
  expect(await read(second)).toStrictEqual(initial)
  const key = randomUUID()
  const edit = { baseVersion: initial.version, aiEnabled: true, textModelId: 'text.a' }
  const saved = (await patch(first, edit, 200, key)).json<Preferences>()
  expect(saved).toStrictEqual({ ...initial, version: initial.version + 1, aiEnabled: true, textModelId: 'text.a' })
  expect(await enabled(first)).toBe(true)
  expect(await enabled(second)).toBe(false)
  await patch(second, { baseVersion: initial.version, aiEnabled: true, visionModelId: 'image.b' }, 200, key)
  expect(await enabled(second)).toBe(true)
  await patch(first, { baseVersion: saved.version, textModelId: null }, 400)
  await patch(first, { baseVersion: saved.version, home: 'find', pins: ['daily'] })
  const next = await read(first)
  expect(next).toStrictEqual({ ...saved, version: saved.version + 1, home: 'find', pins: ['daily'] })
  await patch(first, { baseVersion: next.version, aiEnabled: false })
  expect((await patch(first, edit, 200, key)).json()).toStrictEqual(saved)
  const reused = await patch(first, { ...edit, textModelId: 'both.c' }, 409, key)
  expect(reused.json()).toMatchObject({ error: { code: 'OPERATION_REUSED' } })
  expect(await read(first)).toStrictEqual({ ...next, version: next.version + 1, aiEnabled: false })
  expect(await enabled(first)).toBe(false)
  expect(await read(second)).toStrictEqual({ ...initial, version: initial.version + 1,
    aiEnabled: true, visionModelId: 'image.b' })
})

test('removing a dual-capability deployment preserves the saved version but blocks use and permits disabling', async () => {
  const { headers } = await guest()
  const base = await read(headers)
  await patch(headers, { baseVersion: base.version, textModelId: 'both.c', visionModelId: 'both.c' })
  expect(await enabled(headers)).toBe(false)
  await patch(headers, { baseVersion: base.version + 1, aiEnabled: true })
  const saved = await read(headers)
  expect(saved).toStrictEqual({ ...base, version: base.version + 2, textModelId: 'both.c',
    visionModelId: 'both.c', aiEnabled: true })
  expect(await enabled(headers)).toBe(true)
  expect(await enabled(headers, fixture.app)).toBe(false)
  expect(await read(headers, fixture.app)).toStrictEqual(saved)
  await patch(headers, { baseVersion: saved.version, home: 'library' }, 200, randomUUID(), fixture.app)
  const manual = { ...saved, version: saved.version + 1, home: 'library' }
  expect(await read(headers, fixture.app)).toStrictEqual(manual)
  expect(await enabled(headers, fixture.app)).toBe(false)
  await patch(headers, { baseVersion: manual.version, aiEnabled: false }, 200, randomUUID(), fixture.app)
  const disabled = await read(headers)
  expect(disabled).toStrictEqual({ ...manual, version: manual.version + 1, aiEnabled: false })
  expect(await enabled(headers)).toBe(false)
  await patch(headers, { baseVersion: disabled.version, aiEnabled: true }, 400, randomUUID(), fixture.app)
  expect(await read(headers)).toStrictEqual(disabled)
})

test('native sessions honor account settings and revocation also blocks a formerly valid replay', async () => {
  const { credentials, headers } = await guest()
  const { version } = await read(headers)
  await patch(headers, { baseVersion: version, visionModelId: 'image.b', aiEnabled: true })
  const receipt = (await send(app, 'POST', '/device-sessions', {}, 201, credentials)).json<DeviceReceipt>()
  expect(receipt.session.aiEnabled).toBe(true)
  const device = { authorization: 'Bearer ' + receipt.token }
  expect((await send(app, 'GET', '/models', device, 200)).json()).toStrictEqual({ items })
  expect(await read(device)).toStrictEqual(await read(headers))
  const edit = { baseVersion: version + 1, aiEnabled: false, visionModelId: null }
  const key = randomUUID()
  await patch(device, edit, 200, key)
  expect(await enabled(headers)).toBe(false)
  const list = (await send(app, 'GET', '/sessions', headers, 200)).json<SessionList>()
  const id = list.items.find(item => item.kind === 'device')!.id
  await send(app, 'POST', '/sessions/' + id + '/revoke', admin, 404)
  await send(app, 'GET', '/models', device, 200)
  await send(app, 'POST', '/sessions/' + id + '/revoke', headers, 204)
  await send(app, 'GET', '/models', device, 401)
  await send(app, 'GET', '/preferences', device, 401)
  await patch(device, edit, 401, key)
  expect(await read(headers)).toMatchObject({ version: version + 2, aiEnabled: false, visionModelId: null })
})
