import { Check } from '@sinclair/typebox/value'
import { id, type Credentials } from '../../../contracts/identity.ts'
import type { Session } from '../../../contracts/core.ts'
import { guardPeerExit } from './peer-exit.ts'
import { openOutbox } from '../local/outbox.ts'
import { createTabFence, type Owner } from '../local/tab-fence.ts'
import { createSessionClient, SessionRequestError } from './session-client.ts'

type Store = Awaited<ReturnType<typeof openOutbox>>
const channelName = 'eln.web.session.v1'

async function instanceId() {
  let response: Response
  try {
    response = await fetch('/web-instance', {
      mode: 'same-origin', credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
    })
  } catch {
    throw new SessionRequestError('NETWORK_INTERRUPTED')
  }
  if (!response.ok) throw new Error('INVALID_INSTANCE')
  const value = await response.text()
  if (!Check(id, value)) throw new Error('INVALID_INSTANCE')
  return value
}

function connected(db: Store, owner: Owner, account: Session,
  client: ReturnType<typeof createSessionClient> | undefined, locked: () => void) {
  const channel = new BroadcastChannel(channelName)
  const fence = createTabFence(owner, channel, locked)
  const { signal } = fence
  // Register before releasing the authorization lock, including when React has
  // not yet mounted. Password changes must exclude new and already open tabs.
  let ready: (() => boolean) | undefined
  const checkPeers = guardPeerExit(owner.generation, () => ready?.() ?? false, signal)
  function registerEditor(check: () => boolean) {
    ready = check
    return () => { if (ready === check) ready = undefined }
  }
  async function exclusiveChange(send: () => Promise<void>) {
    return navigator.locks.request(channelName, async () => {
      if (signal.aborted || departing || !await checkPeers(true) || !ready?.()) throw new Error('UNSAVED_CHANGES')
      await send()
    })
  }
  const reconcile = async () => {
    if (signal.aborted) return
    try { fence.reconcile(await db.active()) } catch { fence.close() }
  }
  window.addEventListener('pageshow', reconcile, { signal })
  document.addEventListener('visibilitychange', reconcile, { signal })
  let departing = false
  client?.expirySignal(account).addEventListener('abort', () => {
    // Queue the local tombstone ahead of a cold open. Never sign out an
    // unrelated cookie or replace a newer grant. A full disk can prevent
    // a write, so retry once while the authorization lock is held.
    const revoke = () => db.switchOwner(owner, null)
    void revoke().catch(() => navigator.locks.request(channelName, revoke)).catch(() => {})
    fence.lock()
  }, { signal, once: true })
  signal.addEventListener('abort', () => {
    if (!departing) client?.lock()
    // lock() emits the generation after the synchronous abort.
    queueMicrotask(() => channel.close())
  }, { once: true })

  async function logout(clear?: () => Promise<boolean>): Promise<'unchanged' | 'local' | 'revoked'> {
    if (signal.aborted || departing) return 'unchanged'
    departing = true
    try {
      return await navigator.locks.request(channelName, async () => {
        if (signal.aborted || !await (clear ? clear() : db.switchOwner(owner, null))) {
          client?.lock()
          fence.close()
          return 'unchanged'
        }
        fence.lock()
        // Keep the Web Lock until the Set-Cookie response has settled.
        // Even if revocation fails, a cold start cannot adopt a leftover cookie.
        if (!client) return 'local'
        try { await client.logout(); return 'revoked' } catch { return 'local' }
      })
    } catch (error) {
      departing = false
      throw error
    }
  }

  return { db, owner, account, client, signal, logout, reconcile, checkPeers, registerEditor, exclusiveChange, close: fence.close }
}

export type WebAccess = ReturnType<typeof connected>

// Serialize cookie writers with ownership changes across same-origin tabs.
// Only an explicit online login or invitation claim creates a local grant.
export async function resetWebPassword(db: Store, token: string, newPassword: string) {
  await navigator.locks.request(channelName, async () => {
    if (await db.active()) throw new Error('ACTIVE_IN_ANOTHER_TAB')
    await createSessionClient().request('/password/reset', { method: 'POST', body: { token, newPassword } })
  })
}

export async function authorizeWeb(db: Store, locked: () => void,
  credentials?: Credentials & { token?: string | undefined }): Promise<WebAccess | null> {
  return navigator.locks.request(channelName, async () => {
    const prior = await db.active()
    const client = createSessionClient()
    if (credentials) {
      if (prior) throw new Error('ACTIVE_IN_ANOTHER_TAB')
      const instance = await instanceId()
      const { login, password, token } = credentials
      const account = token === undefined ? await client.login(login, password)
        : await client.request<Session>('/invitations/claim', { method: 'POST', body: { login, password, token } })
      const owner = Object.freeze({ instanceId: instance, generation: crypto.randomUUID(),
        userId: account.userId, spaceId: account.spaceId })
      try {
        if (!await db.switchOwner(null, owner, account)) throw new Error('STALE_SESSION')
      } catch (error) {
        await client.logout().catch(() => {})
        throw error
      }
      return connected(db, owner, account, client, locked)
    }
    if (!prior) return null
    const owner = Object.freeze(prior)
    try {
      if (await instanceId() !== owner.instanceId) throw new Error('INSTANCE_CHANGED')
      const account = await client.current()
      await db.refreshPolicy(owner, account)
      return connected(db, owner, account, client, locked)
    } catch (error) {
      client.lock()
      if (error instanceof SessionRequestError && error.status === 0 && error.code === 'NETWORK_INTERRUPTED') {
        const local = await db.offlineAccount(owner)
        if (local) return connected(db, owner, local, undefined, locked)
      }
      if (await db.switchOwner(owner, null)) {
        const channel = new BroadcastChannel(channelName)
        try { createTabFence(owner, channel, () => {}).lock() } finally { channel.close() }
      }
      throw error
    }
  })
}
