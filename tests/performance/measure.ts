import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { seed, fullSize, probe, categories, type Category, type Fixture, type Query } from './fixture.ts'

const label = T.String({ pattern: '^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,47}$', maxLength: 48 })
const environment = T.Object({
  method: T.Union([T.Literal('simulation'), T.Literal('device')]),
  platform: T.Union([T.Literal('android-apk'), T.Literal('windows-edge')]),
  hardware: label, os: label, browser: label, build: T.String({ pattern: '^[a-f0-9]{40}$', maxLength: 40 }),
  date: T.String({ pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$', maxLength: 10 }),
  index: label, cache: label, network: label, latencyMs: T.Number({ minimum: 0 }),
  downMbps: T.Number({ exclusiveMinimum: 0 }), upMbps: T.Number({ exclusiveMinimum: 0 }),
  pageSize: T.Integer({ minimum: 1, maximum: 50 }), concurrency: T.Integer({ minimum: 1 }),
}, { additionalProperties: false })
export type Environment = Static<typeof environment>

type Phase = 'cold' | 'warmup' | 'measured'
type Step = { phase: Phase, category: Category, variant: number }
export function schedule() {
  // Deterministic Fisher-Yates across classes and variants, warmup excluded from measured samples.
  let state: number = seed
  function block(phase: Phase, count: number) {
    const steps = categories.flatMap(category =>
      Array.from({ length: count }, (_, i) => ({ category, phase, variant: i % 10 })))
    for (let i = steps.length - 1; i > 0; i--) {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0
      const j = Math.floor(state / 2 ** 32 * (i + 1))
      const swap = steps[i]!
      steps[i] = steps[j]!
      steps[j] = swap
    }
    return steps
  }
  return [...block('cold', 1), ...block('warmup', 5), ...block('measured', 50)]
}

type Observation = {
  // Must be measured in the same confirmation-to-interactive interval.
  apiMs: number, interactive: boolean, totalMatched: number, visibleIds: string[],
}
export type SearchDriver = {
  // Restart before preparing a cold query. Prepare returns the actual confirmation action.
  restart(signal: AbortSignal): Promise<void>
  prepare(input: Query, signal: AbortSignal): Promise<(signal: AbortSignal) => Promise<Observation>>
}
type Failure = 'timeout' | 'error' | 'wrong-result' | 'space-overlap' | 'not-interactive' | 'bad-timing' |
  'text-lost' | 'focus-lost' | 'background-inactive' | 'not-saved'
type Timing = { preparationMs: number, elapsedMs: number, apiMs: number | null, failure: Failure | null }
type Sample = Step & Timing

export function p95(values: readonly number[]) {
  if (!values.length) return null
  return values.toSorted((a, b) => a - b)[Math.ceil(.95 * values.length) - 1]!
}

const timeoutMs = 15_000
async function bounded<T>(run: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const start = performance.now()
  const elapsed = () => performance.now() - start
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error('TIMEOUT')) }, timeoutMs)
  })
  try {
    const value = await Promise.race([run(controller.signal), timeout])
    const elapsedMs = elapsed()
    if (elapsedMs > timeoutMs) return { elapsedMs, failure: 'timeout' as const }
    return { elapsedMs, value, failure: null }
  } catch {
    return { elapsedMs: elapsed(), failure: controller.signal.aborted ? 'timeout' as const : 'error' as const }
  } finally {
    clearTimeout(timer)
  }
}

async function queryOnce(fixture: Fixture, driver: SearchDriver, step: Step, limit: number): Promise<Timing> {
  const prepared = await bounded(async signal => {
    if (step.phase === 'cold') await driver.restart(signal)
    return driver.prepare(probe(step.category, step.variant, limit), signal)
  })
  const preparationMs = prepared.elapsedMs
  if (prepared.failure) return { preparationMs, elapsedMs: 0, apiMs: null, failure: prepared.failure }
  const result = await bounded(prepared.value)
  const { elapsedMs } = result
  if (result.failure) return { preparationMs, elapsedMs, apiMs: null, failure: result.failure }
  const response = result.value
  if (!response || !Array.isArray(response.visibleIds)) return { preparationMs, elapsedMs, apiMs: null, failure: 'error' }
  const { apiMs, interactive, totalMatched, visibleIds } = response
  const target = fixture.targets[step.variant]!
  const expected = step.category === 'file' ? target.fileId : target.recordId
  const crossed = fixture.interference.some(row => visibleIds.includes(row.recordId) || visibleIds.includes(row.fileId))
  const timingValid = Number.isFinite(apiMs) && apiMs >= 0 && apiMs <= elapsedMs
  const failure = crossed ? 'space-overlap' :
    totalMatched !== 1 || visibleIds.length !== 1 || visibleIds[0] !== expected ? 'wrong-result' :
    interactive !== true ? 'not-interactive' : !timingValid ? 'bad-timing' : null
  return { preparationMs, elapsedMs, apiMs: timingValid ? apiMs : null, failure }
}

