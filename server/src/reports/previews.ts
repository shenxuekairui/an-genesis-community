import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { ReportSelection } from '../../../contracts/report-history.ts'
import { missing, stale } from '../records/store.ts'
import type { ReportAccess } from './history.ts'
import { isReportBaseline, resolveReportCitation, type ReportBaseline } from './history-pins.ts'
import { visibleReportTargets } from './history-store-pins.ts'

type Owner = ReportAccess['actor'] & { sessionId?: string, sessionDeadline?: number }
type Entry = {
  session: string, account: string, space: string, selection: ReportSelection, expires: number,
  data: Buffer, timer: NodeJS.Timeout,
}

// A preview is deliberately transient. The client gets only the public
// snapshot and a fresh operation number. Expiry, eviction or server restart
// requires another preview, never a silent projection of newer material.
const lifetime = 15 * 60 * 1000
const budget = 32 * 1024 * 1024
export function reportPreviews(now = () => performance.now()) {
  const entries = new Map<string, Entry>()
  let used = 0

  function release(key: string) {
    const entry = entries.get(key)
    if (!entry) return
    entries.delete(key)
    used -= entry.data.length
    clearTimeout(entry.timer)
  }

  function issue(actor: Owner, selection: ReportSelection, baseline: ReportBaseline) {
    // The selection method describes how the user chose the IDs. It cannot
    // certify that they exhaust a date range, project or saved view.
    if (!actor.sessionId || !isReportBaseline(baseline) || baseline.snapshot.sourceKind !== selection.sourceKind) {
      throw new Error('INVALID_REPORT_PREVIEW')
    }
    const data = Buffer.from(JSON.stringify(baseline))
    if (data.length > budget) throw new Error('INVALID_REPORT_SIZE')
    const owner: string[] = []
    for (const [key, value] of entries) {
      if (value.expires <= now()) release(key)
      else if (value.account === actor.id) owner.push(key)
    }
    if (owner.length >= 4) release(owner[0]!)
    while (entries.size >= 64 || used + data.length > budget) release(entries.keys().next().value!)
    const key = randomUUID()
    entries.set(key, {
      account: actor.id, space: actor.spaceId, session: actor.sessionId, selection: structuredClone(selection),
      data, expires: now() + lifetime, timer: setTimeout(() => release(key), lifetime).unref(),
    })
    used += data.length
    return key
  }

  function requireEntry(actor: Owner, key: string, selection: ReportSelection) {
    const entry = entries.get(key)
    if (!entry || entry.expires <= now() || entry.account !== actor.id || entry.space !== actor.spaceId ||
        entry.session !== actor.sessionId || !isDeepStrictEqual(entry.selection, selection)) throw stale()
    return entry
  }

  function recall(actor: Owner, key: string, selection: ReportSelection): ReportBaseline {
    const entry = requireEntry(actor, key, selection)
    const baseline: unknown = JSON.parse(entry.data.toString())
    if (!isReportBaseline(baseline)) throw stale()
    return baseline
  }

  // The scoped transaction holds the account lock. Recheck the entire frozen
  // selection, then resolve only the requested code from that same baseline.
  // Neither reading a citation nor a failed read renews or consumes the key.
  async function citation(ctx: ReportAccess, key: string, selection: ReportSelection, code: string) {
    const { sessionDeadline }: Owner = ctx.actor
    if (!sessionDeadline || now() >= sessionDeadline) throw stale()
    const baseline = recall(ctx.actor, key, selection)
    const visible = await visibleReportTargets(ctx, baseline.targets)
    if (!isDeepStrictEqual(visible, baseline.targets)) throw missing()
    const result = await resolveReportCitation(ctx.db, baseline, code)
    // Expiry and eviction can occur during an asynchronous read.
    requireEntry(ctx.actor, key, selection)
    if (now() >= sessionDeadline) throw stale()
    return result
  }

  return { issue, recall, citation, release }
}
