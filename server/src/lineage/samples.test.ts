import { expect, test } from 'vitest'
import type { SampleState } from '../../../contracts/samples.ts'
import { isSampleHistory, planSamples } from './samples.ts'

const ref = ({ sampleId, version }: SampleState) => ({ sampleId, version })
const initial = { label: '合成样品', state: '原位置' }
const child = { label: '同名分装', state: '未使用' }
const reason = '合成事件'

test('invalid display text, extra keys and unsupported history identities fail before append', () => {
  for (const label of ['\n', 'A\u0000B', 'x\nB', '\u200b', 'A\u202EB', '\uD800']) {
    expect(() => planSamples({ action: 'create', value: { ...initial, label } }, new Map())).toThrow()
    expect(() => planSamples({ action: 'create', value: { ...initial, state: label } }, new Map())).toThrow()
  }
  expect(() => planSamples({ action: 'create', value: initial, spaceId: 'other' }, new Map())).toThrow()
  const created = planSamples({ action: 'create', value: { ...initial, label: '合成 🧪' } }, new Map())
  expect(isSampleHistory([created])).toBe(true)
})

function setup() {
  const heads = new Map<string, SampleState>()
  function append(command: unknown, prior?: SampleState) {
    const event = planSamples(command, heads, prior)
    for (const row of event.outputs) heads.set(row.sampleId, row)
    return event
  }
  const create = append({ action: 'create', value: initial })
  const parent = create.outputs[0]!
  const split = append({ action: 'split', parent: ref(parent), children: [child, child] })
  const left = split.outputs[0]!, right = split.outputs[1]!
  const transfer = append({ action: 'transfer', base: ref(parent), value: { ...initial, state: '新位置' }, reason })
  const moved = transfer.outputs[0]!
  return { create, parent, split, left, right, transfer, moved, heads, append }
}

test('same-label children retain distinct identities and their original parent version after transfer and combination', () => {
  const { create, parent, split, left, right, transfer, moved, append, heads } = setup()
  expect(parent).toEqual({ ...initial, ...ref(parent), version: 1, consumed: false, eventId: create.eventId })
  expect(split.outputs).toHaveLength(2)
  for (const row of split.outputs) {
    expect(row).toMatchObject({ ...child, version: 1, eventId: split.eventId, consumed: false })
  }
  expect(moved).toMatchObject({ sampleId: parent.sampleId, version: 2, state: '新位置', consumed: false })
  expect(split.command).toMatchObject({ parent: { sampleId: parent.sampleId, version: 1 } })
  const parents = [ref(right), ref(left)]
  const combine = append({ action: 'combine', parents, value: { label: '汇总', state: '合批' } })
  expect(combine.command).toMatchObject({ parents })
  expect(combine.outputs).toHaveLength(1)
  expect(combine.outputs[0]).toMatchObject({ version: 1, label: '汇总', state: '合批', consumed: false })
  expect(heads.size).toBe(4)
  expect([...heads.values()].every(row => !row.consumed)).toBe(true)
  expect(isSampleHistory([create, split, transfer, combine])).toBe(true)
})

test('stale versions, duplicate parents and implicit consumption are rejected without changing any heads', () => {
  const { parent, left, right, moved, heads, append } = setup()
  const before = structuredClone(heads)
  for (const input of [
    { action: 'split', parent: ref(parent), children: [child, child] },
    { action: 'combine', parents: [ref(left), ref(parent)], value: initial },
    { action: 'combine', parents: [ref(right), ref(right)], value: initial },
    { action: 'change', base: ref(parent), value: child, reason },
    { action: 'consume', base: ref(parent), confirmed: true, reason },
    { action: 'consume', base: ref(moved), reason },
    { action: 'consume', base: ref(moved), confirmed: false, reason },
  ]) expect(() => append(input)).toThrow()
  expect(heads).toEqual(before)
})

test('consumption blocks use until a reasoned correction restores the exact earlier state as a new version', () => {
  const { create, split, transfer, parent, left, moved, append } = setup()
  const consume = append({ action: 'consume', base: ref(moved), confirmed: true, reason })
  const used = consume.outputs[0]!
  expect(used).toMatchObject({ sampleId: parent.sampleId, version: 3, consumed: true })
  const base = ref(used)
  for (const input of [
    { action: 'consume', base, confirmed: true, reason },
    { action: 'change', base, value: initial, reason },
    { action: 'transfer', base, value: initial, reason },
    { action: 'split', parent: base, children: [child, child] },
    { action: 'combine', parents: [ref(left), base], value: initial },
  ]) expect(() => append(input)).toThrow()
  const correct = { action: 'restore', base, fromVersion: 1, reason: '更正误标' }
  for (const wrong of [undefined, left, moved, used]) expect(() => append(correct, wrong)).toThrow()
  expect(() => append({ ...correct, reason: '' }, parent)).toThrow()
  const restore = append(correct, parent)
  expect(restore.outputs).toEqual([{ ...parent, version: 4, eventId: restore.eventId }])
  expect(used.consumed).toBe(true)
  const change = append({ action: 'change', base: ref(restore.outputs[0]!), value: child, reason })
  expect(change.outputs[0]).toMatchObject({ ...child, sampleId: parent.sampleId, version: 5 })
  const history = [create, split, transfer, consume, restore, change]
  expect(isSampleHistory(history)).toBe(true)
  expect(isSampleHistory(history.filter(event => event !== consume))).toBe(false)
  expect(isSampleHistory([...history.slice(0, 4), { ...restore, command: { ...correct, fromVersion: 2 } }, change])).toBe(false)
})

test('replay rejects broken provenance, recycled identities, missing outputs and inconsistent snapshots', () => {
  const { create, split, parent, left, right, transfer } = setup()
  const moved = transfer.outputs[0]!
  const valid = [create, split, transfer]
  expect(isSampleHistory(valid)).toBe(true)
  for (const invalid of [
    [split, transfer], [create, transfer, split], [...valid, split],
    [create, { ...split, outputs: [left] }],
    [create, { ...split, outputs: [left, { ...right, sampleId: left.sampleId }] }],
    [create, { ...split, outputs: [left, { ...right, sampleId: parent.sampleId }] }],
    [create, { ...split, outputs: [left, { ...right, state: '篡改' }] }],
    [create, { ...split, outputs: [left, { ...right, eventId: create.eventId }] }],
    [create, { ...transfer, eventId: create.eventId, outputs: [{ ...moved, eventId: create.eventId }] }],
    [create, { ...transfer, outputs: [{ ...moved, version: 3 }] }],
    [create, { ...transfer, outputs: [{ ...moved, consumed: true }] }],
  ]) expect(isSampleHistory(invalid)).toBe(false)
})
