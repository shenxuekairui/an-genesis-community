import { createHash, randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import type { RestoreCompleted, RestoreValidated } from '../../../contracts/recovery.ts'
import { createSessionClient } from './session-client.ts'

const signal = new AbortController().signal
const data = Uint8Array.of(0, 128, 255)
const file = new File([data], 'private.elnbackup')
const counts = { objects: 4, versions: 5, links: 6, files: 1, external: 0 }
const ticket: RestoreValidated = {
  validationId: randomUUID(), expiresAt: new Date(Date.now() + 600000).toISOString(),
  packageBytes: data.length, formatVersion: 'eln-backup/1', valid: true, supportedFormat: true,
  isHandoffPackage: false, targetSpaceEmpty: true, targetExistingCount: 0, counts, externalCount: 0,
  warnings: [], errors: [],
}
const receipt: RestoreCompleted = {
  jobId: randomUUID(), kind: 'restore', state: 'succeeded', stage: 'verified', counts,
  remapped: 5, verifiedFiles: 1, externalToCheck: 0,
}
const created = (body: unknown) => Response.json(body, { status: 201 })

async function bind(...responses: Response[]) {
  const calls: { url: string, init: RequestInit }[] = []
  const client = createSessionClient(async (url, init) => {
    if (url === '/api/v1/session') return Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'alpha' } })
    calls.push({ url: String(url), init: init! })
    return responses.shift()!
  })
  const account = await client.current()
  return { port: client.bindRestore(account), client, account, calls }
}

test('upload measures the original file and only the issuing binding can confirm or replay its ticket', async () => {
  const { port, client, account, calls } = await bind(created(ticket), new Response(null, { status: 503 }), created(receipt))
  const key = randomUUID()
  const value = await port.validate(file, key, signal)
  expect(value).toEqual(ticket)
  expect(Object.isFrozen(value.counts)).toBe(true)
  const upload = calls[0]!
  expect(upload.url).toBe('/api/v1/restores/validate')
  expect(upload.init.body).toBe(file)
  const headers = new Headers(upload.init.headers)
  expect(headers.get('content-type')).toBe('application/octet-stream')
  expect(headers.get('x-backup-sha256')).toBe(createHash('sha256').update(data).digest('hex'))
  expect(headers.get('idempotency-key')).toBe(key)
  expect(headers.get('x-csrf-token')).toBe('alpha')
  const op = randomUUID()
  await expect(port.confirm({ ...value }, op, signal)).rejects.toThrow('INVALID_INPUT')
  await expect(client.bindRestore(account).confirm(value, op, signal)).rejects.toThrow('INVALID_INPUT')
  await expect(port.confirm(value, op, signal)).rejects.toMatchObject({ status: 503 })
  await expect(port.confirm(value, randomUUID(), signal)).rejects.toThrow('INVALID_INPUT')
  await expect(port.confirm(value, op, signal)).resolves.toEqual(receipt)
  expect(calls).toHaveLength(3)
  for (const { url, init } of calls.slice(1)) {
    expect(url).toBe('/api/v1/restores')
    expect(new Headers(init.headers).get('idempotency-key')).toBe(op)
    expect(JSON.parse(String(init.body))).toEqual({ validationId: value.validationId, confirmEmpty: true })
  }
})

test('a refreshed session cannot reuse the previous grant and 401 revokes the active binding', async () => {
  const { port, client, calls } = await bind(created(ticket), new Response(null, { status: 401 }))
  const value = await port.validate(file, randomUUID(), signal)
  const account = await client.current()
  await expect(port.confirm(value, randomUUID(), signal)).rejects.toThrow('STALE_SESSION')
  const next = client.bindRestore(account)
  await expect(next.confirm(value, randomUUID(), signal)).rejects.toThrow('INVALID_INPUT')
  const expiry = client.expirySignal(account)
  await expect(next.validate(file, randomUUID(), signal)).rejects.toThrow('SESSION_EXPIRED')
  expect(expiry.aborted).toBe(true)
  expect(calls).toHaveLength(2)
})

test('do not trust inconsistent byte counts, external warnings or remapping totals', async () => {
  const { port } = await bind(created({ ...ticket, packageBytes: 5 }), created({ ...ticket, externalCount: 1 }),
    created(ticket), created({ ...receipt, remapped: 4 }), created({ ...receipt, counts: { ...counts, links: 0 } }))
  await expect(port.validate(file, randomUUID(), signal)).rejects.toThrow('INVALID_RESPONSE')
  await expect(port.validate(file, randomUUID(), signal)).rejects.toThrow('INVALID_RESPONSE')
  const value = await port.validate(file, randomUUID(), signal)
  const op = randomUUID()
  await expect(port.confirm(value, op, signal)).rejects.toThrow('INVALID_RESPONSE')
  await expect(port.confirm(value, op, signal)).rejects.toThrow('INVALID_RESPONSE')
})
