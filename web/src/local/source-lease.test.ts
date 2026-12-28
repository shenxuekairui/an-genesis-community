import { expect, test } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import { claimSourceLease, ownsSourceLease } from './source-lease.ts'

const { userId, spaceId } = exampleSession
const uuid = (): string => crypto.randomUUID()
const address = { instanceId: 'local', userId, spaceId, draftId: uuid(), version: 2 }
const owner = { instanceId: address.instanceId, userId, spaceId, generation: uuid() }
const request = { address, owner, active: owner, leaseId: uuid(), now: 100, notBefore: 100, duration: 20 }
const ticket = claimSourceLease(request, undefined)!
const next = { ...request, leaseId: uuid() }

test('the stored ticket pins its address, expiry and generation across structured clones', () => {
  const draft = { ...address }
  const claimed = claimSourceLease({ ...request, address: draft }, undefined)!
  draft.version++
  expect(claimed.address.version).toBe(2)
  expect(ownsSourceLease(claimed, structuredClone(ticket), owner, 100)).toBe(true)
  expect(ownsSourceLease(ticket, ticket, owner, 119)).toBe(true)
  expect(claimSourceLease({ ...next, now: 119 }, ticket)).toBeNull()
  expect(ownsSourceLease(ticket, ticket, owner, 120)).toBe(false)
  const successor = claimSourceLease({ ...next, now: 120 }, ticket)!
  expect(ownsSourceLease(successor, successor, owner, 120)).toBe(true)
  expect(ownsSourceLease(ticket, successor, owner, 110)).toBe(false)
  expect(claimSourceLease({ ...request, now: 120 }, ticket)).toBeNull()
})

test('only a verified new login of the same partition can preempt an unexpired lease', () => {
  const login = { ...owner, generation: uuid() }
  expect(ownsSourceLease(ticket, ticket, login, 101)).toBe(false)
  expect(claimSourceLease({ ...next, active: login }, ticket)).toBeNull()
  const resumed = { ...next, owner: login, active: login }
  expect(claimSourceLease(resumed, ticket)).toEqual({ ...ticket, generation: login.generation, leaseId: next.leaseId })
  expect(claimSourceLease({ ...resumed, notBefore: 101 }, ticket)).toBeNull()
  for (const field of ['userId', 'spaceId', 'instanceId']) {
    const other = { ...login, [field]: uuid() }
    expect(claimSourceLease({ ...next, owner: other, active: other }, undefined)).toBeNull()
    expect(ownsSourceLease(ticket, ticket, other, 101)).toBe(false)
  }
  for (const active of [undefined, null, {}, { ...owner, locked: true }]) {
    expect(claimSourceLease({ ...next, active }, undefined)).toBeNull()
    expect(ownsSourceLease(ticket, ticket, active, 101)).toBe(false)
  }
})

test('a malformed or misrouted database row cannot be treated as a vacancy', () => {
  for (const current of [
    null, {}, [], { ...ticket, leaseId: 'invalid' }, { ...ticket, generation: '' }, { ...ticket, extra: true },
    { ...ticket, expiresAt: 100 }, { ...ticket, startedAt: NaN },
    ...Object.keys(address).map(key => ({ ...ticket, address: { ...address, [key]: key === 'version' ? 3 : uuid() } })),
  ]) {
    expect(claimSourceLease({ ...next, now: 120 }, current)).toBeNull()
    expect(ownsSourceLease(ticket, current, owner, 101)).toBe(false)
  }
  for (const change of [{ version: 0 }, { version: 1.2 }, { draftId: 'other' }, { instanceId: ' ' }]) {
    expect(claimSourceLease({ ...next, address: { ...address, ...change } }, undefined)).toBeNull()
  }
})

test('time rollback, overflow, corrupt time and minimum retry delays fail closed', () => {
  for (const now of [99, NaN, Infinity, 100.5, -1, Number.MAX_SAFE_INTEGER]) {
    expect(ownsSourceLease(ticket, ticket, owner, now)).toBe(false)
    expect(claimSourceLease({ ...next, now }, undefined)).toBeNull()
  }
  for (const duration of [0, 0.5, -1, Infinity, Number.MAX_SAFE_INTEGER]) {
    expect(claimSourceLease({ ...next, duration }, undefined)).toBeNull()
  }
  expect(claimSourceLease({ ...next, notBefore: Infinity }, undefined)).toBeNull()
  expect(claimSourceLease({ ...next, now: 90, notBefore: 0 }, ticket)).toBeNull()
})
