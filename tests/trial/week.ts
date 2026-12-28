import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'

const closed = { additionalProperties: false }
const seconds = T.Number({ minimum: 0, maximum: 7 * 86400 })
const count = T.Integer({ minimum: 0, maximum: 1000000 })
const stages = T.Object({
  setup: seconds, capture: seconds, organize: seconds, wait: seconds, verify: seconds,
  correct: seconds, find: seconds, report: seconds, handoff: seconds,
}, closed)
const task = T.Object({
  task: T.Integer({ minimum: 1, maximum: 9999 }), completed: T.Boolean(),
  failure: T.Union([T.Literal('none'), T.Literal('timeout'), T.Literal('wrong'),
    T.Literal('lost'), T.Literal('interrupted'), T.Literal('other')]),
  seconds: stages, parallelUpload: seconds, corrections: count,
}, closed)
const mode = T.Object({ tasks: T.Array(task), backlog: count }, closed)
const week = T.Object({
  id: T.String({ pattern: '^P[0-9]{3}$', maxLength: 4 }),
  category: T.Union([T.Literal('paper'), T.Literal('sheet'), T.Literal('files')]),
  daily: T.Boolean(), physical: T.Boolean(),
  order: T.Union([T.Literal('old-first'), T.Literal('new-first')]),
  original: mode, off: mode, on: T.Optional(mode),
  checks: T.Optional(T.Object({
    phone: T.Array(T.Object({ seconds, saved: T.Boolean() }, closed)),
    fragments: T.Array(T.Object({ seconds, correct: T.Boolean() }, closed), { maxItems: 10 }),
    // Counts per common field across all six groups.
    commonEntries: T.Array(count, { minItems: 5, maxItems: 5 }),
  }, closed)),
}, closed)
export type Week = Static<typeof week>
type Mode = Week['original']
export type Durations = Static<typeof stages>

export function emptySeconds(): Durations {
  return { setup: 0, capture: 0, organize: 0, wait: 0, verify: 0, correct: 0, find: 0, report: 0, handoff: 0 }
}

// Voluntary foreground timing only. Never install listeners, store keystrokes or persist identifiers.
export function localTimer(now = () => performance.now()) {
  let enabled = false
  let active: { stage: keyof Durations, start: number } | undefined
  let totals = emptySeconds()
  function stop() {
    if (!active) return
    const ms = now() - active.start
    if (!Number.isFinite(ms) || ms < 0) throw new Error('INVALID_CLOCK')
    totals[active.stage] += ms / 1000
    active = undefined
  }
  return {
    consent(allow: boolean) {
      enabled = allow === true
      if (!enabled) {
        active = undefined
        totals = emptySeconds()
      }
    },
    start(stage: keyof Durations) {
      if (!enabled) return false
      if (!Object.hasOwn(totals, stage) || active) throw new Error('INVALID_STAGE')
      active = { stage, start: now() }
      return true
    },
    stop,
    read() {
      if (active) throw new Error('TIMER_RUNNING')
      return enabled ? { ...totals } : null
    },
  }
}

function median(values: number[]) {
  if (!values.length) return null
  const sorted = values.toSorted((a, b) => a - b)
  return (sorted[Math.floor((values.length - 1) / 2)]! + sorted[Math.floor(values.length / 2)]!) / 2
}

function totals({ tasks, backlog }: Mode) {
  // parallelUpload is evidence only. Foreground time blocked on a transfer belongs to wait.
  const stages = emptySeconds()
  let corrections = 0
  for (const task of tasks) {
    for (const stage of Object.keys(stages) as (keyof Durations)[]) stages[stage] += task.seconds[stage]
    corrections += task.corrections
  }
  const total = Object.values(stages).reduce((sum, value) => sum + value, 0)
  const failures = tasks.filter(t => !t.completed || t.failure !== 'none').map(t => t.task)
  return { total, stages, corrections, backlog, failures }
}

function compare(before: Mode, after: Mode, duplicate: boolean) {
  const a = totals(before), b = totals(after)
  const reasons: string[] = []
  if (duplicate) reasons.push('duplicate-participant')
  if (!a.total) reasons.push('zero-baseline')
  const keys = new Set(before.tasks.map(t => t.task))
  if (!keys.size || keys.size !== before.tasks.length || keys.size !== after.tasks.length ||
      after.tasks.some(t => !keys.delete(t.task))) reasons.push('different-or-duplicate-tasks')
  if ([...before.tasks, ...after.tasks].some(t => !t.completed)) reasons.push('incomplete')
  if (Math.max(a.total, b.total) > 7 * 86400) reasons.push('over-week')
  return {
    before: a, after: b, reasons,
    saving: reasons.length ? null : (a.total - b.total) / a.total,
    captureSlower: b.stages.capture > a.stages.capture, backlogGrew: b.backlog > a.backlog,
  }
}

function checkTasks(checks: Week['checks']) {
  if (!checks) return null
  const phoneMedian = median(checks.phone.filter(t => t.saved).map(t => t.seconds))
  const found = checks.fragments.filter(t => t.correct && t.seconds <= 15).length
  return {
    phoneMedian, failedSaves: checks.phone.filter(t => !t.saved).length,
    within10s: phoneMedian === null ? null : phoneMedian <= 10 && checks.phone.every(t => t.saved),
    found, within15s: checks.fragments.length === 10 ? found >= 8 : null,
    commonOnce: checks.commonEntries.every(n => n === 1),
  }
}

export function pairedReport(input: unknown) {
  const rows = structuredClone(input)
  if (!Check(T.Array(week), rows)) throw new Error('INVALID_ANONYMOUS_TABLE')
  const seen = new Set<string>(), repeated = new Set<string>()
  for (const row of rows) {
    if (seen.has(row.id)) repeated.add(row.id)
    seen.add(row.id)
  }
  const people = rows.map(row => ({
    raw: row, pair: compare(row.original, row.off, repeated.has(row.id)),
    ai: row.on ? compare(row.off, row.on, repeated.has(row.id)) : null,
    checks: checkTasks(row.checks),
  }))
  const savings = people.flatMap(p => p.pair.saving === null ? [] : [p.pair.saving])
  const medianSaving = median(savings)
  return {
    people, valid: savings.length, excluded: rows.length - savings.length, medianSaving,
    atLeast30Percent: medianSaving === null ? null : medianSaving >= 0.3,
    sampleCoverage: rows.length === 6 && seen.size === 6 &&
      ['paper', 'sheet', 'files'].every(c => rows.filter(r => r.category === c).length === 2) &&
      rows.some(r => !r.daily) && rows.some(r => !r.physical) &&
      rows.filter(r => r.order === 'old-first').length === 3,
  }
}
