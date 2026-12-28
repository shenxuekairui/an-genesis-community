import { expect, test, vi } from 'vitest'
import { example } from './example.ts'
import { emptySeconds, localTimer, pairedReport } from './week.ts'

test('60/42 includes correction, verification and active wait but excludes concurrent upload', () => {
  const report = pairedReport([example()])
  expect(report).toMatchObject({ valid: 1, medianSaving: .3, atLeast30Percent: true, sampleCoverage: false })
  expect(report.people[0]!.pair).toMatchObject({ before: { total: 3600 }, after: { total: 2520 } })
  expect(pairedReport([])).toMatchObject({ valid: 0, medianSaving: null, atLeast30Percent: null })
})

test('ratios are per person including negative savings, failures and slower capture stay visible', () => {
  const b = example()
  b.id = 'P002'
  b.original.tasks[0]!.seconds = { ...emptySeconds(), capture: 2100 }
  b.off.tasks[0]!.seconds = { ...emptySeconds(), capture: 2520 }
  b.off.tasks[0]!.failure = 'wrong'
  b.off.backlog = 1
  b.on = structuredClone(b.off)
  b.on.tasks[0]!.seconds.verify = 60
  b.on.tasks[0]!.corrections++
  const report = pairedReport([example(), b])
  expect(report.medianSaving).toBeCloseTo(.05)
  expect(report.people[1]).toMatchObject({
    pair: { saving: -.2, backlogGrew: true, captureSlower: true, after: { failures: [1] } },
    ai: { after: { total: 2580, corrections: 2 } },
  })
})

test('invalid pairs are listed without contributing to the median', () => {
  const a = example(), b = example(), c = example()
  a.original.tasks[0]!.seconds = emptySeconds()
  b.id = 'P002'
  b.off.tasks[0]!.completed = false
  c.id = 'P003'
  c.off.tasks[0]!.task = 2
  const result = pairedReport([a, b, c])
  expect(result).toMatchObject({ excluded: 3, valid: 0, medianSaving: null })
  expect(result.people.map(p => p.pair.reasons)).toEqual([['zero-baseline'], ['incomplete'], ['different-or-duplicate-tasks']])
  expect(pairedReport([example(), example()]).valid).toBe(0)
  c.off.tasks.push(c.off.tasks[0]!)
  expect(pairedReport([c]).valid).toBe(0)
})

test('strict anonymous table refuses free text, arbitrary task codes and non-finite or negative seconds', () => {
  const a = example()
  expect(() => pairedReport([{ ...a, body: 'synthetic' }])).toThrow('INVALID_ANONYMOUS_TABLE')
  expect(() => pairedReport([{ ...a, id: 'not-an-alias' }])).toThrow()
  for (const seconds of [-1, NaN, Infinity]) {
    a.off.tasks[0]!.seconds.wait = seconds
    expect(() => pairedReport([a])).toThrow()
  }
})

test('capture, lookup and common entry thresholds keep failures and partial observations', () => {
  const a = example()
  a.checks = {
    phone: [{ seconds: 11, saved: true }, { seconds: 9, saved: true }],
    fragments: Array.from({ length: 10 }, (_, i) => ({ seconds: i === 0 ? 16 : 15, correct: i !== 1 })),
    commonEntries: [1, 1, 1, 1, 1],
  }
  expect(pairedReport([a]).people[0]!.checks).toEqual({
    phoneMedian: 10, within10s: true, failedSaves: 0, found: 8, within15s: true, commonOnce: true,
  })
  a.checks.fragments.pop()
  a.checks.phone[0]!.saved = false
  a.checks.commonEntries[0] = 2
  expect(pairedReport([a]).people[0]!.checks).toMatchObject({
    within10s: false, failedSaves: 1, within15s: null, commonOnce: false,
  })
})

test('no timer reads before opt-in, never double-count, revocation clears even in-flight data', () => {
  let now = 0
  const clock = vi.fn(() => now)
  const timer = localTimer(clock)
  expect(timer.start('capture')).toBe(false)
  expect(timer.read()).toBeNull()
  expect(clock).not.toHaveBeenCalled()
  timer.consent(true)
  timer.start('capture')
  expect(() => timer.start('wait')).toThrow()
  now = 1250
  timer.stop()
  expect(timer.read()!.capture).toBe(1.25)
  timer.start('wait')
  timer.consent(false)
  timer.stop()
  expect(timer.read()).toBeNull()
  timer.consent(true)
  expect(timer.read()).toEqual(emptySeconds())
})
