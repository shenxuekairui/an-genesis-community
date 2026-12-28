import { expect, test } from 'vitest'
import { chronological, compose, draftFor, pendingActions, stepFor } from './workflow-draft.ts'

test('ordering uses known local times, then unknown dates, preserving each original pin', () => {
  const unknown = stepFor()
  const dated = ['2026-10-02', '2026-10-01', '2026-10-01'].map((localDate, i) => stepFor({
    recordId: crypto.randomUUID(), version: 2, kind: 'experiment', body: '观察 ' + i, execution: 'ended',
    sections: {}, occurred: { localDate, localTime: i === 1 ? '16:35' : '09:30', precision: 'minute' },
  }))
  const original = [unknown, ...dated]
  const before = structuredClone(original)
  expect(chronological(original)).toEqual([before[3], before[2], before[1], before[0]])
  expect(original).toEqual(before)
})

test('existing action items are shown for confirmation once without copying them into authored todos', () => {
  const source = {
    recordId: crypto.randomUUID(), version: 1, kind: 'discussion', body: '合成讨论', execution: 'draft',
    sections: { todo: '核实结果' }, occurred: { localDate: null, precision: 'unknown' },
  } as const
  const steps = [stepFor(source), stepFor(source)]
  const draft = { ...draftFor(), question: '如何复测', steps }
  expect(compose({ ...draft, confirmed: true })).toBeUndefined()
  for (const step of steps) step.state = 'done'
  expect(pendingActions(draft)).toEqual(['讨论 · 合成讨论 · 核实结果'])
  expect(compose(draft)).toBeUndefined()
  expect(compose({ ...draft, confirmed: true })?.todos).toEqual([])
})
