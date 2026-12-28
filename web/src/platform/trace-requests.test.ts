import { expect, test, vi } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import { exampleBlendTrace, exampleStationTrace, exampleTrace } from '../../../contracts/trace-fixture.ts'
import { isTraceSnapshot, type TracePort } from '../../../contracts/trace.ts'
import { buildProjectionFromSnapshot, createTraceController, createTracePortWorkspaceAdapter, toG12ReverseTraceSectionData } from '../features/trace/trace-controller.ts'
import { createSessionClient, SessionRequestError } from './session-client.ts'
import { traceRequests } from './trace-requests.ts'

test.each([
  [404, 'NOT_FOUND', 'NOT_FOUND', false],
  [404, undefined, 'TEMPORARY_FAILURE', true],
  [503, 'NOT_FOUND', 'TEMPORARY_FAILURE', true],
  [403, 'NOT_FOUND', 'FORBIDDEN', false],
  [401, 'NOT_FOUND', 'SESSION_EXPIRED', false],
] as const)('trace workspace distinguishes HTTP %i with %s from an absent target', async (status, code, expected, retryable) => {
  const client = createSessionClient(async url => {
    if (url === '/api/v1/session') return Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'alpha' } })
    return code ? Response.json({ error: { code } }, { status }) : new Response('bad gateway', { status })
  })
  const session = await client.current()
  const expired = client.expirySignal(session)
  const port = client.bindTrace(session, new AbortController().signal)
  const view = createTraceController({ scopeId: session.spaceId, port: createTracePortWorkspaceAdapter(port) })
  await view.load(exampleTrace().root)
  expect(view.getState()).toMatchObject({
    status: expected === 'NOT_FOUND' ? 'not_found' : 'error',
    projection: null, error: { code: expected, retryable },
  })
  view.dispose()
  expect(expired.aborted).toBe(status === 401)
})

function bind() {
  const transport = vi.fn<Parameters<typeof traceRequests>[0]>()
  const lifetime = new AbortController()
  let current = true
  const port: TracePort = traceRequests(transport, () => {
    if (!current) throw new SessionRequestError('STALE_SESSION')
  }, lifetime.signal, code => new SessionRequestError(code))
  return { port, transport, lifetime, switchAccount() { current = false } }
}

// This transport can finish after its caller has left the view or changed accounts.
function pendingRead() {
  const bound = bind()
  const caller = new AbortController()
  const graph = exampleTrace()
  let resolve!: (value: unknown) => void
  let reject!: (error: Error) => void
  bound.transport.mockReturnValueOnce(new Promise<unknown>((ok, fail) => {
    resolve = ok
    reject = fail
  }))
  const result = bound.port.read(graph.root, caller.signal)
  return { ...bound, caller, graph, result, resolve, reject }
}

test('G12 traces fid through the sampled state while retaining the other fid and both analysis versions', async () => {
  const { port, transport } = bind()
  const graph = exampleTrace()
  transport.mockResolvedValueOnce(graph)
  const view = await createTracePortWorkspaceAdapter(port).loadTrace(graph.root)
  const section = toG12ReverseTraceSectionData(view)
  expect(section.paths.map(path => path.steps.map(step => [step.label, step.ref.version]))).toEqual([[
    ['fid', 1], ['初测', 1], ['L-18', 2], ['E-018', 1], ['T-18', 1], ['P-06', 1],
  ]])
  expect(section.paths[0]?.steps[2]?.state).toBe('取样后')
  expect(view.sampleStates.filter(s => s.label === 'L-18')).toMatchObject([
    { version: 2, stateAtUse: '取样后', onReversePath: true },
    { version: 3, stateAtUse: '转移后', onReversePath: false },
  ])
  const files = view.sameNameGroups.find(group => group.label === 'fid')!.members
  expect(files).toHaveLength(2)
  expect(files.find(item => item.onReversePath)?.ref).toEqual(graph.root)
  const other = graph.nodes.find(node => node.label === 'fid' && node.id !== graph.root.id)!
  expect(files.find(item => !item.onReversePath)?.ref.id).toBe(other.id)
  expect(view.analysisGroups).toHaveLength(1)
  expect(view.analysisGroups[0]!.versions.map(v => v.version).sort()).toEqual([1, 2])
})

