import { randomUUID } from 'node:crypto'
import { resetTest } from '../../infra/local/reset.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { identityFixture } from './identity-fixture.ts'
import type { Session } from '../../contracts/core.ts'

export async function sourceFixture(backup?: Parameters<typeof identityFixture>[1]) {
  await resetTest()
  const root = cluster('test').blobs
  const storage = { root, quotaBytes: 16384, freeReserveBytes: 0, maxFileBytes: 8192 }
  const fixture = await identityFixture(storage, backup)
  const { app, origin } = fixture
  async function session(path: string, payload: object) {
    const response = await app.inject({ method: 'POST', url: '/api/v1' + path, headers: { origin }, payload })
    if (response.statusCode >= 300) throw new Error('Synthetic authentication failed')
    const cookie = response.cookies[0]!
    return {
      cookie: cookie.name + '=' + cookie.value,
      csrf: String(response.headers['x-csrf-token']),
      spaceId: response.json<Session>().spaceId,
    }
  }
  try {
    const alpha = await session('/sessions', fixture.admin)
    const response = await app.inject({
      method: 'POST', url: '/api/v1/invitations', headers: { origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf },
      payload: {},
    })
    const beta = await session('/invitations/claim', {
      login: 'test-' + randomUUID(), password: randomUUID(), token: response.json<{ token: string }>().token,
    })
    return { ...fixture, root, storage, alpha, beta }
  } catch (error) {
    await fixture.close()
    throw error
  }
}