export function distributions(samples: Sample[]) {
  return categories.flatMap(category => (['cold', 'warmup', 'measured'] as const).map(phase => {
    const group = samples.filter(row => row.phase === phase && row.category === category)
    const good = group.filter(row => row.failure === null)
    const interactiveP95 = p95(good.map(row => row.elapsedMs))
    const apiP95 = p95(good.map(row => row.apiMs!))
    return { category, phase, count: group.length, failed: group.length - good.length, interactiveP95, apiP95 }
  }))
}

function metadata(input: Environment) {
  const copy = structuredClone(input)
  if (!Check(environment, copy)) throw new Error('INVALID_ENVIRONMENT')
  return copy
}

// The loopback desktop rehearsal shares the exact query and scoring path,
// but has no measured LAN throughput. Do not pass invented device metadata.
async function collect(fixture: Fixture, driver: SearchDriver, pageSize: number, stop?: AbortSignal) {
  if (fixture.targets.length !== 10 || fixture.interference.length !== 10) throw new Error('INVALID_TARGETS')
  const raw: Sample[] = []
  for (const step of schedule()) {
    stop?.throwIfAborted()
    const timing = await queryOnce(fixture, driver, step, pageSize)
    raw.push({ ...step, ...timing })
    if (timing.failure === 'space-overlap' || (stop && timing.failure)) break
  }
  const groups = distributions(raw)
  const failures = raw.filter(row => row.failure)
  return { raw, groups, failures }
}

// Same clock, real HTTP and visible results, with a small fixture. No
// percentile, device result or benchmark status can be issued from this.
export async function rehearseDesktop(fixture: Fixture, driver: SearchDriver, stop: AbortSignal) {
  if (fixture.size !== 10 || fixture.targets.length !== 10 || fixture.interference.length !== 10) {
    throw new Error('INVALID_REHEARSAL')
  }
  const steps = [...categories.map((category, variant) => ({ category, variant })),
    { category: 'fields', variant: 5 }, { category: 'fields', variant: 5 },
    { category: 'number', variant: 0 }, { category: 'number', variant: 0 }] as const
  for (const [index, { category, variant }] of steps.entries()) {
    stop.throwIfAborted()
    const timing = await queryOnce(fixture, driver, { phase: index ? 'warmup' : 'cold', category, variant }, 30)
    if (timing.failure) return { completed: index, category, failure: timing.failure }
  }
  return { completed: steps.length, failure: null }
}

export async function measureLoopback(fixture: Fixture, driver: SearchDriver, stop: AbortSignal) {
  if (fixture.size !== fullSize) throw new Error('INVALID_SIZE')
  const pageSize = 30
  const result = await collect(fixture, driver, pageSize, stop)
  const measured = result.groups.filter(group => group.phase === 'measured')
  const complete = result.raw.length === schedule().length && !result.failures.length
  const withinTarget = complete && measured.every(group =>
    group.count === 50 && group.interactiveP95 !== null && group.interactiveP95 <= 2000)
  return { ...result, seed, timeoutMs, pageSize, complete, withinTarget }
}

export async function measureQueries(input: Environment, fixture: Fixture, driver: SearchDriver) {
  const env = metadata(input)
  const { raw, groups, failures } = await collect(fixture, driver, env.pageSize)
  const measured = groups.filter(group => group.phase === 'measured')
  const target = failures.length ? '需修复后重测' : (env.method !== 'device' || fixture.size !== fullSize) ? '待验证' :
    measured.every(g => g.count >= 50 && g.interactiveP95 !== null && g.interactiveP95 <= 2000) ? '达标' : '未达标'
  return { env, seed, rows: fixture.size, otherRows: fixture.interference.length, timeoutMs, raw, groups, failures, target }
}

const actions = ['input', 'switch', 'save'] as const
const scenarios = ['weak-retry', 'large-upload', 'offline-organizer', 'combined'] as const
type Action = typeof actions[number]
type Scenario = typeof scenarios[number]
export type OperationDriver = {
  // Start background activity before timing. Return an action on the same active draft.
  prepare(scenario: Scenario, signal: AbortSignal): Promise<(action: Action, signal: AbortSignal) =>
    Promise<{ active: boolean, textIntact: boolean, focusIntact: boolean, saved: boolean }>>
  finish(scenario: Scenario, signal: AbortSignal): Promise<void>
}

