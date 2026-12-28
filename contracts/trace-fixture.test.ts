import { expect, test } from 'vitest'
import { exampleBlendTrace, exampleStationTrace, exampleTrace, exampleTracePort } from './trace-fixture.ts'
import { isTraceSnapshot, type TraceRef } from './trace.ts'

test('fid can reach its pinned L-18, E-018, T-18 and P-06 without substituting a later version', async () => {
  const { root } = exampleTrace()
  const graph = (await exampleTracePort().read(root))!
  let here: TraceRef = root
  const path = []
  for (const role of ['原始谱', '初测', '取样', '输入', '制备']) {
    const target = here
    const edge = graph.edges.find(e => e.role === role && e.to.id === target.id &&
      e.to.kind === target.kind && e.to.version === target.version)!
    const node = graph.nodes.find(n => n.id === edge.from.id &&
      n.version === edge.from.version && n.kind === edge.from.kind)!
    path.push([node.label, node.version])
    here = edge.from
  }
  expect(path).toEqual([['初测', 1], ['L-18', 2], ['E-018', 1], ['T-18', 1], ['P-06', 1]])
})

test('both branches of a split lead to the blend and the exact version of the original batch', async () => {
  const port = exampleTracePort()
  const { root } = exampleBlendTrace()
  const view = (await port.read(root))!
  expect(isTraceSnapshot(view, root)).toBe(true)
  const before = view.edges.filter(e => e.role === '分装')
  const after = view.edges.filter(e => e.role === '混合')
  expect(before).toHaveLength(2)
  expect(after.map(e => e.from)).toEqual(before.map(e => e.to))
  expect(before[0]!.from).toEqual(before[1]!.from)
  expect(before[0]!.from.version).toBe(4)
  expect(after[0]!.to).toEqual(after[1]!.to)
  expect(new Set(before.map(e => e.to.id)).size).toBe(2)
  expect(view.nodes.find(n => n.kind === 'source')?.version).toBe(3)
  expect(isTraceSnapshot({ ...view, edges: view.edges.slice(0, -1) }, root)).toBe(false)
})

test('the station result stays partial and does not create a sample for a missing file', async () => {
  const port = exampleTracePort()
  const { root } = exampleStationTrace()
  const view = (await port.read(root))!
  expect(view.truncated).toBe(true)
  expect(view.nodes.some(n => n.kind === 'sample')).toBe(false)
  expect(view.nodes[0]).toMatchObject({ kind: 'file', availability: 'missing', label: '同名原件' })
  expect((await port.read(exampleBlendTrace().root))!.nodes[0]).toMatchObject({ availability: 'managed' })
  Object.assign(view.nodes[0]!, { label: '篡改' })
  expect(await port.read(root)).toEqual(exampleStationTrace())
  for (const ref of [{ ...root, version: 2 }, { ...root, spaceId: root.id }, { ...root, kind: 'source' as const }]) {
    expect(await port.read(ref)).toBeNull()
  }
  await expect(port.read(root, AbortSignal.abort())).rejects.toThrow()
})
