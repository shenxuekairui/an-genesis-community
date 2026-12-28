import { randomUUID } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import { expect, test, vi } from 'vitest'
import { searchQuery } from '../../contracts/catalog-query.ts'
import { createRecord } from '../../contracts/records.ts'
import { createSource, type SourceReceipt } from '../../contracts/core.ts'
import { id } from '../../contracts/identity.ts'
import { isMeasurementCommand } from '../../contracts/measurements.ts'
import { structuredRequest, validCriteria } from '../../contracts/structured-search.ts'
import { categories, fullSize, loadFixture, probe, syntheticRow, type Writer } from './fixture.ts'
import {
  clockedConfirmation, measureLoopback, measureLoopbackOperations, measureOperations, measureQueries, p95,
  rehearseDesktop, schedule, type Environment, type OperationDriver, type SearchDriver,
} from './measure.ts'

const env: Environment = {
  method: 'simulation', platform: 'windows-edge', hardware: 'fixture', os: 'Win11', browser: 'Edge',
  build: 'a'.repeat(40), date: '2026-12-27', index: 'default', cache: 'default', network: 'loopback',
  latencyMs: 0, downMbps: 100, upMbps: 10, pageSize: 30, concurrency: 1,
}

test('a failed loopback confirmation stops immediately and cannot claim a device result', async () => {
  const fixture = await loadFixture(writer(), writer(), 10)
  const driver = {
    async restart() {},
    async prepare() {
      return async () => ({ apiMs: 0, interactive: true, totalMatched: 1, visibleIds: [fixture.interference[0]!.recordId] })
    },
  }
  const signal = new AbortController().signal
  await expect(measureLoopback(fixture, driver, signal)).rejects.toThrow('INVALID_SIZE')
  const result = await measureLoopback({ ...fixture, size: fullSize }, driver, signal)
  expect(result.raw).toHaveLength(1)
  expect(result.failures[0]?.failure).toBe('space-overlap')
  expect(result.complete).toBe(false)
  expect(result.withinTarget).toBe(false)
  expect(result).not.toHaveProperty('target')
  expect(JSON.stringify(result)).not.toContain(fixture.interference[0]!.recordId)
})

test('desktop rehearsal checks repeated confirmations, stops on failure and produces no timing claims', async () => {
  const fixture = await loadFixture(writer(), writer(), 10)
  const signal = new AbortController().signal
  const steps = [...categories, 'fields', 'fields', 'number', 'number'] as const
  const variants = [0, 1, 2, 3, 4, 5, 5, 0, 0]
  let cursor = 0
  const driver: SearchDriver = {
    restart: vi.fn(async () => {}),
    async prepare(input) {
      const variant = variants[cursor]!, category = steps[cursor++]!
      expect(input).toEqual(probe(category, variant, 30))
      const target = fixture.targets[variant]!
      const visibleIds = [category === 'file' ? target.fileId : target.recordId]
      return async () => ({ apiMs: 0, interactive: true, totalMatched: 1, visibleIds })
    },
  }
  await expect(rehearseDesktop({ ...fixture, size: fullSize }, driver, signal)).rejects.toThrow('INVALID_REHEARSAL')
  await expect(rehearseDesktop(fixture, driver, signal)).resolves.toStrictEqual({ completed: 9, failure: null })
  expect(driver.restart).toHaveBeenCalledOnce()
  const broken = vi.fn(async () => { throw new Error('synthetic') })
  await expect(rehearseDesktop(fixture, { ...driver, prepare: broken }, signal)).resolves.toStrictEqual({
    completed: 0, category: 'number', failure: 'error',
  })
  expect(broken).toHaveBeenCalledOnce()
})

