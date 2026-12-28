import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import type { Session } from '../../contracts/core.ts'
import type { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
export type App = Fixture['app']
export type Actor = Fixture['alpha']
export type Send = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, status: number,
  payload?: object) => Promise<{ json<T>(): T, rawPayload: Buffer }>
export const origin = 'https://localhost:8443'
export const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

// These actors exist only in the disposable databases. Keep the request,
// response body and browser state out of assertion messages.
export function transport(app: App, actor: Actor): Send {
  return async (method, path, status, payload) => {
    const write = method !== 'GET' && path !== '/search'
    const reply = await app.inject({
      method, url: '/api/v1' + path, ...(payload && { payload }),
      headers: {
        origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
        ...(write && { 'idempotency-key': randomUUID() }),
        ...(Buffer.isBuffer(payload) && {
          'content-type': 'application/octet-stream', 'content-length': String(payload.length),
          ...(path === '/restores/validate' && { 'x-backup-sha256': digest(payload) }),
        }),
      },
    })
    assert.equal(reply.statusCode, status, method + ' ' + path.split('/')[1] + ' returned ' + reply.statusCode)
    assert.equal(reply.headers['cache-control'], 'no-store')
    if (status === 404) assert.equal(reply.json().error.code, 'NOT_FOUND')
    return reply
  }
}

export async function signIn(app: App, user: { login: string, password: string }, spaceId: string): Promise<Actor> {
  const reply = await app.inject({ method: 'POST', url: '/api/v1/sessions', headers: { origin }, payload: user })
  assert.equal(reply.statusCode, 200)
  const session = reply.json<Session>()
  assert(session.spaceId === spaceId && session.aiEnabled === false && !session.canInvite)
  const cookie = reply.cookies[0]!
  assert(cookie.value && reply.headers['x-csrf-token'])
  return { spaceId, cookie: cookie.name + '=' + cookie.value, csrf: String(reply.headers['x-csrf-token']) }
}
