// Offline review of operator evidence only. Never issue a delete list:
// a retention decision needs independent review and a separately held key.
export type CopyCheck = {
  cutoff: number
  verified: number
  offHost: boolean
  encrypted: boolean
  digestChecked: boolean
}

export type DrillCheck = {
  cutoff: number
  started: number
  finished: number
  cleanTarget: boolean
  isolatedAccounts: boolean
  versionsMatched: boolean
  originalsMatched: boolean
}

const hour = 3600_000
const day = 24 * hour
const timestamp = (ms: number) => Number.isSafeInteger(ms) && ms >= 0 && ms <= 8640000000000000

// Numeric UTC milliseconds in, only aggregate counts and alert codes out.
// A late upload of a stale snapshot cannot advance the recovery point.
export function reviewRecovery(now: number, copies: readonly CopyCheck[], drills: readonly DrillCheck[]) {
  if (!timestamp(now)) throw new Error('INVALID_REVIEW_TIME')
  const valid = new Map<number, number>()
  let rejected = 0
  for (const c of copies) {
    if (timestamp(c.cutoff) && timestamp(c.verified) && c.cutoff <= c.verified && c.verified <= now &&
        c.offHost === true && c.encrypted === true && c.digestChecked === true) {
      valid.set(c.cutoff, Math.min(c.verified, valid.get(c.cutoff) ?? c.verified))
    } else rejected++
  }

  const days = new Set<number>()
  const weekends = new Set<number>()
  let newest = -1
  const today = Math.floor(now / day)
  // 1970-01-01 was a Thursday. Count completed Sat/Sun pairs only;
  // a daily copy may also cover its own weekend, never two weekends.
  const monday = today - ((today + 3) % 7)
  for (const cutoff of valid.keys()) {
    newest = Math.max(newest, cutoff)
    const d = Math.floor(cutoff / day)
    if (d < today && today - d <= 14) days.add(d)
    const age = monday - d
    if (age >= 1 && age <= 28 && (age - 1) % 7 < 2) weekends.add(Math.floor((age - 1) / 7))
  }

  let latest: DrillCheck | undefined
  let incomplete = 0
  for (const d of drills) {
    if (!timestamp(d.cutoff) || !timestamp(d.started) || !timestamp(d.finished) ||
        (valid.get(d.cutoff) ?? Infinity) > d.started || d.started >= d.finished || d.finished > now ||
        d.cleanTarget !== true || d.isolatedAccounts !== true || d.versionsMatched !== true ||
        d.originalsMatched !== true) {
      incomplete++
      continue
    }
    // Same finish time with conflicting measurements uses the slower duration.
    if (!latest || d.finished > latest.finished ||
        (d.finished === latest.finished && d.started < latest.started)) latest = d
  }
  const alerts: string[] = []
  if (rejected) alerts.push('COPY_CHECK_FAILED')
  if (incomplete) alerts.push('DRILL_CHECK_FAILED')
  if (newest < 0 || now - newest > day) alerts.push('RPO_OVERDUE')
  if (days.size < 14) alerts.push('DAILY_GAP')
  if (weekends.size < 4) alerts.push('WEEKEND_GAP')
  if (!latest || now - latest.finished > 30 * day) alerts.push('DRILL_OVERDUE')
  if (latest && latest.finished - latest.started > 4 * hour) alerts.push('RTO_EXCEEDED')
  return {
    daily: days.size, weekends: weekends.size, verifiedPoints: valid.size,
    rejectedCopies: rejected, incompleteDrills: incomplete, alerts,
  }
}