function writer() {
  const keys = new Map<string, { data: string, receipt: unknown }>()
  const files = new Map<string, SourceReceipt>()
  let size = 0
  const port: Writer = {
    binding: Symbol(),
    async post(path, input, key) {
      expect(Check(id, key)).toBe(true)
      const data = JSON.stringify([path, input])
      const previous = keys.get(key)
      if (previous) {
        expect(previous.data).toBe(data)
        return previous.receipt
      }
      let receipt: unknown
      if (path === '/records' && Check(createRecord, input)) {
        receipt = { recordId: randomUUID(), version: 1, revisionId: randomUUID(), runId: randomUUID() }
        size++
      } else if (path === '/sources' && Check(createSource, input) && input.kind === 'managed') {
        const sourceId = randomUUID(), fileId = randomUUID()
        const value: SourceReceipt = { sourceId, version: 1,
          files: [{ localFileId: input.files[0]!.localFileId, fileId, state: 'pending' }] }
        files.set('/sources/' + sourceId + '/files/' + fileId, value)
        receipt = value
      } else if (path === '/measurements' && isMeasurementCommand(input)) {
        receipt = { ...input, measurementId: randomUUID() }
      } else throw new Error('UNEXPECTED_REQUEST')
      keys.set(key, { data, receipt })
      return receipt
    },
    async put(path, bytes, key) {
      expect(Check(id, key)).toBe(true)
      const value = structuredClone(files.get(path)!)
      expect(new TextDecoder().decode(bytes)).toMatch(/^G34 synthetic file [0-9]+$/)
      value.files[0]!.state = 'verified'
      return value
    },
    async countRecords() { return size },
  }
  return port
}

test('deterministic workload boundaries, five query templates and fixed balances', () => {
  expect(fullSize).toBe(10_000)
  expect(syntheticRow(9999).number).toBe('G34-10000')
  expect(() => syntheticRow(10000)).toThrow()
  expect(schedule()).toEqual(schedule())
  for (const category of categories) {
    const steps = schedule().filter(step => step.category === category)
    expect(steps.filter(step => step.phase === 'warmup')).toHaveLength(5)
    expect(steps.filter(step => step.phase === 'cold')).toHaveLength(1)
    const measured = steps.filter(step => step.phase === 'measured')
    expect(measured).toHaveLength(50)
    expect(new Set(measured.map(s => s.variant)).size).toBe(10)
    for (let i = 0; i < 10; i++) {
      const input = probe(category, i, 30)
      if (input.path === '/search') expect(Check(searchQuery, input.body)).toBe(true)
      else {
        expect(Check(structuredRequest, input.body)).toBe(true)
        expect(validCriteria(input.body.criteria)).toBe(true)
      }
    }
  }
})

test('tiny synthetic load checks receipts, replays with the same identities and isolates the interfering space', async () => {
  const a = writer(), b = writer()
  const fixture = await loadFixture(a, b, 11)
  expect(await loadFixture(a, b, 11)).toEqual(fixture)
  expect(fixture.targets[0]).not.toEqual(fixture.interference[0])
  await expect(loadFixture(a, a, 11)).rejects.toThrow('INVALID_FIXTURE')
  await expect(loadFixture(a, { ...b, countRecords: async () => 15 }, 11)).rejects.toThrow('UNEXPECTED_RECORD_COUNT')
  await expect(loadFixture(a, { ...b, put: async () => ({}) }, 11)).rejects.toThrow('FILE_RECEIPT')
  const revised: Writer = { ...b, async post(path, input, key) {
    const receipt = await b.post(path, input, key)
    return path === '/records' ? { ...(receipt as object), version: 2 } : receipt
  } }
  await expect(loadFixture(a, revised, 11)).rejects.toThrow('RECORD_RECEIPT')
})

test('nearest rank is one-based and does not average neighbours', () => {
  expect(p95([])).toBeNull()
  expect(p95(Array.from({ length: 50 }, (_, i) => 50 - i))).toBe(48)
  expect(p95([10, ...Array<number>(19).fill(2)])).toBe(2)
})

test('both platforms preserve cold starts, warmups, raw wall time, API time, failures and omissions', async () => {
  const fixture = await loadFixture(writer(), writer(), 10)
  const steps = schedule()
  for (const platform of ['windows-edge', 'android-apk'] as const) {
    let counter = 0
    const restart = vi.fn(async () => {})
    const driver: SearchDriver = {
      restart,
      async prepare() {
        const step = steps[counter++]!
        const target = fixture.targets[step.variant]!
        const visibleIds = [step.category === 'file' ? target.fileId : target.recordId]
        return async () => {
          if (counter === 1) throw new Error('synthetic private message')
          return { apiMs: 0, interactive: counter !== 2, visibleIds: counter === 3 ? [] : visibleIds, totalMatched: 1 }
        }
      },
    }
    const report = await measureQueries({ ...env, platform }, fixture, driver)
    expect(restart).toHaveBeenCalledTimes(5)
    expect(report.raw).toHaveLength(280)
    expect(report.failures.map(r => r.failure)).toEqual(['error', 'not-interactive', 'wrong-result'])
    expect(report.groups).toHaveLength(15)
    expect(report.groups.filter(r => r.phase === 'measured').every(r => r.apiP95 === 0 && r.count === 50)).toBe(true)
    expect(report.target).toBe('需修复后重测')
    expect(JSON.stringify(report)).not.toContain('synthetic private')
    expect(JSON.stringify(report)).not.toContain(fixture.targets[0]!.recordId)
    const repeat = await measureQueries({ ...env, platform }, fixture, {
      ...driver, prepare: async () => async () => ({
        apiMs: 0, interactive: true, visibleIds: [fixture.interference[0]!.recordId], totalMatched: 1,
      }),
    })
    expect(repeat.raw).toHaveLength(1)
    expect(repeat.failures[0]!.failure).toBe('space-overlap')
  }
})

