import { describe, expect, test } from 'vitest'
import {
  exampleBlendTrace,
  exampleStationTrace,
  exampleTrace,
} from '../../../../contracts/trace-fixture.ts'
import type { TraceEdge, TraceNode, TraceRef, TraceSnapshot } from '../../../../contracts/trace.ts'
import {
  buildProjectionFromSnapshot,
  createTraceController,
} from '../../../../web/src/features/trace/trace-controller.ts'
import { projectReverseTrace, traceRefKey } from './reverse-trace.ts'
import { createTraceService } from './trace-service.ts'

const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const ref = <K extends TraceRef['kind']>(kind: K, n: number, version = 1) => ({
  kind,
  id: uuid(n),
  version,
})
const edge = (n: number, from: TraceRef, to: TraceRef, role: string): TraceEdge => ({
  id: uuid(n),
  from,
  to,
  role,
})

function buildDirectionalAssetsFixture() {
  const s1 = ref('sample', 3001, 1)
  const raman = { kind: 'measurement' as const, id: uuid(3009), version: 1 } satisfies TraceRef
  const temp = { kind: 'measurement' as const, id: uuid(3002), version: 1 } satisfies TraceRef
  const cfg = ref('source', 3010, 1)
  const site = ref('source', 3011, 1)
  const rawSrc = ref('source', 3012, 1)
  const rawFile = ref('file', 3013, 1)
  const execRun = ref('run', 3014, 1)
  const revRecord = ref('record', 3015, 1)

  const nodes: TraceNode[] = [
    { ...s1, label: 'S', state: '测试时' },
    { ...raman, label: '拉曼光谱' },
    { ...temp, label: '温度' },
    { ...cfg, label: 'cfg.yaml', availability: 'managed' },
    { ...site, label: '北坡站点', availability: 'external' },
    { ...rawSrc, label: 'raman.raw', availability: 'managed' },
    { ...rawFile, label: 'raman.raw', availability: 'managed' },
    { ...execRun, label: 'E-3014' },
    { ...revRecord, label: '记录修订 3015' },
  ]
  const edges: TraceEdge[] = [
    edge(3021, s1, raman, '受测样品'),
    edge(3022, s1, temp, '受测样品'),
    edge(3023, cfg, raman, '配置'),
    edge(3024, site, raman, '站点'),
    edge(3025, raman, rawSrc, '原始数据'),
    edge(3026, rawSrc, rawFile, '原件'),
    edge(3027, execRun, raman, '测量'),
    edge(3028, revRecord, raman, '记录修订'),
  ]
  const snapshot: TraceSnapshot = { root: rawFile, truncated: false, nodes, edges }

  return { snapshot, s1, raman, temp, cfg, site, rawSrc, rawFile, execRun, revRecord, nodes, edges }
}

function buildDualSameLast4Fixture(): TraceSnapshot {
  const sDual = ref('sample', 3100, 1)
  const m1 = ref('measurement', 3101, 1)
  const m2 = ref('measurement', 3102, 1)
  const a1 = {
    kind: 'analysis' as const,
    id: '11111111-1111-4000-8000-000000001234',
    version: 1,
  } satisfies TraceRef
  const a2 = {
    kind: 'analysis' as const,
    id: '22222222-2222-4000-8000-000000001234',
    version: 1,
  } satisfies TraceRef

  return {
    root: sDual,
    truncated: false,
    nodes: [
      { ...sDual, label: 'S-DUAL', state: '测试前' },
      { ...m1, label: '初测' },
      { ...m2, label: '重测' },
      { ...a1, label: '处理' },
      { ...a2, label: '处理' },
    ],
    edges: [
      edge(3111, sDual, m1, '初测'),
      edge(3112, sDual, m2, '重测'),
      edge(3113, m1, a1, '分析'),
      edge(3114, m2, a2, '分析'),
    ],
  }
}