test('G12 receives both upstream branches of the same blend and the pinned parent version', async () => {
  const { port, transport } = bind()
  const graph = exampleBlendTrace()
  transport.mockResolvedValueOnce(graph)
  const projection = await createTracePortWorkspaceAdapter(port).loadTrace(graph.root)
  expect(transport.mock.calls).toEqual([[
    '/trace/file/' + graph.root.id + '?version=1', { method: 'GET', signal: expect.any(AbortSignal) }, 200,
  ]])
  const section = toG12ReverseTraceSectionData(projection)
  expect(section.root).toEqual(graph.root)
  expect(section.paths).toHaveLength(2)
  expect(section.paths.map(path => path.steps.map(s => [s.label, s.ref.version]))).toEqual(
    expect.arrayContaining(['分装 A', '分装 B'].map(label => [
      ['同名原件', 1], ['谱图第三版', 3], ['合批后测量', 1], ['合批', 2],
      [label, 1], ['母液', 4], ['合成批次', 1],
    ])),
  )
})

test('a missing station file keeps downstream context and a partial boundary without samples', async () => {
  const { port, transport } = bind()
  const graph = exampleStationTrace()
  transport.mockResolvedValueOnce(graph)
  const view = await createTracePortWorkspaceAdapter(port).loadTrace(graph.root)
  expect(view.rootNode).toMatchObject({ kind: 'file', availability: 'missing' })
  expect(view.truncated).toBe(true)
  expect(view.sampleStates).toEqual([])
  expect(view.paths[0]).toMatchObject({ reachedOrigin: false, reachedSnapshotBoundary: true })
  expect(view.downstreamPaths[0]?.steps.map(step => step.label)).toEqual(['同名原件', '站点计算', '计算结果'])
})