test('timeout aborts and stays visible without automatic retry, even when a later query stops the run', async () => {
  const fixture = await loadFixture(writer(), writer(), 10)
  vi.useFakeTimers()
  try {
    let calls = 0
    const aborted = vi.fn()
    const run = measureQueries(env, fixture, {
      async restart() {},
      async prepare() {
        if (++calls === 1) return signal => new Promise(() => signal.addEventListener('abort', aborted))
        return async () => ({ apiMs: 0, interactive: true, visibleIds: [fixture.interference[0]!.fileId], totalMatched: 1 })
      },
    })
    await vi.advanceTimersByTimeAsync(15001)
    expect((await run).failures.map(r => r.failure)).toEqual(['timeout', 'space-overlap'])
    expect(aborted).toHaveBeenCalledOnce()
    expect(calls).toBe(2)
  } finally { vi.useRealTimers() }
})

test('foreground operations keep lost text, lost focus and save errors while cleanup still runs', async () => {
  const finish = vi.fn(async () => {})
  const report = await measureOperations(env, {
    async prepare(scenario) {
      return async action => ({
        active: true, textIntact: scenario !== 'weak-retry',
        focusIntact: scenario !== 'large-upload' || action !== 'switch',
        saved: scenario !== 'combined',
      })
    },
    finish,
  }, 1)
  expect(finish).toHaveBeenCalledTimes(4)
  expect(report.failures.map(r => r.failure)).toEqual(['text-lost', 'focus-lost', 'not-saved'])
  expect(report.groups.find(r => r.scenario === 'weak-retry' && r.action === 'save')).toMatchObject({ count: 0, p95: null })
})

const intact = { active: true, textIntact: true, focusIntact: true, saved: true }

test('desktop operations clock three actions separately in each of 40 rounds without device claims', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] })
  try {
    const scenarios = ['weak-retry', 'large-upload', 'offline-organizer', 'combined']
    const ms = { input: 2100, switch: 3200, save: 4200 }
    const events: string[] = []
    let count = 0
    const report = await measureLoopbackOperations({
      async prepare(scenario) {
        events.push('prepare ' + scenario)
        const round = count++ % 10 + 1
        vi.advanceTimersByTime(10_000)
        return async action => {
          events.push(action)
          vi.advanceTimersByTime(ms[action] + round)
          return { ...intact, saved: action === 'save' }
        }
      },
      async finish(scenario) {
        events.push('finish ' + scenario)
        vi.advanceTimersByTime(13_000)
      },
    }, new AbortController().signal)
    expect(events).toEqual(scenarios.flatMap(scenario => Array.from({ length: 10 }, () =>
      ['prepare ' + scenario, 'input', 'switch', 'save', 'finish ' + scenario]).flat()))
    expect(report).toMatchObject({ completed: true, stopped: false, repetitions: 10, timeoutMs: 15_000, failures: [] })
    expect(report.raw).toHaveLength(120)
    expect(report.raw.at(-1)).toEqual({ scenario: 'combined', round: 10, action: 'save', elapsedMs: 4210, failure: null })
    expect(report.groups).toEqual(scenarios.flatMap(scenario => Object.entries(ms).map(([action, t]) =>
      ({ scenario, action, count: 10, p95: t + 10 }))))
    for (const key of ['env', 'target', 'withinTarget', 'method', 'network']) expect(report).not.toHaveProperty(key)
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})