function buildDepth24TruncatedFixture(): TraceSnapshot {
  const sid = uuid(3200)
  const chainNodes: TraceNode[] = []
  const chainEdges: TraceEdge[] = []
  for (let v = 2; v <= 26; v += 1) {
    chainNodes.push({ kind: 'sample', id: sid, version: v, label: 'S', state: `态${v}` })
    if (v > 2) {
      chainEdges.push(
        edge(
          3200 + v,
          { kind: 'sample', id: sid, version: v - 1 },
          { kind: 'sample', id: sid, version: v },
          '演变',
        ),
      )
    }
  }
  const v26: TraceRef = { kind: 'sample', id: sid, version: 26 }
  return { root: v26, truncated: true, nodes: chainNodes, edges: chainEdges }
}

function buildDiamondDagFixture(): TraceSnapshot {
  const o = ref('run', 3301)
  const l1 = ref('run', 3302)
  const r1 = ref('run', 3303)
  const mid = ref('run', 3304)
  const l2 = ref('run', 3305)
  const r2 = ref('run', 3306)
  const end = ref('run', 3307)
  return {
    root: end,
    truncated: false,
    nodes: [
      { ...o, label: 'O' },
      { ...l1, label: 'L1' },
      { ...r1, label: 'R1' },
      { ...mid, label: 'M' },
      { ...l2, label: 'L2' },
      { ...r2, label: 'R2' },
      { ...end, label: 'E' },
    ],
    edges: [
      edge(3311, o, l1, '分'),
      edge(3312, o, r1, '分'),
      edge(3313, l1, mid, '合'),
      edge(3314, r1, mid, '合'),
      edge(3315, mid, l2, '分'),
      edge(3316, mid, r2, '分'),
      edge(3317, l2, end, '合'),
      edge(3318, r2, end, '合'),
    ],
  }
}

function buildRootCycleFixture(): TraceSnapshot {
  const cRoot = ref('sample', 3401, 1)
  const cPeer = ref('measurement', 3402, 1)
  return {
    root: cRoot,
    truncated: false,
    nodes: [
      { ...cRoot, label: '环样', state: '使用中' },
      { ...cPeer, label: '环测' },
    ],
    edges: [
      edge(3411, cRoot, cPeer, '受测样品'),
      edge(3412, cRoot, cPeer, '内标参比'),
      edge(3413, cPeer, cRoot, '回指'),
    ],
  }
}

function buildIsolatedFixture(truncated: boolean): TraceSnapshot {
  const solo = ref('record', 3501, 1)
  return {
    root: solo,
    truncated,
    nodes: [{ ...solo, label: truncated ? '截断单节点' : '孤立记录' }],
    edges: [],
  }
}

function assertExactParity(
  snapshot: TraceSnapshot,
  requestedRoot: TraceRef,
  options?: { readonly maxPaths?: number | undefined; readonly maxDepth?: number | undefined },
) {
  const serverProj = projectReverseTrace(snapshot, requestedRoot, options)
  const webProj = buildProjectionFromSnapshot(snapshot, requestedRoot, options)
  expect(webProj).toEqual(serverProj)
  return { serverProj, webProj }
}

