// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { HandoffChoices, HandoffSelection } from '../../../contracts/handoff-export.ts'
import { HandoffScope, hasHandoffStep } from './HandoffScope.tsx'

afterEach(cleanup)

const target = { workflowId: '00000000-0000-4000-8000-000000000001', version: 7 }
const first = { code: 'S-01', version: 1 }
const second = { code: 'S-01', version: 2 }
const text = { code: 'S-02', version: 5 }
const choices: HandoffChoices = {
  workflow: { code: 'WF-06', version: 7, asOf: '2026-12-01T09:03:21.123456Z' },
  methodVersion: 3,
  steps: [
    { order: 1, state: 'done', records: ['R-01'] },
    { order: 2, state: 'running', records: ['R-02', 'R-03'] },
    { order: 3, state: 'planned', records: ['R-02'] },
  ],
  records: [
    { code: 'R-01', version: 1, kind: 'discussion', sources: [text], events: [] },
    { code: 'R-02', version: 6, kind: 'experiment', sources: [first], events: [
      { order: 1, kind: 'return', sources: [first, second] },
      { order: 2, kind: 'observation', sources: [] },
    ] },
    { code: 'R-03', version: 2, kind: 'discussion', sources: [], events: [
      { order: 1, kind: 'note', sources: [] },
    ] },
  ],
  discussions: ['R-01', 'R-03'],
  sources: [
    { ...first, kind: 'managed', files: 2 }, { ...second, kind: 'managed', files: 1 },
    { ...text, kind: 'text', files: 0 },
  ],
}
const box = (name: RegExp) => screen.getByRole('checkbox', { name }) as HTMLInputElement
const absent = (name: RegExp) => expect(screen.queryByRole('checkbox', { name })).toBeNull()

function setup(initial: HandoffSelection = target, menu = choices) {
  const change = vi.fn<(selection: HandoffSelection) => void>()
  const props = { choices: menu, selection: initial, change, disabled: false }
  const page = render(<HandoffScope {...props} />)
  function toggle(name: RegExp) {
    const previous = change.mock.calls.length
    fireEvent.click(box(name))
    expect(change).toHaveBeenCalledTimes(previous + 1)
    const next = change.mock.calls[previous]![0]
    page.rerender(<HandoffScope {...props} selection={next} />)
    return next
  }
  return { ...page, props, change, toggle }
}

function withFields() {
  const menu = structuredClone(choices)
  menu.records[1]!.sources.push(text)
  const field = { record: 'R-02', version: 6, slot: 3, role: 'actual', status: 'confirmed', unit: 'V',
    judgment: 'uphold', canShareQuantity: true } as const
  menu.fields = [
    { ...field, sources: [{ ...first, position: 1 }, { ...text, position: 2 }] },
    { ...field, slot: 5, status: 'disputed', judgment: 'undo-uphold', canShareQuantity: false,
      sources: [{ ...text, position: 2 }] },
  ]
  return menu
}

const field3 = /^分享字段 R-02 · 第 6 版 · 槽位 3$/
const quantity3 = /^附带量值 R-02 · 第 6 版 · 槽位 3$/
const field5 = /^分享字段 R-02 · 第 6 版 · 槽位 5$/
const grant = { record: 'R-02', version: 6, slot: 3, quantity: false }

