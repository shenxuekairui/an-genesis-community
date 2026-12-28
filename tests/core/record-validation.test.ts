import { expect, test } from 'vitest'
import type { CreateSource } from '../../contracts/core.ts'
import { exampleSources } from '../../contracts/examples.ts'
import type { Execution, Occurred, RecordKind } from '../../contracts/records.ts'
import { validateExecution, validateLocator, validateOccurred } from '../../server/src/records/validation.ts'

function rejects(action: () => void) {
  expect(action).toThrow(expect.objectContaining({ status: 400, message: 'INVALID_INPUT' }))
}

test('retains the original local date and precision, including midnight across time zones', () => {
  const values: Occurred[] = [
    { localDate: null, precision: 'unknown' },
    { localDate: '2000-02-29', precision: 'day' },
    { localDate: '2024-02-29', localTime: '23:59', zone: 'Asia/Shanghai', precision: 'minute' },
    { localDate: '2024-03-01', localTime: '00:00:00', zone: 'America/New_York', precision: 'second' },
  ]
  for (const value of values) {
    const original = { ...value }
    validateOccurred(value)
    expect(value).toEqual(original)
  }
})

test('rejects invalid calendar dates, time zones and conflicting precision', () => {
  for (const localDate of ['2026-02-29', '1900-02-29', '2024-04-31', '2024-13-01', '2024-2-9', '0000-01-01']) {
    rejects(() => validateOccurred({ localDate, precision: 'day' }))
  }
  const localDate = '2024-03-01'
  const invalid: Occurred[] = [
    { localDate, precision: 'day', zone: 'Unknown/Nowhere' },
    { localDate, precision: 'unknown' },
    { localDate: null, localTime: '00:00', precision: 'unknown' },
    { localDate: null, precision: 'day' },
    { localDate, localTime: '00:00', precision: 'day' },
    { localDate, precision: 'minute' },
    { localDate, localTime: '24:00', precision: 'minute' },
    { localDate, localTime: '13:60', precision: 'minute' },
    { localDate, localTime: '13:30:00', precision: 'minute' },
    { localDate, localTime: '13:30', precision: 'second' },
    { localDate, localTime: '13:30:60', precision: 'second' },
  ]
  for (const value of invalid) rejects(() => validateOccurred(value))
})

const text: CreateSource = { kind: 'text', text: '甲🧪β' }
const managed = exampleSources.find(source => source.kind === 'managed')!
const external: CreateSource = { kind: 'external', locator: 'offline/results.xlsx' }

test('text spans are nonempty half-open Unicode code point intervals', () => {
  validateLocator(text, { kind: 'text', start: 1, end: 2 })
  validateLocator(text, { kind: 'text', start: 0, end: 3 })
  for (const [start, end] of [[2, 4], [-1, 1], [2, 1], [1, 1], [1.5, 2], [0, 1.5]] as const) {
    rejects(() => validateLocator(text, { kind: 'text', start, end }))
  }
  rejects(() => validateLocator(managed, { kind: 'text', start: 0, end: 1 }))
})

test('page and normalized region must fit the referenced managed version', () => {
  const region = { kind: 'region', page: 1, x: 0, y: 0.75, w: 1, h: 0.25 } as const
  validateLocator(managed, { kind: 'page', page: 1 })
  validateLocator(managed, region)
  for (const page of [0, 2, 1.5]) {
    rejects(() => validateLocator(managed, { kind: 'page', page }))
    rejects(() => validateLocator(managed, { ...region, page }))
  }
  for (const change of [{ x: -0.1 }, { x: 0.1 }, { h: 0.26 }, { h: 0 }, { w: -1 }, { y: NaN }]) {
    rejects(() => validateLocator(managed, { ...region, ...change }))
  }
  rejects(() => validateLocator(external, region))
  rejects(() => validateLocator(text, { kind: 'page', page: 1 }))
})

test('cell references use named sheets and one-based coordinates without reading an external location', () => {
  const cell = { kind: 'cell', sheet: '组一', row: 1, column: 1 } as const
  validateLocator(managed, cell)
  validateLocator(external, cell)
  rejects(() => validateLocator(text, cell))
  for (const change of [{ sheet: '  ' }, { column: 0 }, { row: -1 }, { row: 1.5 }, { column: 2 ** 53 }]) {
    rejects(() => validateLocator(external, { ...cell, ...change }))
  }
})

const executions: Execution[] = ['draft', 'planned', 'running', 'ended', 'aborted', 'cancelled']

test('only experiments and plans can enter execution, including retrospective confirmation', () => {
  const unrelated: RecordKind[] = ['observation', 'measurement', 'discussion', 'todo', 'note', 'reservation']
  for (const kind of unrelated) {
    validateExecution(kind, null, 'draft', false)
    for (const state of executions.slice(1)) rejects(() => validateExecution(kind, 'draft', state, true))
  }
  for (const kind of ['experiment', 'plan'] as const) {
    validateExecution(kind, null, 'planned', false)
    validateExecution(kind, 'planned', 'cancelled', false)
    for (const previous of [null, 'draft', 'planned'] as const) {
      for (const next of ['running', 'ended', 'aborted'] as const) {
        rejects(() => validateExecution(kind, previous, next, false))
        validateExecution(kind, previous, next, true)
      }
    }
  }
})

test('allows body-only edits in every state while preserving actual runs and terminal outcomes', () => {
  for (const state of executions) validateExecution('experiment', state, state, false)
  for (const next of ['aborted', 'ended'] as const) validateExecution('plan', 'running', next, false)
  for (const next of ['planned', 'draft', 'cancelled'] as const) {
    rejects(() => validateExecution('experiment', 'running', next, true))
  }
  for (const terminal of ['aborted', 'ended', 'cancelled'] as const) {
    for (const next of executions) {
      if (next !== terminal) rejects(() => validateExecution('experiment', terminal, next, true))
    }
  }
})
