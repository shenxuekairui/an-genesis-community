import { expect, test } from 'vitest'
import { reviewRecovery, type CopyCheck, type DrillCheck } from './recovery-readiness.ts'

const hour = 3600_000
const day = 24 * hour
const now = Date.parse('2026-12-28T12:00:00Z') // Monday
const copy = (days: number): CopyCheck => ({
  cutoff: now - days * day, verified: now - days * day + hour,
  offHost: true, encrypted: true, digestChecked: true,
})
const copies = Array.from({ length: 28 }, (_, i) => copy(i + 1))
const drill: DrillCheck = {
  cutoff: copy(2).cutoff, started: now - 6 * hour, finished: now - 2 * hour,
  cleanTarget: true, isolatedAccounts: true, versionsMatched: true, originalsMatched: true,
}

test('exactly 24 hours of lag and a four hour clean restore meet both targets', () => {
  expect(reviewRecovery(now, [...copies, copy(1)].reverse(), [drill])).toEqual({
    daily: 14, weekends: 4, verifiedPoints: 28, rejectedCopies: 0, incompleteDrills: 0, alerts: [],
  })
})

test('a reverified older snapshot and an untrusted latest copy cannot close a missed day', () => {
  const stale = { ...copy(2), verified: now }
  const untrusted = [{ offHost: false }, { encrypted: false }, { digestChecked: false },
    { verified: now + 1 }, { verified: 0 }, { cutoff: NaN }]
    .map(flags => ({ ...copy(1), ...flags, privatePath: 'synthetic-secret' }))
  const result = reviewRecovery(now, [...copies.slice(1), stale, ...untrusted], [drill])
  expect(result.alerts).toEqual(['COPY_CHECK_FAILED', 'RPO_OVERDUE', 'DAILY_GAP'])
  expect(result.rejectedCopies).toBe(6)
  expect(JSON.stringify(result)).not.toContain('synthetic-secret')
})

test('two weekend copies count once and the current incomplete weekend cannot replace a missing one', () => {
  const subset = copies.filter((_, i) => ![21, 22].includes(i))
  expect(reviewRecovery(now, subset, [drill])).toMatchObject({ daily: 14, weekends: 3, alerts: ['WEEKEND_GAP'] })
  const sunday = now - day
  const result = reviewRecovery(sunday, copies.slice(1), [])
  expect(result.weekends).toBe(3)
  expect(result.alerts).toContain('DRILL_OVERDUE')
})

test('an unverified recovery point, invalid chronology or incomplete isolation never proves a drill', () => {
  const broken = [{ cutoff: 9 }, { started: drill.finished }, { finished: now + 1 },
    { started: drill.cutoff }, { cleanTarget: false }, { isolatedAccounts: false },
    { originalsMatched: false }, { versionsMatched: false }].map(fields => ({ ...drill, ...fields }))
  expect(reviewRecovery(now, copies, broken)).toMatchObject({
    incompleteDrills: 8, alerts: ['DRILL_CHECK_FAILED', 'DRILL_OVERDUE'],
  })
})

test('missed thresholds are reported independently and tied drills cannot hide a slow restore', () => {
  const slow = { ...drill, started: drill.started - 1 }
  for (const order of [[drill, slow], [slow, drill]]) {
    expect(reviewRecovery(now + 1, copies, order).alerts).toEqual(['RPO_OVERDUE', 'RTO_EXCEEDED'])
  }
  expect(reviewRecovery(now + 30 * day, copies, [drill]).alerts).toContain('DRILL_OVERDUE')
  expect(() => reviewRecovery(Number.NaN, copies, [drill])).toThrow('INVALID_REVIEW_TIME')
})
