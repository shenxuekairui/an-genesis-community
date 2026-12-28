import { Check, Equal } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import type { restoreReplay } from './source-replay.ts'
import { sameLocalOwner, type Owner } from './tab-fence.ts'

type Address = Readonly<Parameters<typeof restoreReplay>[0]>
export type SourceLease = Readonly<{
  address: Address
  generation: string
  leaseId: string
  startedAt: number
  expiresAt: number
}>

type Claim = {
  address: Address
  owner: Owner
  active: unknown
  now: number
  notBefore: number
  duration: number
  leaseId: string
}

function time(value: number) {
  return Number.isSafeInteger(value) && value >= 0
}

function assigned({ instanceId, userId, spaceId }: Address, generation: string) {
  return { instanceId, userId, spaceId, generation }
}

// Only structured-cloned records from this draft version's store row.
function valid(value: unknown): value is SourceLease {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const { address, generation, leaseId, startedAt, expiresAt } = value as SourceLease
  if (!address || typeof address !== 'object' || Array.isArray(address) ||
      Object.keys(value).length !== 5 || Object.keys(address).length !== 5) return false
  const owner = assigned(address, generation)
  return sameLocalOwner(owner, owner) && Check(id, address.draftId) &&
    Number.isSafeInteger(address.version) && address.version > 0 && Check(id, leaseId) &&
    time(startedAt) && time(expiresAt) && startedAt < expiresAt
}

// Decide and write in one readwrite transaction. Read active, current and the
// retry deadline there, even on manual retry. Only a missing row is vacant.
// Use a fresh random lease ID per acquisition, never an operation key.
export function claimSourceLease(request: Claim, current: unknown): SourceLease | null {
  const { address, owner, active, now, notBefore, duration, leaseId } = request
  if (!sameLocalOwner(owner, active) || !time(now) || !time(notBefore) || now < notBefore ||
      !time(duration) || duration === 0 || !Number.isSafeInteger(now + duration)) return null
  const ticket = {
    address: Object.freeze({ ...address }), generation: owner.generation,
    leaseId, startedAt: now, expiresAt: now + duration,
  }
  if (!valid(ticket) || !sameLocalOwner(assigned(ticket.address, ticket.generation), active)) return null
  if (current !== undefined && (!valid(current) || !Equal(ticket.address, current.address) ||
      current.leaseId === leaseId || (current.generation === owner.generation && now < current.expiresAt))) return null
  return Object.freeze(ticket)
}

// Check again inside the transaction writing a checkpoint or releasing a
// lease. An expired tab must not overwrite or delete its successor's row.
export function ownsSourceLease(ticket: SourceLease, current: unknown, active: unknown, now: number): boolean {
  return valid(ticket) && valid(current) && time(now) && now >= ticket.startedAt && now < ticket.expiresAt &&
    sameLocalOwner(assigned(ticket.address, ticket.generation), active) && Equal(ticket, current)
}
