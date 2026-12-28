// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest'
import { authorizeWeb } from './web-access.ts'

afterEach(() => vi.unstubAllGlobals())

async function grant() {
  const instanceId = crypto.randomUUID()
  const session = {
    userId: crypto.randomUUID(), spaceId: crypto.randomUUID(), aiEnabled: false,
    canInvite: false, promptBytes: 1024, maxFileBytes: 2048,
  }
  const credentials = { token: 'x'.repeat(43), login: 'synthetic.user', password: crypto.randomUUID() }
  const fetcher = vi.fn()
    .mockResolvedValueOnce(new Response(instanceId))
    .mockResolvedValueOnce(Response.json(session, { status: 201, headers: { 'X-CSRF-Token': 'synthetic' } }))
  vi.stubGlobal('fetch', fetcher)
  vi.stubGlobal('navigator', { locks: { request: async (_: string, action: () => unknown) => { await Promise.resolve(); return action() } } })
  const switchOwner = vi.fn(async () => true)
  const db: Parameters<typeof authorizeWeb>[0] = {
    active: async () => null, switchOwner, close: vi.fn(), refreshPolicy: vi.fn(), offlineAccount: vi.fn(),
    save: vi.fn(), load: vi.fn(), list: vi.fn(), pinReference: vi.fn(), pinNote: vi.fn(), retryDeadline: vi.fn(),
    prepareClear: vi.fn(), sendSources: vi.fn(), listPending: vi.fn(), resumePending: vi.fn(),
  }
  const access = await authorizeWeb(db, vi.fn(), credentials)
  if (!access) throw new Error('Expected authorized access')
  return { access, fetcher, session, credentials, switchOwner, instanceId }
}

test('the claim response grants the new owner access without a second login or saved secrets', async () => {
  const { access, fetcher, session, credentials, switchOwner, instanceId } = await grant()
  try {
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(fetcher).toHaveBeenLastCalledWith('/api/v1/invitations/claim', expect.objectContaining({
      method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    }))
    expect(JSON.parse(fetcher.mock.calls[1]![1].body)).toEqual(credentials)
    expect(access?.account).toEqual(session)
    expect(switchOwner).toHaveBeenCalledExactlyOnceWith(null, {
      instanceId, userId: session.userId, spaceId: session.spaceId, generation: expect.any(String),
    }, session)
  } finally {
    access?.close()
  }
})

test('a tab locked before the clear transaction cannot claim local completion', async () => {
  const { access } = await grant()
  const clear = vi.fn(async () => true)
  const logout = access.logout(clear)
  access.close()
  expect(await logout).toBe('unchanged')
  expect(await access.logout(clear)).toBe('unchanged')
  expect(clear).not.toHaveBeenCalled()
})

test('a completed local clear is distinct from unconfirmed server revocation', async () => {
  const { access, fetcher } = await grant()
  const clear = vi.fn(async () => true)
  fetcher.mockRejectedValueOnce(new TypeError('Offline'))
  expect(await access.logout(clear)).toBe('local')
  expect(clear).toHaveBeenCalledOnce()
  expect(access.signal.aborted).toBe(true)
})
