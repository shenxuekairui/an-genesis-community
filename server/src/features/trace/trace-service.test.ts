import { describe, expect, test, vi } from 'vitest'
import {
  exampleBlendTrace,
  exampleStationTrace,
  exampleTrace,
  exampleTracePort,
} from '../../../../contracts/trace-fixture.ts'
import type { TracePort, TraceRef, TraceSnapshot } from '../../../../contracts/trace.ts'
import {
  TraceFeatureError,
  createTraceService,
  projectReverseTrace,
  traceRefKey,
} from './index.ts'

const uuid = (n: number): string =>
  '00000000-0000-4000-b000-' + String(n).padStart(12, '0')

const makeRef = <K extends TraceRef['kind']>(
  kind: K,
  n: number,
  version = 1,
): { readonly kind: K; readonly id: string; readonly version: number } => ({
  kind,
  id: uuid(n),
  version,
})

const makeEdge = (n: number, from: TraceRef, to: TraceRef, role: string) => ({
  id: uuid(n),
  from,
  to,
  role,
})

function staticPort(snapshot: TraceSnapshot | null): TracePort {
  return {
    async read(_root, signal) {
      signal?.throwIfAborted()
      return snapshot ? structuredClone(snapshot) : null
    },
  }
}

describe('B07 reverse trace service & projection engine', () => {
  test('1. exampleTrace from fid (source/1/v1) traces exact pinned path without substituting L-18 v3', async () => {
    const service = createTraceService({ port: exampleTracePort() })
    const root = exampleTrace().root

    const projection = await service.queryReverseTrace(root)

    expect(projection.root).toEqual(root)
    expect(projection.rootKey).toBe(traceRefKey(root))
    expect(projection.rootNode).toEqual({
      ...root,
      label: 'fid',
      availability: 'external',
    })
    expect(projection.truncated).toBe(false)
    expect(projection.snapshotTruncated).toBe(false)
    expect(projection.pathsTruncated).toBe(false)
    expect(projection.cycleDetected).toBe(false)
    expect(projection.hasSamples).toBe(true)
    expect(projection.hasReversePathSamples).toBe(true)
    expect(projection.isolatedRoot).toBe(false)

    // Exact upstream reverse path: fid -> 初测 -> L-18 (v2 取样后) -> E-018 -> T-18 (v1 使用时) -> P-06
    expect(projection.paths).toHaveLength(1)
    const revPath = projection.paths[0]!
    expect(revPath.reachedOrigin).toBe(true)
    expect(revPath.reachedSnapshotBoundary).toBe(true)
    expect(revPath.stoppedByCycle).toBe(false)
    expect(revPath.stoppedByDepthLimit).toBe(false)
    expect(
      revPath.steps.map((s) => ({
        label: s.label,
        version: s.ref.version,
        state: s.state,
        role: s.edgeRoleFromPrev,
      })),
    ).toEqual([
      { label: 'fid', version: 1, state: undefined, role: undefined },
      { label: '初测', version: 1, state: undefined, role: '原始谱' },
      { label: 'L-18', version: 2, state: '取样后', role: '初测' },
      { label: 'E-018', version: 1, state: undefined, role: '取样' },
      { label: 'T-18', version: 1, state: '使用时', role: '输入' },
      { label: 'P-06', version: 1, state: undefined, role: '制备' },
    ])

    // Downstream path: fid -> 重新处理 (v2, role: 处理输入)
    expect(projection.downstreamPaths).toHaveLength(1)
    const downPath = projection.downstreamPaths[0]!
    expect(downPath.reachedTerminal).toBe(true)
    expect(downPath.reachedSnapshotBoundary).toBe(true)
    expect(downPath.stoppedByCycle).toBe(false)
    expect(downPath.stoppedByDepthLimit).toBe(false)
    expect(
      downPath.steps.map((s) => ({
        label: s.label,
        version: s.ref.version,
        role: s.edgeRoleFromPrev,
      })),
    ).toEqual([
      { label: 'fid', version: 1, role: undefined },
      { label: '重新处理', version: 2, role: '处理输入' },
    ])

    // Sample states keep L-18 v2 (onReversePath) and L-18 v3 (NOT onReversePath) completely distinct
    const l18v2 = projection.sampleStates.find((s) => s.label === 'L-18' && s.version === 2)
    const l18v3 = projection.sampleStates.find((s) => s.label === 'L-18' && s.version === 3)
    const t18v1 = projection.sampleStates.find((s) => s.label === 'T-18' && s.version === 1)
    expect(projection.sampleStates).toHaveLength(3)
    expect(l18v2).toMatchObject({
      stateAtUse: '取样后',
      onReversePath: true,
      relationScope: 'on_reverse_path',
      upstreamRoles: ['取样'],
      downstreamRoles: ['初测', '转移'],
    })
    expect(l18v3).toMatchObject({
      stateAtUse: '转移后',
      onReversePath: false,
      relationScope: 'same_sample_other_version',
      upstreamRoles: ['转移'],
      downstreamRoles: ['重测'],
    })
    expect(t18v1).toMatchObject({
      stateAtUse: '使用时',
      onReversePath: true,
      relationScope: 'on_reverse_path',
      upstreamRoles: ['制备'],
      downstreamRoles: ['输入'],
    })

    // Measurements distinguish initial measurement vs explicit retest role; never auto-select analysis version
    expect(projection.measurements).toHaveLength(2)
    const initialMeasurement = projection.measurements.find((m) => m.label === '初测')!
    const retestMeasurement = projection.measurements.find((m) => m.label === '重测')!
    expect(initialMeasurement.onReversePath).toBe(true)
    expect(initialMeasurement.isRetestCandidate).toBe(false)
    expect(initialMeasurement.retestEvidence).toEqual({
      status: 'none',
      explicitRoleEdges: [],
    })
    expect(initialMeasurement.incomingRoles).toEqual(['初测'])
    expect(initialMeasurement.outgoingRoles).toEqual(['分析', '原始谱'])
    expect(initialMeasurement.selectedAnalysisVersion).toBeNull()
    expect(initialMeasurement.sampleStates).toEqual([
      { ref: makeRef('sample', 5, 2), label: 'L-18', state: '取样后' },
    ])
    expect(initialMeasurement.assetRefs).toEqual([makeRef('source', 1, 1)])
    expect(initialMeasurement.inputAssets).toEqual([])
    expect(initialMeasurement.outputAssets).toEqual([
      {
        ref: makeRef('source', 1, 1),
        key: traceRefKey(makeRef('source', 1, 1)),
        label: 'fid',
        availability: 'external',
        direction: 'output',
        role: '原始谱',
        edgeId: uuid(15),
      },
    ])
    expect(initialMeasurement.attachedFiles).toEqual([])
    expect(
      initialMeasurement.analyses.map((a) => ({
        version: a.version,
        label: a.label,
        isLatest: a.isLatest,
        isHighestInSnapshot: a.isHighestInSnapshot,
      })),
    ).toEqual([
      { version: 1, label: '处理', isLatest: false, isHighestInSnapshot: false },
      { version: 2, label: '重新处理', isLatest: true, isHighestInSnapshot: true },
    ])

    expect(retestMeasurement.onReversePath).toBe(false)
    expect(retestMeasurement.isRetestCandidate).toBe(true)
    expect(retestMeasurement.retestEvidence).toEqual({
      status: 'explicit_edge_role',
      explicitRoleEdges: [
        {
          edgeId: uuid(17),
          from: makeRef('sample', 5, 3),
          to: makeRef('measurement', 4, 1),
          role: '重测',
        },
      ],
    })
    expect(retestMeasurement.incomingRoles).toEqual(['重测'])
    expect(retestMeasurement.outgoingRoles).toEqual(['原始谱'])
    expect(retestMeasurement.selectedAnalysisVersion).toBeNull()
    expect(retestMeasurement.sampleStates).toEqual([
      { ref: makeRef('sample', 5, 3), label: 'L-18', state: '转移后' },
    ])
    expect(retestMeasurement.assetRefs).toEqual([makeRef('source', 2, 1)])
    expect(retestMeasurement.analyses).toEqual([])

    // Analysis groups never auto-select a version
    expect(projection.analysisGroups).toHaveLength(1)
    const analysisGroup = projection.analysisGroups[0]!
    expect(analysisGroup.analysisId).toBe(uuid(9))
    expect(analysisGroup.latestVersion).toBe(2)
    expect(analysisGroup.highestVersionInSnapshot).toBe(2)
    expect(analysisGroup.isCompleteVersionSet).toBe(true)
    expect(analysisGroup.onRootLineage).toBe(true)
    expect(analysisGroup.selectedVersion).toBeNull()
    expect(analysisGroup.inputNodes).toEqual([
      {
        ref: makeRef('measurement', 3, 1),
        key: traceRefKey(makeRef('measurement', 3, 1)),
        label: '初测',
        roles: ['分析'],
      },
      {
        ref: makeRef('source', 1, 1),
        key: traceRefKey(makeRef('source', 1, 1)),
        label: 'fid',
        roles: ['处理输入'],
      },
    ])
    expect(
      analysisGroup.versions.map((v) => ({
        version: v.version,
        label: v.label,
        isLatest: v.isLatest,
        isHighestInSnapshot: v.isHighestInSnapshot,
        inputRoles: v.inputRoles,
      })),
    ).toEqual([
      {
        version: 1,
        label: '处理',
        isLatest: false,
        isHighestInSnapshot: false,
        inputRoles: ['分析'],
      },
      {
        version: 2,
        label: '重新处理',
        isLatest: true,
        isHighestInSnapshot: true,
        inputRoles: ['分析', '处理输入'],
      },
    ])

    // Same-name disambiguation separates both fid sources and both L-18 sample versions
    expect(projection.sameNameGroups).toEqual([
      {
        label: 'L-18',
        members: [
          {
            ref: makeRef('sample', 5, 2),
            key: traceRefKey(makeRef('sample', 5, 2)),
            state: '取样后',
            onReversePath: true,
          },
          {
            ref: makeRef('sample', 5, 3),
            key: traceRefKey(makeRef('sample', 5, 3)),
            state: '转移后',
            onReversePath: false,
          },
        ],
      },
      {
        label: 'fid',
        members: [
          {
            ref: makeRef('source', 1, 1),
            key: traceRefKey(makeRef('source', 1, 1)),
            availability: 'external',
            onReversePath: true,
          },
          {
            ref: makeRef('source', 2, 1),
            key: traceRefKey(makeRef('source', 2, 1)),
            availability: 'external',
            onReversePath: false,
          },
        ],
      },
    ])
  })

  test('2. same-name second fid (source/2/v1) resolves its own distinct reverse path through 重测 and L-18 v3', async () => {
    const base = exampleTrace()
    const secondFid = makeRef('source', 2, 1)
    const snapshot: TraceSnapshot = { ...base, root: secondFid }
    const service = createTraceService({ port: staticPort(snapshot) })

    const projection = await service.queryReverseTrace(secondFid)

    expect(projection.root).toEqual(secondFid)
    expect(projection.paths).toHaveLength(1)
    expect(
      projection.paths[0]!.steps.map((s) => ({
        key: s.key,
        label: s.label,
        version: s.ref.version,
        state: s.state,
        role: s.edgeRoleFromPrev,
      })),
    ).toEqual([
      {
        key: traceRefKey(secondFid),
        label: 'fid',
        version: 1,
        state: undefined,
        role: undefined,
      },
      {
        key: traceRefKey(makeRef('measurement', 4, 1)),
        label: '重测',
        version: 1,
        state: undefined,
        role: '原始谱',
      },
      {
        key: traceRefKey(makeRef('sample', 5, 3)),
        label: 'L-18',
        version: 3,
        state: '转移后',
        role: '重测',
      },
      {
        key: traceRefKey(makeRef('sample', 5, 2)),
        label: 'L-18',
        version: 2,
        state: '取样后',
        role: '转移',
      },
      {
        key: traceRefKey(makeRef('run', 6, 1)),
        label: 'E-018',
        version: 1,
        state: undefined,
        role: '取样',
      },
      {
        key: traceRefKey(makeRef('sample', 7, 1)),
        label: 'T-18',
        version: 1,
        state: '使用时',
        role: '输入',
      },
      {
        key: traceRefKey(makeRef('run', 8, 1)),
        label: 'P-06',
        version: 1,
        state: undefined,
        role: '制备',
      },
    ])

    expect(projection.downstreamPaths).toEqual([])
    const initialMeasurement = projection.measurements.find((m) => m.label === '初测')!
    const retestMeasurement = projection.measurements.find((m) => m.label === '重测')!
    expect(initialMeasurement.onReversePath).toBe(false)
    expect(initialMeasurement.isRetestCandidate).toBe(false)
    expect(retestMeasurement.onReversePath).toBe(true)
    expect(retestMeasurement.isRetestCandidate).toBe(true)

    const fidGroup = projection.sameNameGroups.find((g) => g.label === 'fid')!
    expect(fidGroup.members).toEqual([
      {
        ref: makeRef('source', 1, 1),
        key: traceRefKey(makeRef('source', 1, 1)),
        availability: 'external',
        onReversePath: false,
      },
      {
        ref: makeRef('source', 2, 1),
        key: traceRefKey(makeRef('source', 2, 1)),
        availability: 'external',
        onReversePath: true,
      },
    ])
  })

  test('3. exampleBlendTrace preserves BOTH diamond branches back to 母液 (v4) -> 合成批次', async () => {
    const service = createTraceService({ port: exampleTracePort() })
    const root = exampleBlendTrace().root

    const projection = await service.queryReverseTrace(root)

    expect(projection.cycleDetected).toBe(false)
    expect(projection.truncated).toBe(false)
    expect(projection.pathsTruncated).toBe(false)
    expect(projection.hasSamples).toBe(true)
    expect(projection.downstreamPaths).toEqual([])
    expect(projection.paths).toHaveLength(2)

    const branchLabels = projection.paths.map((p) => p.steps.map((s) => `${s.label}@v${s.ref.version}`))
    expect(branchLabels).toEqual([
      [
        '同名原件@v1',
        '谱图第三版@v3',
        '合批后测量@v1',
        '合批@v2',
        '分装 A@v1',
        '母液@v4',
        '合成批次@v1',
      ],
      [
        '同名原件@v1',
        '谱图第三版@v3',
        '合批后测量@v1',
        '合批@v2',
        '分装 B@v1',
        '母液@v4',
        '合成批次@v1',
      ],
    ])
    for (const p of projection.paths) {
      expect(p.reachedOrigin).toBe(true)
      expect(p.reachedSnapshotBoundary).toBe(true)
      expect(p.stoppedByCycle).toBe(false)
      expect(p.stoppedByDepthLimit).toBe(false)
    }
    expect(projection.sampleStates).toHaveLength(4)
    expect(projection.sampleStates.every((s) => s.onReversePath)).toBe(true)
    expect(projection.measurements[0]!.attachedFiles).toEqual([
      {
        ref: makeRef('file', 101, 1),
        key: traceRefKey(makeRef('file', 101, 1)),
        label: '同名原件',
        availability: 'managed',
        fromSourceRef: makeRef('source', 102, 3),
        fromSourceKey: traceRefKey(makeRef('source', 102, 3)),
        sourceDirection: 'output',
        sourceRoles: ['原始谱'],
        role: '托管原件',
        edgeId: uuid(208),
      },
    ])
  })

  test('4. exampleStationTrace stays partial with missing file, downstream chain, and zero fabricated samples', async () => {
    const service = createTraceService({ port: exampleTracePort() })
    const root = exampleStationTrace().root

    const projection = await service.queryReverseTrace(root)

    expect(projection.hasSamples).toBe(false)
    expect(projection.hasReversePathSamples).toBe(false)
    expect(projection.sampleStates).toEqual([])
    expect(projection.measurements).toEqual([])
    expect(projection.truncated).toBe(true)
    expect(projection.snapshotTruncated).toBe(true)
    expect(projection.pathsTruncated).toBe(false)
    expect(projection.isolatedRoot).toBe(false)

    // Upstream has single root step (missing) at snapshot boundary; truncated=true forbids claiming reachedOrigin
    expect(projection.paths).toHaveLength(1)
    expect(projection.paths[0]).toMatchObject({
      reachedOrigin: false,
      reachedSnapshotBoundary: true,
      stoppedByCycle: false,
      stoppedByDepthLimit: false,
      steps: [
        {
          ref: root,
          key: traceRefKey(root),
          label: '同名原件',
          availability: 'missing',
        },
      ],
    })

    // Downstream projects 同名原件 -> 站点计算 -> 计算结果 at snapshot boundary; truncated=true forbids claiming reachedTerminal
    expect(projection.downstreamPaths).toHaveLength(1)
    expect(
      projection.downstreamPaths[0]!.steps.map((s) => ({
        label: s.label,
        kind: s.ref.kind,
        role: s.edgeRoleFromPrev,
      })),
    ).toEqual([
      { label: '同名原件', kind: 'file', role: undefined },
      { label: '站点计算', kind: 'run', role: '输入配置' },
      { label: '计算结果', kind: 'analysis', role: '输出' },
    ])
    expect(projection.downstreamPaths[0]!.reachedTerminal).toBe(false)
    expect(projection.downstreamPaths[0]!.reachedSnapshotBoundary).toBe(true)
    expect(projection.analysisGroups).toHaveLength(1)
    expect(projection.analysisGroups[0]!.selectedVersion).toBeNull()
    expect(projection.analysisGroups[0]!.latestVersion).toBeNull()
    expect(projection.analysisGroups[0]!.isCompleteVersionSet).toBe(false)
    expect(projection.analysisGroups[0]!.highestVersionInSnapshot).toBe(1)
    expect(projection.analysisGroups[0]!.versions[0]!.isHighestInSnapshot).toBe(true)
    expect(projection.analysisGroups[0]!.versions[0]!.isLatest).toBe(false)
  })

  test('5. isolated single unlinked node produces isolatedRoot=true, 1 upstream path, 0 downstream paths', async () => {
    const root = makeRef('record', 501)
    const snapshot: TraceSnapshot = {
      root,
      truncated: false,
      nodes: [{ ...root, label: '独立手工记录' }],
      edges: [],
    }
    const service = createTraceService({ port: staticPort(snapshot) })

    const projection = await service.queryReverseTrace(root)

    expect(projection.isolatedRoot).toBe(true)
    expect(projection.hasSamples).toBe(false)
    expect(projection.hasReversePathSamples).toBe(false)
    expect(projection.sampleStates).toEqual([])
    expect(projection.paths).toHaveLength(1)
    expect(projection.paths[0]!.reachedOrigin).toBe(true)
    expect(projection.paths[0]!.steps).toHaveLength(1)
    expect(projection.paths[0]!.steps[0]!.key).toBe(traceRefKey(root))
    expect(projection.downstreamPaths).toEqual([])
    expect(projection.truncated).toBe(false)
    expect(projection.cycleDetected).toBe(false)
  })

  test('6. directed cycles in upstream and downstream graphs terminate cleanly and preserve non-cyclic sibling branches', async () => {
    const root = makeRef('source', 601)
    const upA = makeRef('run', 602)
    const upB = makeRef('run', 603)
    const upOrigin = makeRef('run', 604)
    const downX = makeRef('analysis', 605)
    const downY = makeRef('analysis', 606)
    const downLeaf = makeRef('analysis', 607)

    // Upstream: upOrigin -> upA -> root, and cycle upA <-> upB (upB -> upA, upA -> upB)
    // Downstream: root -> downX -> downLeaf, and cycle downX <-> downY (downX -> downY, downY -> downX)
    const snapshot: TraceSnapshot = {
      root,
      truncated: false,
      nodes: [
        { ...root, label: '目标原件', availability: 'managed' },
        { ...upA, label: '上游节点A' },
        { ...upB, label: '上游循环节点B' },
        { ...upOrigin, label: '合法起点' },
        { ...downX, label: '下游节点X' },
        { ...downY, label: '下游循环节点Y' },
        { ...downLeaf, label: '合法终点' },
      ],
      edges: [
        makeEdge(611, upA, root, '产出'),
        makeEdge(612, upB, upA, '回流'),
        makeEdge(613, upA, upB, '反馈'),
        makeEdge(614, upOrigin, upA, '来源'),
        makeEdge(615, root, downX, '分析输入'),
        makeEdge(616, downX, downY, '二次处理'),
        makeEdge(617, downY, downX, '循环依赖'),
        makeEdge(618, downX, downLeaf, '终版输出'),
      ],
    }

    const projection = projectReverseTrace(snapshot, root)

    expect(projection.cycleDetected).toBe(true)

    // Upstream: 1 cyclic branch (root -> upA -> upB -> [cycle to upA]) + 1 valid origin branch (root -> upA -> upOrigin)
    expect(projection.paths).toHaveLength(2)
    const cyclicUpstream = projection.paths.find((p) => p.stoppedByCycle)!
    const validUpstream = projection.paths.find((p) => p.reachedOrigin)!
    expect(cyclicUpstream).toBeDefined()
    expect(cyclicUpstream.reachedOrigin).toBe(false)
    expect(cyclicUpstream.reachedSnapshotBoundary).toBe(false)
    expect(cyclicUpstream.cycleTargetKey).toBe(traceRefKey(upA))
    expect(cyclicUpstream.steps.map((s) => s.label)).toEqual([
      '目标原件',
      '上游节点A',
      '上游循环节点B',
    ])
    expect(validUpstream).toBeDefined()
    expect(validUpstream.reachedSnapshotBoundary).toBe(true)
    expect(validUpstream.stoppedByCycle).toBe(false)
    expect(validUpstream.steps.map((s) => s.label)).toEqual([
      '目标原件',
      '上游节点A',
      '合法起点',
    ])

    // Downstream: 1 cyclic branch (root -> downX -> downY -> [cycle to downX]) + 1 valid terminal branch (root -> downX -> downLeaf)
    expect(projection.downstreamPaths).toHaveLength(2)
    const cyclicDown = projection.downstreamPaths.find((p) => p.stoppedByCycle)!
    const validDown = projection.downstreamPaths.find((p) => p.reachedTerminal)!
    expect(cyclicDown).toBeDefined()
    expect(cyclicDown.reachedTerminal).toBe(false)
    expect(cyclicDown.reachedSnapshotBoundary).toBe(false)
    expect(cyclicDown.cycleTargetKey).toBe(traceRefKey(downX))
    expect(cyclicDown.steps.map((s) => s.label)).toEqual([
      '目标原件',
      '下游节点X',
      '下游循环节点Y',
    ])
    expect(validDown).toBeDefined()
    expect(validDown.reachedSnapshotBoundary).toBe(true)
    expect(validDown.stoppedByCycle).toBe(false)
    expect(validDown.steps.map((s) => s.label)).toEqual([
      '目标原件',
      '下游节点X',
      '合法终点',
    ])
  })

  test('7. parallel edges with distinct roles between the same two nodes preserve both paths', () => {
    const root = makeRef('measurement', 701)
    const sample = makeRef('sample', 702, 1)
    const analysis = makeRef('analysis', 703, 1)
    const snapshot: TraceSnapshot = {
      root,
      truncated: false,
      nodes: [
        { ...root, label: '双角色测量' },
        { ...sample, label: '对照样品', state: '配制后' },
        { ...analysis, label: '并行分析' },
      ],
      edges: [
        makeEdge(711, sample, root, '主样品输入'),
        makeEdge(712, sample, root, '内标参比'),
        makeEdge(713, root, analysis, '信号曲线'),
        makeEdge(714, root, analysis, '基线校准'),
      ],
    }

    const projection = projectReverseTrace(snapshot, root)

    expect(projection.paths).toHaveLength(2)
    expect(
      projection.paths.map((p) => ({
        edgeId: p.steps[1]!.edgeIdFromPrev,
        role: p.steps[1]!.edgeRoleFromPrev,
      })),
    ).toEqual([
      { edgeId: uuid(711), role: '主样品输入' },
      { edgeId: uuid(712), role: '内标参比' },
    ])

    expect(projection.downstreamPaths).toHaveLength(2)
    expect(
      projection.downstreamPaths.map((p) => ({
        edgeId: p.steps[1]!.edgeIdFromPrev,
        role: p.steps[1]!.edgeRoleFromPrev,
      })),
    ).toEqual([
      { edgeId: uuid(713), role: '信号曲线' },
      { edgeId: uuid(714), role: '基线校准' },
    ])
  })

  test('8. resource caps (maxPaths, maxDepth) clip cleanly, set pathsTruncated & truncated, and resist exponential DAG blowup', async () => {
    const blend = exampleBlendTrace()

    // maxPaths=1 clips 2-branch blend
    const clippedByPaths = projectReverseTrace(blend, blend.root, { maxPaths: 1 })
    expect(clippedByPaths.paths).toHaveLength(1)
    expect(clippedByPaths.pathsTruncated).toBe(true)
    expect(clippedByPaths.snapshotTruncated).toBe(false)
    expect(clippedByPaths.truncated).toBe(true)

    // maxPaths=2 exactly fits 2-branch blend -> NOT truncated
    const exactFit = projectReverseTrace(blend, blend.root, { maxPaths: 2 })
    expect(exactFit.paths).toHaveLength(2)
    expect(exactFit.pathsTruncated).toBe(false)
    expect(exactFit.truncated).toBe(false)

    // maxDepth=2 stops after 2 edges (3 steps)
    const clippedByDepth = projectReverseTrace(blend, blend.root, { maxDepth: 2 })
    expect(clippedByDepth.paths).toHaveLength(1)
    expect(clippedByDepth.paths[0]!.steps).toHaveLength(3)
    expect(clippedByDepth.paths[0]!.reachedOrigin).toBe(false)
    expect(clippedByDepth.paths[0]!.reachedSnapshotBoundary).toBe(false)
    expect(clippedByDepth.paths[0]!.stoppedByDepthLimit).toBe(true)
    expect(clippedByDepth.pathsTruncated).toBe(true)
    expect(clippedByDepth.truncated).toBe(true)

    // 24-stage diamond ladder (2^24 = 16,777,216 theoretical paths) bounded cleanly by maxPaths=16
    const nodes: Array<{ kind: 'run'; id: string; version: number; label: string }> = []
    const edges: Array<{ id: string; from: TraceRef; to: TraceRef; role: string }> = []
    const layers = 24
    let nodeId = 8000
    let edgeId = 9000
    const layerRefs: TraceRef[][] = []
    const topRef = makeRef('run', nodeId++)
    nodes.push({ kind: 'run', id: topRef.id, version: 1, label: '起点' })
    layerRefs.push([topRef])

    for (let i = 1; i <= layers; i += 1) {
      const left = makeRef('run', nodeId++)
      const right = makeRef('run', nodeId++)
      nodes.push(
        { kind: 'run', id: left.id, version: 1, label: `L${i}` },
        { kind: 'run', id: right.id, version: 1, label: `R${i}` },
      )
      for (const prev of layerRefs[i - 1]!) {
        edges.push(makeEdge(edgeId++, prev, left, '分支左'))
        edges.push(makeEdge(edgeId++, prev, right, '分支右'))
      }
      layerRefs.push([left, right])
    }
    const bottomRef = makeRef('run', nodeId++)
    nodes.push({ kind: 'run', id: bottomRef.id, version: 1, label: '终点' })
    for (const prev of layerRefs[layers]!) {
      edges.push(makeEdge(edgeId++, prev, bottomRef, '汇合'))
    }

    const ladderSnap: TraceSnapshot = { root: bottomRef, truncated: false, nodes, edges }
    const bounded = projectReverseTrace(ladderSnap, bottomRef, { maxPaths: 16, maxDepth: 64 })
    expect(bounded.paths).toHaveLength(16)
    expect(bounded.pathsTruncated).toBe(true)
    expect(bounded.truncated).toBe(true)

    // Invalid limits rejected with 400 INVALID_INPUT
    for (const badOpts of [
      { maxPaths: 0 },
      { maxPaths: -1 },
      { maxPaths: 1.5 },
      { maxPaths: Number.NaN },
      { maxPaths: Number.POSITIVE_INFINITY },
      { maxPaths: 1025 },
      { maxDepth: 0 },
      { maxDepth: -2 },
      { maxDepth: 2.5 },
      { maxDepth: 257 },
    ]) {
      expect(() => projectReverseTrace(blend, blend.root, badOpts)).toThrow(TraceFeatureError)
      try {
        projectReverseTrace(blend, blend.root, badOpts)
      } catch (err) {
        expect(err).toBeInstanceOf(TraceFeatureError)
        expect((err as TraceFeatureError).status).toBe(400)
        expect((err as TraceFeatureError).code).toBe('INVALID_INPUT')
      }
      expect(() =>
        createTraceService({ port: exampleTracePort(), ...badOpts }),
      ).toThrow(TraceFeatureError)
    }
  })

  test('9. cross-space or absent null from TracePort maps uniformly to 404 NOT_FOUND and port failures fail closed', async () => {
    const service = createTraceService({ port: exampleTracePort() })
    const unknownRoot = makeRef('source', 9999, 1)

    await expect(service.queryReverseTrace(unknownRoot)).rejects.toMatchObject({
      name: 'TraceFeatureError',
      status: 404,
      code: 'NOT_FOUND',
    })

    // Port throwing auth/db errors maps safely without leaking raw internals
    const sessionExpiredService = createTraceService({
      port: {
        async read() {
          throw Object.assign(new Error('SESSION_EXPIRED'), { status: 401, details: { secret: 'x' } })
        },
      },
    })
    await expect(sessionExpiredService.queryReverseTrace(unknownRoot)).rejects.toMatchObject({
      status: 401,
      code: 'SESSION_EXPIRED',
      details: undefined,
    })

    const forbiddenService = createTraceService({
      port: {
        async read() {
          throw Object.assign(new Error('FORBIDDEN'), { status: 403, details: { spaceId: 'leak' } })
        },
      },
    })
    await expect(forbiddenService.queryReverseTrace(unknownRoot)).rejects.toMatchObject({
      status: 403,
      code: 'FORBIDDEN',
      details: undefined,
    })

    const brokenPortService = createTraceService({
      port: {
        async read() {
          throw new Error('pg connection refused at 127.0.0.1:5432')
        },
      },
    })
    await expect(brokenPortService.queryReverseTrace(unknownRoot)).rejects.toMatchObject({
      status: 503,
      code: 'TEMPORARY_FAILURE',
      message: 'TEMPORARY_FAILURE',
      details: undefined,
    })
  })

  test('10. invalid root inputs fail with 400 INVALID_INPUT before calling port.read', async () => {
    const readSpy = vi.fn<TracePort['read']>()
    const service = createTraceService({ port: { read: readSpy } })
    const validRoot = exampleTrace().root

    const badRoots: unknown[] = [
      null,
      undefined,
      'source/1/1',
      [],
      { ...validRoot, spaceId: uuid(77) },
      { ...validRoot, id: 'not-a-uuid' },
      { ...validRoot, id: '00000000-0000-1000-b000-000000000001' }, // non-v4 UUID
      { ...validRoot, version: 0 },
      { ...validRoot, version: -1 },
      { ...validRoot, version: 1.5 },
      { ...validRoot, version: 2_147_483_648 },
      { ...validRoot, kind: 'tenant' },
      { ...validRoot, [Symbol('extra')]: true },
      Object.defineProperty({ ...validRoot }, 'version', {
        enumerable: true,
        get() {
          throw new Error('getter boom')
        },
      }),
    ]

    for (const bad of badRoots) {
      await expect(service.queryReverseTrace(bad as TraceRef)).rejects.toMatchObject({
        name: 'TraceFeatureError',
        status: 400,
        code: 'INVALID_INPUT',
      })
    }
    expect(readSpy).not.toHaveBeenCalled()
  })

  test('11. corrupt or malformed TraceSnapshot from untrusted port throws 422 INVALID_GRAPH', async () => {
    const base = exampleBlendTrace()
    const root = base.root
    const extraNode = { ...makeRef('run', 900), label: '孤立节点' }

    const corruptCases: Array<{ name: string; snapshot: unknown }> = [
      {
        name: 'orphan disconnected node',
        snapshot: { ...base, nodes: [...base.nodes, extraNode] },
      },
      {
        name: 'missing edge leaving graph disconnected',
        snapshot: { ...base, edges: base.edges.slice(0, -1) },
      },
      {
        name: 'dangling edge referencing unknown node',
        snapshot: {
          ...base,
          edges: [...base.edges, makeEdge(901, extraNode, root, '悬空边')],
        },
      },
      {
        name: 'wrong root mismatch',
        snapshot: { ...base, root: makeRef('run', 108) },
      },
      {
        name: 'duplicate node key',
        snapshot: { ...base, nodes: [...base.nodes, base.nodes[0]!] },
      },
      {
        name: 'duplicate edge id',
        snapshot: {
          ...base,
          edges: [
            ...base.edges,
            {
              id: base.edges[0]!.id,
              from: base.edges[1]!.from,
              to: base.edges[1]!.to,
              role: '重复边ID',
            },
          ],
        },
      },
      {
        name: 'self-loop edge',
        snapshot: {
          ...base,
          edges: [...base.edges, makeEdge(902, root, root, '自环')],
        },
      },
      {
        name: 'forbidden control char in label',
        snapshot: {
          ...base,
          nodes: base.nodes.map((n, i) => (i === 0 ? { ...n, label: '同名\n原件' } : n)),
        },
      },
      {
        name: 'forbidden bidi override char in label',
        snapshot: {
          ...base,
          nodes: base.nodes.map((n, i) => (i === 0 ? { ...n, label: 'fid\u202Etxt' } : n)),
        },
      },
      {
        name: 'forbidden bidi isolate char in sample state',
        snapshot: {
          ...base,
          nodes: base.nodes.map((n) =>
            n.kind === 'sample' ? { ...n, state: '测量时\u2066伪造' } : n,
          ),
        },
      },
      {
        name: 'forbidden bidi char in edge role',
        snapshot: {
          ...base,
          edges: base.edges.map((e, i) => (i === 0 ? { ...e, role: '制备\u202E' } : e)),
        },
      },
      {
        name: 'lone surrogate in label',
        snapshot: {
          ...base,
          nodes: base.nodes.map((n, i) => (i === 0 ? { ...n, label: '损坏\uD800标题' } : n)),
        },
      },
      {
        name: 'file node with external availability',
        snapshot: {
          ...base,
          nodes: base.nodes.map((n, i) =>
            i === 0 ? { ...n, availability: 'external' } : n,
          ),
        },
      },
      {
        name: 'file node with text availability',
        snapshot: {
          ...base,
          nodes: base.nodes.map((n, i) =>
            i === 0 ? { ...n, availability: 'text' } : n,
          ),
        },
      },
      {
        name: 'extra spaceId property on snapshot',
        snapshot: { ...base, spaceId: uuid(999) },
      },
      {
        name: 'undefined returned instead of null',
        snapshot: undefined,
      },
    ]

    for (const item of corruptCases) {
      const service = createTraceService({
        port: {
          async read() {
            return item.snapshot as TraceSnapshot
          },
        },
      })
      await expect(service.queryReverseTrace(root), item.name).rejects.toMatchObject({
        name: 'TraceFeatureError',
        status: 422,
        code: 'INVALID_GRAPH',
      })
    }
  })

  test('12. AbortSignal pre-aborted and aborted mid-flight rejects with AbortError without leaking stale results', async () => {
    const root = exampleTrace().root

    // Pre-aborted signal: port.read is never invoked
    const preAbortSpy = vi.fn<TracePort['read']>()
    const preAbortService = createTraceService({ port: { read: preAbortSpy } })
    await expect(
      preAbortService.queryReverseTrace(root, AbortSignal.abort()),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(preAbortSpy).not.toHaveBeenCalled()

    // Mid-flight abort: port ignores signal and resolves with a snapshot anyway -> still rejects with AbortError
    const controller = new AbortController()
    let resolvePort!: (value: TraceSnapshot) => void
    const midFlightService = createTraceService({
      port: {
        read() {
          return new Promise<TraceSnapshot>((resolve) => {
            resolvePort = resolve
          })
        },
      },
    })

    const pending = midFlightService.queryReverseTrace(root, controller.signal)
    controller.abort()
    resolvePort(exampleTrace())

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })

  test('13. immutability / defensive clone prevents caller mutations from corrupting port or subsequent reads', async () => {
    const stored = exampleTrace()
    const service = createTraceService({
      port: {
        async read(_root, signal) {
          signal?.throwIfAborted()
          return stored
        },
      },
    })

    const first = await service.queryReverseTrace(stored.root)

    // Mutate multiple layers of returned projection
    ;(first.root as { version: number }).version = 999
    ;(first.rootNode as { label: string }).label = '篡改根节点'
    ;(first.nodes[0] as { label: string }).label = '篡改节点列表'
    ;(first.edges[0] as { role: string }).role = '篡改边角色'
    ;(first.paths[0]!.steps[0] as { label: string }).label = '篡改路径步骤'
    ;(first.analysisGroups[0]!.versions[0] as { label: string }).label = '篡改分析版本'
    ;(first.measurements[0]!.analyses[0] as { label: string }).label = '篡改测量分析'

    // Underlying stored snapshot must be untouched
    expect(stored.root.version).toBe(1)
    expect(stored.nodes[0]!.label).toBe('fid')
    expect(stored.edges[0]!.role).toBe('制备')

    // Subsequent read returns clean canonical data
    const second = await service.queryReverseTrace(stored.root)
    expect(second.root.version).toBe(1)
    expect(second.rootNode.label).toBe('fid')
    expect(second.nodes[0]!.label).toBe('fid')
    expect(second.edges[0]!.role).toBe('制备')
    expect(second.paths[0]!.steps[0]!.label).toBe('fid')
    expect(second.analysisGroups[0]!.versions[0]!.label).toBe('处理')
    expect(second.measurements[0]!.analyses[0]!.label).toBe('处理')
  })

  test('14. prototype-property labels (__proto__, constructor) stay safe in sameNameGroups', () => {
    const r1 = makeRef('record', 1101)
    const r2 = makeRef('record', 1102)
    const snapshot: TraceSnapshot = {
      root: r1,
      truncated: false,
      nodes: [
        { ...r1, label: '__proto__' },
        { ...r2, label: '__proto__' },
      ],
      edges: [makeEdge(1103, r2, r1, '引用')],
    }

    const projection = projectReverseTrace(snapshot, r1)
    expect(projection.sameNameGroups).toHaveLength(1)
    expect(projection.sameNameGroups[0]!.label).toBe('__proto__')
    expect(projection.sameNameGroups[0]!.members).toHaveLength(2)
  })

  test('15. cycle passing directly through root (root -> A -> root) terminates cleanly in both upstream and downstream', () => {
    const root = makeRef('source', 1501)
    const nodeA = makeRef('run', 1502)
    const snapshot: TraceSnapshot = {
      root,
      truncated: false,
      nodes: [
        { ...root, label: '根原件', availability: 'managed' },
        { ...nodeA, label: '回环步骤A' },
      ],
      edges: [
        makeEdge(1511, nodeA, root, '产出'),
        makeEdge(1512, root, nodeA, '回传输入'),
      ],
    }

    const projection = projectReverseTrace(snapshot, root)

    expect(projection.cycleDetected).toBe(true)
    expect(projection.paths).toHaveLength(1)
    expect(projection.paths[0]).toMatchObject({
      reachedOrigin: false,
      stoppedByCycle: true,
      stoppedByDepthLimit: false,
      cycleTargetKey: traceRefKey(root),
    })
    expect(projection.paths[0]!.steps.map((s) => s.label)).toEqual(['根原件', '回环步骤A'])

    expect(projection.downstreamPaths).toHaveLength(1)
    expect(projection.downstreamPaths[0]).toMatchObject({
      reachedTerminal: false,
      stoppedByCycle: true,
      stoppedByDepthLimit: false,
      cycleTargetKey: traceRefKey(root),
    })
    expect(projection.downstreamPaths[0]!.steps.map((s) => s.label)).toEqual([
      '根原件',
      '回环步骤A',
    ])
  })

  test('16. sample-rooted query & explicit retest role boundaries (exact role match only; no label/substring/reuse inference)', async () => {
    // 16a. Sample-rooted query on L-18 v2: 初测 must NOT be marked retest; 重测 (explicit role '重测') MUST be marked retest
    const base = exampleTrace()
    const l18v2 = makeRef('sample', 5, 2)
    const sampleRootProjection = projectReverseTrace({ ...base, root: l18v2 }, l18v2)
    const initial = sampleRootProjection.measurements.find((m) => m.label === '初测')!
    const retest = sampleRootProjection.measurements.find((m) => m.label === '重测')!
    expect(initial.onReversePath).toBe(false)
    expect(initial.isRetestCandidate).toBe(false)
    expect(initial.retestEvidence).toEqual({ status: 'none', explicitRoleEdges: [] })
    expect(retest.onReversePath).toBe(false)
    expect(retest.isRetestCandidate).toBe(true)
    expect(retest.retestEvidence.status).toBe('explicit_edge_role')
    expect(retest.retestEvidence.explicitRoleEdges).toHaveLength(1)

    // 16b. Only exact trimmed case-insensitive incoming edge roles ('重测', '复测', 'retest') trigger retest;
    // 'pretest', label substrings, non-exact role phrases, and same-snapshot secondary measurements MUST stay false
    const sampleA = makeRef('sample', 1601, 1)
    const mPretest = makeRef('measurement', 1602, 1)
    const sampleB = makeRef('sample', 1603, 1)
    const mLabelOnlyCn = makeRef('measurement', 1604, 1)
    const sampleC = makeRef('sample', 1605, 1)
    const mPhraseRole = makeRef('measurement', 1606, 1)
    const sampleD = makeRef('sample', 1607, 1)
    const mFirst = makeRef('measurement', 1608, 1)
    const mSecond = makeRef('measurement', 1609, 1)
    const sampleE = makeRef('sample', 1611, 1)
    const mExplicitCn = makeRef('measurement', 1612, 1)
    const sampleF = makeRef('sample', 1613, 1)
    const mExplicitEn = makeRef('measurement', 1614, 1)
    const hub = makeRef('run', 1610, 1)

    const snapshot: TraceSnapshot = {
      root: hub,
      truncated: false,
      nodes: [
        { ...hub, label: '实验批次' },
        { ...sampleA, label: 'S-A', state: '初始' },
        { ...mPretest, label: 'pretest 预测试' },
        { ...sampleB, label: 'S-B', state: '初始' },
        { ...mLabelOnlyCn, label: '复测验证' },
        { ...sampleC, label: 'S-C', state: '初始' },
        { ...mPhraseRole, label: '第二次测定' },
        { ...sampleD, label: 'S-D', state: '初始' },
        { ...mFirst, label: '首次采集' },
        { ...mSecond, label: '同快照追加采集' },
        { ...sampleE, label: 'S-E', state: '初始' },
        { ...mExplicitCn, label: '常规命名A' },
        { ...sampleF, label: 'S-F', state: '初始' },
        { ...mExplicitEn, label: '常规命名B' },
      ],
      edges: [
        makeEdge(1621, hub, sampleA, '制样'),
        makeEdge(1622, sampleA, mPretest, 'pretest'),
        makeEdge(1623, hub, sampleB, '制样'),
        makeEdge(1624, sampleB, mLabelOnlyCn, '常规测试'),
        makeEdge(1625, hub, sampleC, '制样'),
        makeEdge(1626, sampleC, mPhraseRole, 'Sample Retest Run'),
        makeEdge(1627, hub, sampleD, '制样'),
        makeEdge(1628, sampleD, mFirst, '取样测'),
        makeEdge(1629, sampleD, mSecond, '取样测'),
        makeEdge(1630, hub, sampleE, '制样'),
        makeEdge(1631, sampleE, mExplicitCn, '复测'),
        makeEdge(1632, hub, sampleF, '制样'),
        makeEdge(1633, sampleF, mExplicitEn, '  Retest  '),
      ],
    }

    const proj = projectReverseTrace(snapshot, hub)
    const byLabel = new Map(proj.measurements.map((m) => [m.label, m]))
    expect(byLabel.get('pretest 预测试')!.isRetestCandidate).toBe(false)
    expect(byLabel.get('复测验证')!.isRetestCandidate).toBe(false)
    expect(byLabel.get('第二次测定')!.isRetestCandidate).toBe(false)
    expect(byLabel.get('首次采集')!.isRetestCandidate).toBe(false)
    expect(byLabel.get('同快照追加采集')!.isRetestCandidate).toBe(false)
    expect(byLabel.get('常规命名A')!.isRetestCandidate).toBe(true)
    expect(byLabel.get('常规命名A')!.retestEvidence).toEqual({
      status: 'explicit_edge_role',
      explicitRoleEdges: [
        { edgeId: uuid(1631), from: sampleE, to: mExplicitCn, role: '复测' },
      ],
    })
    expect(byLabel.get('常规命名B')!.isRetestCandidate).toBe(true)
    expect(byLabel.get('常规命名B')!.retestEvidence).toEqual({
      status: 'explicit_edge_role',
      explicitRoleEdges: [
        { edgeId: uuid(1633), from: sampleF, to: mExplicitEn, role: '  Retest  ' },
      ],
    })
  })

  test('17. port.read-thrown TraceFeatureError is sanitized: strips internal details and normalizes HTTP status', async () => {
    const root = exampleTrace().root

    const invalidGraphPortService = createTraceService({
      port: {
        async read() {
          throw new TraceFeatureError(500, 'INVALID_GRAPH', { secretPath: '/etc/shadow' })
        },
      },
    })
    let err1: unknown
    try {
      await invalidGraphPortService.queryReverseTrace(root)
    } catch (e) {
      err1 = e
    }
    expect(err1).toBeInstanceOf(TraceFeatureError)
    expect((err1 as TraceFeatureError).status).toBe(422)
    expect((err1 as TraceFeatureError).code).toBe('INVALID_GRAPH')
    expect((err1 as TraceFeatureError).details).toBeUndefined()

    const tempFailPortService = createTraceService({
      port: {
        async read() {
          throw new TraceFeatureError(418, 'TEMPORARY_FAILURE', { dbHost: 'internal' })
        },
      },
    })
    let err2: unknown
    try {
      await tempFailPortService.queryReverseTrace(root)
    } catch (e) {
      err2 = e
    }
    expect(err2).toBeInstanceOf(TraceFeatureError)
    expect((err2 as TraceFeatureError).status).toBe(503)
    expect((err2 as TraceFeatureError).code).toBe('TEMPORARY_FAILURE')
    expect((err2 as TraceFeatureError).details).toBeUndefined()

    const unknownCodePortService = createTraceService({
      port: {
        async read() {
          throw new TraceFeatureError(400, 'UNKNOWN_INTERNAL_CODE' as never, { token: 'leak' })
        },
      },
    })
    let err3: unknown
    try {
      await unknownCodePortService.queryReverseTrace(root)
    } catch (e) {
      err3 = e
    }
    expect(err3).toBeInstanceOf(TraceFeatureError)
    expect((err3 as TraceFeatureError).status).toBe(503)
    expect((err3 as TraceFeatureError).code).toBe('TEMPORARY_FAILURE')
    expect((err3 as TraceFeatureError).details).toBeUndefined()
  })

  test('18. non-caller AbortError thrown internally by port.read maps to 503 TEMPORARY_FAILURE', async () => {
    const root = exampleTrace().root
    const internalTimeoutService = createTraceService({
      port: {
        async read() {
          throw new DOMException('timeout', 'AbortError')
        },
      },
    })

    // Caller passes an active, unaborted AbortSignal
    const activeController = new AbortController()
    await expect(
      internalTimeoutService.queryReverseTrace(root, activeController.signal),
    ).rejects.toMatchObject({
      name: 'TraceFeatureError',
      status: 503,
      code: 'TEMPORARY_FAILURE',
      details: undefined,
    })

    // Caller omits signal entirely
    await expect(
      internalTimeoutService.queryReverseTrace(root),
    ).rejects.toMatchObject({
      name: 'TraceFeatureError',
      status: 503,
      code: 'TEMPORARY_FAILURE',
      details: undefined,
    })
  })

  test('19. B02 sampleTracePort role linkage: preserves 受测样品/测量/记录修订/配置/原件 multi-branch paths and multi-run no-sample compute analyses', async () => {
    const fileRef = { kind: 'file' as const, id: '00000000-0000-4000-8000-000000009001', version: 1 } satisfies TraceRef
    const srcRef = { kind: 'source' as const, id: '00000000-0000-4000-8000-000000009002', version: 1 } satisfies TraceRef
    const measRef = { kind: 'measurement' as const, id: '00000000-0000-4000-8000-000000009003', version: 1 } satisfies TraceRef
    const sampleRef = { kind: 'sample' as const, id: '00000000-0000-4000-8000-000000009004', version: 2 } satisfies TraceRef
    const runRef = { kind: 'run' as const, id: '00000000-0000-4000-8000-000000009005', version: 1 } satisfies TraceRef
    const recRef = { kind: 'record' as const, id: '00000000-0000-4000-8000-000000009006', version: 1 } satisfies TraceRef
    const cfgRef = { kind: 'source' as const, id: '00000000-0000-4000-8000-000000009007', version: 1 } satisfies TraceRef
    const ana1 = { kind: 'analysis' as const, id: '00000000-0000-4000-8000-000000009008', version: 1 } satisfies TraceRef
    const ana2 = { kind: 'analysis' as const, id: '00000000-0000-4000-8000-000000009008', version: 2 } satisfies TraceRef

    const b02Graph: TraceSnapshot = {
      root: fileRef,
      truncated: false,
      nodes: [
        { ...fileRef, label: 'fid', availability: 'managed' },
        { ...srcRef, label: 'fid', availability: 'managed' },
        { ...measRef, label: 'NMR-初测' },
        { ...sampleRef, label: 'L-18', state: '已消耗 · 转移后' },
        { ...runRef, label: 'E-018' },
        { ...recRef, label: '记录 00000000' },
        { ...cfgRef, label: 'cfg-v1.yaml', availability: 'managed' },
        { ...ana1, label: '基线分析' },
        { ...ana2, label: '再分析' },
      ],
      edges: [
        { id: '00000000-0000-4000-8000-000000009101', from: runRef, to: sampleRef, role: '产出' },
        { id: '00000000-0000-4000-8000-000000009102', from: sampleRef, to: measRef, role: '受测样品' },
        { id: '00000000-0000-4000-8000-000000009103', from: runRef, to: measRef, role: '测量' },
        { id: '00000000-0000-4000-8000-000000009104', from: recRef, to: measRef, role: '记录修订' },
        { id: '00000000-0000-4000-8000-000000009105', from: cfgRef, to: measRef, role: '配置' },
        { id: '00000000-0000-4000-8000-000000009106', from: measRef, to: srcRef, role: '原始数据' },
        { id: '00000000-0000-4000-8000-000000009107', from: srcRef, to: fileRef, role: '原件' },
        { id: '00000000-0000-4000-8000-000000009108', from: measRef, to: ana1, role: '分析输入' },
        { id: '00000000-0000-4000-8000-000000009109', from: measRef, to: ana2, role: '分析输入' },
      ],
    }

    const service = createTraceService({
      port: {
        async read(requested) {
          return requested.id === fileRef.id ? structuredClone(b02Graph) : null
        },
      },
    })
    const result = await service.queryReverseTrace(fileRef)
    // All 4 distinct upstream branches from measurement are preserved:
    // 1) sample -> run, 2) direct run, 3) record revision, 4) configuration source
    expect(result.paths).toHaveLength(4)
    expect(result.hasSamples).toBe(true)
    expect(result.sampleStates).toHaveLength(1)
    expect(result.sampleStates[0]?.stateAtUse).toBe('已消耗 · 转移后')
    expect(result.analysisGroups).toHaveLength(1)
    expect(result.analysisGroups[0]?.selectedVersion).toBeNull()
    expect(result.analysisGroups[0]?.versions.map((v) => v.version)).toEqual([1, 2])
    expect(result.measurements[0]?.isRetestCandidate).toBe(false)
    expect(result.measurements[0]?.retestEvidence).toEqual({
      status: 'none',
      explicitRoleEdges: [],
    })
    expect(result.measurements[0]?.inputAssets).toEqual([
      {
        ref: cfgRef,
        key: traceRefKey(cfgRef),
        label: 'cfg-v1.yaml',
        availability: 'managed',
        direction: 'input',
        role: '配置',
        edgeId: '00000000-0000-4000-8000-000000009105',
      },
    ])
    expect(result.measurements[0]?.outputAssets).toEqual([
      {
        ref: srcRef,
        key: traceRefKey(srcRef),
        label: 'fid',
        availability: 'managed',
        direction: 'output',
        role: '原始数据',
        edgeId: '00000000-0000-4000-8000-000000009106',
      },
    ])
    expect(result.measurements[0]?.attachedFiles).toEqual([
      {
        ref: fileRef,
        key: traceRefKey(fileRef),
        label: 'fid',
        availability: 'managed',
        fromSourceRef: srcRef,
        fromSourceKey: traceRefKey(srcRef),
        sourceDirection: 'output',
        sourceRoles: ['原始数据'],
        role: '原件',
        edgeId: '00000000-0000-4000-8000-000000009107',
      },
    ])
  })

  test('20. retest non-inference & order-independence (UUID order, negation labels, sample versions, re-analysis vs explicit role)', () => {
    // 20a. Same sample S@1 connected via '受测样品' to 拉曼光谱 (...009) and 温度 (...002)
    // in BOTH forward and reversed node/edge orders -> NEITHER marked as retest.
    const s1 = makeRef('sample', 2001, 1)
    const mTemp = {
      kind: 'measurement' as const,
      id: '00000000-0000-4000-8000-000000000002',
      version: 1,
    } satisfies TraceRef
    const mRaman = {
      kind: 'measurement' as const,
      id: '00000000-0000-4000-8000-000000000009',
      version: 1,
    } satisfies TraceRef

    const forwardNodes: TraceSnapshot['nodes'] = [
      { ...s1, label: 'S', state: '测量时' },
      { ...mRaman, label: '拉曼光谱' },
      { ...mTemp, label: '温度' },
    ]
    const forwardEdges: TraceSnapshot['edges'] = [
      makeEdge(2011, s1, mRaman, '受测样品'),
      makeEdge(2012, s1, mTemp, '受测样品'),
    ]

    const forwardProj = projectReverseTrace(
      { root: s1, truncated: false, nodes: forwardNodes, edges: forwardEdges },
      s1,
    )
    const reversedProj = projectReverseTrace(
      {
        root: s1,
        truncated: false,
        nodes: [...forwardNodes].reverse(),
        edges: [...forwardEdges].reverse(),
      },
      s1,
    )

    expect(forwardProj.measurements).toEqual(reversedProj.measurements)
    expect(forwardProj.measurements).toHaveLength(2)
    for (const m of forwardProj.measurements) {
      expect(m.isRetestCandidate).toBe(false)
      expect(m.retestEvidence).toEqual({ status: 'none', explicitRoleEdges: [] })
      expect(m.incomingRoles).toEqual(['受测样品'])
      expect(m.outgoingRoles).toEqual([])
    }

    // 20b. No-sample single measurements with negation or substring labels -> all false
    for (const [idx, label] of [
      '不需要重测',
      '非重测复核',
      'not a retest',
      'pretest',
    ].entries()) {
      const mSolo = makeRef('measurement', 2020 + idx, 1)
      const soloProj = projectReverseTrace(
        {
          root: mSolo,
          truncated: false,
          nodes: [{ ...mSolo, label }],
          edges: [],
        },
        mSolo,
      )
      expect(soloProj.hasSamples).toBe(false)
      expect(soloProj.measurements).toHaveLength(1)
      expect(soloProj.measurements[0]!.isRetestCandidate).toBe(false)
      expect(soloProj.measurements[0]!.retestEvidence).toEqual({
        status: 'none',
        explicitRoleEdges: [],
      })
    }

    // 20c. Different measurements on S@1 (v1) and S@2 (v2) via '受测样品' -> BOTH false
    const sVer1 = makeRef('sample', 2030, 1)
    const sVer2 = makeRef('sample', 2030, 2)
    const mOnV1 = makeRef('measurement', 2031, 1)
    const mOnV2 = makeRef('measurement', 2032, 1)
    const versionedProj = projectReverseTrace(
      {
        root: sVer2,
        truncated: false,
        nodes: [
          { ...sVer1, label: 'S', state: '干燥前' },
          { ...sVer2, label: 'S', state: '干燥后' },
          { ...mOnV1, label: '含水率测定' },
          { ...mOnV2, label: '红外光谱测定' },
        ],
        edges: [
          makeEdge(2033, sVer1, sVer2, '干燥'),
          makeEdge(2034, sVer1, mOnV1, '受测样品'),
          makeEdge(2035, sVer2, mOnV2, '受测样品'),
        ],
      },
      sVer2,
    )
    expect(versionedProj.measurements).toHaveLength(2)
    for (const m of versionedProj.measurements) {
      expect(m.isRetestCandidate).toBe(false)
      expect(m.retestEvidence).toEqual({ status: 'none', explicitRoleEdges: [] })
    }

    // 20d. Re-analysis (v1 & v2 analyses on the same measurement) -> measurement stays non-retest
    const mSingle = makeRef('measurement', 2040, 1)
    const anaV1 = makeRef('analysis', 2041, 1)
    const anaV2 = makeRef('analysis', 2041, 2)
    const reanalysisProj = projectReverseTrace(
      {
        root: mSingle,
        truncated: false,
        nodes: [
          { ...mSingle, label: '主谱测定' },
          { ...anaV1, label: '基线拟合' },
          { ...anaV2, label: '重新拟合' },
        ],
        edges: [
          makeEdge(2042, mSingle, anaV1, '分析输入'),
          makeEdge(2043, mSingle, anaV2, '分析输入'),
        ],
      },
      mSingle,
    )
    expect(reanalysisProj.measurements).toHaveLength(1)
    expect(reanalysisProj.measurements[0]!.isRetestCandidate).toBe(false)
    expect(reanalysisProj.measurements[0]!.retestEvidence).toEqual({
      status: 'none',
      explicitRoleEdges: [],
    })
    expect(reanalysisProj.measurements[0]!.analyses.map((a) => a.version)).toEqual([1, 2])

    // 20e. Explicit positive incoming edge role '重测' (as in exampleTrace) -> true with exact evidence;
    // outgoing edge with role '重测' from a measurement does NOT mark that measurement as a retest
    const exampleProj = projectReverseTrace(exampleTrace(), exampleTrace().root)
    const exRetest = exampleProj.measurements.find((m) => m.label === '重测')!
    expect(exRetest.isRetestCandidate).toBe(true)
    expect(exRetest.retestEvidence).toEqual({
      status: 'explicit_edge_role',
      explicitRoleEdges: [
        {
          edgeId: uuid(17),
          from: makeRef('sample', 5, 3),
          to: makeRef('measurement', 4, 1),
          role: '重测',
        },
      ],
    })

    const mOrig = makeRef('measurement', 2050, 1)
    const mFollowup = makeRef('measurement', 2051, 1)
    const outgoingRoleProj = projectReverseTrace(
      {
        root: mFollowup,
        truncated: false,
        nodes: [
          { ...mOrig, label: '原始测定' },
          { ...mFollowup, label: '后续测定' },
        ],
        edges: [makeEdge(2052, mOrig, mFollowup, '重测')],
      },
      mFollowup,
    )
    const projOrig = outgoingRoleProj.measurements.find((m) => m.label === '原始测定')!
    const projFollowup = outgoingRoleProj.measurements.find((m) => m.label === '后续测定')!
    expect(projOrig.isRetestCandidate).toBe(false)
    expect(projOrig.retestEvidence).toEqual({ status: 'none', explicitRoleEdges: [] })
    expect(projFollowup.isRetestCandidate).toBe(true)
    expect(projFollowup.retestEvidence).toEqual({
      status: 'explicit_edge_role',
      explicitRoleEdges: [
        { edgeId: uuid(2052), from: mOrig, to: mFollowup, role: '重测' },
      ],
    })
  })

  test('21. measurement inputAssets vs outputAssets vs attachedFiles preserve direction, role, and assetRefs compatibility', () => {
    const cfg = makeRef('source', 2101, 1)
    const site = makeRef('file', 2102, 1)
    const meas = makeRef('measurement', 2103, 1)
    const rawSrc = makeRef('source', 2104, 1)
    const rawFile = makeRef('file', 2105, 1)
    const extraRawFile = makeRef('file', 2106, 1)

    const snapshot: TraceSnapshot = {
      root: rawFile,
      truncated: false,
      nodes: [
        { ...cfg, label: 'instrument.yaml', availability: 'managed' },
        { ...site, label: 'station-profile.json', availability: 'managed' },
        { ...meas, label: '原位拉曼采集' },
        { ...rawSrc, label: 'raman-raw', availability: 'external' },
        { ...rawFile, label: 'raman-raw.spc', availability: 'managed' },
        { ...extraRawFile, label: 'raman-meta.json', availability: 'managed' },
      ],
      edges: [
        makeEdge(2111, cfg, meas, '配置'),
        makeEdge(2112, site, meas, '站点'),
        makeEdge(2113, meas, rawSrc, '原始数据'),
        makeEdge(2114, rawSrc, rawFile, '原件'),
        makeEdge(2115, rawSrc, extraRawFile, '托管原件'),
      ],
    }

    const proj = projectReverseTrace(snapshot, rawFile)
    expect(proj.measurements).toHaveLength(1)
    const m = proj.measurements[0]!

    // inputAssets sorted by key ('file/...' < 'source/...')
    expect(m.inputAssets).toEqual([
      {
        ref: site,
        key: traceRefKey(site),
        label: 'station-profile.json',
        availability: 'managed',
        direction: 'input',
        role: '站点',
        edgeId: uuid(2112),
      },
      {
        ref: cfg,
        key: traceRefKey(cfg),
        label: 'instrument.yaml',
        availability: 'managed',
        direction: 'input',
        role: '配置',
        edgeId: uuid(2111),
      },
    ])

    // outputAssets only includes direct measurement -> source|file outputs
    expect(m.outputAssets).toEqual([
      {
        ref: rawSrc,
        key: traceRefKey(rawSrc),
        label: 'raman-raw',
        availability: 'external',
        direction: 'output',
        role: '原始数据',
        edgeId: uuid(2113),
      },
    ])

    // attachedFiles collects outgoing source -> file edges from outputAssets sources, sorted by key
    expect(m.attachedFiles).toEqual([
      {
        ref: rawFile,
        key: traceRefKey(rawFile),
        label: 'raman-raw.spc',
        availability: 'managed',
        fromSourceRef: rawSrc,
        fromSourceKey: traceRefKey(rawSrc),
        sourceDirection: 'output',
        sourceRoles: ['原始数据'],
        role: '原件',
        edgeId: uuid(2114),
      },
      {
        ref: extraRawFile,
        key: traceRefKey(extraRawFile),
        label: 'raman-meta.json',
        availability: 'managed',
        fromSourceRef: rawSrc,
        fromSourceKey: traceRefKey(rawSrc),
        sourceDirection: 'output',
        sourceRoles: ['原始数据'],
        role: '托管原件',
        edgeId: uuid(2115),
      },
    ])

    // assetRefs preserves deduplicated direct output asset refs only (excludes inputs & attached files)
    expect(m.assetRefs).toEqual([rawSrc])
    expect(m.incomingRoles).toEqual(['站点', '配置'])
    expect(m.outgoingRoles).toEqual(['原始数据'])
  })

  test('22. same-label, same-version, same-last-4-UUID dual analyses remain distinct with full IDs and inputNodes', () => {
    const sample = makeRef('sample', 2201, 1)
    const mInitial = makeRef('measurement', 2202, 1)
    const mRetest = makeRef('measurement', 2203, 1)
    const anaA = {
      kind: 'analysis' as const,
      id: '11111111-1111-4000-8000-000000001234',
      version: 1,
    } satisfies TraceRef
    const anaB = {
      kind: 'analysis' as const,
      id: '22222222-2222-4000-8000-000000001234',
      version: 1,
    } satisfies TraceRef

    const snapshot: TraceSnapshot = {
      root: sample,
      truncated: false,
      nodes: [
        { ...sample, label: 'S-22', state: '制样完成' },
        { ...mInitial, label: '初测' },
        { ...mRetest, label: '重测' },
        { ...anaA, label: '处理' },
        { ...anaB, label: '处理' },
      ],
      edges: [
        makeEdge(2211, sample, mInitial, '受测样品'),
        makeEdge(2212, sample, mRetest, '重测'),
        makeEdge(2213, mInitial, anaA, '分析输入'),
        makeEdge(2214, mRetest, anaB, '分析输入'),
      ],
    }

    const proj = projectReverseTrace(snapshot, sample)
    expect(proj.analysisGroups).toHaveLength(2)

    const [groupA, groupB] = proj.analysisGroups
    expect(groupA).toEqual({
      analysisId: anaA.id,
      latestVersion: 1,
      highestVersionInSnapshot: 1,
      isCompleteVersionSet: true,
      onRootLineage: true,
      selectedVersion: null,
      inputNodes: [
        {
          ref: mInitial,
          key: traceRefKey(mInitial),
          label: '初测',
          roles: ['分析输入'],
        },
      ],
      versions: [
        {
          ref: anaA,
          key: traceRefKey(anaA),
          analysisId: anaA.id,
          version: 1,
          label: '处理',
          isLatest: true,
          isHighestInSnapshot: true,
          inputRefs: [mInitial],
          inputRoles: ['分析输入'],
          inputNodes: [
            {
              ref: mInitial,
              key: traceRefKey(mInitial),
              label: '初测',
              roles: ['分析输入'],
            },
          ],
        },
      ],
    })

    expect(groupB).toEqual({
      analysisId: anaB.id,
      latestVersion: 1,
      highestVersionInSnapshot: 1,
      isCompleteVersionSet: true,
      onRootLineage: true,
      selectedVersion: null,
      inputNodes: [
        {
          ref: mRetest,
          key: traceRefKey(mRetest),
          label: '重测',
          roles: ['分析输入'],
        },
      ],
      versions: [
        {
          ref: anaB,
          key: traceRefKey(anaB),
          analysisId: anaB.id,
          version: 1,
          label: '处理',
          isLatest: true,
          isHighestInSnapshot: true,
          inputRefs: [mRetest],
          inputRoles: ['分析输入'],
          inputNodes: [
            {
              ref: mRetest,
              key: traceRefKey(mRetest),
              label: '重测',
              roles: ['分析输入'],
            },
          ],
        },
      ],
    })

    const sameNameAnalysis = proj.sameNameGroups.find((g) => g.label === '处理')!
    expect(sameNameAnalysis.members.map((m) => m.ref.id)).toEqual([anaA.id, anaB.id])
  })

  test('23. all 3 truncation modes: PG depth-24 boundary, node-truncated analysis latest semantics, and maxPaths truncation', () => {
    // 23a. Depth-24 chain S@2 -> S@3 -> ... -> S@26 (root = S@26, truncated = true)
    const sampleId = uuid(2300)
    const chainNodes: Array<{
      readonly kind: 'sample'
      readonly id: string
      readonly version: number
      readonly label: string
      readonly state: string
    }> = []
    const chainEdges: Array<{
      readonly id: string
      readonly from: TraceRef
      readonly to: TraceRef
      readonly role: string
    }> = []

    for (let v = 2; v <= 26; v += 1) {
      chainNodes.push({
        kind: 'sample',
        id: sampleId,
        version: v,
        label: 'S',
        state: `阶段 v${v}`,
      })
      if (v > 2) {
        chainEdges.push(
          makeEdge(
            2300 + v,
            { kind: 'sample', id: sampleId, version: v - 1 },
            { kind: 'sample', id: sampleId, version: v },
            '演化',
          ),
        )
      }
    }

    const rootV26: TraceRef = { kind: 'sample', id: sampleId, version: 26 }
    const depth24Proj = projectReverseTrace(
      { root: rootV26, truncated: true, nodes: chainNodes, edges: chainEdges },
      rootV26,
    )

    expect(depth24Proj.snapshotTruncated).toBe(true)
    expect(depth24Proj.pathsTruncated).toBe(false)
    expect(depth24Proj.truncated).toBe(true)
    expect(depth24Proj.paths).toHaveLength(1)
    expect(depth24Proj.paths[0]!.steps).toHaveLength(25)
    expect(depth24Proj.paths[0]!.steps[0]!.ref.version).toBe(26)
    expect(depth24Proj.paths[0]!.steps[24]!.ref.version).toBe(2)
    expect(depth24Proj.paths[0]!.reachedOrigin).toBe(false)
    expect(depth24Proj.paths[0]!.reachedSnapshotBoundary).toBe(true)
    expect(depth24Proj.paths[0]!.stoppedByCycle).toBe(false)
    expect(depth24Proj.paths[0]!.stoppedByDepthLimit).toBe(false)

    // 23b. Node-truncated snapshot (truncated=true) with an analysis group:
    // never claims global latest, reachedOrigin=false, reachedTerminal=false, reachedSnapshotBoundary=true
    const sTrunc = makeRef('sample', 2350, 1)
    const mTrunc = makeRef('measurement', 2351, 1)
    const aTrunc1 = makeRef('analysis', 2352, 1)
    const aTrunc2 = makeRef('analysis', 2352, 2)
    const nodeTruncProj = projectReverseTrace(
      {
        root: mTrunc,
        truncated: true,
        nodes: [
          { ...sTrunc, label: 'S-截断', state: '测前' },
          { ...mTrunc, label: '截断测量' },
          { ...aTrunc1, label: '拟合' },
          { ...aTrunc2, label: '再拟合' },
        ],
        edges: [
          makeEdge(2353, sTrunc, mTrunc, '受测样品'),
          makeEdge(2354, mTrunc, aTrunc1, '分析输入'),
          makeEdge(2355, mTrunc, aTrunc2, '分析输入'),
        ],
      },
      mTrunc,
    )

    expect(nodeTruncProj.snapshotTruncated).toBe(true)
    expect(nodeTruncProj.pathsTruncated).toBe(false)
    expect(nodeTruncProj.truncated).toBe(true)
    expect(nodeTruncProj.paths[0]!.reachedOrigin).toBe(false)
    expect(nodeTruncProj.paths[0]!.reachedSnapshotBoundary).toBe(true)
    expect(nodeTruncProj.downstreamPaths.every((p) => !p.reachedTerminal && p.reachedSnapshotBoundary)).toBe(true)
    expect(nodeTruncProj.analysisGroups).toHaveLength(1)
    const truncGroup = nodeTruncProj.analysisGroups[0]!
    expect(truncGroup.isCompleteVersionSet).toBe(false)
    expect(truncGroup.highestVersionInSnapshot).toBe(2)
    expect(truncGroup.latestVersion).toBeNull()
    expect(truncGroup.versions[0]!.isHighestInSnapshot).toBe(false)
    expect(truncGroup.versions[0]!.isLatest).toBe(false)
    expect(truncGroup.versions[1]!.isHighestInSnapshot).toBe(true)
    expect(truncGroup.versions[1]!.isLatest).toBe(false)
    expect(nodeTruncProj.measurements[0]!.analyses[1]!.isHighestInSnapshot).toBe(true)
    expect(nodeTruncProj.measurements[0]!.analyses[1]!.isLatest).toBe(false)

    // 23c. Path-count truncated DAG (maxPaths=2, snapshot.truncated=false)
    const origin = makeRef('run', 2360, 1)
    const a1 = makeRef('run', 2361, 1)
    const a2 = makeRef('run', 2362, 1)
    const mid = makeRef('run', 2363, 1)
    const b1 = makeRef('run', 2364, 1)
    const b2 = makeRef('run', 2365, 1)
    const leaf = makeRef('run', 2366, 1)
    const dagSnap: TraceSnapshot = {
      root: leaf,
      truncated: false,
      nodes: [
        { ...origin, label: '起点' },
        { ...a1, label: 'A1' },
        { ...a2, label: 'A2' },
        { ...mid, label: '汇合点' },
        { ...b1, label: 'B1' },
        { ...b2, label: 'B2' },
        { ...leaf, label: '终点' },
      ],
      edges: [
        makeEdge(2371, origin, a1, '分支'),
        makeEdge(2372, origin, a2, '分支'),
        makeEdge(2373, a1, mid, '汇入'),
        makeEdge(2374, a2, mid, '汇入'),
        makeEdge(2375, mid, b1, '分支'),
        makeEdge(2376, mid, b2, '分支'),
        makeEdge(2377, b1, leaf, '产出'),
        makeEdge(2378, b2, leaf, '产出'),
      ],
    }

    const pathTruncProj = projectReverseTrace(dagSnap, leaf, { maxPaths: 2 })
    expect(pathTruncProj.paths).toHaveLength(2)
    expect(pathTruncProj.pathsTruncated).toBe(true)
    expect(pathTruncProj.snapshotTruncated).toBe(false)
    expect(pathTruncProj.truncated).toBe(true)
    for (const p of pathTruncProj.paths) {
      expect(p.reachedOrigin).toBe(true)
      expect(p.reachedSnapshotBoundary).toBe(true)
    }
  })

  test('24. Rehearsal B07-P1: collects managed configuration/station attached files from measurement inputAssets sources and keeps BiDi display chars fail-closed', () => {
    const cfgSrc = makeRef('source', 2401, 1)
    const cfgFile = makeRef('file', 2402, 1)
    const siteSrc = makeRef('source', 2406, 1)
    const siteFile = makeRef('file', 2407, 1)
    const extSiteSrc = makeRef('source', 2408, 1)
    const meas = makeRef('measurement', 2403, 1)
    const rawSrc = makeRef('source', 2404, 1)
    const rawFile = makeRef('file', 2405, 1)

    const snapshot: TraceSnapshot = {
      root: rawFile,
      truncated: false,
      nodes: [
        { ...cfgSrc, label: '配置原件', availability: 'managed' },
        { ...cfgFile, label: 'station-config.yaml', availability: 'managed' },
        { ...siteSrc, label: '站点原件', availability: 'managed' },
        { ...siteFile, label: 'north-slope-site.jpg', availability: 'managed' },
        { ...extSiteSrc, label: '外链站点日志', availability: 'external' },
        { ...meas, label: '实测 M1' },
        { ...rawSrc, label: '原件', availability: 'managed' },
        { ...rawFile, label: 'fid', availability: 'managed' },
      ],
      edges: [
        makeEdge(2411, cfgSrc, meas, '配置'),
        makeEdge(2412, cfgSrc, cfgFile, '原件'),
        makeEdge(2415, siteSrc, meas, '站点'),
        makeEdge(2416, siteSrc, siteFile, '原件'),
        makeEdge(2417, extSiteSrc, meas, '站点'),
        makeEdge(2413, meas, rawSrc, '原始数据'),
        makeEdge(2414, rawSrc, rawFile, '原件'),
      ],
    }

    const proj = projectReverseTrace(snapshot, rawFile)
    expect(proj.measurements).toHaveLength(1)
    expect(proj.measurements[0]!.inputAssets.map((a) => `${a.role}:${a.label}`)).toEqual([
      '配置:配置原件',
      '站点:站点原件',
      '站点:外链站点日志',
    ])
    expect(proj.measurements[0]!.outputAssets.map((a) => `${a.role}:${a.label}`)).toEqual([
      '原始数据:原件',
    ])
    expect(proj.measurements[0]!.attachedFiles).toEqual([
      {
        ref: cfgFile,
        key: traceRefKey(cfgFile),
        label: 'station-config.yaml',
        availability: 'managed',
        fromSourceRef: cfgSrc,
        fromSourceKey: traceRefKey(cfgSrc),
        sourceDirection: 'input',
        sourceRoles: ['配置'],
        role: '原件',
        edgeId: uuid(2412),
      },
      {
        ref: rawFile,
        key: traceRefKey(rawFile),
        label: 'fid',
        availability: 'managed',
        fromSourceRef: rawSrc,
        fromSourceKey: traceRefKey(rawSrc),
        sourceDirection: 'output',
        sourceRoles: ['原始数据'],
        role: '原件',
        edgeId: uuid(2414),
      },
      {
        ref: siteFile,
        key: traceRefKey(siteFile),
        label: 'north-slope-site.jpg',
        availability: 'managed',
        fromSourceRef: siteSrc,
        fromSourceKey: traceRefKey(siteSrc),
        sourceDirection: 'input',
        sourceRoles: ['站点'],
        role: '原件',
        edgeId: uuid(2416),
      },
    ])

    // BiDi control characters MUST remain strictly rejected (never relaxed)
    for (const bidiChar of ['\u200E', '\u200F', '\u061C']) {
      const poisoned: TraceSnapshot = {
        ...snapshot,
        nodes: snapshot.nodes.map((n) =>
          n.id === cfgFile.id ? { ...n, label: `station${bidiChar}config.yaml` } : n,
        ),
      }
      expect(() => projectReverseTrace(poisoned, rawFile)).toThrow(/INVALID_GRAPH|422|非法/)
    }
  })

  test('25. A3-1: attachedFiles preserves dual-role input sourceRoles and dual-direction both semantics', () => {
    const cfgSrc = makeRef('source', 2501, 1)
    const cfgFile = makeRef('file', 2502, 1)
    const dualSrc = makeRef('source', 2503, 1)
    const dualFile = makeRef('file', 2504, 1)
    const meas = makeRef('measurement', 2505, 1)

    const snapshot: TraceSnapshot = {
      root: meas,
      truncated: false,
      nodes: [
        { ...cfgSrc, label: '共享配置源', availability: 'managed' },
        { ...cfgFile, label: 'station-config.yaml', availability: 'managed' },
        { ...dualSrc, label: '闭环校准源', availability: 'managed' },
        { ...dualFile, label: 'loop.bin', availability: 'managed' },
        { ...meas, label: '主测量' },
      ],
      edges: [
        makeEdge(2511, cfgSrc, meas, '配置'),
        makeEdge(2512, cfgSrc, meas, '站点'),
        makeEdge(2513, cfgSrc, cfgFile, '原件'),
        makeEdge(2514, dualSrc, meas, '配置'),
        makeEdge(2515, meas, dualSrc, '原始数据'),
        makeEdge(2516, dualSrc, dualFile, '原件'),
      ],
    }

    const proj = projectReverseTrace(snapshot, meas)
    expect(proj.measurements[0]!.attachedFiles).toEqual([
      {
        ref: cfgFile,
        key: traceRefKey(cfgFile),
        label: 'station-config.yaml',
        availability: 'managed',
        fromSourceRef: cfgSrc,
        fromSourceKey: traceRefKey(cfgSrc),
        sourceDirection: 'input',
        sourceRoles: ['站点', '配置'],
        role: '原件',
        edgeId: uuid(2513),
      },
      {
        ref: dualFile,
        key: traceRefKey(dualFile),
        label: 'loop.bin',
        availability: 'managed',
        fromSourceRef: dualSrc,
        fromSourceKey: traceRefKey(dualSrc),
        sourceDirection: 'both',
        sourceRoles: ['原始数据', '配置'],
        role: '原件',
        edgeId: uuid(2516),
      },
    ])
  })

  test('26. A3-3a/b/c: classifies relationScope across on_reverse_path, same_sample_other_version, downstream_of_root, truncated_or_unconfirmed, shared_context_other_sample, and off-chain analysisGroups', () => {
    // A3-3a: shared config pulls unrelated sample S2 and off-chain analysis A2
    const cfg = makeRef('source', 2601, 1)
    const s1 = makeRef('sample', 2602, 1)
    const s2 = makeRef('sample', 2603, 1)
    const m1 = makeRef('measurement', 2604, 1)
    const m2 = makeRef('measurement', 2605, 1)
    const f1 = makeRef('file', 2606, 1)
    const a1 = makeRef('analysis', 2607, 1)
    const a2 = makeRef('analysis', 2608, 1)

    const crossProj = projectReverseTrace(
      {
        root: f1,
        truncated: false,
        nodes: [
          { ...cfg, label: 'cfg.yaml', availability: 'managed' },
          { ...s1, label: 'S1', state: '主链态' },
          { ...s2, label: 'S2', state: '他样态' },
          { ...m1, label: 'M1' },
          { ...m2, label: 'M2' },
          { ...f1, label: 'f1.raw', availability: 'managed' },
          { ...a1, label: '主链分析' },
          { ...a2, label: '共享上下文分析' },
        ],
        edges: [
          makeEdge(2611, s1, m1, '受测样品'),
          makeEdge(2612, cfg, m1, '配置'),
          makeEdge(2613, m1, f1, '原始数据'),
          makeEdge(2614, m1, a1, '分析'),
          makeEdge(2615, cfg, m2, '配置'),
          makeEdge(2616, s2, m2, '受测样品'),
          makeEdge(2617, m2, a2, '分析'),
        ],
      },
      f1,
    )
    expect(crossProj.hasSamples).toBe(true)
    expect(crossProj.hasReversePathSamples).toBe(true)
    expect(crossProj.sampleStates.find((s) => s.label === 'S1')?.relationScope).toBe(
      'on_reverse_path',
    )
    expect(crossProj.sampleStates.find((s) => s.label === 'S2')?.relationScope).toBe(
      'shared_context_other_sample',
    )
    expect(crossProj.analysisGroups.find((g) => g.analysisId === a1.id)?.onRootLineage).toBe(true)
    expect(crossProj.analysisGroups.find((g) => g.analysisId === a2.id)?.onRootLineage).toBe(false)

    // A3-3b: no-sample root sharing a site with a sample-bearing measurement
    const site = makeRef('source', 2621, 1)
    const run = makeRef('run', 2622, 1)
    const report = makeRef('file', 2623, 1)
    const mOther = makeRef('measurement', 2624, 1)
    const sOther = makeRef('sample', 2625, 1)
    const noSampleProj = projectReverseTrace(
      {
        root: report,
        truncated: false,
        nodes: [
          { ...site, label: '共享站点', availability: 'external' },
          { ...run, label: '无样品统计运行' },
          { ...report, label: 'summary.csv', availability: 'managed' },
          { ...mOther, label: '他样测量' },
          { ...sOther, label: 'S-EXT', state: '测试态' },
        ],
        edges: [
          makeEdge(2631, site, run, '站点'),
          makeEdge(2632, run, report, '产出'),
          makeEdge(2633, site, mOther, '站点'),
          makeEdge(2634, sOther, mOther, '受测样品'),
        ],
      },
      report,
    )
    expect(noSampleProj.hasSamples).toBe(true)
    expect(noSampleProj.hasReversePathSamples).toBe(false)
    expect(noSampleProj.sampleStates).toHaveLength(1)
    expect(noSampleProj.sampleStates[0]?.relationScope).toBe('shared_context_other_sample')

    // A3-3c: path-truncated blend marks omitted parent branch as truncated_or_unconfirmed
    const blend = exampleBlendTrace()
    const truncProj = projectReverseTrace(blend, blend.root, { maxPaths: 1 })
    const omitted = truncProj.sampleStates.find((s) => !s.onReversePath)
    expect(omitted?.relationScope).toBe('truncated_or_unconfirmed')

    // Downstream sample when rooted at L-18 v2
    const base = exampleTrace()
    const l18v2 = makeRef('sample', 5, 2)
    const downstreamProj = projectReverseTrace({ ...base, root: l18v2 }, l18v2)
    expect(
      downstreamProj.sampleStates.find((s) => s.label === 'L-18' && s.version === 3)?.relationScope,
    ).toBe('downstream_of_root')
  })
})
