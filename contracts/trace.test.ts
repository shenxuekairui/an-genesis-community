import { expect, test } from 'vitest'
import { isTraceSnapshot, type TraceRef, type TracePort } from './trace.ts'
import { exampleTrace } from './trace-fixture.ts'

const id = (n: number) => '00000000-0000-4000-b000-' + String(n).padStart(12, '0')
const ref = <K extends TraceRef['kind']>(kind: K, n: number, version = 1) => ({ kind, id: id(n), version })
const link = (n: number, from: TraceRef, to: TraceRef, role: string) => ({ id: id(n), from, to, role })
const fid = ref('source', 1)
const other = ref('source', 2)
const measurement = ref('measurement', 3)
const sample = ref('sample', 5, 2)
const later = ref('sample', 5, 3)
const run = ref('run', 6)
const batch = ref('run', 8)

test('scoped mock preserves two fid identities, sample history, retest and both analysis versions', async () => {
  const port: TracePort = {
    async read(root, signal) {
      signal?.throwIfAborted()
      const result = exampleTrace()
      return isTraceSnapshot(result, root) ? result : null
    },
  }
  const view = await port.read(fid)
  expect(view?.nodes.filter(n => n.label === 'fid').map(n => n.id)).toEqual([fid.id, other.id])
  expect(view?.nodes.filter(n => n.id === sample.id).map(n => n.version)).toEqual([2, 3])
  expect(view?.nodes.filter(n => n.kind === 'measurement')).toHaveLength(2)
  expect(view?.nodes.filter(n => n.kind === 'analysis').map(n => n.version)).toEqual([1, 2])
  expect(await port.read(other)).toBeNull()
  await expect(port.read(fid, AbortSignal.abort())).rejects.toThrow()
})

test('allows an unlinked file, truncated projections and calculations without samples', () => {
  const file = ref('file', 42)
  const original = { ...file, label: '配置', availability: 'managed' }
  const view = { root: file, nodes: [original], edges: [], truncated: false }
  expect(isTraceSnapshot(view, file)).toBe(true)
  const nodes = [original, { ...run, label: '中止' }, { ...batch, label: '重跑' }]
  const edges = [link(60, file, run, '输入'), link(61, file, batch, '输入')]
  expect(isTraceSnapshot({ ...view, nodes, edges, truncated: true }, file)).toBe(true)
  for (const availability of ['external', 'text']) {
    expect(isTraceSnapshot({ ...view, nodes: [{ ...original, availability }] }, file)).toBe(false)
  }
})

test('rejects duplicate, dangling or unrelated evidence and mismatched root identity', () => {
  const view = exampleTrace()
  const { nodes, edges } = view
  for (const root of [other, { ...fid, version: 2 }, ref('file', 1)]) expect(isTraceSnapshot(view, root)).toBe(false)
  for (const bad of [
    { nodes: [...nodes, nodes[0]] }, { nodes: nodes.slice(1) },
    { nodes: [...nodes, { ...ref('record', 50), label: '无关' }] },
    { edges: [...edges, edges[0]] }, { edges: edges.slice(1) },
    { edges: [...edges, link(44, later, { ...measurement, version: 2 }, '测量')] },
    { edges: [...edges, link(45, fid, fid, '自引用')] },
  ]) expect(isTraceSnapshot({ ...view, ...bad }, fid)).toBe(false)
})

test('rejects missing sample state, unsafe numbers and unexpected fields at every boundary', () => {
  const view = exampleTrace()
  for (const patch of [
    { spaceId: id(88) }, { root: { ...fid, userId: id(89) } }, { truncated: undefined },
    { nodes: view.nodes.map(n => n.kind === 'sample' ? { ...n, state: '   ' } : n) },
    { nodes: view.nodes.map(n => ({ ...n, path: 'synthetic' })) },
    { edges: view.edges.map(e => ({ ...e, token: 'synthetic' })) },
    { edges: view.edges.map(e => ({ ...e, role: '' })) },
  ]) expect(isTraceSnapshot({ ...view, ...patch }, fid)).toBe(false)
  for (const bad of ['\0', ' \u200b', '\ud800', '前\u0000后']) {
    const nodes = view.nodes.map(n => n.kind === 'sample' ? { ...n, state: bad } : n)
    const edges = view.edges.map(e => ({ ...e, role: bad }))
    expect(isTraceSnapshot({ ...view, nodes }, fid)).toBe(false)
    expect(isTraceSnapshot({ ...view, edges }, fid)).toBe(false)
  }
  for (const version of [0, 1.1, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const root = { ...fid, version }
    expect(isTraceSnapshot({ ...view, root }, root)).toBe(false)
  }
})
