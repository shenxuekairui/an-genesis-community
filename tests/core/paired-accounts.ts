import { randomBytes, randomUUID } from 'node:crypto'
import { request } from 'node:https'
import { buffer, text } from 'node:stream/consumers'
import type { IncomingMessage } from 'node:http'
import type { Credentials, InvitationReceipt } from '../../contracts/identity.ts'
import type { Session } from '../../contracts/core.ts'

export function testClient(origin: string, cert?: Buffer) {
  let cookie = ''
  let csrf = ''
  function exchange<T>(consume: (response: IncomingMessage) => Promise<T>,
    method: string, path: string, body?: object, binding = csrf, bearer?: string) {
    return new Promise<{ status: number, body: T }>((resolve, reject) => {
      const req = request(origin + '/api/v1' + path, {
        method, family: 4, agent: false, ca: cert, rejectUnauthorized: true,
        headers: {
          origin,
          ...(cookie ? { cookie } : {}),
          ...(binding ? { 'X-CSRF-Token': binding } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(bearer ? { authorization: 'Bearer ' + bearer } : {}),
        },
      }, response => {
        const next = response.headers['set-cookie']?.[0]
        if (next) cookie = next.split(';')[0]!
        const token = response.headers['x-csrf-token']
        if (typeof token === 'string') csrf = token
        consume(response).then(data => resolve({ status: response.statusCode!, body: data }), reject)
      })
      req.on('error', reject)
      req.end(body ? JSON.stringify(body) : undefined)
    })
  }
  function send(method: string, path: string, body?: object, binding = csrf, bearer?: string) {
    return exchange(text, method, path, body, binding, bearer)
  }
  return { send, bytes: (path: string) => exchange(buffer, 'GET', path), binding: () => csrf }
}

export async function pairedAccounts(origin: string, cert: Buffer, admin: Credentials) {
  const alpha = testClient(origin, cert)
  const beta = testClient(origin, cert)
  const guest = { login: 'lab-' + randomUUID(), password: randomBytes(24).toString('hex') }
  const login = await alpha.send('POST', '/sessions', admin)
  if (login.status !== 200) throw new Error('Cannot log in to synthetic account')
  const invitation = await alpha.send('POST', '/invitations', {})
  if (invitation.status !== 201) throw new Error('Cannot issue synthetic invitation')
  const { token } = JSON.parse(invitation.body) as InvitationReceipt
  const claim = await beta.send('POST', '/invitations/claim', { ...guest, token })
  if (claim.status !== 201) throw new Error('Cannot claim synthetic invitation')
  return {
    alpha, beta, guest,
    first: JSON.parse(login.body) as Session,
    second: JSON.parse(claim.body) as Session,
  }
}
