// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { Measurement, MeasurementCommand } from '../../../contracts/measurements.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import type { SampleUsePage } from '../../../contracts/run-samples.ts'
import { MeasurementPanel } from './MeasurementPanel.tsx'

afterEach(cleanup)
const id = () => crypto.randomUUID()
const input = (label: string) => screen.getByLabelText(label, { exact: true })
const fill = (label: string, value: string) => fireEvent.change(input(label), { target: { value } })
const button = (name: string) => screen.getByRole('button', { name })
const save = () => fireEvent.click(button('保存测量'))

function fixture() {
  const run = { recordId: id(), version: 3, revisionId: id(), runId: id() }
  const prior = { ...run, version: 2, revisionId: id() }
  const source = { sourceId: id(), version: 4 }
  const record: RecordDetail = {
    ...run, kind: 'experiment', execution: 'ended', body: '合成实验', sections: {}, relatedIds: [], filing: 'unfiled',
    occurred: { localDate: null, precision: 'unknown' }, createdAt: '', modifiedAt: '', mergedInto: null, mergedIds: [],
    events: [], sourceRefs: [source, { ...source, locator: { kind: 'page', page: 2 } }, { ...source, version: 7 }],
  }
  const sample = { sampleId: id(), version: 2 }
  const state = { ...sample, eventId: id(), consumed: false, label: '同名样品', state: '合成当时状态' }
  const use = { run: prior, sample, role: 'input' as const, eventId: id() }
  const uses: SampleUsePage['items'] = [
    { use, state },
    { use: { ...use, eventId: id(), role: 'output', run, sample: { ...sample, version: 3 } },
      state: { ...state, version: 3, state: '合成更新状态' } },
    { use: { ...use, eventId: id(), run: { ...prior, runId: id() } }, state },
    { use: { ...use, eventId: id(), run: { ...prior, version: 4 } }, state },
    { use: { ...use, eventId: id() }, state: { ...state, version: 9 } },
  ]
  const onSave = vi.fn<(command: MeasurementCommand) => void>()
  const onDirty = vi.fn()
  const props = { record, uses, measurements: [] as Measurement[], disabled: false, onSave, onDirty }
  const view = render(<MeasurementPanel {...props} />)
  return { ...view, props, onSave, onDirty, use, source, run, prior, state }
}

test('pins the selected earlier binding, exact asset versions and literal numbers in one measurement', () => {
  const h = fixture()
  expect(h.onDirty).toHaveBeenLastCalledWith(false)
  expect(within(input('测量样品')).getAllByRole('option')).toHaveLength(4)
  fill('测量名称', '第一次测量')
  fill('测量样品', h.use.eventId)
  expect(screen.getByText('合成当时状态')).toBeTruthy()
  expect(h.onDirty).toHaveBeenLastCalledWith(true)
  const sources = screen.getAllByRole('group', { name: /来源 / })
  expect(sources).toHaveLength(2)
  fireEvent.click(within(sources[0]!).getByLabelText('原件'))
  fireEvent.click(within(sources[1]!).getByLabelText('配置'))
  fill('读数名称', '电流')
  fill('原始数值', '+1.00e-400')
  fill('单位', 'μA')
  fill('时间点', '30 min')
  fireEvent.click(button('添加读数'))
  const second = within(screen.getByRole('group', { name: '读数 2' }))
  fireEvent.change(second.getByLabelText('读数名称'), { target: { value: '电流' } })
  fireEvent.change(second.getByLabelText('读数状态'), { target: { value: 'below_loq' } })
  fireEvent.change(second.getByLabelText('时间点'), { target: { value: '60 min' } })
  save()
  expect(h.onSave).toHaveBeenCalledTimes(1)
  expect(h.onSave.mock.calls[0]![0]).toStrictEqual({
    record: h.run, label: '第一次测量', sample: { ...h.use.sample, useEventId: h.use.eventId },
    assets: [{ ...h.source, role: 'original' }, { ...h.source, version: 7, role: 'configuration' }],
    readings: [{ label: '电流', status: 'quantified', raw: '+1.00e-400', unit: 'μA', timepoint: '30 min' },
      { label: '电流', status: 'below_loq', timepoint: '60 min' }],
  })
})

