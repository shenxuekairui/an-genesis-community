// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { TraceEdge, TraceNode, TraceRef, TraceSnapshot, TracePort } from '../../../contracts/trace.ts'
import { createTracePortWorkspaceAdapter, traceRefKey } from '../features/trace/index.ts'
import { SampleTraceContext } from './SampleTraceContext.tsx'

afterEach(cleanup)
const ref = (kind: TraceRef['kind']): TraceRef => ({ kind, id: crypto.randomUUID(), version: 1 })
const file = ref('file'), sample = ref('sample'), later = { ...sample, version: 2 }
const first = ref('run'), second = ref('run'), child = ref('sample'), station = ref('measurement')
const edge = (from: TraceRef, to: TraceRef, role: string): TraceEdge => ({ from, to, role, id: crypto.randomUUID() })
const nodes: TraceNode[] = [
  { ...file, kind: 'file', label: 'fid', availability: 'managed' },
  { ...sample, kind: 'sample', label: '甲', state: '首批' },
  { ...later, kind: 'sample', label: '甲', state: '冷藏' },
  { ...child, kind: 'sample', label: '甲', state: '产物' },
  { ...first, kind: 'run', label: '合成运行' }, { ...second, kind: 'run', label: '合成运行' },
  { ...station, kind: 'measurement', label: '站点观测' },
]
const edges = [edge(sample, later, '状态变更'), edge(sample, first, '输入'), edge(later, second, '输入'),
  edge(first, child, '产出'), edge(second, station, '测量'), edge(file, station, '站点')]
const snapshot = (root: TraceRef): TraceSnapshot => ({ root, nodes, edges, truncated: false })

test('same-labelled runs link only to their exact sample inputs and return to the chosen original', async () => {
  const read = vi.fn<TracePort['read']>(async root => snapshot(root))
  const port = createTracePortWorkspaceAdapter({ read })
  render(<SampleTraceContext port={port} scopeId="scope" initialRoot={first}
    availableTargets={[{ ref: file, title: '文件 1' }]} />)
  fireEvent.click(await screen.findByRole('button', { name: '文件 1' }))
  await waitFor(() => expect(screen.getByTestId('trace-node-inspector').textContent).toContain(traceRefKey(file)))
  const row = (run: TraceRef) => screen.getByRole('article', { name: '运行输入 ' + run.id })
  expect(row(first).textContent).toContain('第 1 版 · 首批')
  expect(row(second).textContent).toContain('第 2 版 · 冷藏')
  expect(screen.getByRole('region', { name: '运行输入时的样品' }).textContent).not.toContain('产物')
  const card = screen.getByTestId('trace-measurement-' + station.id + '-v1')
  expect(card.textContent).toContain('未关联样品状态')
  for (const [run, target] of [[first, sample], [second, later]] as const) {
    fireEvent.click(within(row(run)).getByRole('button', { name: '查看输入时的样品版本' }))
    await waitFor(() => expect(screen.getByTestId('trace-node-inspector').textContent).toContain(traceRefKey(target)))
    expect(read.mock.calls.at(-1)?.[0]).toEqual(target)
    fireEvent.click(screen.getByText('返回原追溯起点'))
    await waitFor(() => expect(screen.getByTestId('trace-node-inspector').textContent).toContain(traceRefKey(file)))
  }
})

test('analysis switching is a local view, starts empty and forgets the choice after changing roots', async () => {
  const one = ref('analysis')
  const two = { ...one, version: 2 }
  const read = vi.fn<TracePort['read']>(async root => ({
    root, truncated: false, nodes: [...nodes.filter(node => node.id === file.id || node.id === station.id),
      { ...one, kind: 'analysis', label: '合成校正' }, { ...two, kind: 'analysis', label: '合成校正' }],
    edges: [edge(file, station, '站点'), edge(station, one, '分析输入'), edge(station, two, '分析输入')],
  }))
  const port = createTracePortWorkspaceAdapter({ read })
  render(<SampleTraceContext port={port} scopeId="scope" initialRoot={file}
    availableTargets={[{ ref: station, title: '独立测量' }]} />)
  const view = (n: number) => screen.getByTestId('trace-analysis-version-' + one.id + '-v' + n)
  await screen.findByTestId('trace-analysis-group-' + one.id)
  expect(view(1).getAttribute('aria-pressed')).toBe('false')
  expect(view(2).getAttribute('aria-pressed')).toBe('false')
  for (const n of [1, 2]) {
    fireEvent.click(view(n))
    expect(view(n).getAttribute('aria-pressed')).toBe('true')
    expect(view(3 - n).getAttribute('aria-pressed')).toBe('false')
  }
  expect(read).toHaveBeenCalledOnce()
  fireEvent.click(screen.getByRole('button', { name: '独立测量' }))
  await waitFor(() => expect(screen.getByTestId('trace-node-inspector').textContent).toContain(traceRefKey(station)))
  expect(view(2).getAttribute('aria-pressed')).toBe('false')
})

test('no input rows survive a port replacement, scoped failure or a no-sample graph', async () => {
  const port = createTracePortWorkspaceAdapter({ read: async root => ({ ...snapshot(root), truncated: true }) })
  const view = render(<SampleTraceContext port={port} scopeId="alpha" initialRoot={file} />)
  await screen.findByText(/追溯结果已截断，仅列出/)
  const unavailable = createTracePortWorkspaceAdapter({ read: async () => null })
  view.rerender(<SampleTraceContext port={unavailable} scopeId="beta" initialRoot={file} />)
  expect(screen.queryByRole('region', { name: '运行输入时的样品' })).toBeNull()
  const plain = createTracePortWorkspaceAdapter({ read: async root => ({
    root, nodes: [nodes[0]!], edges: [], truncated: false,
  }) })
  view.rerender(<SampleTraceContext port={plain} scopeId="beta" initialRoot={file} />)
  await screen.findByTestId('trace-node-inspector')
  expect(screen.queryByRole('region', { name: '运行输入时的样品' })).toBeNull()
  expect(document.body.textContent).not.toContain(sample.id)
})
