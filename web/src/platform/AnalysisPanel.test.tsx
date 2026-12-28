// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { AnalysisCommand, AnalysisHistory } from '../../../contracts/analyses.ts'
import type { Measurement } from '../../../contracts/measurements.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import { AnalysisPanel } from './AnalysisPanel.tsx'

afterEach(cleanup)
const id = () => crypto.randomUUID()
const run = { recordId: id(), runId: id(), revisionId: id(), version: 2 }
const record: RecordDetail = {
  ...run, kind: 'experiment', execution: 'ended', body: '合成运行', events: [], sections: {},
  sourceRefs: [], relatedIds: [], mergedInto: null, mergedIds: [], occurred: { precision: 'unknown', localDate: null },
  filing: 'unfiled', createdAt: '2026-12-20T00:00:00.000Z', modifiedAt: '2026-12-21T00:00:00.000Z',
}
const measurements: Measurement[] = [1, 2].map(version => ({
  measurementId: id(), record: run, label: '同名测量', sample: { sampleId: id(), version },
  assets: [{ role: 'original', sourceId: id(), version }], readings: [{ label: '质量', status: 'pending' }],
}))
function history(): AnalysisHistory {
  const analysisId = id()
  const inputs = { runs: [{ ...run, version: 1, revisionId: id() }],
    measurementIds: [measurements[1]!.measurementId, id(), measurements[0]!.measurementId] }
  return { analysisId, sequence: 3, selectedVersion: 1, latestVersion: 2, next: null,
    items: [
      { analysisId, action: 'revise', sequence: 1, baseSequence: 0, version: 1,
        label: '首次', inputs, body: '旧版', readings: [] },
      { analysisId, action: 'revise', sequence: 2, baseSequence: 1, version: 2,
        label: '重算', inputs, body: '新版', readings: [
          { label: '质量', status: 'quantified', raw: '0.00', unit: 'mg', timepoint: '处理前' },
          { label: '质量', status: 'below_loq', timepoint: '处理后' },
        ] },
      { analysisId, action: 'select', sequence: 3, baseSequence: 2, version: 1, reason: '先用首版' },
    ] }
}
const host = (histories: AnalysisHistory[] = []) => ({ record, measurements, histories, disabled: false,
  onSave: vi.fn<(command: AnalysisCommand) => void>(), onDirty: vi.fn() })
const button = (name: string) => screen.getByRole('button', { name })
const fill = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } })
const click = (name: string) => fireEvent.click(button(name))

test('create from explicitly selected inputs and exact reading, keep draft during host failures', () => {
  const props = host()
  const { rerender } = render(<AnalysisPanel {...props} />)
  click('新建分析')
  expect(props.onDirty).toHaveBeenLastCalledWith(true)
  expect(screen.getByText(new RegExp(measurements[1]!.assets[0]!.sourceId))).toBeTruthy()
  fill('分析名称', '合成分析')
  fill('分析正文', '正文')
  expect(button('保存分析').matches(':disabled')).toBe(true)
  fireEvent.click(screen.getByLabelText('纳入当前运行'))
  fireEvent.click(screen.getByLabelText('纳入测量 2 · 同名测量'))
  click('添加分析读数')
  fill('分析读数 1 名称', '质量')
  fill('分析读数 1 数值', '0.00')
  expect(button('保存分析').matches(':disabled')).toBe(true)
  fill('分析读数 1 单位', 'mg')
  click('保存分析')
  expect(props.onSave).toHaveBeenCalledWith({ action: 'revise', baseSequence: 0, label: '合成分析', body: '正文',
    inputs: { measurementIds: [measurements[1]!.measurementId], runs: [run] },
    readings: [{ status: 'quantified', label: '质量', raw: '0.00', unit: 'mg' }] })
  rerender(<AnalysisPanel {...props} disabled />)
  expect(button('放弃编辑').matches(':disabled')).toBe(true)
  expect(button('保存分析').matches(':disabled')).toBe(true)
  rerender(<AnalysisPanel {...props} />)
  expect(screen.getByDisplayValue('0.00')).toBeTruthy()
  click('放弃编辑')
  expect(props.onDirty).toHaveBeenLastCalledWith(false)
})

test('revise latest with original ordered external and local inputs and all readings, never the other analysis', () => {
  const first = history(), second = history()
  const props = host([first, second])
  render(<AnalysisPanel {...props} />)
  const article = within(screen.getByRole('article', { name: '分析 2 · 重算' }))
  expect(article.getByText('最新第 2 版 · 采用第 1 版')).toBeTruthy()
  fireEvent.click(article.getByRole('button', { name: '追加修订' }))
  expect(screen.getAllByRole('button', { name: '追加修订' }).every(b => b.matches(':disabled'))).toBe(true)
  expect(screen.getByDisplayValue('新版')).toBeTruthy()
  fill('分析读数 1 状态', 'not_detected')
  expect(button('保存新版本').matches(':disabled')).toBe(true)
  expect(screen.getByDisplayValue('0.00')).toBeTruthy()
  fill('分析读数 1 状态', 'quantified')
  fill('分析正文', '复核')
  click('保存新版本')
  const latest = second.items[1]!
  if (latest.action !== 'revise') throw new Error('fixture')
  expect(props.onSave).toHaveBeenCalledWith({ action: 'revise', analysisId: second.analysisId,
    baseSequence: 3, inputs: latest.inputs, label: latest.label, body: '复核', readings: latest.readings })
})

test('adopt an explicit version with a reason and reject stale sequence while preserving edits', () => {
  const source = history()
  const props = host([source])
  const { rerender } = render(<AnalysisPanel {...props} />)
  click('选择采用版本')
  fill('采用版本', '2')
  fill('采用理由', '  ')
  expect(button('确认采用').matches(':disabled')).toBe(true)
  fill('采用理由', '核对原始读数')
  click('确认采用')
  expect(props.onSave).toHaveBeenCalledWith({ action: 'select', analysisId: source.analysisId, version: 2,
    baseSequence: 3, reason: '核对原始读数' })
  rerender(<AnalysisPanel {...props} histories={[history()]} />)
  expect(button('确认采用').matches(':disabled')).toBe(true)
  expect(screen.getByDisplayValue('核对原始读数')).toBeTruthy()
  rerender(<AnalysisPanel {...props} record={{ ...record, recordId: id() }} histories={[]} measurements={[]} />)
  expect(screen.queryByDisplayValue('核对原始读数')).toBeNull()
  expect(props.onDirty).toHaveBeenLastCalledWith(false)
})

test('an incomplete history or mismatched original inputs cannot offer a partial revision', () => {
  const source = history()
  const props = host([{ ...source, next: 3 }])
  const { rerender } = render(<AnalysisPanel {...props} />)
  expect(screen.queryByRole('button', { name: '追加修订' })).toBeNull()
  const revised = source.items[1]!
  if (revised.action !== 'revise') throw new Error('fixture')
  revised.inputs = { ...revised.inputs, measurementIds: [] }
  rerender(<AnalysisPanel {...props} histories={[source]} />)
  expect(screen.getByRole('alert').textContent).toContain('历史不完整')
  expect(screen.queryByRole('button', { name: '选择采用版本' })).toBeNull()
})
