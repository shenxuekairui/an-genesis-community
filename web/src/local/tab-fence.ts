import { Check } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'

export type Owner = Readonly<{
  instanceId: string
  userId: string
  spaceId: string
  generation: string
}>

function valid(value: unknown): value is Owner {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  if (Reflect.ownKeys(value).length !== 4) return false
  for (const key of ['instanceId', 'userId', 'spaceId', 'generation']) {
    const field = Object.getOwnPropertyDescriptor(value, key)
    if (!field?.enumerable || !('value' in field)) return false
  }
  const owner = value as Partial<Owner>
  return typeof owner.instanceId === 'string' && owner.instanceId.trim().length > 0 &&
    Check(id, owner.userId) && Check(id, owner.spaceId) && Check(id, owner.generation)
}

// An online login grants a fresh generation, even for a returning account.
// An offline tab may resume only the same active generation. A tombstone,
// missing evidence, or an unrelated owner must never be adopted on refresh.
export function sameLocalOwner(expected: unknown, current: unknown): boolean {
  return valid(expected) && valid(current) && expected.instanceId === current.instanceId &&
    expected.userId === current.userId && expected.spaceId === current.spaceId &&
    expected.generation === current.generation
}

// Broadcasts can invalidate only. Never pass identity, session data or draft
// contents through this channel. A suspended tab may miss a broadcast, so
// the caller must also reconcile against storage on wake and before writes.
export function createTabFence(
  owner: Owner, channel: Pick<BroadcastChannel, 'addEventListener' | 'removeEventListener' | 'postMessage'>,
  onLock: () => void,
) {
  if (!valid(owner)) throw new Error('INVALID_OWNER')
  const { instanceId, userId, spaceId, generation } = owner
  const active = { instanceId, userId, spaceId, generation }
  const message = 'eln:lock:' + generation
  const controller = new AbortController()
  const { signal } = controller

  function invalidate(notify: boolean) {
    if (signal.aborted) return
    channel.removeEventListener('message', receive)
    controller.abort()
    try {
      onLock()
    } finally {
      if (notify) channel.postMessage(message)
    }
  }

  function receive(event: MessageEvent<unknown>) {
    if (event.data === message) invalidate(false)
  }
  channel.addEventListener('message', receive)
  return {
    signal,
    owns: (value: unknown) => !signal.aborted && sameLocalOwner(active, value),
    reconcile(value: unknown) {
      if (!sameLocalOwner(active, value)) invalidate(false)
      return !signal.aborted
    },
    lock: () => invalidate(true),
    close: () => invalidate(false),
  }
}