describe('B07 Server <-> Web independent projection parity', () => {
  test('1. matches byte-for-byte on exampleTrace (fid #1 and same-name fid #2), exampleBlendTrace, and exampleStationTrace', () => {
    const t1 = exampleTrace()
    assertExactParity(t1, t1.root)

    const fid2: TraceRef = {
      kind: 'source',
      id: '00000000-0000-4000-b000-000000000002',
      version: 1,
    }
    assertExactParity({ ...t1, root: fid2 }, fid2)

    const blend = exampleBlendTrace()
    assertExactParity(blend, blend.root)

    const station = exampleStationTrace()
    const { serverProj } = assertExactParity(station, station.root)
    expect(serverProj.paths[0]!.reachedOrigin).toBe(false)
    expect(serverProj.paths[0]!.reachedSnapshotBoundary).toBe(true)
    expect(serverProj.downstreamPaths[0]!.reachedTerminal).toBe(false)
    expect(serverProj.downstreamPaths[0]!.reachedSnapshotBoundary).toBe(true)
    expect(serverProj.analysisGroups[0]!.latestVersion).toBeNull()
    expect(serverProj.analysisGroups[0]!.highestVersionInSnapshot).toBe(1)
    expect(serverProj.analysisGroups[0]!.isCompleteVersionSet).toBe(false)
    expect(serverProj.analysisGroups[0]!.versions[0]!.isHighestInSnapshot).toBe(true)
    expect(serverProj.analysisGroups[0]!.versions[0]!.isLatest).toBe(false)
  })

  test('2. matches identically on retest non-inference (random UUID & reversed order, negation labels) and directional measurement assets (filtering out non-asset run/record inputs)', () => {
    const { snapshot, raman, cfg, site, rawSrc, rawFile, nodes, edges } =
      buildDirectionalAssetsFixture()

    const fwd = assertExactParity(snapshot, rawFile)
    const rev = assertExactParity(
      { root: rawFile, truncated: false, nodes: [...nodes].reverse(), edges: [...edges].reverse() },
      rawFile,
    )
    const { nodes: fwdNodes, edges: fwdEdges, ...fwdDerived } = fwd.serverProj
    const { nodes: revNodes, edges: revEdges, ...revDerived } = rev.serverProj
    expect(revDerived).toEqual(fwdDerived)
    expect(revNodes).toHaveLength(fwdNodes.length)
    expect(revEdges).toHaveLength(fwdEdges.length)
    expect(fwd.serverProj.measurements.every((m) => !m.isRetestCandidate)).toBe(true)

    const ramanProj = fwd.serverProj.measurements.find((m) => m.key === traceRefKey(raman))!
    expect(ramanProj.retestEvidence).toEqual({ status: 'none', explicitRoleEdges: [] })
    expect(ramanProj.incomingRoles).toEqual(['受测样品', '测量', '站点', '记录修订', '配置'])
    expect(ramanProj.outgoingRoles).toEqual(['原始数据'])

    // inputAssets contains ONLY source/file inputs (cfg.yaml, 北坡站点) and excludes run/record nodes
    expect(ramanProj.inputAssets).toEqual([
      {
        ref: cfg,
        key: traceRefKey(cfg),
        label: 'cfg.yaml',
        availability: 'managed',
        direction: 'input',
        role: '配置',
        edgeId: uuid(3023),
      },
      {
        ref: site,
        key: traceRefKey(site),
        label: '北坡站点',
        availability: 'external',
        direction: 'input',
        role: '站点',
        edgeId: uuid(3024),
      },
    ])
    expect(
      ramanProj.inputAssets.every((asset) => asset.ref.kind === 'source' || asset.ref.kind === 'file'),
    ).toBe(true)
    expect(
      ramanProj.inputAssets.some((asset) => asset.ref.kind === 'run' || asset.ref.kind === 'record'),
    ).toBe(false)

    // outputAssets contains direct output source raman.raw
    expect(ramanProj.outputAssets).toEqual([
      {
        ref: rawSrc,
        key: traceRefKey(rawSrc),
        label: 'raman.raw',
        availability: 'managed',
        direction: 'output',
        role: '原始数据',
        edgeId: uuid(3025),
      },
    ])

    // attachedFiles contains source -> file raman.raw with fromSourceRef/fromSourceKey/sourceDirection/sourceRoles
    expect(ramanProj.attachedFiles).toEqual([
      {
        ref: rawFile,
        key: traceRefKey(rawFile),
        label: 'raman.raw',
        availability: 'managed',
        fromSourceRef: rawSrc,
        fromSourceKey: traceRefKey(rawSrc),
        sourceDirection: 'output',
        sourceRoles: ['原始数据'],
        role: '原件',
        edgeId: uuid(3026),
      },
    ])

    // assetRefs preserves ONLY direct output asset refs (excludes inputAssets and attachedFiles)
    expect(ramanProj.assetRefs).toEqual([rawSrc])

    const soloNeg = ref('measurement', 3030, 1)
    const neg = assertExactParity(
      {
        root: soloNeg,
        truncated: false,
        nodes: [{ ...soloNeg, label: '不需要重测' }],
        edges: [],
      },
      soloNeg,
    )
    expect(neg.serverProj.measurements[0]!.isRetestCandidate).toBe(false)
    expect(neg.serverProj.measurements[0]!.retestEvidence).toEqual({
      status: 'none',
      explicitRoleEdges: [],
    })
  })

  test('3. matches identically on dual same-last-4-UUID analyses, PG depth-24 truncated chain, node truncation, path-count truncation, parallel edges, and root cycles', () => {
    // 3a. Same-label, same-version, same-last-4-UUID dual analyses
    const dualSnap = buildDualSameLast4Fixture()
    assertExactParity(dualSnap, dualSnap.root)

    // 3b. PG depth-24 truncated chain S@2..S@26 (root v26, truncated=true)
    const depth24Snap = buildDepth24TruncatedFixture()
    assertExactParity(depth24Snap, depth24Snap.root)

    // 3c. Path-count & depth limit caps on diamond DAG
    const dag = buildDiamondDagFixture()
    assertExactParity(dag, dag.root, { maxPaths: 2 })
    assertExactParity(dag, dag.root, { maxDepth: 2 })

    // 3d. Direct root cycle + parallel edges
    const cycleSnap = buildRootCycleFixture()
    assertExactParity(cycleSnap, cycleSnap.root)

    // 3e. Isolated 1-node 0-edge (both complete and truncated)
    const soloComplete = buildIsolatedFixture(false)
    assertExactParity(soloComplete, soloComplete.root)
    const soloTruncated = buildIsolatedFixture(true)
    assertExactParity(soloTruncated, soloTruncated.root)
  })

  test('4. end-to-end createTraceService -> createTraceController accepts every canonical server projection', async () => {
    const t1 = exampleTrace()
    const fid2: TraceRef = {
      kind: 'source',
      id: '00000000-0000-4000-b000-000000000002',
      version: 1,
    }
    const dag = buildDiamondDagFixture()

    const cases: ReadonlyArray<{
      readonly name: string
      readonly snapshot: TraceSnapshot
      readonly options?: {
        readonly maxPaths?: number | undefined
        readonly maxDepth?: number | undefined
      }
    }> = [
      { name: 'exampleTrace-fid1', snapshot: t1 },
      { name: 'exampleTrace-fid2', snapshot: { ...t1, root: fid2 } },
      { name: 'exampleBlendTrace', snapshot: exampleBlendTrace() },
      { name: 'exampleStationTrace', snapshot: exampleStationTrace() },
      {
        name: 'directional-assets-with-run-record-inputs',
        snapshot: buildDirectionalAssetsFixture().snapshot,
      },
      { name: 'dual-same-last4-analyses', snapshot: buildDualSameLast4Fixture() },
      { name: 'depth24-truncated-chain', snapshot: buildDepth24TruncatedFixture() },
      { name: 'diamond-dag-maxPaths-2', snapshot: dag, options: { maxPaths: 2 } },
      { name: 'diamond-dag-maxDepth-2', snapshot: dag, options: { maxDepth: 2 } },
      { name: 'root-cycle-parallel-edges', snapshot: buildRootCycleFixture() },
      { name: 'isolated-root-complete', snapshot: buildIsolatedFixture(false) },
      { name: 'isolated-root-truncated', snapshot: buildIsolatedFixture(true) },
    ]

    for (const item of cases) {
      const { name, snapshot, options } = item
      const service = createTraceService({
        port: {
          async read(requested, signal) {
            signal?.throwIfAborted()
            return traceRefKey(requested) === traceRefKey(snapshot.root)
              ? structuredClone(snapshot)
              : null
          },
        },
        ...(options?.maxPaths !== undefined ? { maxPaths: options.maxPaths } : {}),
        ...(options?.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
      })

      const serverProjection = await service.queryReverseTrace(snapshot.root)
      const controller = createTraceController({
        scopeId: `e2e-${name}`,
        port: {
          loadTrace: (r, s) => service.queryReverseTrace(r, s),
        },
      })

      try {
        await controller.load(snapshot.root)
        const state = controller.getState()
        expect(state.status, name).toBe('ready')
        expect(state.error, name).toBeNull()
        expect(state.projection, name).toEqual(serverProjection)
      } finally {
        controller.dispose()
      }
    }
  })

  test('Rehearsal B07-P1 parity: managed configuration input source attached file projects identically on server and web', async () => {
    const cfgSrc = ref('source', 2401, 1)
    const cfgFile = ref('file', 2402, 1)
    const meas = ref('measurement', 2403, 1)
    const rawSrc = ref('source', 2404, 1)
    const rawFile = ref('file', 2405, 1)

    const snapshot: TraceSnapshot = {
      root: rawFile,
      truncated: false,
      nodes: [
        { ...cfgSrc, label: '原件', availability: 'managed' },
        { ...cfgFile, label: 'station-config.yaml', availability: 'managed' },
        { ...meas, label: '实测 M1' },
        { ...rawSrc, label: '原件', availability: 'managed' },
        { ...rawFile, label: 'fid', availability: 'managed' },
      ],
      edges: [
        edge(2411, cfgSrc, meas, '配置'),
        edge(2412, cfgSrc, cfgFile, '原件'),
        edge(2413, meas, rawSrc, '原始数据'),
        edge(2414, rawSrc, rawFile, '原件'),
      ],
    }

    const serverProjection = projectReverseTrace(snapshot, rawFile)
    const webProjection = buildProjectionFromSnapshot(snapshot, rawFile)
    expect(webProjection).toEqual(serverProjection)
    expect(
      serverProjection.measurements[0]?.attachedFiles.map((f) => ({
        label: f.label,
        sourceDirection: f.sourceDirection,
        sourceRoles: f.sourceRoles,
      })),
    ).toEqual([
      { label: 'station-config.yaml', sourceDirection: 'input', sourceRoles: ['配置'] },
      { label: 'fid', sourceDirection: 'output', sourceRoles: ['原始数据'] },
    ])

    const controller = createTraceController({
      scopeId: 'e2e-rehearsal-b07-p1',
      port: { loadTrace: async () => serverProjection },
    })
    try {
      await controller.load(rawFile)
      expect(controller.getState().projection).toEqual(serverProjection)
      expect(
        controller.getState().projection?.measurements[0]?.attachedFiles.map((f) => f.label),
      ).toEqual(['station-config.yaml', 'fid'])
    } finally {
      controller.dispose()
    }
  })

  test('A3-1 parity: dual-role input source and dual-direction source attached files project identically across server, web, and reversed graph order', async () => {
    const cfgSrc = ref('source', 3601, 1)
    const cfgFile = ref('file', 3602, 1)
    const dualSrc = ref('source', 3603, 1)
    const dualFile = ref('file', 3604, 1)
    const meas = ref('measurement', 3605, 1)
    const outSrc = ref('source', 3606, 1)
    const outFile = ref('file', 3607, 1)

    const nodes: TraceNode[] = [
      { ...cfgSrc, label: '站配来源', availability: 'managed' },
      { ...cfgFile, label: 'station-config.yaml', availability: 'managed' },
      { ...dualSrc, label: '双向来源', availability: 'managed' },
      { ...dualFile, label: 'calibration-loop.bin', availability: 'managed' },
      { ...meas, label: 'M1' },
      { ...outSrc, label: '谱图来源', availability: 'managed' },
      { ...outFile, label: 'raw.fid', availability: 'managed' },
    ]
    const edges: TraceEdge[] = [
      edge(3611, cfgSrc, meas, '配置'),
      edge(3612, cfgSrc, meas, '站点'),
      edge(3613, cfgSrc, cfgFile, '原件'),
      edge(3614, dualSrc, meas, '配置'),
      edge(3615, meas, dualSrc, '原始数据'),
      edge(3616, dualSrc, dualFile, '原件'),
      edge(3617, meas, outSrc, '原始数据'),
      edge(3618, outSrc, outFile, '原件'),
    ]

    const fwd = assertExactParity({ root: outFile, truncated: false, nodes, edges }, outFile)
    const rev = assertExactParity(
      { root: outFile, truncated: false, nodes: [...nodes].reverse(), edges: [...edges].reverse() },
      outFile,
    )
    const { nodes: _fn, edges: _fe, ...fwdDerived } = fwd.serverProj
    const { nodes: _rn, edges: _re, ...revDerived } = rev.serverProj
    expect(revDerived).toEqual(fwdDerived)

    expect(
      fwd.serverProj.measurements[0]?.attachedFiles.map((f) => ({
        label: f.label,
        sourceDirection: f.sourceDirection,
        sourceRoles: f.sourceRoles,
      })),
    ).toEqual([
      {
        label: 'station-config.yaml',
        sourceDirection: 'input',
        sourceRoles: ['站点', '配置'],
      },
      {
        label: 'calibration-loop.bin',
        sourceDirection: 'both',
        sourceRoles: ['原始数据', '配置'],
      },
      {
        label: 'raw.fid',
        sourceDirection: 'output',
        sourceRoles: ['原始数据'],
      },
    ])

    const controller = createTraceController({
      scopeId: 'e2e-a3-1',
      port: { loadTrace: async () => fwd.serverProj },
    })
    try {
      await controller.load(outFile)
      expect(controller.getState().status).toBe('ready')
      expect(controller.getState().projection).toEqual(fwd.serverProj)
    } finally {
      controller.dispose()
    }
  })

  test('A3-3a/b/c parity: cross-sample S2, no-sample shared-site, downstream sample, path-truncated parent, and off-chain analysisGroups match identically', async () => {
    // 1. Shared-config cross-sample (A3-3a)
    const cfg = ref('source', 3701, 1)
    const s1 = ref('sample', 3702, 1)
    const s2 = ref('sample', 3703, 1)
    const m1 = ref('measurement', 3704, 1)
    const m2 = ref('measurement', 3705, 1)
    const f1 = ref('file', 3706, 1)
    const a1 = ref('analysis', 3707, 1)
    const a2 = ref('analysis', 3708, 1)

    const crossSampleSnap: TraceSnapshot = {
      root: f1,
      truncated: false,
      nodes: [
        { ...cfg, label: 'shared.yaml', availability: 'managed' },
        { ...s1, label: 'S1', state: '测试态' },
        { ...s2, label: 'S2', state: '他样态' },
        { ...m1, label: 'M1' },
        { ...m2, label: 'M2' },
        { ...f1, label: 'f1.raw', availability: 'managed' },
        { ...a1, label: '主链分析 A1' },
        { ...a2, label: '他样分析 A2' },
      ],
      edges: [
        edge(3711, s1, m1, '受测样品'),
        edge(3712, cfg, m1, '配置'),
        edge(3713, m1, f1, '原始数据'),
        edge(3714, m1, a1, '分析'),
        edge(3715, cfg, m2, '配置'),
        edge(3716, s2, m2, '受测样品'),
        edge(3717, m2, a2, '分析'),
      ],
    }

    const crossRes = assertExactParity(crossSampleSnap, f1)
    expect(crossRes.serverProj.hasSamples).toBe(true)
    expect(crossRes.serverProj.hasReversePathSamples).toBe(true)
    expect(
      crossRes.serverProj.sampleStates.map((s) => ({
        label: s.label,
        relationScope: s.relationScope,
      })),
    ).toEqual([
      { label: 'S1', relationScope: 'on_reverse_path' },
      { label: 'S2', relationScope: 'shared_context_other_sample' },
    ])
    expect(
      crossRes.serverProj.analysisGroups.map((g) => ({
        analysisId: g.analysisId,
        onRootLineage: g.onRootLineage,
      })),
    ).toEqual([
      { analysisId: a1.id, onRootLineage: true },
      { analysisId: a2.id, onRootLineage: false },
    ])

    // 2. No-sample shared-site (A3-3b)
    const site = ref('source', 3721, 1)
    const calcRun = ref('run', 3722, 1)
    const reportFile = ref('file', 3723, 1)
    const otherMeas = ref('measurement', 3724, 1)
    const otherSample = ref('sample', 3725, 1)
    const sharedSiteNoSampleSnap: TraceSnapshot = {
      root: reportFile,
      truncated: false,
      nodes: [
        { ...site, label: '共享站点', availability: 'external' },
        { ...calcRun, label: '纯计算任务' },
        { ...reportFile, label: 'report.csv', availability: 'managed' },
        { ...otherMeas, label: '他样测量' },
        { ...otherSample, label: 'S-OTHER', state: '外挂态' },
      ],
      edges: [
        edge(3731, site, calcRun, '站点'),
        edge(3732, calcRun, reportFile, '产出'),
        edge(3733, site, otherMeas, '站点'),
        edge(3734, otherSample, otherMeas, '受测样品'),
      ],
    }
    const noSampleRes = assertExactParity(sharedSiteNoSampleSnap, reportFile)
    expect(noSampleRes.serverProj.hasSamples).toBe(true)
    expect(noSampleRes.serverProj.hasReversePathSamples).toBe(false)
    expect(noSampleRes.serverProj.sampleStates[0]?.relationScope).toBe(
      'shared_context_other_sample',
    )

    // 3. Path-truncated parent (A3-3c)
    const blend = exampleBlendTrace()
    const truncBlendRes = assertExactParity(blend, blend.root, { maxPaths: 1 })
    const omittedSample = truncBlendRes.serverProj.sampleStates.find((s) => !s.onReversePath)
    expect(omittedSample?.relationScope).toBe('truncated_or_unconfirmed')

    // 4. Downstream sample when rooted at L-18 v2
    const t1 = exampleTrace()
    const l18v2: TraceRef = {
      kind: 'sample',
      id: '00000000-0000-4000-b000-000000000005',
      version: 2,
    }
    const sampleRootRes = assertExactParity({ ...t1, root: l18v2 }, l18v2)
    const l18v3 = sampleRootRes.serverProj.sampleStates.find(
      (s) => s.label === 'L-18' && s.version === 3,
    )
    expect(l18v3?.relationScope).toBe('downstream_of_root')

    // End-to-end controller validation accepts all four canonical server projections
    for (const [label, proj] of [
      ['cross-sample', crossRes.serverProj],
      ['shared-site-no-sample', noSampleRes.serverProj],
      ['path-truncated-blend', truncBlendRes.serverProj],
      ['sample-root-downstream', sampleRootRes.serverProj],
    ] as const) {
      const controller = createTraceController({
        scopeId: `e2e-${label}`,
        port: { loadTrace: async () => proj },
      })
      try {
        await controller.load(proj.root)
        expect(controller.getState().status, label).toBe('ready')
        expect(controller.getState().projection, label).toEqual(proj)
      } finally {
        controller.dispose()
      }
    }
  })
})
