import { expect, test } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import { createSessionClient } from '../platform/session-client.ts'
import { createTabFence, sameLocalOwner } from './tab-fence.ts'

const { userId, spaceId } = exampleSession
const id = (): string => crypto.randomUUID()
const owner = { instanceId: 'synthetic-instance', userId, spaceId, generation: id() }

class Bus extends EventTarget {
  sent: unknown[] = []
  postMessage(data: unknown) {
    this.sent.push(data)
    this.dispatchEvent(new MessageEvent('message', { data }))
  }
}

test('allow only the exact active partition and generation on offline reopen', () => {
  expect(sameLocalOwner(owner, structuredClone(owner))).toBe(true)
  const stale = [
    null, undefined, false, [], {}, Object.create(owner), { ...owner, revoked: true },
    { ...owner, instanceId: '' }, { ...owner, generation: 'bad' },
    ...Object.keys(owner).map(key => ({ ...owner, [key]: id() })),
  ]
  const getter = Object.defineProperty({ ...owner }, 'userId', { get() { throw new Error('unexpected access') } })
  for (const value of [...stale, getter]) {
    expect(sameLocalOwner(owner, value)).toBe(false)
    expect(sameLocalOwner(value, owner)).toBe(false)
  }
})

test('a missed broadcast is caught on wake, no reversal or repeated cleanup', () => {
  const bus = new Bus()
  let closed = 0
  const copy = { ...owner }
  const fence = createTabFence(copy, bus, () => { closed++ })
  copy.spaceId = id()
  expect(fence.owns(owner)).toBe(true)
  expect(fence.owns(copy)).toBe(false)
  expect(fence.reconcile(null)).toBe(false)
  expect(fence.signal.aborted).toBe(true)
  expect(fence.reconcile(owner)).toBe(false)
  fence.close()
  fence.lock()
  expect(closed).toBe(1)
  expect(bus.sent).toHaveLength(0)
})

test('closing one view does not sign another out, and a stale generation cannot lock its successor', () => {
  const bus = new Bus()
  const current = { ...owner, generation: id() }
  const open = (identity: typeof owner) => createTabFence(identity, bus, () => {})
  const closing = open(owner)
  const previous = open(owner)
  const next = open(current)
  closing.close()
  expect(previous.owns(owner)).toBe(true)
  previous.lock()
  expect(next.owns(current)).toBe(true)
  expect(bus.sent).toHaveLength(1)
  const serialized = JSON.stringify(bus.sent)
  for (const secret of [userId, spaceId, owner.instanceId]) expect(serialized).not.toContain(secret)
  next.close()
})

test('local abort and cleanup precede a failed broadcast, old requests cannot revive the session', async () => {
  let deliver!: (value: Response) => void
  const delayed = new Promise<Response>(resolve => { deliver = resolve })
  const client = createSessionClient(async url => String(url).endsWith('/session')
    ? Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'synthetic' } }) : delayed)
  await client.current()
  const bus = new Bus()
  bus.postMessage = () => { throw new Error('channel closed') }
  const fence = createTabFence(owner, bus, client.lock)
  const pending = client.request('/preferences', { signal: fence.signal })
  expect(() => fence.lock()).toThrow('channel closed')
  expect(fence.signal.aborted).toBe(true)
  deliver(Response.json({ value: 'late' }))
  await expect(pending).rejects.toMatchObject({ code: 'STALE_SESSION' })
  await expect(client.current()).rejects.toMatchObject({ code: 'SESSION_LOCKED' })
})

test('a failed view cleanup still invalidates sibling workers exactly once', () => {
  const bus = new Bus()
  const first = createTabFence(owner, bus, () => { throw new Error('cleanup') })
  const second = createTabFence(owner, bus, () => {})
  expect(() => first.lock()).toThrow('cleanup')
  expect(second.signal.aborted).toBe(true)
  first.lock()
  expect(bus.sent).toHaveLength(1)
})