test('rejects invalid references and tenant selectors before calling transport', async () => {
  const { port, transport } = bind()
  const { root } = exampleTrace()
  const get = vi.fn(() => root.version)
  const accessor = Object.defineProperty({ ...root }, 'version', { enumerable: true, get })
  let version = 0
  const changing = new Proxy(root, {
    get(target, key) { return key === 'version' ? ++version : Reflect.get(target, key) },
  })
  for (const bad of [
    accessor, changing,
    { ...root, id: root.id + '/other' }, { ...root, spaceId: root.id },
    ...[0, -1, 1.5, 2147483648].map(version => ({ ...root, version })),
  ]) await expect(port.read(bad)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  expect(get).not.toHaveBeenCalled()
  expect(transport).not.toHaveBeenCalled()
})

test('an isolated record at the version limit stays independent of the transport response', async () => {
  const { port, transport } = bind()
  const root = { kind: 'record' as const, id: exampleTrace().root.id, version: 2147483647 }
  const reply = { root: { ...root }, nodes: [{ ...root, label: '独立记录' }], edges: [], truncated: false }
  const expected = structuredClone(reply)
  transport.mockResolvedValueOnce(reply)
  const result = await port.read(root)
  expect(transport.mock.calls[0]?.[0]).toBe('/trace/record/' + root.id + '?version=2147483647')
  reply.root.version = 1
  reply.nodes[0]!.label = '已被替换'
  reply.nodes.length = 0
  expect(result).toStrictEqual(expected)
})

test('pins the original root across await and rejects a self-consistent graph for a different revision', async () => {
  const { port, transport } = bind()
  const graph = exampleTrace()
  const analysis = graph.nodes.find(node => node.kind === 'analysis')!
  const root = { kind: 'analysis' as const, id: analysis.id, version: 2 }
  const earlier = { ...graph, root: { ...root, version: 1 } }
  expect(isTraceSnapshot(earlier, earlier.root)).toBe(true)
  transport.mockResolvedValueOnce(earlier)
  const result = port.read(root)
  root.version = 1
  await expect(result).rejects.toMatchObject({ code: 'INVALID_GRAPH' })
  expect(transport.mock.calls[0]?.[0]).toBe('/trace/analysis/' + root.id + '?version=2')
  transport.mockResolvedValueOnce(earlier)
  await expect(port.read(root)).resolves.toEqual(earlier)
})

test('a 200 response must be a connected graph for the requested identity', async () => {
  const { port, transport } = bind()
  const graph = exampleBlendTrace()
  const other = exampleStationTrace()
  expect(other.nodes[0]!.label).toBe(graph.nodes[0]!.label)
  const wrongKind = { ...graph.root, kind: 'record' as const }
  const isolated = { root: wrongKind, nodes: [{ ...wrongKind, label: '同名原件' }], edges: [], truncated: false }
  expect(isTraceSnapshot(isolated, wrongKind)).toBe(true)
  for (const reply of [
    null, other, isolated, { ...graph, edges: graph.edges.slice(0, -1) },
    { ...graph, nodes: [...graph.nodes, graph.nodes[0]] },
  ]) {
    transport.mockResolvedValueOnce(reply)
    await expect(port.read(graph.root)).rejects.toMatchObject({ code: 'INVALID_GRAPH' })
  }
})

test('only NOT_FOUND with status 404 hides absence, preserving the requested file version', async () => {
  const { port, transport } = bind()
  const root = { ...exampleStationTrace().root, version: 2 }
  transport.mockRejectedValueOnce(new SessionRequestError('NOT_FOUND', 404))
  await expect(port.read(root)).resolves.toBeNull()
  expect(transport.mock.calls[0]?.[0]).toBe('/trace/file/' + root.id + '?version=2')
  for (const error of [
    new SessionRequestError('SESSION_EXPIRED', 401), new SessionRequestError('FORBIDDEN', 403),
    new SessionRequestError('INVALID_RESPONSE', 404), new SessionRequestError('NOT_FOUND', 503),
  ]) {
    transport.mockRejectedValueOnce(error)
    await expect(port.read(root)).rejects.toBe(error)
  }
})

test.each(['caller', 'lifetime'] as const)('%s cancellation reaches transport and blocks late success', async source => {
  const read = pendingRead()
  read[source].abort()
  expect(read.transport.mock.calls[0]![1].signal.aborted).toBe(true)
  read.resolve(read.graph)
  await expect(read.result).rejects.toMatchObject({ name: 'AbortError' })
  await expect(read.port.read(read.graph.root, read.caller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(read.transport).toHaveBeenCalledTimes(1)
})

test('a late 404 cannot turn a cancelled read into a missing root', async () => {
  const read = pendingRead()
  read.caller.abort()
  read.reject(new SessionRequestError('NOT_FOUND', 404))
  await expect(read.result).rejects.toMatchObject({ name: 'AbortError' })
  read.transport.mockResolvedValueOnce(read.graph)
  await expect(read.port.read(read.graph.root)).resolves.toEqual(read.graph)
})

test('a second cancellation cannot replace the reason that stopped the request', async () => {
  const read = pendingRead()
  const first = new Error('selection changed')
  read.caller.abort(first)
  read.lifetime.abort()
  read.resolve(read.graph)
  await expect(read.result).rejects.toBe(first)
})

test.each(['success', '404'])('account replacement supersedes a late %s and blocks reuse', async reply => {
  const read = pendingRead()
  read.switchAccount()
  if (reply === 'success') read.resolve(read.graph)
  else read.reject(new SessionRequestError('NOT_FOUND', 404))
  await expect(read.result).rejects.toMatchObject({ code: 'STALE_SESSION' })
  await expect(read.port.read(read.graph.root)).rejects.toMatchObject({ code: 'STALE_SESSION' })
  expect(read.transport).toHaveBeenCalledTimes(1)
})

test('a real projection is consumed only for the selected version and active session', async () => {
  const sample = exampleBlendTrace().nodes.find(row => row.kind === 'sample')!
  const root = { kind: 'sample' as const, id: sample.id, version: sample.version }
  const projection = buildProjectionFromSnapshot({ ...exampleBlendTrace(), root }, root)
  let reply: unknown = projection
  const requests: string[] = []
  const client = createSessionClient(async url => {
    if (url === '/api/v1/session') return Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'alpha' } })
    requests.push(String(url))
    return Response.json(reply)
  })
  const session = await client.current()
  const lifetime = new AbortController()
  const port = client.bindReverseTrace(session, lifetime.signal)
  const view = createTraceController({ scopeId: session.spaceId, port })
  await view.load(root)
  expect(view.getState().projection).toEqual(projection)
  expect(requests).toEqual(['/api/v1/reverse-trace/sample/' + root.id + '?version=' + root.version])
  await expect(port.loadTrace({ ...root, version: 1 })).rejects.toThrow('INVALID_GRAPH')
  reply = { ...projection, paths: [{ steps: [] }] }
  await view.load(root)
  expect(view.getState()).toMatchObject({ status: 'error', projection: null, error: { code: 'INVALID_GRAPH' } })
  lifetime.abort()
  await expect(port.loadTrace(root)).rejects.toMatchObject({ name: 'AbortError' })
  expect(requests).toHaveLength(3)
  view.dispose()
})