test('loopback preserves an inactive action and a separate cleanup error without filling gaps or continuing', async () => {
  const prepare = vi.fn(async () => async (action: string) => ({ ...intact, active: action !== 'switch' }))
  const finish = vi.fn(async () => { throw new Error('private fixture error') })
  const result = await measureLoopbackOperations({ prepare, finish }, new AbortController().signal)
  expect(prepare).toHaveBeenCalledOnce()
  expect(finish).toHaveBeenCalledOnce()
  expect(result.completed).toBe(false)
  expect(result.raw.map(r => [r.action, r.failure])).toEqual([
    ['input', null], ['switch', 'background-inactive'], ['finish', 'error'],
  ])
  expect(result.failures).toEqual(result.raw.slice(1))
  expect(result.groups[0]).toMatchObject({ count: 1, p95: result.raw[0]!.elapsedMs })
  expect(result.groups.slice(1).every(g => g.count === 0 && g.p95 === null)).toBe(true)
  expect(JSON.stringify(result)).not.toContain('private fixture')
})

test.each(['prepare', 'input', 'finish'])('loopback aborts a stalled %s and never overlaps the next round', async stage => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] })
  try {
    const aborted = vi.fn()
    const stall = (signal: AbortSignal) => new Promise<never>(() => signal.addEventListener('abort', aborted))
    let starts = 0, finishes = 0
    const running = measureLoopbackOperations({
      async prepare(_, signal) {
        starts++
        if (stage === 'prepare') return stall(signal)
        return async (action, step) => action === stage ? stall(step) : intact
      },
      async finish(_, signal) {
        finishes++
        if (stage === 'finish') return stall(signal)
        if (signal.aborted) throw new Error('cleanup already aborted')
        await new Promise<void>(resolve => setTimeout(resolve, 1000))
      },
    }, new AbortController().signal)
    await vi.advanceTimersByTimeAsync(16_001)
    const result = await running
    expect([starts, finishes]).toEqual([1, 1])
    expect(aborted).toHaveBeenCalledOnce()
    expect(result.completed).toBe(false)
    expect(result.failures).toEqual([
      { scenario: 'weak-retry', round: 1, action: stage, elapsedMs: 15_000, failure: 'timeout' },
    ])
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})

test('a failed last cleanup prevents completion even with every action timed', async () => {
  const result = await measureLoopbackOperations({
    async prepare() { return async () => intact },
    async finish(scenario) { if (scenario === 'combined') throw new Error('incomplete') },
  }, new AbortController().signal, 1)
  expect(result.groups.every(group => group.count === 1)).toBe(true)
  expect(result.completed).toBe(false)
  expect(result.failures).toMatchObject([{ scenario: 'combined', action: 'finish', failure: 'error' }])
})

test('host interruption releases a pending step and gives cleanup a fresh budget only for started rounds', async () => {
  const host = new AbortController()
  let cleanup: AbortSignal | undefined
  let starts = 0
  const driver: OperationDriver = {
    async prepare() {
      starts++
      return async () => {
        host.abort(new Error('synthetic private reason'))
        return new Promise<never>(() => {})
      }
    },
    async finish(_, signal) { cleanup = signal },
  }
  const result = await measureLoopbackOperations(driver, host.signal)
  expect(result).toMatchObject({ stopped: true, completed: false, failures: [{ action: 'input', failure: 'error' }] })
  expect(cleanup?.aborted).toBe(false)
  expect(JSON.stringify(result)).not.toContain('private reason')
  cleanup = undefined
  await expect(measureLoopbackOperations(driver, host.signal)).resolves.toMatchObject({
    stopped: true, completed: false, raw: [],
  })
  expect(cleanup).toBeUndefined()
  for (const n of [0, 1.5, 101]) {
    await expect(measureLoopbackOperations(driver, host.signal, n)).rejects.toThrow('INVALID_REPETITIONS')
  }
  expect(starts).toBe(1)
})

test('separate API timing requires one observed request, simulations never certify the device', async () => {
  const fixture = await loadFixture(writer(), writer(), 10)
  const steps = schedule()
  let cursor = 0
  const report = await measureQueries(env, fixture, {
    async restart() {},
    async prepare() {
      const step = steps[cursor++]!
      return clockedConfirmation(async (_signal, api) => {
        const target = fixture.targets[step.variant]!
        api.start()
        api.end()
        return { interactive: true, totalMatched: 1, visibleIds: [step.category === 'file' ? target.fileId : target.recordId] }
      })
    },
  })
  expect(report.failures).toEqual([])
  expect(report.target).toBe('待验证')
  const missing = clockedConfirmation(async () => ({ interactive: true, totalMatched: 0, visibleIds: [] }))
  expect((await missing(new AbortController().signal)).apiMs).toBeNaN()
})