test('requires explicit sample choice, rejects invalid input, keeps the draft while disabled and after rejection', () => {
  const h = fixture()
  fill('测量名称', '合成重测')
  fill('读数名称', '电势')
  fill('原始数值', '−0.00')
  fill('单位', 'mV')
  save()
  expect(screen.getByRole('alert').textContent).toContain('无样品')
  fill('测量样品', 'none')
  for (const raw of [' 0', 'NaN', '1/4', '4'.repeat(257)]) {
    fill('原始数值', raw)
    save()
    expect(screen.getByRole('alert').textContent).toContain('第 1 条')
  }
  fill('原始数值', '−0.00')
  fill('时间点', '  ')
  save()
  expect(h.onSave).not.toHaveBeenCalled()
  fill('时间点', '')
  save()
  expect(h.onSave.mock.calls[0]![0]).toStrictEqual({ record: h.run, label: '合成重测', assets: [],
    readings: [{ label: '电势', status: 'quantified', raw: '−0.00', unit: 'mV' }] })
  h.rerender(<MeasurementPanel {...h.props} disabled />)
  const form = screen.getByRole('form', { name: '登记测量' })
  expect([...form.querySelectorAll('input,select,button')].every(el => el.matches(':disabled'))).toBe(true)
  fireEvent.submit(form)
  expect(h.onSave).toHaveBeenCalledTimes(1)
  h.rerender(<MeasurementPanel {...h.props} />)
  expect(screen.getByDisplayValue('−0.00')).toBeTruthy()
  expect(h.onDirty).toHaveBeenLastCalledWith(true)
  fireEvent.click(button('放弃测量草稿'))
  expect(screen.queryByDisplayValue('−0.00')).toBeNull()
  expect(h.onDirty).toHaveBeenLastCalledWith(false)
})

test('non-quantitative statuses omit both raw and unit, a station alone also supports explicit no-sample', () => {
  const h = fixture()
  fill('测量名称', '站点采集')
  fill('测量样品', 'none')
  fill('读数名称', '信号')
  fill('原始数值', '0.00')
  fill('单位', 'V')
  for (const status of ['unrecorded', 'pending', 'received', 'failed', 'not_detected', 'below_loq']) {
    fill('读数状态', status)
    save()
    expect(h.onSave.mock.calls.at(-1)![0].readings).toStrictEqual([{ label: '信号', status }])
  }
  fill('读数状态', 'quantified')
  expect(screen.getByDisplayValue('0.00')).toBeTruthy()
  fireEvent.click(button('移除读数'))
  save()
  expect(screen.getByRole('alert').textContent).toContain('一项来源')
  expect(h.onSave).toHaveBeenCalledTimes(6)
  fireEvent.click(screen.getAllByLabelText('站点')[0]!)
  save()
  expect(h.onSave.mock.calls.at(-1)![0]).toStrictEqual({ record: h.run, label: '站点采集',
    assets: [{ ...h.source, role: 'station' }], readings: [] })
})

test('history preserves distinct measurements and fixed versions, a changed record cannot inherit the draft', () => {
  const h = fixture()
  const first: Measurement = { measurementId: id(), record: h.prior, label: '合成测量',
    sample: { ...h.use.sample, useEventId: h.use.eventId }, assets: [{ ...h.source, role: 'original' }],
    readings: [{ status: 'quantified', label: '电势', raw: '−0.00', unit: 'mV', timepoint: 'T1' }] }
  const second: Measurement = { measurementId: id(), record: h.run, label: '合成测量', assets: [],
    readings: [{ status: 'not_detected', label: '电势', timepoint: 'T2' }] }
  h.rerender(<MeasurementPanel {...h.props} measurements={[first, second]} />)
  const history = screen.getByRole('region', { name: '测量历史' })
  const entries = within(history).getAllByRole('article')
  expect(entries).toHaveLength(2)
  for (const text of [first.measurementId, h.run.runId, h.prior.revisionId, h.use.eventId, h.state.sampleId,
    h.state.state, h.source.sourceId, '第 4 版', '−0.00 mV', '时间点 T1']) expect(entries[0]!.textContent).toContain(text)
  for (const text of [second.measurementId, h.run.runId, '无样品', '未检出', '时间点 T2']) {
    expect(entries[1]!.textContent).toContain(text)
  }
  fill('测量名称', '仅原记录')
  h.rerender(<MeasurementPanel {...h.props} record={{ ...h.props.record, revisionId: id(), version: 4 }} />)
  expect(screen.queryByDisplayValue('仅原记录')).toBeNull()
  expect(h.onDirty).toHaveBeenLastCalledWith(false)
})