// Only the loopback runner has a host stop signal. Wake up even if a browser
// action ignores cancellation. Never forward the host's reason to the report.
function operationStep<T>(run: (signal: AbortSignal) => Promise<T>, stop?: AbortSignal) {
  if (!stop) return bounded(run)
  return bounded(async deadline => {
    const live = AbortSignal.any([stop, deadline])
    live.throwIfAborted()
    let cancel!: () => void
    const pending = new Promise<T>((resolve, reject) => {
      cancel = () => reject(new Error('INTERRUPTED'))
      live.addEventListener('abort', cancel, { once: true })
      run(live).then(resolve, reject)
    })
    try {
      const value = await pending
      live.throwIfAborted()
      return value
    } finally {
      live.removeEventListener('abort', cancel)
    }
  })
}

async function collectOperations(driver: OperationDriver, repetitions: number, stop?: AbortSignal) {
  if (!Number.isInteger(repetitions) || repetitions < 1 || repetitions > 100) throw new Error('INVALID_REPETITIONS')
  const raw: { scenario: Scenario, action: Action | 'prepare' | 'finish', round: number,
    elapsedMs: number, failure: Failure | null }[] = []
  rounds: for (const scenario of scenarios) {
    for (let round = 1; round <= repetitions; round++) {
      if (stop?.aborted) break rounds
      let failed = false
      try {
        const task = await operationStep(signal => driver.prepare(scenario, signal), stop)
        if (task.failure) {
          raw.push({ scenario, action: 'prepare', round, elapsedMs: task.elapsedMs, failure: task.failure })
          failed = true
        } else for (const action of actions) {
          const result = await operationStep(signal => task.value(action, signal), stop)
          const v = result.value
          const failure = result.failure ?? (v?.active !== true ? 'background-inactive' :
            v.textIntact !== true ? 'text-lost' : v.focusIntact !== true ? 'focus-lost' :
            action === 'save' && v.saved !== true ? 'not-saved' : null)
          raw.push({ scenario, action, round, elapsedMs: result.elapsedMs, failure })
          if (failure) { failed = true; break }
        }
      } finally {
        // Even a timed-out prepare can own live transfers. Give teardown
        // its own full budget, independent of the interrupted action.
        const cleanup = stop && new AbortController().signal
        const end = await operationStep(signal => driver.finish(scenario, signal), cleanup)
        if (end.failure) {
          raw.push({ scenario, round, action: 'finish', elapsedMs: end.elapsedMs, failure: end.failure })
          failed = true
        }
      }
      if (stop && failed) break rounds
    }
  }
  const groups = scenarios.flatMap(scenario => actions.map(action => {
    const completed = raw.filter(r => r.scenario === scenario && r.action === action && !r.failure)
    return { scenario, action, count: completed.length, p95: p95(completed.map(r => r.elapsedMs)) }
  }))
  return { repetitions, timeoutMs, raw, failures: raw.filter(r => r.failure), groups }
}

export async function measureOperations(input: Environment, driver: OperationDriver, repetitions = 10) {
  const env = metadata(input)
  return { env, ...await collectOperations(driver, repetitions) }
}

// Completion describes the requested local run only. There is no measured
// network environment or device acceptance decision in a loopback sample.
export async function measureLoopbackOperations(driver: OperationDriver, stop: AbortSignal, repetitions = 10) {
  const result = await collectOperations(driver, repetitions, stop)
  const completed = !stop.aborted && !result.failures.length && result.groups.every(group => group.count === repetitions)
  return { ...result, completed, stopped: stop.aborted }
}

// Connect these callbacks to the request start and response end for this query only.
// Neither the request nor the page contents are retained by the stopwatch.
export function clockedConfirmation(
  confirm: (signal: AbortSignal, api: { start(): void, end(): void }) => Promise<Omit<Observation, 'apiMs'>>,
) {
  return async (signal: AbortSignal): Promise<Observation> => {
    let start: number | undefined, end: number | undefined
    let invalid = false
    const result = await confirm(signal, {
      start() {
        if (start !== undefined) invalid = true
        start = performance.now()
      },
      end() {
        if (start === undefined || end !== undefined) invalid = true
        end = performance.now()
      },
    })
    return { ...result, apiMs: !invalid && start !== undefined && end !== undefined ? end - start : NaN }
  }
}

if (import.meta.main) {
  // Safe plan inspection. No accounts, load, network, timers or fabricated timings.
  console.log(JSON.stringify({ status: '计划预览，实测待验证', seed, fullSize, timeoutMs, steps: schedule() }, null, 2))
}