test('没有可分享字段时也在首项选择前讲明原文和测量结果的范围', () => {
  setup()
  absent(/^分享字段/)
  const notice = screen.getByText(/记录正文或来源摘录仍可能含有数值/)
  expect(notice.textContent).toContain('只控制结构化字段')
  expect(notice.textContent).toContain('所选步骤、测量和分析结果也可能包含判断或原始量值')
  expect(notice.compareDocumentPosition(box(/^第 1 步/)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
})

test('字段与量值分别同意，撤销维持原值的字段不能附带量值，取消后不恢复勾选', () => {
  const { toggle, props, rerender } = setup(target, withFields())
  expect(box(field3).checked).toBe(false)
  expect(box(quantity3).disabled).toBe(true)
  expect(box(quantity3).checked).toBe(false)
  expect(screen.getByText(/正文或来源摘录仍可能含有数值/)).toBeTruthy()
  expect(screen.getByText('已撤销维持原值')).toBeTruthy()
  absent(/^附带量值 .*槽位 5/)
  toggle(field5)
  expect(toggle(field3)).toStrictEqual({ ...target, fields: [grant, { ...grant, slot: 5 }] })
  expect(box(quantity3).checked).toBe(false)
  expect(toggle(quantity3).fields).toStrictEqual([{ ...grant, quantity: true }, { ...grant, slot: 5 }])
  toggle(field3)
  expect(toggle(field3).fields).toStrictEqual([grant, { ...grant, slot: 5 }])
  toggle(field5)
  expect(toggle(field3)).toStrictEqual(target)
  rerender(<HandoffScope {...props} disabled selection={{ ...target, fields: [grant] }} />)
  expect(box(field3).disabled && box(quantity3).disabled).toBe(true)
  rerender(<HandoffScope {...props} selection={{ ...target, fields: [{ ...grant, version: 7 }] }} />)
  expect(box(field3).checked).toBe(false)
  expect(box(quantity3).disabled).toBe(true)
})

test('裁掉确切来源版本或最后引用步骤只会移除相应字段，恢复范围仍需重新授权', () => {
  const { toggle } = setup(target, withFields())
  toggle(field3)
  toggle(quantity3)
  toggle(field5)
  const permissions = [{ ...grant, quantity: true }, { ...grant, slot: 5 }]
  expect(toggle(/^排除来源 S-01 · 第 2 版/).fields).toStrictEqual(permissions)
  expect(toggle(/^排除来源 S-01 · 第 1 版/).fields).toStrictEqual([{ ...grant, slot: 5 }])
  absent(field3)
  toggle(/^排除来源 S-01 · 第 1 版/)
  expect(box(field3).checked || box(quantity3).checked).toBe(false)
  toggle(field3)
  toggle(quantity3)
  toggle(/^包含讨论 R-01/)
  expect(toggle(/^第 2 步/).fields).toStrictEqual(permissions)
  expect(toggle(/^第 3 步/)).not.toHaveProperty('fields')
  absent(field3)
  absent(field5)
  toggle(/^第 2 步/)
  expect(box(field3).checked || box(field5).checked || box(quantity3).checked).toBe(false)
})

test('keeps full revision ordinals, excludes private discussions by default and requires individual opt-in', () => {
  const { toggle, change } = setup()
  expect(change).not.toHaveBeenCalled()
  expect(screen.getByText('WF-06 · 第 7 版')).toBeTruthy()
  expect(screen.getByText(choices.workflow.asOf)).toBeTruthy()
  expect(document.body.textContent).not.toContain(target.workflowId)
  expect(box(/^第 1 步/).checked).toBe(true)
  expect(screen.getByText(/仅含未选讨论/)).toBeTruthy()
  expect(box(/^包含讨论 R-01 · 第 1 版/).checked).toBe(false)
  absent(/^排除来源 S-02/)
  absent(/^排除 R-03/)
  expect(toggle(/^包含讨论 R-03/)).toEqual({ ...target, excludeRefs: ['R-01'] })
  expect(box(/^排除 R-03 的事件 1/).checked).toBe(false)
  expect(toggle(/^包含讨论 R-01/)).toEqual({ ...target, excludeRefs: [] })
  expect(box(/^排除来源 S-02/).checked).toBe(false)
  expect(toggle(/^包含讨论 R-03/)).toEqual({ ...target, excludeRefs: ['R-03'] })
  absent(/^排除 R-03/)
})

test('retains shared records and prevents removing the last effective step', () => {
  const { toggle } = setup()
  expect(toggle(/^第 2 步/)).toEqual({ ...target, steps: [1, 3] })
  expect(box(/^排除 R-02 的事件 1/).checked).toBe(false)
  expect(box(/^第 3 步/).disabled).toBe(true)
  toggle(/^包含讨论 R-01/)
  expect(toggle(/^第 3 步/)).toEqual({ ...target, steps: [1], excludeRefs: ['R-03'] })
  absent(/^排除 R-02/)
  expect(box(/^第 1 步/).disabled).toBe(true)
  const empty = toggle(/^包含讨论 R-01/)
  expect(hasHandoffStep(choices, empty)).toBe(false)
  expect(screen.getByRole('alert').textContent).toContain('没有可交接的步骤')
  expect(hasHandoffStep(choices, toggle(/^第 2 步/))).toBe(true)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(hasHandoffStep({ ...choices, steps: [{ order: 1, records: [], state: 'planned' }] }, target)).toBe(true)
})

test('excludes only the selected event and exact source version without enabling discussions or sharing attachment metadata', () => {
  const { toggle } = setup()
  const event = { record: 'R-02', order: 1 }
  expect(toggle(/^排除 R-02 的事件 1/)).toEqual({ ...target, excludeEvents: [event] })
  absent(/^排除来源 S-01 · 第 2 版/)
  expect(box(/^排除来源 S-01 · 第 1 版/).checked).toBe(false)
  expect(toggle(/^排除 R-02 的事件 1/)).toEqual({ ...target, excludeEvents: [] })
  expect(toggle(/^排除来源 S-01 · 第 2 版/)).toEqual({ ...target, excludeEvents: [], excludeSources: [second] })
  expect(box(/^排除来源 S-01 · 第 1 版/).checked).toBe(false)
  expect(toggle(/^排除 R-02 的事件 1/)).toEqual({ ...target, excludeEvents: [event], excludeSources: [second] })
  expect(screen.getByText(/已无引用/)).toBeTruthy()
  expect(toggle(/^排除来源 S-01 · 第 2 版/)).toEqual({ ...target, excludeEvents: [event], excludeSources: [] })
  absent(/^排除来源 S-01 · 第 2 版/)
})

test('uses the pinned method only on request and obeys replacement props, version mismatch and disabled controls', () => {
  const { props, change, rerender, toggle } = setup()
  expect(toggle(/^附带空白方法模板 · 第 3 版/)).toEqual({ ...target, methodVersion: 3 })
  expect(toggle(/^附带空白方法模板/)).toEqual(target)
  rerender(<HandoffScope {...props} disabled choices={{ ...choices, methodVersion: null }} />)
  absent(/^附带空白方法模板/)
  for (const input of screen.getAllByRole('checkbox')) expect((input as HTMLInputElement).disabled).toBe(true)
  const switched = { ...target, version: 8 }
  rerender(<HandoffScope {...props} selection={switched} />)
  expect(hasHandoffStep(choices, switched)).toBe(false)
  expect(screen.getByRole('alert').textContent).toContain('版本已变化')
  absent(/./)
  expect(change).toHaveBeenCalledTimes(2)
})
