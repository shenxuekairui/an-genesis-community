import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { arch, availableParallelism, release, totalmem } from 'node:os'
import { catalogReads } from '../../web/src/platform/catalog-reads.ts'
import { categories, probe, seed, syntheticRow, type Category } from './fixture.ts'
import { p95, schedule } from './measure.ts'
import { displayCode, withLocalWorkload, type Workload } from './local-workload.ts'

const pageSize = 30
const timeoutMs = 15_000
const targetMs = 2000
type Step = ReturnType<typeof schedule>[number]
type Failure = 'space-overlap' | 'http' | 'timeout' | 'wrong-result' | 'invalid-response' | 'request' | 'interrupted'
type Sample = Step & {
  apiMs: number | null, elapsedMs: number, status: number | null, failure: Failure | null,
}

function localProbe(category: Category, variant: number) {
  const input = probe(category, variant, pageSize)
  if (category === 'number' && input.path === '/search') input.body.query = displayCode(input.body.query)
  return input
}

async function sample(work: Workload, step: Step, stop: AbortSignal): Promise<Sample> {
  const { category, variant } = step
  const input = localProbe(category, variant)
  const expected = work.fixture.targets[variant]!
  const row = syntheticRow(variant)
  const result: Sample = { ...step, apiMs: null, elapsedMs: 0, status: null, failure: null }
  const deadline = AbortSignal.timeout(timeoutMs)
  const signal = AbortSignal.any([stop, deadline])

  // Use the real web read adapters and their contract checks. Measure the
  // full response from this very call, not a second timed request. In
  // particular there is no synthetic DOM, interactive=true or network RTT.
  const port = catalogReads(async (path, options, status) => {
    assert(path === input.path && options.method === 'POST' && status === 200 && result.status === null)
    assert(options.body && typeof options.body === 'object')
    const response = await work.query(input.path, options.body)
    result.apiMs = response.apiMs
    result.status = response.status
    if (response.crossed) result.failure = 'space-overlap'
    else if (response.status !== status) result.failure = 'http'
    else if (!response.noStore) result.failure = 'invalid-response'
    if (result.failure) throw new Error('RESPONSE_REJECTED')
    return response.json()
  }, () => signal.throwIfAborted())

  const start = performance.now()
  try {
    let valid: boolean
    if (input.path === '/search/structured') {
      const page = await port.structured.query(input.body, signal)
      const [hit] = page.items
      valid = page.totalMatched === 1 && page.items.length === 1 && page.distinctRunCount === 1 &&
        page.nextCursor === null && hit?.recordId === expected.recordId && hit.execution === 'ended' &&
        hit.value?.status === 'confirmed' && hit.value.detection === 'quantified' &&
        hit.value.raw === row.value && hit.value.unit === 'V' && hit.value.label === '电位'
    } else {
      const { query, filters } = input.body
      const page = await port.search({ query, mode: 'literal', filters: filters ?? {}, limit: pageSize }, signal)
      const [hit] = page.items
      valid = page.totalMatched === 1 && page.items.length === 1 && page.nextCursor === null &&
        (category === 'file'
          ? hit?.kind === 'file' && hit.id === expected.fileId && hit.matchKind === 'filename' && hit.filename === row.filename
          : page.distinctRunCount === 1 && hit?.kind === 'experiment' && hit.id === expected.recordId &&
            (category === 'number' ? hit.matchKind === 'exact_code' && hit.code === query :
              category === 'date' ? hit.matchKind === 'date' && hit.occurred?.localDate === row.date :
                hit.label.includes(row.fragment) || !!hit.snippet?.includes(row.fragment)))
    }
    if (!valid) result.failure = 'wrong-result'
  } catch {
    result.failure ??= result.status === null ? 'request' : 'invalid-response'
  }
  result.elapsedMs = performance.now() - start
  // A timed-out injection is drained before continuing. A Promise.race
  // would leave the old query running during the next serial sample.
  if (result.failure !== 'space-overlap') {
    if (stop.aborted) result.failure = 'interrupted'
    else if (deadline.aborted || result.elapsedMs > timeoutMs) result.failure = 'timeout'
    else if (result.apiMs === null || result.apiMs > result.elapsedMs) result.failure ??= 'request'
  }
  return result
}

