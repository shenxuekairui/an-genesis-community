import { useCallback, useRef, useState } from 'react'
import { Check } from '@sinclair/typebox/value'
import { id, invitationList, invitationReceipt, sessionList, type SessionList } from '../../../contracts/identity.ts'
import type { AccountSectionCallbacks } from '../features/capture/index.ts'
import type { WebAccess } from './web-access.ts'

type Invites = NonNullable<AccountSectionCallbacks['invitations']>

// Mounted once per owner generation. Plaintext belongs only to the receipt in AccountView.
export function useWebAccount(access: WebAccess, changing: (busy: boolean) => void, changed: (confirmed: boolean) => void) {
  const { client, signal, account } = access
  const [invitations, setInvitations] = useState<Invites>()
  const [sessions, setSessions] = useState<SessionList>()
  const inviteRead = useRef(0)
  const sessionRead = useRef(0)

  const online = useCallback(() => {
    signal.throwIfAborted()
    if (!client || !navigator.onLine) throw new Error('NETWORK_INTERRUPTED')
    return client
  }, [client, signal])

  const refresh = useCallback(async () => {
    if (!account.canInvite) throw new Error('FORBIDDEN')
    const seq = ++inviteRead.current
    const result = await online().request('/invitations', { signal })
    if (!Check(invitationList, result)) throw new Error('INVALID_RESPONSE')
    if (!signal.aborted && seq === inviteRead.current) setInvitations(result.items)
  }, [account, online, signal])

  const props: AccountSectionCallbacks = {
    invitations, sessions,
    onRefreshInvitations: refresh,
    async onCreateInvitation(body) {
      if (!account.canInvite) throw new Error('FORBIDDEN')
      const receipt = await online().request('/invitations', { method: 'POST', body, signal })
      if (!Check(invitationReceipt, receipt)) throw new Error('INVALID_RESPONSE')
      const { invitationId: id, expiresAt } = receipt
      inviteRead.current++
      setInvitations(prev => [{ id, expiresAt, status: 'active' }, ...(prev ?? []).filter(row => row.id !== id)])
      return receipt
    },
    async onRevokeInvitation(key) {
      if (!account.canInvite || !Check(id, key)) throw new Error('FORBIDDEN')
      await online().request('/invitations/' + key + '/revoke', { method: 'POST', signal })
      inviteRead.current++
      setInvitations(prev => prev?.map(row => row.id === key ? { ...row, status: 'revoked' } : row))
    },
    async onRefreshSessions() {
      const seq = ++sessionRead.current
      const result = await online().request('/sessions', { signal })
      if (!Check(sessionList, result)) throw new Error('INVALID_RESPONSE')
      if (!signal.aborted && seq === sessionRead.current) setSessions(result)
    },
    async onRevokeSession(key) {
      if (!Check(id, key) || !sessions?.items.some(row => row.id === key && !row.current)) throw new Error('FORBIDDEN')
      await online().request('/sessions/' + key + '/revoke', { method: 'POST', signal })
      sessionRead.current++
      setSessions(prev => prev && { items: prev.items.filter(row => row.id !== key) })
    },
    async onChangePassword(body) {
      const active = online()
      changing(true)
      try {
        await access.exclusiveChange(async () => {
          await active.request('/password/change', { method: 'POST', body, signal })
        })
        changed(true)
      } catch (error) {
        if (!signal.aborted) {
          try { active.expirySignal(account) } catch { changed(false) }
        }
        throw error
      } finally { changing(false) }
    },
  }
  return props
}