function summarize(raw: Sample[]) {
  return categories.flatMap(category => (['cold', 'warmup', 'measured'] as const).map(phase => {
    const group = raw.filter(s => s.category === category && s.phase === phase)
    const pass = group.filter(s => s.failure === null)
    return {
      category, phase, attempts: group.length, successful: pass.length, failed: group.length - pass.length,
      apiP95: p95(pass.map(s => s.apiMs!)), validatedP95: p95(pass.map(s => s.elapsedMs)),
    }
  }))
}

async function main() {
  if (process.argv.length !== 3 || process.argv[2] !== '--exclusive-synthetic') {
    console.error('No action. Reserve the disposable recovery slot before using --exclusive-synthetic.')
    process.exitCode = 2
    return
  }
  const control = new AbortController()
  const interrupt = () => control.abort()
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  const raw: Sample[] = []
  let stage = 'preflight'
  try {
    const git = (...args: string[]) => execFileSync('git', args, {
      encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    assert(['main', 'codex/integration'].includes(git('branch', '--show-current')))
    const build = git('rev-parse', 'HEAD')
    assert(/^[a-f0-9]{40}$/.test(build))
    const environment = {
      build, dirty: !!git('status', '--porcelain'), node: process.version,
      os: process.platform + '-' + release(), arch: arch(), cpus: availableParallelism(),
      ramMiB: Math.round(totalmem() / 1048576), started: new Date().toISOString(),
      mode: 'Fastify injection + web read adapters', network: 'in-process API, loopback PG',
      cache: 'cold = first sample per category with new web session, process and PG retained',
      pageSize, concurrency: 1, timeoutMs, targetMs, ai: false, browser: null,
    }
    const start = performance.now()
    stage = 'isolated-host-and-load'
    const fixture = await withLocalWorkload(control.signal, async work => {
      const loadMs = performance.now() - start
      stage = 'queries'
      for (const step of schedule()) {
        if (control.signal.aborted) break
        if (step.phase === 'cold') await work.newSession()
        const result = await sample(work, step, control.signal)
        raw.push(result)
        if (result.failure === 'space-overlap' || control.signal.aborted) break
        if (raw.length % 20 === 0) console.error('G34 samples', raw.length)
      }
      stage = 'cleanup'
      return { primary: work.primary, interference: work.other, ...work.metadata, loadMs }
    })
    stage = 'report'
    const groups = summarize(raw)
    const failures = raw.filter(s => s.failure)
    const complete = !control.signal.aborted && raw.length === schedule().length
    const everyApiWithinTarget = complete && !failures.length && groups.filter(g => g.phase === 'measured')
      .every(g => g.successful === 50 && g.apiP95 !== null && g.apiP95 <= targetMs)
    console.log(JSON.stringify({ scope: 'G34 local API only', seed, environment, fixture,
      complete, everyApiWithinTarget, failureCount: failures.length, groups, failures, raw,
      interactiveP95: null, acceptance: '首屏、设备与弱网并发未测', cleanup: 'completed' }))
    if (!everyApiWithinTarget) process.exitCode = 1
  } catch {
    // No error object, setup response, user/space id, cookie, path or SQL.
    console.error(JSON.stringify({ scope: 'G34 local API only', stage, complete: false,
      interrupted: control.signal.aborted, setupOrRunFailure: true, cleanup: 'unverified',
      failureCount: raw.filter(s => s.failure).length, groups: summarize(raw), raw }))
    process.exitCode = 1
  } finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
  }
}

if (import.meta.main) await main()
