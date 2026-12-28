// @vitest-environment jsdom
import { StrictMode, Suspense, startTransition, useState } from 'react'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  exampleBlendTrace,
  exampleStationTrace,
  exampleTrace,
  exampleTracePort,
} from '../../../../contracts/trace-fixture.ts'
import {
  isTraceSnapshot,
  type TraceEdge,
  type TraceNode,
  type TracePort,
  type TraceRef,
  type TraceSnapshot,
} from '../../../../contracts/trace.ts'
import { mountTraceWorkspaceHarness } from './harness.ts'
import {
  TraceWorkspace,
  buildProjectionFromSnapshot,
  createTraceController,
  createTracePortWorkspaceAdapter,
  isAbortError,
  normalizeTraceError,
  toG12DownstreamContextPaths,
  toG12ReverseTraceSectionData,
  traceRefKey,
  type ReverseTraceProjection,
  type TraceWorkspacePort,
} from './index.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const FID_1_REF: TraceRef = exampleTrace().root
const FID_2_REF: TraceRef = {
  kind: 'source',
  id: '00000000-0000-4000-b000-000000000002',
  version: 1,
}
const ANALYSIS_ID = '00000000-0000-4000-b000-000000000009'
const BLEND_REF: TraceRef = exampleBlendTrace().root
const STATION_REF: TraceRef = exampleStationTrace().root
const MISSING_TARGET_REF: TraceRef = {
  kind: 'source',
  id: '00000000-0000-4000-b000-000000000999',
  version: 1,
}

function createMultiTargetPort(): TraceWorkspacePort {
  const secondFid: TraceSnapshot = {
    ...exampleTrace(),
    root: FID_2_REF,
  }
  const snapshots: readonly TraceSnapshot[] = [
    exampleTrace(),
    secondFid,
    exampleBlendTrace(),
    exampleStationTrace(),
  ]
  const rawPort: TracePort = {
    async read(root, signal) {
      signal?.throwIfAborted()
      const hit = snapshots.find((s) => isTraceSnapshot(s, root))
      return hit ? structuredClone(hit) : null
    },
  }
  return createTracePortWorkspaceAdapter(rawPort)
}

describe('TraceWorkspace & trace-controller (B07)', () => {
  test('1. fid #1 renders pinned L-18 v2 reverse path, disambiguates same-name nodes, and requires explicit analysis version pick', async () => {
    const user = userEvent.setup()
    const port = createMultiTargetPort()
    const selectedNodes: TraceNode[] = []
    const analysisPicks: Array<{ analysisId: string; version: number; rootKey: string }> = []
    const loadedRoots: string[] = []

    render(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-alpha"
          port={port}
          initialRoot={FID_1_REF}
          onSelectNode={(node) => selectedNodes.push(node)}
          onSelectAnalysisVersion={(analysisId, version, root) => {
            analysisPicks.push({ analysisId, version, rootKey: traceRefKey(root) })
          }}
          onTraceLoaded={(projection) => loadedRoots.push(projection.rootKey)}
        />
      </StrictMode>,
    )

    const pathEl = await screen.findByTestId('trace-path-reverse-1')
    expect(loadedRoots).toContain(traceRefKey(FID_1_REF))

    // Exact upstream reverse chain: fid -> 初测 -> L-18 (v2 取样后) -> E-018 -> T-18 (v1 使用时) -> P-06
    const stepButtons = within(pathEl).getAllByRole('button')
    expect(stepButtons).toHaveLength(6)
    expect(stepButtons.map((btn) => btn.getAttribute('data-trace-key'))).toEqual([
      'source/00000000-0000-4000-b000-000000000001/1',
      'measurement/00000000-0000-4000-b000-000000000003/1',
      'sample/00000000-0000-4000-b000-000000000005/2',
      'run/00000000-0000-4000-b000-000000000006/1',
      'sample/00000000-0000-4000-b000-000000000007/1',
      'run/00000000-0000-4000-b000-000000000008/1',
    ])
    expect(pathEl.textContent).toContain('取样后')
    expect(pathEl.textContent).toContain('使用时')
    expect(pathEl.textContent).toContain('P-06')
    // Later L-18 v3 转移后 MUST NOT substitute L-18 v2 on the reverse path
    expect(pathEl.textContent).not.toContain('转移后')

    // Sample states section distinguishes pinned reverse-path v2 vs later related v3
    const samplesSection = screen.getByTestId('trace-samples-section')
    const l18v2Card = within(samplesSection).getByTestId(
      'trace-sample-00000000-0000-4000-b000-000000000005-v2',
    )
    const l18v3Card = within(samplesSection).getByTestId(
      'trace-sample-00000000-0000-4000-b000-000000000005-v3',
    )
    expect(l18v2Card.getAttribute('data-on-reverse-path')).toBe('true')
    expect(l18v2Card.textContent).toContain('当前反向链路当时状态')
    expect(l18v3Card.getAttribute('data-on-reverse-path')).toBe('false')
    expect(l18v3Card.textContent).toContain('关联历史/后续状态')

    // Same-name panel disambiguates both fid files and both L-18 versions
    const sameNamePanel = screen.getByTestId('trace-same-name-panel')
    expect(sameNamePanel.textContent).toContain('fid')
    expect(sameNamePanel.textContent).toContain('source/…0001/v1')
    expect(sameNamePanel.textContent).toContain('source/…0002/v1')
    expect(sameNamePanel.textContent).toContain('L-18')
    expect(sameNamePanel.textContent).toContain('取样后')
    expect(sameNamePanel.textContent).toContain('转移后')

    // Analysis versions start UNSELECTED (never auto-select latest v2) and show full UUID
    const analysisGroup = screen.getByTestId(`trace-analysis-group-${ANALYSIS_ID}`)
    expect(
      within(analysisGroup).getByTestId(`trace-analysis-full-id-${ANALYSIS_ID}`).textContent,
    ).toBe(ANALYSIS_ID)
    const selectionBadge = within(analysisGroup).getByTestId(
      `trace-analysis-selection-${ANALYSIS_ID}`,
    )
    expect(selectionBadge.textContent).toContain('未选定采用版本')
    const v1Btn = within(analysisGroup).getByTestId(`trace-analysis-version-${ANALYSIS_ID}-v1`)
    const v2Btn = within(analysisGroup).getByTestId(`trace-analysis-version-${ANALYSIS_ID}-v2`)
    expect(v1Btn.getAttribute('aria-pressed')).toBe('false')
    expect(v2Btn.getAttribute('aria-pressed')).toBe('false')

    // Explicit click on v1 selects v1 and warns that newer v2 exists
    await user.click(v1Btn)
    expect(v1Btn.getAttribute('aria-pressed')).toBe('true')
    expect(selectionBadge.textContent).toContain('已选定采用版本：v1（正式采用已获回执）')
    expect(screen.getByTestId(`trace-analysis-newer-notice-${ANALYSIS_ID}`).textContent).toContain(
      '存在更新版本 v2',
    )
    expect(analysisPicks).toEqual([
      { analysisId: ANALYSIS_ID, version: 1, rootKey: traceRefKey(FID_1_REF) },
    ])

    // Explicit click on v2 selects v2 and clears older-version notice
    await user.click(v2Btn)
    expect(v2Btn.getAttribute('aria-pressed')).toBe('true')
    expect(v1Btn.getAttribute('aria-pressed')).toBe('false')
    expect(screen.queryByTestId(`trace-analysis-newer-notice-${ANALYSIS_ID}`)).toBeNull()
    expect(analysisPicks).toHaveLength(2)

    // Clicking a step notifies onSelectNode and updates node inspector
    await user.click(stepButtons[2]!) // L-18 v2
    expect(selectedNodes[selectedNodes.length - 1]).toMatchObject({
      kind: 'sample',
      label: 'L-18',
      version: 2,
      state: '取样后',
    })
    expect(screen.getByTestId('trace-node-inspector').textContent).toContain('取样后')
  })

  test('2. switching to same-name fid #2 renders retest chain through L-18 v3 -> L-18 v2 -> E-018 -> T-18 -> P-06 without colliding with fid #1', async () => {
    const user = userEvent.setup()
    const port = createMultiTargetPort()

    render(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-alpha"
          port={port}
          initialRoot={FID_1_REF}
          availableTargets={[
            { ref: FID_1_REF, title: 'fid #1', subtitle: 'source/…0001/v1' },
            { ref: FID_2_REF, title: 'fid #2', subtitle: 'source/…0002/v1' },
          ]}
        />
      </StrictMode>,
    )

    await screen.findByTestId('trace-path-reverse-1')
    await user.click(screen.getByTestId(`trace-target-${traceRefKey(FID_2_REF)}`))

    await waitFor(() => {
      const pathEl = screen.getByTestId('trace-path-reverse-1')
      const keys = within(pathEl)
        .getAllByRole('button')
        .map((btn) => btn.getAttribute('data-trace-key'))
      expect(keys).toEqual([
        'source/00000000-0000-4000-b000-000000000002/1',
        'measurement/00000000-0000-4000-b000-000000000004/1',
        'sample/00000000-0000-4000-b000-000000000005/3',
        'sample/00000000-0000-4000-b000-000000000005/2',
        'run/00000000-0000-4000-b000-000000000006/1',
        'sample/00000000-0000-4000-b000-000000000007/1',
        'run/00000000-0000-4000-b000-000000000008/1',
      ])
    })

    // Retest measurement has explicit incoming edge role '重测' -> explicit badge + evidence
    const retestCard = screen.getByTestId(
      'trace-measurement-00000000-0000-4000-b000-000000000004-v1',
    )
    expect(
      within(retestCard).getByTestId(
        'trace-measurement-retest-badge-00000000-0000-4000-b000-000000000004-v1',
      ).textContent,
    ).toBe('显式关系标注：重测')
    expect(retestCard.textContent).toContain('依据关系角色：重测')
    expect(retestCard.textContent).toContain('当前反查链')
    expect(retestCard.textContent).toContain('转移后')

    // Off-path 初测 stays factual neutral 测量 with exact incoming role 关系角色：初测 (no retest badge)
    const initialCard = screen.getByTestId(
      'trace-measurement-00000000-0000-4000-b000-000000000003-v1',
    )
    expect(
      within(initialCard).queryByTestId(
        'trace-measurement-retest-badge-00000000-0000-4000-b000-000000000003-v1',
      ),
    ).toBeNull()
    expect(
      within(initialCard).getByTestId(
        'trace-measurement-kind-badge-00000000-0000-4000-b000-000000000003-v1',
      ).textContent,
    ).toBe('测量')
    expect(initialCard.textContent).toContain('关系角色：初测')
  })

  test('3. exampleBlendTrace renders BOTH split/blend branches (分装 A & 分装 B) back to 母液 v4 -> 合成批次', async () => {
    const port = createTracePortWorkspaceAdapter(exampleTracePort())

    render(
      <StrictMode>
        <TraceWorkspace scopeId="acct-alpha" port={port} initialRoot={BLEND_REF} />
      </StrictMode>,
    )

    const pathsSection = await screen.findByTestId('trace-paths-section')
    expect(pathsSection.textContent).toContain('共 2 条有效反向路径')

    const path1 = screen.getByTestId('trace-path-reverse-1')
    const path2 = screen.getByTestId('trace-path-reverse-2')
    const combinedLabels = [path1.textContent ?? '', path2.textContent ?? '']
    expect(
      combinedLabels.some(
        (t) => t.includes('分装 A') && t.includes('母液') && t.includes('合成批次'),
      ),
    ).toBe(true)
    expect(
      combinedLabels.some(
        (t) => t.includes('分装 B') && t.includes('母液') && t.includes('合成批次'),
      ),
    ).toBe(true)
    expect(path1.textContent).toContain('v4')
    expect(path2.textContent).toContain('v4')
    expect(screen.queryByTestId('trace-truncated-banner')).toBeNull()
    expect(screen.queryByTestId('trace-cycle-banner')).toBeNull()

    // Blend measurement also surfaces output source (原始谱) AND downstream attached file (托管原件)
    const blendMeasCard = screen.getByTestId(
      'trace-measurement-00000000-0000-4000-b000-000000000103-v1',
    )
    expect(
      within(blendMeasCard).getByTestId(
        'trace-measurement-outputs-00000000-0000-4000-b000-000000000103-v1',
      ).textContent,
    ).toContain('原始谱 · 谱图第三版')
    expect(
      within(blendMeasCard).getByTestId(
        'trace-measurement-files-00000000-0000-4000-b000-000000000103-v1',
      ).textContent,
    ).toContain('托管原件 · 同名原件')
  })

  test('4. exampleStationTrace renders truncated boundary semantics, no-sample truncated banner, missing badge, downstream path, and ZERO sample nodes', async () => {
    const port = createTracePortWorkspaceAdapter(exampleTracePort())

    const { container } = render(
      <StrictMode>
        <TraceWorkspace scopeId="acct-alpha" port={port} initialRoot={STATION_REF} />
      </StrictMode>,
    )

    const truncatedBanner = await screen.findByTestId('trace-truncated-banner')
    expect(truncatedBanner.textContent).toContain('仅展示部分追溯结果')

    const noSampleBanner = screen.getByTestId('trace-no-sample-banner')
    expect(noSampleBanner.textContent).toContain('当前部分快照内未见样品节点')
    expect(noSampleBanner.textContent).toContain('未补造样品关系')
    expect(noSampleBanner.textContent).toContain('亦不代表全局无其他关联')

    const rootSummary = screen.getByTestId('trace-root-summary')
    expect(rootSummary.textContent).toContain('原件缺失')

    // Truncated upstream path MUST show snapshot boundary, NEVER claim global origin or no upstream
    const upstreamPath = screen.getByTestId('trace-path-reverse-1')
    expect(upstreamPath.textContent).toContain('快照内边界（结果已截断，未必为全局起点）')
    expect(upstreamPath.textContent).not.toContain('已追溯至起点')
    expect(upstreamPath.textContent).not.toContain('当前节点无更上游来源')

    // Truncated downstream path MUST show snapshot boundary, NEVER claim global terminal
    const downstreamSection = screen.getByTestId('trace-downstream-section')
    const downstreamPath = within(downstreamSection).getByTestId('trace-downstream-downstream-1')
    expect(downstreamPath.textContent).toContain('快照内边界（结果已截断，未必为下游终点）')
    expect(downstreamPath.textContent).not.toContain('已达下游末端')
    expect(downstreamSection.textContent).toContain('站点计算')
    expect(downstreamSection.textContent).toContain('计算结果')
    expect(downstreamSection.textContent).toContain('输入配置')
    expect(downstreamSection.textContent).toContain('输出')

    // Truncated analysis version MUST NOT display global 最新 badge; displays snapshot highest badge
    const stationAnalysisId = '00000000-0000-4000-b000-000000000303'
    expect(screen.queryByTestId(`trace-analysis-latest-badge-${stationAnalysisId}-v1`)).toBeNull()
    expect(
      screen.getByTestId(`trace-analysis-snapshot-highest-badge-${stationAnalysisId}-v1`)
        .textContent,
    ).toContain('快照内最高版（未证实全局最新）')

    expect(screen.queryByTestId('trace-samples-section')).toBeNull()
    expect(container.querySelectorAll('[data-trace-kind="sample"]')).toHaveLength(0)
  })

  test('5. null response renders safe trace-not-found; corrupt snapshot renders INVALID_GRAPH; secret errors are redacted and retryable', async () => {
    const user = userEvent.setup()
    const port = createTracePortWorkspaceAdapter(exampleTracePort())

    const { unmount } = render(
      <StrictMode>
        <TraceWorkspace scopeId="acct-alpha" port={port} initialRoot={MISSING_TARGET_REF} />
      </StrictMode>,
    )

    const notFound = await screen.findByTestId('trace-not-found')
    expect(notFound.textContent).toContain('未找到目标或当前账号无权查看')
    expect(notFound.textContent).not.toContain('acct-beta')
    unmount()

    // Corrupt snapshot -> INVALID_GRAPH
    const corruptRawPort: TracePort = {
      async read(root) {
        const base = exampleBlendTrace()
        return {
          ...base,
          root,
          edges: base.edges.slice(0, 1),
        }
      },
    }
    const { unmount: unmountCorrupt } = render(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-alpha"
          port={createTracePortWorkspaceAdapter(corruptRawPort)}
          initialRoot={BLEND_REF}
        />
      </StrictMode>,
    )
    const corruptError = await screen.findByTestId('trace-error')
    expect(corruptError.textContent).toContain('追溯关系结构异常')
    unmountCorrupt()

    // Temporary secret-bearing failure -> redacted + recoverable on Retry
    let attempt = 0
    const flakyPort: TraceWorkspacePort = {
      async loadTrace(root, signal) {
        signal?.throwIfAborted()
        attempt += 1
        if (attempt <= 2) {
          throw new Error('Bearer SECRET_TRACE_TOKEN_999 failed at C:\\private\\db.sqlite')
        }
        return buildProjectionFromSnapshot(exampleStationTrace(), root)
      },
    }
    render(<TraceWorkspace scopeId="acct-alpha" port={flakyPort} initialRoot={STATION_REF} />)
    const errBox = await screen.findByTestId('trace-error')
    expect(errBox.textContent).not.toContain('SECRET_TRACE_TOKEN_999')
    expect(errBox.textContent).not.toContain('private')
    expect(normalizeTraceError(new Error('Bearer TOP_SECRET')).message).not.toContain('TOP_SECRET')

    await user.click(screen.getByTestId('trace-retry-btn'))
    await user.click(screen.getByTestId('trace-retry-btn'))
    await screen.findByTestId('trace-downstream-section')
  })

  test('6. stale-reply & account-switch race: slow acct-A resolve or reject never leaks into acct-B', async () => {
    const deferredA = createDeferred<ReverseTraceProjection>()
    const abortedSignals: AbortSignal[] = []
    const projectionA = buildProjectionFromSnapshot(exampleTrace(), FID_1_REF)
    const projectionB = buildProjectionFromSnapshot(exampleStationTrace(), STATION_REF)

    const slowPortA: TraceWorkspacePort = {
      loadTrace(_root, signal) {
        if (signal) {
          signal.addEventListener('abort', () => abortedSignals.push(signal), { once: true })
        }
        return deferredA.promise
      },
    }
    const fastPortB: TraceWorkspacePort = {
      async loadTrace() {
        return projectionB
      },
    }

    const { rerender, unmount } = render(
      <TraceWorkspace scopeId="acct-A" port={slowPortA} initialRoot={FID_1_REF} />,
    )
    expect(screen.getByTestId('trace-loading')).toBeTruthy()

    // Switch account while acct-A load is still pending
    rerender(<TraceWorkspace scopeId="acct-B" port={fastPortB} initialRoot={STATION_REF} />)

    // Old request MUST be aborted synchronously upon scope cleanup
    expect(abortedSignals).toHaveLength(1)
    expect(abortedSignals[0]?.aborted).toBe(true)

    await screen.findByTestId('trace-downstream-section')
    expect(screen.getByTestId('trace-workspace').getAttribute('data-scope-id')).toBe('acct-B')

    // Resolve the delayed acct-A promise late -> discarded
    await act(async () => {
      deferredA.resolve(projectionA)
      await Promise.resolve()
    })

    const workspaceText = screen.getByTestId('trace-workspace').textContent ?? ''
    expect(workspaceText).toContain('站点计算')
    expect(workspaceText).not.toContain('L-18')
    expect(workspaceText).not.toContain('P-06')
    unmount()

    // Late-rejected stale promise (both regular error & non-local AbortError) after scopeId switch
    const deferredRejectA = createDeferred<ReverseTraceProjection>()
    const { rerender: rerenderReject } = render(
      <TraceWorkspace
        scopeId="acct-reject-A"
        port={{ loadTrace: () => deferredRejectA.promise }}
        initialRoot={FID_1_REF}
      />,
    )
    rerenderReject(
      <TraceWorkspace scopeId="acct-reject-B" port={fastPortB} initialRoot={STATION_REF} />,
    )
    await screen.findByTestId('trace-downstream-section')

    await act(async () => {
      deferredRejectA.reject(new DOMException('Late timeout abort', 'AbortError'))
      await Promise.resolve()
    })
    expect(screen.queryByTestId('trace-error')).toBeNull()
    expect(screen.getByTestId('trace-downstream-section').textContent).toContain('站点计算')

    // Controller-level same-scope stale-reply guard: slow load #1 discarded after fast load #2
    const slowD1 = createDeferred<ReverseTraceProjection>()
    const slowD2 = createDeferred<ReverseTraceProjection>()
    let callCount = 0
    let firstSignal: AbortSignal | undefined
    const controller = createTraceController({
      scopeId: 'acct-race',
      port: {
        loadTrace(_root, signal) {
          callCount += 1
          if (callCount === 1) {
            firstSignal = signal
            return slowD1.promise
          }
          return slowD2.promise
        },
      },
    })

    const p1 = controller.load(FID_1_REF)
    const p2 = controller.load(BLEND_REF)
    expect(firstSignal?.aborted).toBe(true)
    slowD2.resolve(buildProjectionFromSnapshot(exampleBlendTrace(), BLEND_REF))
    await p2
    slowD1.reject(new Error('LATE_STALE_FAILURE'))
    await p1

    expect(controller.getState().status).toBe('ready')
    expect(controller.getState().projection?.rootKey).toBe(traceRefKey(BLEND_REF))
    controller.dispose()
  })

  test('7. cycle guard (upstream & downstream) and depth truncation stop safely and surface warning banners', async () => {
    const id = (n: number) => '00000000-0000-4000-a000-' + String(n).padStart(12, '0')
    const rootRef = { kind: 'file' as const, id: id(1), version: 1 } satisfies TraceRef
    const runRef = { kind: 'run' as const, id: id(2), version: 1 } satisfies TraceRef
    const sampleRef = { kind: 'sample' as const, id: id(3), version: 1 } satisfies TraceRef
    const downRunRef = { kind: 'run' as const, id: id(4), version: 1 } satisfies TraceRef
    const cyclicSnapshot: TraceSnapshot = {
      root: rootRef,
      truncated: false,
      nodes: [
        { ...rootRef, label: '环路终文件', availability: 'managed' },
        { ...runRef, label: '环路运行' },
        { ...sampleRef, label: '环路样品', state: '循环态' },
        { ...downRunRef, label: '下游环路运行' },
      ],
      edges: [
        { id: id(11), from: runRef, to: rootRef, role: '产出' },
        { id: id(12), from: sampleRef, to: runRef, role: '输入' },
        { id: id(13), from: runRef, to: sampleRef, role: '回流' },
        { id: id(14), from: rootRef, to: downRunRef, role: '后续分析' },
        { id: id(15), from: downRunRef, to: rootRef, role: '环回写' },
      ],
    }

    const cyclicProjection = buildProjectionFromSnapshot(cyclicSnapshot, rootRef)
    expect(cyclicProjection.cycleDetected).toBe(true)
    expect(cyclicProjection.paths.some((p) => p.stoppedByCycle)).toBe(true)
    expect(cyclicProjection.downstreamPaths.some((p) => p.stoppedByCycle)).toBe(true)

    const { unmount } = render(
      <TraceWorkspace
        scopeId="acct-cycle"
        port={{
          async loadTrace() {
            return cyclicProjection
          },
        }}
        initialRoot={rootRef}
      />,
    )
    expect(await screen.findByTestId('trace-cycle-banner')).toBeTruthy()
    expect(screen.getByTestId('trace-downstream-section').textContent).toContain('回指')
    unmount()

    // Depth truncation on exampleTrace with maxDepth=2
    const depthLimited = buildProjectionFromSnapshot(exampleTrace(), FID_1_REF, { maxDepth: 2 })
    expect(depthLimited.pathsTruncated).toBe(true)
    expect(depthLimited.truncated).toBe(true)
    expect(depthLimited.paths[0]?.stoppedByDepthLimit).toBe(true)
  })

  test('8. toG12ReverseTraceSectionData preserves upstream/downstream directions without mislabeling forward station chains', () => {
    const linearProj = buildProjectionFromSnapshot(exampleTrace(), FID_1_REF)
    const linearG12 = toG12ReverseTraceSectionData(linearProj)
    expect(linearG12.root).toEqual(FID_1_REF)
    expect(linearG12.rootLabel).toBe('fid')
    expect(linearG12.truncated).toBe(false)
    expect(linearG12.paths).toHaveLength(1)
    expect(linearG12.paths[0]?.pathId).toBe('reverse-1')
    expect(linearG12.paths[0]?.direction).toBe('upstream')
    expect(linearG12.paths[0]?.steps.map((s) => `${s.label}@v${s.ref.version}`)).toEqual([
      'fid@v1',
      '初测@v1',
      'L-18@v2',
      'E-018@v1',
      'T-18@v1',
      'P-06@v1',
    ])
    expect(linearG12.paths[0]?.steps[2]?.state).toBe('取样后')
    expect(linearG12.downstreamPaths).toHaveLength(1)
    expect(linearG12.downstreamPaths?.[0]?.direction).toBe('downstream')
    expect(toG12DownstreamContextPaths(linearProj)).toHaveLength(1)

    const blendProj = buildProjectionFromSnapshot(exampleBlendTrace(), BLEND_REF)
    const blendG12 = toG12ReverseTraceSectionData(blendProj)
    expect(blendG12.rootLabel).toBe('同名原件')
    expect(blendG12.truncated).toBe(false)
    expect(blendG12.paths).toHaveLength(2)
    expect(blendG12.paths.every((p) => p.direction === 'upstream')).toBe(true)
    expect(blendG12.downstreamPaths).toEqual([])
    expect(blendG12.paths[0]?.steps[0]?.availability).toBe('managed')
    expect(blendG12.paths.map((p) => p.steps.map((s) => s.label))).toEqual([
      ['同名原件', '谱图第三版', '合批后测量', '合批', '分装 A', '母液', '合成批次'],
      ['同名原件', '谱图第三版', '合批后测量', '合批', '分装 B', '母液', '合成批次'],
    ])

    // exampleStationTrace: paths stays strictly upstream ([root]), forward chain lives in downstreamPaths
    const stationProj = buildProjectionFromSnapshot(exampleStationTrace(), STATION_REF)
    const stationG12 = toG12ReverseTraceSectionData(stationProj)
    expect(stationG12.rootLabel).toBe('同名原件')
    expect(stationG12.truncated).toBe(true)
    expect(stationG12.paths).toHaveLength(1)
    expect(stationG12.paths[0]?.direction).toBe('upstream')
    expect(stationG12.paths[0]?.steps.map((s) => s.label)).toEqual(['同名原件'])
    expect(stationG12.paths[0]?.steps[0]?.availability).toBe('missing')
    expect(stationG12.downstreamPaths).toHaveLength(1)
    expect(stationG12.downstreamPaths?.[0]?.pathId).toBe('downstream-1')
    expect(stationG12.downstreamPaths?.[0]?.direction).toBe('downstream')
    expect(stationG12.downstreamPaths?.[0]?.steps.map((s) => s.label)).toEqual([
      '同名原件',
      '站点计算',
      '计算结果',
    ])
    expect(
      [...stationG12.paths, ...(stationG12.downstreamPaths ?? [])]
        .flatMap((p) => p.steps)
        .some((s) => s.ref.kind === 'sample'),
    ).toBe(false)
  })

  test('9. mountTraceWorkspaceHarness mounts synthetic preview cleanly and isolates account switches', async () => {
    const user = userEvent.setup()
    const host = document.createElement('div')
    document.body.appendChild(host)

    const handle = mountTraceWorkspaceHarness(host, { initialAccount: 'account-a' })
    try {
      await waitFor(() => {
        expect(host.querySelector('[data-testid="trace-harness-banner"]')?.textContent).toContain(
          '开发预览样例（仅合成追溯数据，无后台写入）',
        )
        expect(host.querySelector('[data-testid="trace-path-reverse-1"]')).toBeTruthy()
      })

      expect(handle.getStatusText()).toContain('account-a')

      const acctBBtn = host.querySelector('[data-testid="trace-harness-account-b"]') as HTMLElement
      await user.click(acctBBtn)

      await waitFor(() => {
        expect(host.textContent).toContain('账号 B 独立配置原件')
        expect(host.textContent).not.toContain('L-18')
      })
    } finally {
      handle.unmount()
      host.remove()
    }
  })

  test('10. adversarial: parallel edges between same sample and measurement deduplicate without false retest or duplicate React keys', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const id = (n: number) => '00000000-0000-4000-9000-' + String(n).padStart(12, '0')
    const fileRef = { kind: 'file' as const, id: id(1), version: 1 } satisfies TraceRef
    const measRef = { kind: 'measurement' as const, id: id(2), version: 1 } satisfies TraceRef
    const sampleRef = { kind: 'sample' as const, id: id(3), version: 1 } satisfies TraceRef
    const snapshot: TraceSnapshot = {
      root: fileRef,
      truncated: false,
      nodes: [
        { ...fileRef, label: '双边原始文件', availability: 'managed' },
        { ...measRef, label: '单次测量' },
        { ...sampleRef, label: 'S-01', state: '测试时' },
      ],
      edges: [
        { id: id(11), from: sampleRef, to: measRef, role: '主输入' },
        { id: id(12), from: sampleRef, to: measRef, role: '对照输入' },
        { id: id(13), from: measRef, to: fileRef, role: '产出文件' },
      ],
    }

    const projection = buildProjectionFromSnapshot(snapshot, fileRef)
    expect(projection.measurements).toHaveLength(1)
    expect(projection.measurements[0]?.isRetestCandidate).toBe(false)
    expect(projection.measurements[0]?.retestEvidence.status).toBe('none')
    expect(projection.measurements[0]?.sampleRefs).toHaveLength(1)
    expect(projection.measurements[0]?.sampleStates).toHaveLength(1)

    render(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-parallel"
          port={{
            async loadTrace() {
              return projection
            },
          }}
          initialRoot={fileRef}
        />
      </StrictMode>,
    )

    const measCard = await screen.findByTestId(`trace-measurement-${id(2)}-v1`)
    expect(within(measCard).queryByTestId(`trace-measurement-retest-badge-${id(2)}-v1`)).toBeNull()
    expect(
      within(measCard).getByTestId(`trace-measurement-kind-badge-${id(2)}-v1`).textContent,
    ).toBe('测量')
    expect(measCard.textContent).toContain('未标注重测关系')
    expect(within(measCard).getAllByText(/测定样品：S-01/)).toHaveLength(1)
    expect(consoleErrorSpy).not.toHaveBeenCalled()
  })

  test('11. adversarial: bidi spoof rejection, invalid limits/root rejection, and returned projection immutability', () => {
    // Bidi spoof in node.label (\u202E), sample.state (\u200F), and edge.role (\u202E)
    const base = exampleTrace()
    const spoofedLabel: TraceSnapshot = {
      ...base,
      nodes: base.nodes.map((n, i) => (i === 0 ? { ...n, label: 'fid\u202Eexe' } : n)),
    }
    expect(() => buildProjectionFromSnapshot(spoofedLabel, FID_1_REF)).toThrow('INVALID_GRAPH')

    const spoofedState: TraceSnapshot = {
      ...base,
      nodes: base.nodes.map((n) =>
        n.kind === 'sample' ? { ...n, state: `${n.state}\u200F` } : n,
      ),
    }
    expect(() => buildProjectionFromSnapshot(spoofedState, FID_1_REF)).toThrow('INVALID_GRAPH')

    const spoofedRole: TraceSnapshot = {
      ...base,
      edges: base.edges.map((e, i) => (i === 0 ? { ...e, role: `制备\u202E` } : e)),
    }
    expect(() => buildProjectionFromSnapshot(spoofedRole, FID_1_REF)).toThrow('INVALID_GRAPH')

    // Invalid maxPaths / maxDepth / extra option keys throw INVALID_INPUT
    for (const badOpt of [
      { maxPaths: 0 },
      { maxPaths: -1 },
      { maxPaths: 1.5 },
      { maxPaths: Number.NaN },
      { maxPaths: Number.POSITIVE_INFINITY },
      { maxPaths: 1025 },
      { maxDepth: 0 },
      { maxDepth: 257 },
      { maxDepth: 2.5 },
      { maxPaths: 10, extra: true } as unknown as { maxPaths: number },
    ]) {
      expect(() => buildProjectionFromSnapshot(base, FID_1_REF, badOpt)).toThrow('INVALID_INPUT')
    }

    // Extra root keys or throwing getter on root throw INVALID_INPUT
    const extraKeyRoot = { ...FID_1_REF, spaceId: 'evil' } as unknown as TraceRef
    expect(() => buildProjectionFromSnapshot(base, extraKeyRoot)).toThrow('INVALID_INPUT')

    const hostileRoot = Object.defineProperty({ kind: 'source', id: FID_1_REF.id }, 'version', {
      enumerable: true,
      get() {
        throw new Error('HOSTILE_GETTER')
      },
    }) as unknown as TraceRef
    expect(() => buildProjectionFromSnapshot(base, hostileRoot)).toThrow('INVALID_INPUT')

    // Defensively cloned outputs: mutating projection cannot mutate caller's input snapshot
    const mutableInput = exampleTrace()
    const originalRootLabel = mutableInput.nodes[0]!.label
    const proj = buildProjectionFromSnapshot(mutableInput, FID_1_REF)
    ;(proj.nodes[0] as { label: string }).label = 'MUTATED_OUTPUT'
    ;(proj.rootNode as { label: string }).label = 'MUTATED_ROOT'
    ;(proj.root as { version: number }).version = 999
    expect(mutableInput.nodes[0]!.label).toBe(originalRootLabel)
    expect(mutableInput.root.version).toBe(1)
  })

  test('12. adversarial: non-local AbortError transitions cleanly to retryable error (not stuck loading) and hostile error getters never escape', async () => {
    const user = userEvent.setup()
    let failMode: 'abort' | 'hostile' | 'ok' = 'abort'

    const rawPort: TracePort = {
      async read(root, signal) {
        signal?.throwIfAborted()
        if (failMode === 'abort') {
          // Simulate upstream fetch timeout AbortError while caller signal is NOT aborted
          throw new DOMException('Upstream request timed out', 'AbortError')
        }
        if (failMode === 'hostile') {
          const hostileErr: Record<string, unknown> = {}
          for (const prop of ['name', 'code', 'status', 'statusCode', 'error']) {
            Object.defineProperty(hostileErr, prop, {
              enumerable: true,
              get() {
                throw new Error(`HOSTILE_${prop}`)
              },
            })
          }
          throw hostileErr
        }
        return isTraceSnapshot(exampleStationTrace(), root) ? exampleStationTrace() : null
      },
    }

    const adaptedPort = createTracePortWorkspaceAdapter(rawPort)

    // Also verify hostile error helpers directly never throw
    const hostileDirect = new Proxy(
      {},
      {
        get() {
          throw new Error('PROXY_BOOM')
        },
      },
    )
    expect(isAbortError(hostileDirect)).toBe(false)
    expect(normalizeTraceError(hostileDirect).code).toBe('TEMPORARY_FAILURE')

    render(<TraceWorkspace scopeId="acct-timeout" port={adaptedPort} initialRoot={STATION_REF} />)

    // Non-local AbortError MUST NOT stay stuck in trace-loading; transitions to retryable trace-error
    const errEl = await screen.findByTestId('trace-error')
    expect(screen.queryByTestId('trace-loading')).toBeNull()
    expect(errEl.textContent).toContain('暂时无法加载')

    // Retry with hostile getter error -> still safely transitions to retryable trace-error
    failMode = 'hostile'
    await user.click(screen.getByTestId('trace-retry-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('trace-error')).toBeTruthy()
      expect(screen.queryByTestId('trace-loading')).toBeNull()
    })

    // Retry after recovery -> succeeds
    failMode = 'ok'
    await user.click(screen.getByTestId('trace-retry-btn'))
    await screen.findByTestId('trace-downstream-section')

    // Also verify createTraceController directly when a custom TraceWorkspacePort throws non-local AbortError
    const directController = createTraceController({
      scopeId: 'acct-direct-abort',
      port: {
        async loadTrace() {
          throw new DOMException('Transport timeout', 'AbortError')
        },
      },
    })
    await directController.load(STATION_REF)
    expect(directController.getState().status).toBe('error')
    expect(directController.getState().error?.code).toBe('TEMPORARY_FAILURE')
    expect(directController.getState().error?.retryable).toBe(true)
    directController.dispose()
  })

  test('13. adversarial: isolated 1-node 0-edge snapshot renders cleanly with zero downstream section', async () => {
    const id = '00000000-0000-4000-8000-000000000777'
    const soloRef = { kind: 'record' as const, id, version: 1 } satisfies TraceRef
    const soloSnapshot: TraceSnapshot = {
      root: soloRef,
      truncated: false,
      nodes: [{ ...soloRef, label: '独立孤立记录' }],
      edges: [],
    }

    const projection = buildProjectionFromSnapshot(soloSnapshot, soloRef)
    expect(projection.isolatedRoot).toBe(true)
    expect(projection.paths).toHaveLength(1)
    expect(projection.paths[0]?.steps).toHaveLength(1)
    expect(projection.downstreamPaths).toHaveLength(0)

    render(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-solo"
          port={{
            async loadTrace() {
              return projection
            },
          }}
          initialRoot={soloRef}
        />
      </StrictMode>,
    )

    const pathsSection = await screen.findByTestId('trace-paths-section')
    expect(pathsSection.textContent).toContain('单个未关联节点')
    expect(pathsSection.textContent).toContain('当前节点无更上游来源')
    expect(screen.getByTestId('trace-path-reverse-1').textContent).toContain('独立孤立记录')
    expect(screen.queryByTestId('trace-downstream-section')).toBeNull()
    expect(screen.getByTestId('trace-no-sample-banner')).toBeTruthy()
  })

  test('14. adversarial: onSelectAnalysisVersion awaits receipt, never claims adopted on rejection/stale switch, and distinguishes local view when omitted', async () => {
    const user = userEvent.setup()
    const port = createTracePortWorkspaceAdapter(exampleTracePort())

    // Case A: Omitted callback -> local viewing mode only, never claims formal adoption
    const firstRender = render(
      <StrictMode>
        <TraceWorkspace scopeId="acct-readonly" port={port} initialRoot={FID_1_REF} />
      </StrictMode>,
    )
    const localBtn = await screen.findByTestId(`trace-analysis-version-${ANALYSIS_ID}-v2`)
    expect(localBtn.textContent).toContain('本地查看 v2')
    expect(screen.getByTestId(`trace-analysis-selection-${ANALYSIS_ID}`).textContent).toContain(
      '在此可预览版本，正式采用情况请到“运行与测量”查看',
    )
    await user.click(localBtn)
    const localBadge = screen.getByTestId(`trace-analysis-selection-${ANALYSIS_ID}`).textContent
    expect(localBadge).toContain('仅本地查看：v2（不改变正式采用的版本）')
    expect(localBadge).not.toContain('已选定采用版本')
    expect(localBadge).not.toContain('正式采用已获回执')
    firstRender.unmount()

    // Case B: Rejecting async callback -> pending does not claim adopted, rejection displays alert & keeps unselected
    let rejectSelection: ((err: Error) => void) | null = null
    const failingSelect = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSelection = reject
        }),
    )

    const secondRender = render(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-async-fail"
          port={port}
          initialRoot={FID_1_REF}
          onSelectAnalysisVersion={failingSelect}
        />
      </StrictMode>,
    )
    await screen.findByTestId(`trace-analysis-version-${ANALYSIS_ID}-v1`)
    await user.click(screen.getByTestId(`trace-analysis-version-${ANALYSIS_ID}-v1`))

    // Pending state must NOT claim adopted before receipt
    const badgeWhilePending = screen.getByTestId(`trace-analysis-selection-${ANALYSIS_ID}`)
    expect(badgeWhilePending.textContent).toContain('等待回执')
    expect(badgeWhilePending.textContent).not.toContain('已选定采用版本')

    rejectSelection!(new Error('conflict'))
    const errAlert = await screen.findByTestId(`trace-analysis-error-${ANALYSIS_ID}`)
    expect(errAlert.textContent).toContain('选定失败')
    expect(screen.getByTestId(`trace-analysis-selection-${ANALYSIS_ID}`).textContent).toContain(
      '未选定采用版本',
    )
    secondRender.unmount()

    // Case C: Stale resolution after switching scopeId MUST be discarded
    let resolveStale: (() => void) | null = null
    const slowSelect = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveStale = resolve
        }),
    )

    const thirdRender = render(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-stale-A"
          port={port}
          initialRoot={FID_1_REF}
          onSelectAnalysisVersion={slowSelect}
        />
      </StrictMode>,
    )
    await screen.findByTestId(`trace-analysis-version-${ANALYSIS_ID}-v2`)
    await user.click(screen.getByTestId(`trace-analysis-version-${ANALYSIS_ID}-v2`))
    expect(screen.getByTestId(`trace-analysis-selection-${ANALYSIS_ID}`).textContent).toContain(
      '等待回执',
    )

    // Switch account before callback settles
    thirdRender.rerender(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-stale-B"
          port={port}
          initialRoot={FID_1_REF}
          onSelectAnalysisVersion={slowSelect}
        />
      </StrictMode>,
    )
    await screen.findByTestId(`trace-analysis-version-${ANALYSIS_ID}-v2`)
    resolveStale!()
    await new Promise((r) => setTimeout(r, 30))
    expect(screen.getByTestId(`trace-analysis-selection-${ANALYSIS_ID}`).textContent).toContain(
      '未选定采用版本',
    )
    thirdRender.unmount()

    // Case D: Concurrent multi-group selections settle independently without dropping each other
    const anaA = '00000000-0000-4000-8000-00000000a001'
    const anaB = '00000000-0000-4000-8000-00000000b002'
    const multiRoot = {
      kind: 'measurement' as const,
      id: '00000000-0000-4000-8000-00000000c001',
      version: 1,
    } satisfies TraceRef
    const multiSnap: TraceSnapshot = {
      root: multiRoot,
      truncated: false,
      nodes: [
        { ...multiRoot, label: '双分析测量' },
        { kind: 'analysis', id: anaA, version: 1, label: '算法 A' },
        { kind: 'analysis', id: anaB, version: 1, label: '算法 B' },
      ],
      edges: [
        {
          id: '00000000-0000-4000-8000-00000000e001',
          from: multiRoot,
          to: { kind: 'analysis', id: anaA, version: 1 },
          role: '分析',
        },
        {
          id: '00000000-0000-4000-8000-00000000e002',
          from: multiRoot,
          to: { kind: 'analysis', id: anaB, version: 1 },
          role: '分析',
        },
      ],
    }
    const resolvers = new Map<string, () => void>()
    const multiSelect = vi.fn(
      (analysisId: string) =>
        new Promise<void>((resolve) => {
          resolvers.set(analysisId, resolve)
        }),
    )
    const multiProj = buildProjectionFromSnapshot(multiSnap, multiRoot)
    const fourthRender = render(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-multi"
          port={{
            async loadTrace() {
              return multiProj
            },
          }}
          initialRoot={multiRoot}
          onSelectAnalysisVersion={multiSelect}
        />
      </StrictMode>,
    )
    await screen.findByTestId(`trace-analysis-version-${anaA}-v1`)
    await user.click(screen.getByTestId(`trace-analysis-version-${anaA}-v1`))
    await user.click(screen.getByTestId(`trace-analysis-version-${anaB}-v1`))
    expect(screen.getByTestId(`trace-analysis-selection-${anaA}`).textContent).toContain('等待回执')
    expect(screen.getByTestId(`trace-analysis-selection-${anaB}`).textContent).toContain('等待回执')

    resolvers.get(anaA)!()
    resolvers.get(anaB)!()
    await waitFor(() => {
      expect(screen.getByTestId(`trace-analysis-selection-${anaA}`).textContent).toContain(
        '已选定采用版本：v1（正式采用已获回执）',
      )
      expect(screen.getByTestId(`trace-analysis-selection-${anaB}`).textContent).toContain(
        '已选定采用版本：v1（正式采用已获回执）',
      )
    })
    fourthRender.unmount()

    // Case E: Mid-flight handler revocation (onSelectAnalysisVersion -> undefined) discards stale receipt
    let resolveRevoked: (() => void) | null = null
    const revocableSelect = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRevoked = resolve
        }),
    )
    const fifthRender = render(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-revoke"
          port={port}
          initialRoot={FID_1_REF}
          onSelectAnalysisVersion={revocableSelect}
        />
      </StrictMode>,
    )
    await screen.findByTestId(`trace-analysis-version-${ANALYSIS_ID}-v2`)
    await user.click(screen.getByTestId(`trace-analysis-version-${ANALYSIS_ID}-v2`))
    expect(screen.getByTestId(`trace-analysis-selection-${ANALYSIS_ID}`).textContent).toContain(
      '等待回执',
    )

    fifthRender.rerender(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-revoke"
          port={port}
          initialRoot={FID_1_REF}
          onSelectAnalysisVersion={undefined}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId(`trace-analysis-selection-${ANALYSIS_ID}`).textContent).toContain(
      '在此可预览版本，正式采用情况请到“运行与测量”查看',
    )
    resolveRevoked!()
    await new Promise((r) => setTimeout(r, 30))
    expect(screen.getByTestId(`trace-analysis-selection-${ANALYSIS_ID}`).textContent).toContain(
      '在此可预览版本，正式采用情况请到“运行与测量”查看',
    )
  })

  test('15. Codex 8cbf26f: wrong-target projection from direct TraceWorkspacePort is rejected with INVALID_GRAPH, never triggers onTraceLoaded or allows analysis pick', async () => {
    const wrongProjection = buildProjectionFromSnapshot(exampleTrace(), FID_1_REF)
    const wrongTargetPort: TraceWorkspacePort = {
      async loadTrace() {
        return wrongProjection
      },
    }

    // Controller-level: requesting STATION_REF (301) while direct port returns FID_1_REF (001)
    const controller = createTraceController({
      scopeId: 'acct-wrong-target',
      port: wrongTargetPort,
    })
    await controller.load(STATION_REF)
    const state = controller.getState()
    expect(state.status).toBe('error')
    expect(state.error?.code).toBe('INVALID_GRAPH')
    expect(state.requestedRoot).toEqual(STATION_REF)
    expect(state.projection).toBeNull()
    expect(state.activeNodeKey).toBeNull()

    // Analysis selection MUST remain a no-op when rejected
    controller.selectAnalysisVersion(ANALYSIS_ID, 1)
    expect(controller.getState().selectedAnalysisVersions).toEqual({})

    // Invalid root passed to controller.load -> INVALID_INPUT without invoking port
    const spyLoad = vi.fn(async () => wrongProjection)
    const guardedController = createTraceController({
      scopeId: 'acct-invalid-input',
      port: { loadTrace: spyLoad },
    })
    await guardedController.load({
      kind: 'source',
      id: 'not-a-uuid',
      version: 1,
    } as unknown as TraceRef)
    expect(spyLoad).not.toHaveBeenCalled()
    expect(guardedController.getState().status).toBe('error')
    expect(guardedController.getState().error?.code).toBe('INVALID_INPUT')
    expect(guardedController.getState().requestedRoot).toBeNull()
    expect(guardedController.getState().projection).toBeNull()

    // Tampered rootKey / rootNode / path[0] on a returned projection -> INVALID_GRAPH
    const tamperedKeyProj = {
      ...buildProjectionFromSnapshot(exampleStationTrace(), STATION_REF),
      rootKey: traceRefKey(FID_1_REF),
    } as unknown as ReverseTraceProjection
    const tamperController = createTraceController({
      scopeId: 'acct-tampered',
      port: {
        async loadTrace() {
          return tamperedKeyProj
        },
      },
    })
    await tamperController.load(STATION_REF)
    expect(tamperController.getState().status).toBe('error')
    expect(tamperController.getState().error?.code).toBe('INVALID_GRAPH')
    expect(tamperController.getState().projection).toBeNull()

    controller.dispose()
    guardedController.dispose()
    tamperController.dispose()

    // Workspace-level: requesting STATION_REF (301) with direct port returning FID_1_REF (001)
    const onTraceLoaded = vi.fn()
    const onSelectAnalysisVersion = vi.fn()
    render(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-wrong-ui"
          port={wrongTargetPort}
          initialRoot={STATION_REF}
          onTraceLoaded={onTraceLoaded}
          onSelectAnalysisVersion={onSelectAnalysisVersion}
        />
      </StrictMode>,
    )

    const errorBox = await screen.findByTestId('trace-error')
    expect(errorBox.textContent).toContain('追溯关系结构异常')
    expect(onTraceLoaded).not.toHaveBeenCalled()
    expect(onSelectAnalysisVersion).not.toHaveBeenCalled()
    expect(screen.queryByTestId(`trace-analysis-group-${ANALYSIS_ID}`)).toBeNull()
    expect(screen.queryByTestId('trace-paths-section')).toBeNull()
    expect(screen.getByTestId('trace-workspace').textContent).not.toContain('L-18')
  })

  test('16. Codex 8cbf26f: setPort aborts & clears pending request, initialRoot -> null clears target, and port switch to denying port drops stale state', async () => {
    // Part A: Controller setPort aborts pending old request and discards its late resolution
    const oldDeferred = createDeferred<ReverseTraceProjection>()
    let oldSignal: AbortSignal | undefined
    const oldPort: TraceWorkspacePort = {
      loadTrace(_root, signal) {
        oldSignal = signal
        return oldDeferred.promise
      },
    }
    const denyingPort: TraceWorkspacePort = {
      async loadTrace() {
        const err = new Error('FORBIDDEN') as Error & { code: string; status: number }
        err.code = 'FORBIDDEN'
        err.status = 403
        throw err
      },
    }

    const controller = createTraceController({
      scopeId: 'acct-port-switch',
      port: oldPort,
    })

    const pendingPromise = controller.load(FID_1_REF)
    expect(controller.getState().status).toBe('loading')
    expect(oldSignal?.aborted).toBe(false)

    // Switch port to denyingPort while old request is still pending
    controller.setPort(denyingPort)
    expect(oldSignal?.aborted).toBe(true)
    expect(controller.getState().status).toBe('idle')
    expect(controller.getState().requestedRoot).toBeNull()
    expect(controller.getState().projection).toBeNull()

    // Old request resolves late -> MUST be discarded, never becomes ready
    oldDeferred.resolve(buildProjectionFromSnapshot(exampleTrace(), FID_1_REF))
    await pendingPromise
    expect(controller.getState().status).toBe('idle')
    expect(controller.getState().projection).toBeNull()

    // Loading against denyingPort produces FORBIDDEN error
    await controller.load(FID_1_REF)
    expect(controller.getState().status).toBe('error')
    expect(controller.getState().error?.code).toBe('FORBIDDEN')
    expect(controller.getState().projection).toBeNull()

    // Explicit clear() aborts in-flight & resets to idle
    const pending2 = createDeferred<ReverseTraceProjection>()
    let secondSignal: AbortSignal | undefined
    controller.setPort({
      loadTrace(_root, signal) {
        secondSignal = signal
        return pending2.promise
      },
    })
    const p2 = controller.load(BLEND_REF)
    expect(secondSignal?.aborted).toBe(false)
    controller.clear()
    expect(secondSignal?.aborted).toBe(true)
    expect(controller.getState().status).toBe('idle')
    expect(controller.getState().requestedRoot).toBeNull()
    pending2.resolve(buildProjectionFromSnapshot(exampleBlendTrace(), BLEND_REF))
    await p2
    expect(controller.getState().status).toBe('idle')
    controller.dispose()

    // Part B: TraceWorkspace switches port prop (same scopeId) -> clears old projection and loads against denyingPort
    const workingPort = createMultiTargetPort()
    const { rerender, unmount } = render(
      <StrictMode>
        <TraceWorkspace scopeId="acct-same-scope" port={workingPort} initialRoot={FID_1_REF} />
      </StrictMode>,
    )
    await screen.findByTestId('trace-path-reverse-1')
    expect(screen.getByTestId('trace-workspace').textContent).toContain('L-18')

    rerender(
      <StrictMode>
        <TraceWorkspace scopeId="acct-same-scope" port={denyingPort} initialRoot={FID_1_REF} />
      </StrictMode>,
    )
    const forbiddenBox = await screen.findByTestId('trace-error')
    expect(forbiddenBox.textContent).toContain('当前账号无查看权限')
    expect(screen.queryByTestId('trace-paths-section')).toBeNull()
    expect(screen.getByTestId('trace-workspace').textContent).not.toContain('L-18')
    unmount()

    // Part C: TraceWorkspace clears initialRoot -> null (目标清空) -> old projection vanishes immediately
    const targetClearRender = render(
      <StrictMode>
        <TraceWorkspace scopeId="acct-clear" port={workingPort} initialRoot={FID_1_REF} />
      </StrictMode>,
    )
    await screen.findByTestId('trace-path-reverse-1')
    expect(screen.getByTestId('trace-workspace').textContent).toContain('L-18')

    targetClearRender.rerender(
      <StrictMode>
        <TraceWorkspace scopeId="acct-clear" port={workingPort} initialRoot={null} />
      </StrictMode>,
    )
    expect(screen.getByTestId('trace-idle')).toBeTruthy()
    expect(screen.queryByTestId('trace-paths-section')).toBeNull()
    expect(screen.getByTestId('trace-workspace').textContent).not.toContain('L-18')
    targetClearRender.unmount()

    // Part D: TraceWorkspace switches initialRoot while old request is in-flight -> late old reply discarded
    const delayedFid = createDeferred<ReverseTraceProjection>()
    const delayedPort: TraceWorkspacePort = {
      loadTrace(root) {
        if (traceRefKey(root) === traceRefKey(FID_1_REF)) {
          return delayedFid.promise
        }
        return Promise.resolve(buildProjectionFromSnapshot(exampleBlendTrace(), BLEND_REF))
      },
    }
    const switchTargetRender = render(
      <TraceWorkspace scopeId="acct-switch-root" port={delayedPort} initialRoot={FID_1_REF} />,
    )
    expect(screen.getByTestId('trace-loading')).toBeTruthy()

    switchTargetRender.rerender(
      <TraceWorkspace scopeId="acct-switch-root" port={delayedPort} initialRoot={BLEND_REF} />,
    )
    await screen.findByTestId('trace-path-reverse-2')

    await act(async () => {
      delayedFid.resolve(buildProjectionFromSnapshot(exampleTrace(), FID_1_REF))
      await Promise.resolve()
    })
    expect(screen.getByTestId('trace-paths-section').textContent).toContain('分装 A')
    expect(screen.getByTestId('trace-workspace').textContent).not.toContain('L-18')
  })

  test('17. Codex 8cbf26f: same-label, same-version, same-last-4-UUID dual analyses are distinguishable by full UUID and input measurement, separating local view vs formal adoption', async () => {
    const user = userEvent.setup()
    const sampleRef = {
      kind: 'sample' as const,
      id: '00000000-0000-4000-8000-000000000501',
      version: 1,
    } satisfies TraceRef
    const meas1 = {
      kind: 'measurement' as const,
      id: '00000000-0000-4000-8000-000000000003',
      version: 1,
    } satisfies TraceRef
    const meas2 = {
      kind: 'measurement' as const,
      id: '00000000-0000-4000-8000-000000000004',
      version: 1,
    } satisfies TraceRef
    const ana1Id = '11111111-1111-4000-8000-000000001234'
    const ana2Id = '22222222-2222-4000-8000-000000001234'
    const ana1Ref = { kind: 'analysis' as const, id: ana1Id, version: 1 } satisfies TraceRef
    const ana2Ref = { kind: 'analysis' as const, id: ana2Id, version: 1 } satisfies TraceRef

    const dualSnap: TraceSnapshot = {
      root: sampleRef,
      truncated: false,
      nodes: [
        { ...sampleRef, label: 'S-1234', state: '测前' },
        { ...meas1, label: '初测' },
        { ...meas2, label: '重测' },
        { ...ana1Ref, label: '处理' },
        { ...ana2Ref, label: '处理' },
      ],
      edges: [
        { id: '00000000-0000-4000-8000-000000000601', from: sampleRef, to: meas1, role: '初测' },
        { id: '00000000-0000-4000-8000-000000000602', from: sampleRef, to: meas2, role: '重测' },
        { id: '00000000-0000-4000-8000-000000000603', from: meas1, to: ana1Ref, role: '分析' },
        { id: '00000000-0000-4000-8000-000000000604', from: meas2, to: ana2Ref, role: '分析' },
      ],
    }

    const projection = buildProjectionFromSnapshot(dualSnap, sampleRef)
    expect(projection.analysisGroups).toHaveLength(2)
    expect(projection.analysisGroups[0]?.analysisId).toBe(ana1Id)
    expect(projection.analysisGroups[0]?.inputNodes[0]?.label).toBe('初测')
    expect(projection.analysisGroups[1]?.analysisId).toBe(ana2Id)
    expect(projection.analysisGroups[1]?.inputNodes[0]?.label).toBe('重测')

    const port: TraceWorkspacePort = {
      async loadTrace() {
        return projection
      },
    }

    // Mode 1: Local viewing mode (onSelectAnalysisVersion omitted)
    const localRender = render(
      <StrictMode>
        <TraceWorkspace scopeId="acct-dual-local" port={port} initialRoot={sampleRef} />
      </StrictMode>,
    )

    expect(await screen.findByTestId(`trace-analysis-full-id-${ana1Id}`)).toBeTruthy()
    expect(screen.getByTestId(`trace-analysis-full-id-${ana1Id}`).textContent).toBe(ana1Id)
    expect(screen.getByTestId(`trace-analysis-full-id-${ana2Id}`).textContent).toBe(ana2Id)
    expect(screen.getByTestId(`trace-analysis-inputs-${ana1Id}`).textContent).toContain('初测')
    expect(screen.getByTestId(`trace-analysis-inputs-${ana1Id}`).textContent).toContain(
      `measurement/${meas1.id}/v1`,
    )
    expect(screen.getByTestId(`trace-analysis-inputs-${ana2Id}`).textContent).toContain('重测')
    expect(screen.getByTestId(`trace-analysis-inputs-${ana2Id}`).textContent).toContain(
      `measurement/${meas2.id}/v1`,
    )

    const btn1Local = screen.getByTestId(`trace-analysis-version-${ana1Id}-v1`)
    const btn2Local = screen.getByTestId(`trace-analysis-version-${ana2Id}-v1`)
    expect(btn1Local.getAttribute('aria-label')).toContain(ana1Id)
    expect(btn1Local.getAttribute('aria-label')).toContain('初测')
    expect(btn2Local.getAttribute('aria-label')).toContain(ana2Id)
    expect(btn2Local.getAttribute('aria-label')).toContain('重测')
    expect(btn1Local.getAttribute('aria-label')).not.toBe(btn2Local.getAttribute('aria-label'))

    await user.click(btn2Local)
    expect(screen.getByTestId(`trace-analysis-selection-${ana2Id}`).textContent).toContain(
      '仅本地查看：v1（不改变正式采用的版本）',
    )
    expect(screen.getByTestId(`trace-analysis-selection-${ana2Id}`).textContent).not.toContain(
      '已选定采用版本',
    )
    expect(screen.getByTestId(`trace-analysis-selection-${ana1Id}`).textContent).toContain(
      '在此可预览版本，正式采用情况请到“运行与测量”查看',
    )
    localRender.unmount()

    // Mode 2: Formal adoption mode (onSelectAnalysisVersion provided and awaits receipt)
    const adoptDeferred = createDeferred<void>()
    const adoptCalls: Array<{ analysisId: string; version: number; rootKey: string }> = []
    render(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-dual-formal"
          port={port}
          initialRoot={sampleRef}
          onSelectAnalysisVersion={async (analysisId, version, root) => {
            adoptCalls.push({ analysisId, version, rootKey: traceRefKey(root) })
            await adoptDeferred.promise
          }}
        />
      </StrictMode>,
    )

    const btn2Formal = await screen.findByTestId(`trace-analysis-version-${ana2Id}-v1`)
    expect(btn2Formal.textContent).toContain('正式采用 v1 · 处理')
    expect(btn2Formal.getAttribute('aria-label')).toContain(ana2Id)
    expect(btn2Formal.getAttribute('aria-label')).toContain('重测')

    await user.click(btn2Formal)
    expect(screen.getByTestId(`trace-analysis-selection-${ana2Id}`).textContent).toContain(
      '正在提交正式采用 v1，等待回执…',
    )

    await act(async () => {
      adoptDeferred.resolve()
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(screen.getByTestId(`trace-analysis-selection-${ana2Id}`).textContent).toContain(
        '已选定采用版本：v1（正式采用已获回执）',
      )
    })
    expect(screen.getByTestId(`trace-analysis-selection-${ana1Id}`).textContent).toContain(
      '未选定采用版本',
    )
    expect(adoptCalls).toEqual([{ analysisId: ana2Id, version: 1, rootKey: traceRefKey(sampleRef) }])
  })

  test('18. Codex 8cbf26f: retest requires explicit edge role only (no UUID/reuse/label inference) and measurements distinguish inputAssets, outputAssets, and attachedFiles', async () => {
    const sampleRef = {
      kind: 'sample' as const,
      id: '00000000-0000-4000-8000-000000000100',
      version: 1,
    } satisfies TraceRef
    const ramanRef = {
      kind: 'measurement' as const,
      id: '00000000-0000-4000-8000-000000000009',
      version: 1,
    } satisfies TraceRef
    const tempRef = {
      kind: 'measurement' as const,
      id: '00000000-0000-4000-8000-000000000002',
      version: 1,
    } satisfies TraceRef
    const configRef = {
      kind: 'file' as const,
      id: '00000000-0000-4000-8000-000000000111',
      version: 1,
    } satisfies TraceRef
    const stationSourceRef = {
      kind: 'source' as const,
      id: '00000000-0000-4000-8000-000000000112',
      version: 1,
    } satisfies TraceRef
    const prepRunRef = {
      kind: 'run' as const,
      id: '00000000-0000-4000-8000-000000000116',
      version: 1,
    } satisfies TraceRef
    const rawDataRef = {
      kind: 'source' as const,
      id: '00000000-0000-4000-8000-000000000113',
      version: 1,
    } satisfies TraceRef
    const rawFileRef = {
      kind: 'file' as const,
      id: '00000000-0000-4000-8000-000000000114',
      version: 1,
    } satisfies TraceRef
    const anaV1 = {
      kind: 'analysis' as const,
      id: '00000000-0000-4000-8000-000000000115',
      version: 1,
    } satisfies TraceRef
    const anaV2 = {
      kind: 'analysis' as const,
      id: '00000000-0000-4000-8000-000000000115',
      version: 2,
    } satisfies TraceRef

    const baseNodes: TraceNode[] = [
      { ...sampleRef, label: 'S', state: '常态' },
      { ...ramanRef, label: '拉曼光谱' },
      { ...tempRef, label: '温度' },
      { ...configRef, label: 'cfg-v1.yaml', availability: 'managed' },
      { ...stationSourceRef, label: '拉曼站点 #1', availability: 'external' },
      { ...prepRunRef, label: '前处理运行' },
      { ...rawDataRef, label: 'fid', availability: 'external' },
      { ...rawFileRef, label: 'fid-orig.bin', availability: 'managed' },
      { ...anaV1, label: '峰位拟合' },
      { ...anaV2, label: '峰位重拟合' },
    ]
    const baseEdges: TraceEdge[] = [
      { id: '00000000-0000-4000-8000-000000000201', from: sampleRef, to: ramanRef, role: '受测样品' },
      { id: '00000000-0000-4000-8000-000000000202', from: sampleRef, to: tempRef, role: '受测样品' },
      { id: '00000000-0000-4000-8000-000000000203', from: configRef, to: ramanRef, role: '配置' },
      { id: '00000000-0000-4000-8000-000000000204', from: stationSourceRef, to: ramanRef, role: '站点' },
      { id: '00000000-0000-4000-8000-000000000209', from: prepRunRef, to: ramanRef, role: '关联运行' },
      { id: '00000000-0000-4000-8000-000000000205', from: ramanRef, to: rawDataRef, role: '原始数据' },
      { id: '00000000-0000-4000-8000-000000000206', from: rawDataRef, to: rawFileRef, role: '原件' },
      { id: '00000000-0000-4000-8000-000000000207', from: ramanRef, to: anaV1, role: '分析' },
      { id: '00000000-0000-4000-8000-000000000208', from: ramanRef, to: anaV2, role: '重分析' },
    ]

    // Order A & Reversed Order B: neither 拉曼光谱 (...0009) nor 温度 (...0002) is falsely marked retest (including re-analysis!)
    const projA = buildProjectionFromSnapshot(
      { root: sampleRef, truncated: false, nodes: baseNodes, edges: baseEdges },
      sampleRef,
    )
    const projB = buildProjectionFromSnapshot(
      {
        root: sampleRef,
        truncated: false,
        nodes: [...baseNodes].reverse(),
        edges: [...baseEdges].reverse(),
      },
      sampleRef,
    )
    for (const proj of [projA, projB]) {
      expect(proj.measurements).toHaveLength(2)
      for (const meas of proj.measurements) {
        expect(meas.isRetestCandidate).toBe(false)
        expect(meas.retestEvidence).toEqual({ status: 'none', explicitRoleEdges: [] })
      }
      const ramanProj = proj.measurements.find((m) => m.ref.id === ramanRef.id)!
      // Only source/file incoming assets enter inputAssets; incoming run node is NOT misclassified as an inputAsset
      expect(ramanProj.inputAssets.map((a) => `${a.direction}:${a.role}:${a.label}:${a.availability}`)).toEqual([
        'input:配置:cfg-v1.yaml:managed',
        'input:站点:拉曼站点 #1:external',
      ])
      expect(ramanProj.inputAssets.some((a) => a.ref.id === prepRunRef.id)).toBe(false)
      expect(ramanProj.outputAssets.map((a) => `${a.direction}:${a.role}:${a.label}:${a.availability}`)).toEqual([
        'output:原始数据:fid:external',
      ])
      expect(
        ramanProj.attachedFiles.map((f) => `${f.role}:${f.label}:${f.fromSourceKey}`),
      ).toEqual([`原件:fid-orig.bin:${traceRefKey(rawDataRef)}`])
      // assetRefs strictly preserves direct output source/file refs (parity with server)
      expect(ramanProj.assetRefs.map(traceRefKey)).toEqual([traceRefKey(rawDataRef)])
    }

    const { unmount } = render(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-retest-check"
          port={{
            async loadTrace() {
              return projA
            },
          }}
          initialRoot={sampleRef}
        />
      </StrictMode>,
    )

    const ramanCard = await screen.findByTestId(`trace-measurement-${ramanRef.id}-v1`)
    const tempCard = screen.getByTestId(`trace-measurement-${tempRef.id}-v1`)
    expect(
      within(ramanCard).queryByTestId(`trace-measurement-retest-badge-${ramanRef.id}-v1`),
    ).toBeNull()
    expect(
      within(tempCard).queryByTestId(`trace-measurement-retest-badge-${tempRef.id}-v1`),
    ).toBeNull()
    expect(
      within(ramanCard).getByTestId(`trace-measurement-kind-badge-${ramanRef.id}-v1`).textContent,
    ).toBe('测量')
    expect(
      within(tempCard).getByTestId(`trace-measurement-kind-badge-${tempRef.id}-v1`).textContent,
    ).toBe('测量')

    // Verify inputAssets, outputAssets, attachedFiles render with distinct direction & roles
    const inputsBox = within(ramanCard).getByTestId(`trace-measurement-inputs-${ramanRef.id}-v1`)
    expect(inputsBox.textContent).toContain('输入资产 ←')
    expect(inputsBox.textContent).toContain('配置 · cfg-v1.yaml')
    expect(inputsBox.textContent).toContain('站点 · 拉曼站点 #1')
    const outputsBox = within(ramanCard).getByTestId(`trace-measurement-outputs-${ramanRef.id}-v1`)
    expect(outputsBox.textContent).toContain('产出数据 →')
    expect(outputsBox.textContent).toContain('原始数据 · fid')
    const filesBox = within(ramanCard).getByTestId(`trace-measurement-files-${ramanRef.id}-v1`)
    expect(filesBox.textContent).toContain('关联原件 →')
    expect(filesBox.textContent).toContain('原件 · fid-orig.bin')
    expect(inputsBox.textContent).not.toContain('前处理运行')
    expect(ramanCard.textContent).toContain(`v1 峰位拟合（${anaV1.id}）`)
    unmount()

    // Negation example: single measurement labeled "不需要重测" with no sample MUST NOT be marked retest
    const negRef = {
      kind: 'measurement' as const,
      id: '00000000-0000-4000-8000-000000000333',
      version: 1,
    } satisfies TraceRef
    const negProj = buildProjectionFromSnapshot(
      {
        root: negRef,
        truncated: false,
        nodes: [{ ...negRef, label: '不需要重测' }],
        edges: [],
      },
      negRef,
    )
    expect(negProj.measurements[0]?.isRetestCandidate).toBe(false)
    expect(negProj.measurements[0]?.retestEvidence.status).toBe('none')

    render(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-negation"
          port={{
            async loadTrace() {
              return negProj
            },
          }}
          initialRoot={negRef}
        />
      </StrictMode>,
    )
    const negCard = await screen.findByTestId(`trace-measurement-${negRef.id}-v1`)
    expect(
      within(negCard).queryByTestId(`trace-measurement-retest-badge-${negRef.id}-v1`),
    ).toBeNull()
    expect(
      within(negCard).getByTestId(`trace-measurement-kind-badge-${negRef.id}-v1`).textContent,
    ).toBe('测量')
  })

  test('19. Codex 8cbf26f: truncated depth-24 S@2..S@26, node-truncated analysis + isolated root, and path-count truncation enforce snapshot boundary semantics', async () => {
    const user = userEvent.setup()

    // Subcase A: Depth-24 chain S@2 -> ... -> S@26, root = S@26, truncated = true
    const sampleId = '00000000-0000-4000-8000-000000000801'
    const root26: TraceRef = { kind: 'sample', id: sampleId, version: 26 }
    const depthNodes: TraceNode[] = []
    const depthEdges: TraceEdge[] = []
    for (let ver = 2; ver <= 26; ver += 1) {
      depthNodes.push({
        kind: 'sample',
        id: sampleId,
        version: ver,
        label: 'S',
        state: `阶段 v${ver}`,
      })
      if (ver > 2) {
        depthEdges.push({
          id: `00000000-0000-4000-8000-${String(900 + ver).padStart(12, '0')}`,
          from: { kind: 'sample', id: sampleId, version: ver - 1 },
          to: { kind: 'sample', id: sampleId, version: ver },
          role: '演变',
        })
      }
    }
    const depthProj = buildProjectionFromSnapshot(
      { root: root26, truncated: true, nodes: depthNodes, edges: depthEdges },
      root26,
    )
    expect(depthProj.snapshotTruncated).toBe(true)
    expect(depthProj.truncated).toBe(true)
    expect(depthProj.paths).toHaveLength(1)
    expect(depthProj.paths[0]?.steps).toHaveLength(25)
    expect(depthProj.paths[0]?.reachedOrigin).toBe(false)
    expect(depthProj.paths[0]?.reachedSnapshotBoundary).toBe(true)

    const depthRender = render(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-depth24"
          port={{
            async loadTrace() {
              return depthProj
            },
          }}
          initialRoot={root26}
        />
      </StrictMode>,
    )
    const depthPath = await screen.findByTestId('trace-path-reverse-1')
    expect(depthPath.textContent).toContain('快照内边界（结果已截断，未必为全局起点）')
    expect(depthPath.textContent).not.toContain('已追溯至起点')
    expect(screen.getByTestId('trace-truncated-banner')).toBeTruthy()
    depthRender.unmount()

    // Subcase B: Node-truncated snapshot with analysis v1/v2 -> never claims global latest
    const measRoot = {
      kind: 'measurement' as const,
      id: '00000000-0000-4000-8000-000000000810',
      version: 1,
    } satisfies TraceRef
    const truncAnaId = '00000000-0000-4000-8000-000000000811'
    const truncAnaProj = buildProjectionFromSnapshot(
      {
        root: measRoot,
        truncated: true,
        nodes: [
          { ...measRoot, label: '部分快照测量' },
          { kind: 'analysis', id: truncAnaId, version: 1, label: '初版分析' },
          { kind: 'analysis', id: truncAnaId, version: 2, label: '二版分析' },
        ],
        edges: [
          {
            id: '00000000-0000-4000-8000-000000000821',
            from: measRoot,
            to: { kind: 'analysis', id: truncAnaId, version: 1 },
            role: '分析',
          },
          {
            id: '00000000-0000-4000-8000-000000000822',
            from: measRoot,
            to: { kind: 'analysis', id: truncAnaId, version: 2 },
            role: '分析',
          },
        ],
      },
      measRoot,
    )
    expect(truncAnaProj.analysisGroups[0]?.isCompleteVersionSet).toBe(false)
    expect(truncAnaProj.analysisGroups[0]?.latestVersion).toBeNull()
    expect(truncAnaProj.analysisGroups[0]?.highestVersionInSnapshot).toBe(2)
    expect(truncAnaProj.analysisGroups[0]?.versions[1]?.isLatest).toBe(false)
    expect(truncAnaProj.analysisGroups[0]?.versions[1]?.isHighestInSnapshot).toBe(true)

    const truncAnaRender = render(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-trunc-ana"
          port={{
            async loadTrace() {
              return truncAnaProj
            },
          }}
          initialRoot={measRoot}
          onSelectAnalysisVersion={async () => {}}
        />
      </StrictMode>,
    )
    await screen.findByTestId(`trace-analysis-version-${truncAnaId}-v2`)
    expect(screen.queryByTestId(`trace-analysis-latest-badge-${truncAnaId}-v2`)).toBeNull()
    expect(
      screen.getByTestId(`trace-analysis-snapshot-highest-badge-${truncAnaId}-v2`).textContent,
    ).toContain('快照内最高版（未证实全局最新）')

    await user.click(screen.getByTestId(`trace-analysis-version-${truncAnaId}-v1`))
    await waitFor(() => {
      expect(screen.getByTestId(`trace-analysis-newer-notice-${truncAnaId}`).textContent).toContain(
        '快照内存在更新版本 v2（结果已截断，未必为全局最新）',
      )
    })
    truncAnaRender.unmount()

    // Isolated 1-node truncated snapshot -> NEVER claims no relations
    const soloTruncRef = {
      kind: 'record' as const,
      id: '00000000-0000-4000-8000-000000000830',
      version: 1,
    } satisfies TraceRef
    const soloTruncProj = buildProjectionFromSnapshot(
      {
        root: soloTruncRef,
        truncated: true,
        nodes: [{ ...soloTruncRef, label: '截断孤立节点' }],
        edges: [],
      },
      soloTruncRef,
    )
    const soloTruncRender = render(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-solo-trunc"
          port={{
            async loadTrace() {
              return soloTruncProj
            },
          }}
          initialRoot={soloTruncRef}
        />
      </StrictMode>,
    )
    const soloPaths = await screen.findByTestId('trace-paths-section')
    expect(soloPaths.textContent).toContain('部分快照仅含当前节点（结果已截断，不能断言无关系）')
    expect(soloPaths.textContent).not.toContain('当前节点无更上游来源')
    expect(soloPaths.textContent).not.toContain('单个未关联节点')
    soloTruncRender.unmount()

    // Subcase C: Path-count truncated DAG (4 upstream paths, maxPaths: 2)
    const id = (n: number) => '00000000-0000-4000-8000-' + String(840 + n).padStart(12, '0')
    const sink = { kind: 'file' as const, id: id(1), version: 1 } satisfies TraceRef
    const midA = { kind: 'run' as const, id: id(2), version: 1 } satisfies TraceRef
    const midB = { kind: 'run' as const, id: id(3), version: 1 } satisfies TraceRef
    const src1 = { kind: 'sample' as const, id: id(4), version: 1 } satisfies TraceRef
    const src2 = { kind: 'sample' as const, id: id(5), version: 1 } satisfies TraceRef
    const dagSnap: TraceSnapshot = {
      root: sink,
      truncated: false,
      nodes: [
        { ...sink, label: '汇合文件', availability: 'managed' },
        { ...midA, label: '支路运行 A' },
        { ...midB, label: '支路运行 B' },
        { ...src1, label: '起点样品 1', state: '初始' },
        { ...src2, label: '起点样品 2', state: '初始' },
      ],
      edges: [
        { id: id(11), from: midA, to: sink, role: '产出' },
        { id: id(12), from: midB, to: sink, role: '产出' },
        { id: id(13), from: src1, to: midA, role: '输入' },
        { id: id(14), from: src2, to: midA, role: '输入' },
        { id: id(15), from: src1, to: midB, role: '输入' },
        { id: id(16), from: src2, to: midB, role: '输入' },
      ],
    }
    const pathTruncProj = buildProjectionFromSnapshot(dagSnap, sink, { maxPaths: 2 })
    expect(pathTruncProj.paths).toHaveLength(2)
    expect(pathTruncProj.pathsTruncated).toBe(true)
    expect(pathTruncProj.snapshotTruncated).toBe(false)
    expect(pathTruncProj.truncated).toBe(true)

    render(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-path-trunc"
          port={{
            async loadTrace() {
              return pathTruncProj
            },
          }}
          initialRoot={sink}
        />
      </StrictMode>,
    )
    expect(await screen.findByTestId('trace-truncated-banner')).toBeTruthy()
    expect(screen.getByTestId('trace-truncated-banner').textContent).toContain('路径数量或深度保护上限')
  })

  test('20. Audit P1-1: hardened validateReturnedProjectionForRoot rejects forged paths, forged analysisGroups/null crash vectors, forged hasSamples, and forged retestEvidence with INVALID_GRAPH', async () => {
    const validFid = buildProjectionFromSnapshot(exampleTrace(), FID_1_REF)
    const validStation = buildProjectionFromSnapshot(exampleStationTrace(), STATION_REF)

    const forgedCases: Array<{
      readonly name: string
      readonly root: TraceRef
      readonly projection: unknown
    }> = [
      {
        name: 'forged step state on upstream path',
        root: FID_1_REF,
        projection: {
          ...structuredClone(validFid),
          paths: validFid.paths.map((p) => ({
            ...p,
            steps: p.steps.map((s, idx) => (idx === 2 ? { ...s, state: '伪造状态' } : s)),
          })),
        },
      },
      {
        name: 'nonexistent edgeIdFromPrev on upstream path',
        root: FID_1_REF,
        projection: {
          ...structuredClone(validFid),
          paths: validFid.paths.map((p) => ({
            ...p,
            steps: p.steps.map((s, idx) =>
              idx === 1
                ? { ...s, edgeIdFromPrev: '00000000-0000-4000-9999-000000000000' }
                : s,
            ),
          })),
        },
      },
      {
        name: 'forged reachedOrigin=true on truncated snapshot',
        root: STATION_REF,
        projection: {
          ...structuredClone(validStation),
          paths: validStation.paths.map((p) => ({ ...p, reachedOrigin: true })),
        },
      },
      {
        name: 'forged analysisGroups selectedVersion=2',
        root: FID_1_REF,
        projection: {
          ...structuredClone(validFid),
          analysisGroups: validFid.analysisGroups.map((g) => ({
            ...g,
            selectedVersion: 2,
          })),
        },
      },
      {
        name: 'malformed [null] inputNodes crash vector in analysisGroups',
        root: FID_1_REF,
        projection: {
          ...structuredClone(validFid),
          analysisGroups: validFid.analysisGroups.map((g) => ({
            ...g,
            inputNodes: [null],
          })),
        },
      },
      {
        name: 'forged hasSamples=false on sample-bearing snapshot',
        root: FID_1_REF,
        projection: {
          ...structuredClone(validFid),
          hasSamples: false,
        },
      },
      {
        name: 'forged hasReversePathSamples=false on sample-bearing snapshot',
        root: FID_1_REF,
        projection: {
          ...structuredClone(validFid),
          hasReversePathSamples: false,
        },
      },
      {
        name: 'forged relationScope on sampleStates',
        root: FID_1_REF,
        projection: {
          ...structuredClone(validFid),
          sampleStates: validFid.sampleStates.map((s) =>
            !s.onReversePath ? { ...s, relationScope: 'shared_context_other_sample' } : s,
          ),
        },
      },
      {
        name: 'forged onRootLineage=false on analysisGroups',
        root: FID_1_REF,
        projection: {
          ...structuredClone(validFid),
          analysisGroups: validFid.analysisGroups.map((g) => ({
            ...g,
            onRootLineage: false,
          })),
        },
      },
      {
        name: 'forged sourceDirection on attachedFiles',
        root: BLEND_REF,
        projection: (() => {
          const validBlend = buildProjectionFromSnapshot(exampleBlendTrace(), BLEND_REF)
          return {
            ...structuredClone(validBlend),
            measurements: validBlend.measurements.map((m) => ({
              ...m,
              attachedFiles: m.attachedFiles.map((f) => ({
                ...f,
                sourceDirection: 'input',
              })),
            })),
          }
        })(),
      },
      {
        name: 'forged sourceRoles on attachedFiles',
        root: BLEND_REF,
        projection: (() => {
          const validBlend = buildProjectionFromSnapshot(exampleBlendTrace(), BLEND_REF)
          return {
            ...structuredClone(validBlend),
            measurements: validBlend.measurements.map((m) => ({
              ...m,
              attachedFiles: m.attachedFiles.map((f) => ({
                ...f,
                sourceRoles: ['伪造角色'],
              })),
            })),
          }
        })(),
      },
      {
        name: 'forged retestEvidence on non-retest measurement',
        root: FID_1_REF,
        projection: {
          ...structuredClone(validFid),
          measurements: validFid.measurements.map((m) =>
            !m.isRetestCandidate
              ? {
                  ...m,
                  isRetestCandidate: true,
                  retestEvidence: {
                    status: 'explicit_edge_role',
                    explicitRoleEdges: [
                      {
                        edgeId: '00000000-0000-4000-b000-000000000014',
                        from: {
                          kind: 'sample',
                          id: '00000000-0000-4000-b000-000000000005',
                          version: 2,
                        },
                        to: m.ref,
                        role: '重测',
                      },
                    ],
                  },
                }
              : m,
          ),
        },
      },
    ]

    for (const forged of forgedCases) {
      const controller = createTraceController({
        scopeId: `acct-forged-${forged.name}`,
        port: {
          async loadTrace() {
            return forged.projection as ReverseTraceProjection
          },
        },
      })
      await controller.load(forged.root)
      expect(controller.getState().status, forged.name).toBe('error')
      expect(controller.getState().error?.code, forged.name).toBe('INVALID_GRAPH')
      expect(controller.getState().projection, forged.name).toBeNull()
      controller.dispose()
    }
  })

  test('21. Audit P1-2: local viewing choice never leaks into formal receipted adoption across undefined <-> callback transitions', async () => {
    const user = userEvent.setup()
    const port = createTracePortWorkspaceAdapter(exampleTracePort())

    const { rerender } = render(
      <StrictMode>
        <TraceWorkspace scopeId="acct-local-to-formal" port={port} initialRoot={FID_1_REF} />
      </StrictMode>,
    )

    const v2Btn = await screen.findByTestId(`trace-analysis-version-${ANALYSIS_ID}-v2`)
    await user.click(v2Btn)
    expect(screen.getByTestId(`trace-analysis-selection-${ANALYSIS_ID}`).textContent).toContain(
      '仅本地查看：v2（不改变正式采用的版本）',
    )

    // Rerender adding formal adoption callback: local view MUST NOT leak as formally adopted!
    const saveFn = vi.fn(async () => {})
    rerender(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-local-to-formal"
          port={port}
          initialRoot={FID_1_REF}
          onSelectAnalysisVersion={saveFn}
        />
      </StrictMode>,
    )

    const afterUpgradeBadge = screen.getByTestId(`trace-analysis-selection-${ANALYSIS_ID}`).textContent
    expect(afterUpgradeBadge).toContain('未选定采用版本（不自动将最新版本作为采用结论）')
    expect(afterUpgradeBadge).not.toContain('已选定采用版本')
    expect(afterUpgradeBadge).not.toContain('正式采用已获回执')
    expect(saveFn).not.toHaveBeenCalled()
    expect(
      screen.getByTestId(`trace-analysis-version-${ANALYSIS_ID}-v2`).getAttribute('aria-pressed'),
    ).toBe('false')

    // Now formally adopt v1 -> gets receipt
    await user.click(screen.getByTestId(`trace-analysis-version-${ANALYSIS_ID}-v1`))
    await waitFor(() => {
      expect(screen.getByTestId(`trace-analysis-selection-${ANALYSIS_ID}`).textContent).toContain(
        '已选定采用版本：v1（正式采用已获回执）',
      )
    })
    expect(saveFn).toHaveBeenCalledTimes(1)

    // Revoking callback back to undefined MUST NOT show stale formal adoption
    rerender(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-local-to-formal"
          port={port}
          initialRoot={FID_1_REF}
          onSelectAnalysisVersion={undefined}
        />
      </StrictMode>,
    )
    const afterRevokeBadge = screen.getByTestId(`trace-analysis-selection-${ANALYSIS_ID}`).textContent
    expect(afterRevokeBadge).toContain('在此可预览版本，正式采用情况请到“运行与测量”查看')
    expect(afterRevokeBadge).not.toContain('已选定采用版本')
  })

  test('22. Audit P1-4, P2-2, P2-3, P2-4: truncated copy scoping, strict safeRootKey recovery, abort reset ordering, and measurement analysis IDs', async () => {
    // P1-4 Part A: path-truncated blend trace (maxPaths: 1) scopes omitted sample warning
    const blendTrunc = buildProjectionFromSnapshot(exampleBlendTrace(), BLEND_REF, { maxPaths: 1 })
    expect(blendTrunc.pathsTruncated).toBe(true)
    expect(blendTrunc.truncated).toBe(true)
    const omittedSample = blendTrunc.sampleStates.find((s) => !s.onReversePath)
    expect(omittedSample).toBeDefined()

    const blendRender = render(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-p1-4-blend"
          port={{
            async loadTrace() {
              return blendTrunc
            },
          }}
          initialRoot={BLEND_REF}
        />
      </StrictMode>,
    )
    const omittedCard = await screen.findByTestId(
      `trace-sample-${omittedSample!.sampleId}-v${omittedSample!.version}`,
    )
    expect(omittedCard.textContent).toContain(
      '提示：该版本未出现在当前已列出的部分反向路径上（结果已截断，未必表示全局无直接反向关系）。',
    )
    expect(omittedCard.textContent).not.toContain('不在当前起点的直接反向路径上')
    blendRender.unmount()

    // P1-4 Part B + P2-4: node-truncated measurement with 0 samples & dual same-label/same-version analyses
    const truncMeasRef = {
      kind: 'measurement' as const,
      id: '00000000-0000-4000-8000-000000009001',
      version: 1,
    } satisfies TraceRef
    const dupAna1 = '33333333-3333-4000-8000-000000005678'
    const dupAna2 = '44444444-4444-4000-8000-000000005678'
    const truncMeasProj = buildProjectionFromSnapshot(
      {
        root: truncMeasRef,
        truncated: true,
        nodes: [
          { ...truncMeasRef, label: '部分快照单测' },
          { kind: 'analysis', id: dupAna1, version: 1, label: '处理' },
          { kind: 'analysis', id: dupAna2, version: 1, label: '处理' },
        ],
        edges: [
          {
            id: '00000000-0000-4000-8000-000000009011',
            from: truncMeasRef,
            to: { kind: 'analysis', id: dupAna1, version: 1 },
            role: '分析',
          },
          {
            id: '00000000-0000-4000-8000-000000009012',
            from: truncMeasRef,
            to: { kind: 'analysis', id: dupAna2, version: 1 },
            role: '分析',
          },
        ],
      },
      truncMeasRef,
    )
    const truncMeasRender = render(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-p1-4-meas"
          port={{
            async loadTrace() {
              return truncMeasProj
            },
          }}
          initialRoot={truncMeasRef}
        />
      </StrictMode>,
    )
    const truncMeasCard = await screen.findByTestId(`trace-measurement-${truncMeasRef.id}-v1`)
    expect(truncMeasCard.textContent).toContain('当前部分快照内未见显式重测关系标注')
    expect(truncMeasCard.textContent).toContain(
      '当前部分快照内未见关联样品（结果已截断，未必无关联）',
    )
    expect(truncMeasCard.textContent).toContain(`v1 处理（${dupAna1}）`)
    expect(truncMeasCard.textContent).toContain(`v1 处理（${dupAna2}）`)
    truncMeasRender.unmount()

    // P2-2: invalid initialRoot (extra spaceId key) -> valid initialRoot with same (kind, id, version) reloads cleanly
    const loadSpy = vi.fn(async (root: TraceRef) =>
      buildProjectionFromSnapshot(exampleTrace(), root),
    )
    const spyPort: TraceWorkspacePort = { loadTrace: loadSpy }
    const badRootWithSameTriple = { ...FID_1_REF, spaceId: 'evil' } as unknown as TraceRef
    const p22Render = render(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-p2-2"
          port={spyPort}
          initialRoot={badRootWithSameTriple}
        />
      </StrictMode>,
    )
    expect((await screen.findByTestId('trace-error')).textContent).toContain('追溯目标参数无效')
    expect(loadSpy).not.toHaveBeenCalled()

    p22Render.rerender(
      <StrictMode>
        <TraceWorkspace scopeId="acct-p2-2" port={spyPort} initialRoot={FID_1_REF} />
      </StrictMode>,
    )
    await screen.findByTestId('trace-path-reverse-1')
    expect(loadSpy).toHaveBeenCalled()
    p22Render.unmount()

    // P2-3: setPort resets state to idle BEFORE aborting in-flight signal (re-entrant listener sees idle)
    const deferred = createDeferred<ReverseTraceProjection>()
    let observedStatusOnAbort: string | null = null
    const ctrl = createTraceController({
      scopeId: 'acct-p2-3',
      port: {
        loadTrace(_root, signal) {
          signal?.addEventListener(
            'abort',
            () => {
              observedStatusOnAbort = ctrl.getState().status
            },
            { once: true },
          )
          return deferred.promise
        },
      },
    })
    const pendingLoad = ctrl.load(FID_1_REF)
    ctrl.setPort({
      async loadTrace() {
        return buildProjectionFromSnapshot(exampleStationTrace(), STATION_REF)
      },
    })
    expect(observedStatusOnAbort).toBe('idle')
    expect(ctrl.getState().status).toBe('idle')
    deferred.resolve(buildProjectionFromSnapshot(exampleTrace(), FID_1_REF))
    await pendingLoad
    ctrl.dispose()
  })

  test('23. Rehearsal B07-P1: TraceWorkspace separates managed configuration/station input attached files (输入关联原件 ←) from output raw files (关联原件 →)', async () => {
    const cfgSrc = { kind: 'source' as const, id: '00000000-0000-4000-8000-000000002501', version: 1 } satisfies TraceRef
    const cfgFile = { kind: 'file' as const, id: '00000000-0000-4000-8000-000000002502', version: 1 } satisfies TraceRef
    const siteSrc = { kind: 'source' as const, id: '00000000-0000-4000-8000-000000002506', version: 1 } satisfies TraceRef
    const siteFile = { kind: 'file' as const, id: '00000000-0000-4000-8000-000000002507', version: 1 } satisfies TraceRef
    const meas = { kind: 'measurement' as const, id: '00000000-0000-4000-8000-000000002503', version: 1 } satisfies TraceRef
    const rawSrc = { kind: 'source' as const, id: '00000000-0000-4000-8000-000000002504', version: 1 } satisfies TraceRef
    const rawFile = { kind: 'file' as const, id: '00000000-0000-4000-8000-000000002505', version: 1 } satisfies TraceRef

    const snapshot: TraceSnapshot = {
      root: rawFile,
      truncated: false,
      nodes: [
        { ...cfgSrc, label: '配置原件', availability: 'managed' },
        { ...cfgFile, label: 'station-config.yaml', availability: 'managed' },
        { ...siteSrc, label: '站点原件', availability: 'managed' },
        { ...siteFile, label: 'north-slope-site.jpg', availability: 'managed' },
        { ...meas, label: '实测 M1' },
        { ...rawSrc, label: '原始采集', availability: 'managed' },
        { ...rawFile, label: 'fid', availability: 'managed' },
      ],
      edges: [
        { id: '00000000-0000-4000-8000-000000002511', from: cfgSrc, to: meas, role: '配置' },
        { id: '00000000-0000-4000-8000-000000002512', from: cfgSrc, to: cfgFile, role: '原件' },
        { id: '00000000-0000-4000-8000-000000002515', from: siteSrc, to: meas, role: '站点' },
        { id: '00000000-0000-4000-8000-000000002516', from: siteSrc, to: siteFile, role: '原件' },
        { id: '00000000-0000-4000-8000-000000002513', from: meas, to: rawSrc, role: '原始数据' },
        { id: '00000000-0000-4000-8000-000000002514', from: rawSrc, to: rawFile, role: '原件' },
      ],
    }

    const projection = buildProjectionFromSnapshot(snapshot, rawFile)
    const port: TraceWorkspacePort = {
      async loadTrace() {
        return structuredClone(projection)
      },
    }

    render(
      <StrictMode>
        <TraceWorkspace scopeId="acct-b07-rehearsal" port={port} initialRoot={rawFile} />
      </StrictMode>,
    )

    const inputFilesGroup = await screen.findByTestId(`trace-measurement-input-files-${meas.id}-v1`)
    expect(inputFilesGroup.textContent).toContain('输入关联原件 ←')
    expect(inputFilesGroup.textContent).toContain('station-config.yaml')
    expect(inputFilesGroup.textContent).toContain('north-slope-site.jpg')
    expect(inputFilesGroup.textContent).not.toContain('fid')
    const filesGroup = screen.getByTestId(`trace-measurement-files-${meas.id}-v1`)
    expect(filesGroup.textContent).toContain('关联原件 →')
    expect(filesGroup.textContent).toContain('fid')
    expect(filesGroup.textContent).not.toContain('station-config.yaml')
    expect(filesGroup.textContent).not.toContain('north-slope-site.jpg')
    const inputsGroup = screen.getByTestId(`trace-measurement-inputs-${meas.id}-v1`)
    expect(inputsGroup.textContent).toContain('配置')
    expect(inputsGroup.textContent).toContain('站点')
    const outputsGroup = screen.getByTestId(`trace-measurement-outputs-${meas.id}-v1`)
    expect(outputsGroup.textContent).toContain('原始数据')
  })

  test('23b. A3-1: separates input attached files (输入关联原件 ←) from outgoing attached files (关联原件 →) with sourceRoles badges and dual-direction support', async () => {
    const id = (n: number) => '00000000-0000-4000-a301-' + String(n).padStart(12, '0')
    const cfgSrc = { kind: 'source' as const, id: id(1), version: 1 } satisfies TraceRef
    const cfgFile = { kind: 'file' as const, id: id(2), version: 1 } satisfies TraceRef
    const dualSrc = { kind: 'source' as const, id: id(3), version: 1 } satisfies TraceRef
    const dualFile = { kind: 'file' as const, id: id(4), version: 1 } satisfies TraceRef
    const meas = { kind: 'measurement' as const, id: id(5), version: 1 } satisfies TraceRef
    const rawSrc = { kind: 'source' as const, id: id(6), version: 1 } satisfies TraceRef
    const rawFile = { kind: 'file' as const, id: id(7), version: 1 } satisfies TraceRef

    const snapshot: TraceSnapshot = {
      root: rawFile,
      truncated: false,
      nodes: [
        { ...cfgSrc, label: '配置源', availability: 'managed' },
        { ...cfgFile, label: 'station-config.yaml', availability: 'managed' },
        { ...dualSrc, label: '闭环源', availability: 'managed' },
        { ...dualFile, label: 'loop-cal.bin', availability: 'managed' },
        { ...meas, label: '实测 M1' },
        { ...rawSrc, label: '谱图源', availability: 'managed' },
        { ...rawFile, label: 'fid-output.raw', availability: 'managed' },
      ],
      edges: [
        { id: id(11), from: cfgSrc, to: meas, role: '配置' },
        { id: id(12), from: cfgSrc, to: meas, role: '站点' },
        { id: id(13), from: cfgSrc, to: cfgFile, role: '原件' },
        { id: id(14), from: dualSrc, to: meas, role: '配置' },
        { id: id(15), from: meas, to: dualSrc, role: '原始数据' },
        { id: id(16), from: dualSrc, to: dualFile, role: '原件' },
        { id: id(17), from: meas, to: rawSrc, role: '原始数据' },
        { id: id(18), from: rawSrc, to: rawFile, role: '原件' },
      ],
    }

    const projection = buildProjectionFromSnapshot(snapshot, rawFile)
    render(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-a3-1"
          port={{ async loadTrace() { return projection } }}
          initialRoot={rawFile}
        />
      </StrictMode>,
    )

    const measCard = await screen.findByTestId(`trace-measurement-${meas.id}-v1`)
    const inputFilesBox = within(measCard).getByTestId(`trace-measurement-input-files-${meas.id}-v1`)
    const outputFilesBox = within(measCard).getByTestId(`trace-measurement-files-${meas.id}-v1`)

    // Input-only station-config.yaml appears strictly under 输入关联原件 ← with sorted dual sourceRoles
    expect(inputFilesBox.textContent).toContain('输入关联原件 ←')
    expect(inputFilesBox.textContent).toContain('站点 / 配置')
    expect(inputFilesBox.textContent).toContain('原件 · station-config.yaml')
    expect(inputFilesBox.textContent).not.toContain('fid-output.raw')

    // Output-only fid-output.raw appears strictly under 关联原件 →, NEVER station-config.yaml
    expect(outputFilesBox.textContent).toContain('关联原件 →')
    expect(outputFilesBox.textContent).toContain('原件 · fid-output.raw')
    expect(outputFilesBox.textContent).not.toContain('station-config.yaml')

    // Dual-direction loop-cal.bin appears in BOTH input (with 原始数据 / 配置) and output groups
    expect(inputFilesBox.textContent).toContain('原始数据 / 配置')
    expect(inputFilesBox.textContent).toContain('原件 · loop-cal.bin')
    expect(outputFilesBox.textContent).toContain('原件 · loop-cal.bin')
  })

  test('24. A3-3a/b/c: distinguishes cross-sample S2, no-sample shared-site banner, truncated parent, downstream sample, and blocks formal adoption of off-chain analysisGroups', async () => {
    const user = userEvent.setup()
    const id = (n: number) => '00000000-0000-4000-a303-' + String(n).padStart(12, '0')

    // A3-3a: shared config brings unrelated sample S2 and off-chain analysis A2 into snapshot
    const cfg = { kind: 'source' as const, id: id(1), version: 1 } satisfies TraceRef
    const s1 = { kind: 'sample' as const, id: id(2), version: 1 } satisfies TraceRef
    const s2 = { kind: 'sample' as const, id: id(3), version: 1 } satisfies TraceRef
    const m1 = { kind: 'measurement' as const, id: id(4), version: 1 } satisfies TraceRef
    const m2 = { kind: 'measurement' as const, id: id(5), version: 1 } satisfies TraceRef
    const f1 = { kind: 'file' as const, id: id(6), version: 1 } satisfies TraceRef
    const a1 = { kind: 'analysis' as const, id: id(7), version: 1 } satisfies TraceRef
    const a2 = { kind: 'analysis' as const, id: id(8), version: 1 } satisfies TraceRef

    const crossSnap: TraceSnapshot = {
      root: f1,
      truncated: false,
      nodes: [
        { ...cfg, label: 'shared.yaml', availability: 'managed' },
        { ...s1, label: 'S1', state: '主链测态' },
        { ...s2, label: 'S2', state: '他样测态' },
        { ...m1, label: 'M1' },
        { ...m2, label: 'M2' },
        { ...f1, label: 'f1.raw', availability: 'managed' },
        { ...a1, label: '主链拟合' },
        { ...a2, label: '他样拟合' },
      ],
      edges: [
        { id: id(11), from: s1, to: m1, role: '受测样品' },
        { id: id(12), from: cfg, to: m1, role: '配置' },
        { id: id(13), from: m1, to: f1, role: '原始数据' },
        { id: id(14), from: m1, to: a1, role: '分析' },
        { id: id(15), from: cfg, to: m2, role: '配置' },
        { id: id(16), from: s2, to: m2, role: '受测样品' },
        { id: id(17), from: m2, to: a2, role: '分析' },
      ],
    }

    const crossProj = buildProjectionFromSnapshot(crossSnap, f1)
    const crossPort: TraceWorkspacePort = { async loadTrace() { return crossProj } }
    const adoptSpy = vi.fn(async () => {})
    const firstRender = render(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-a3-3a"
          port={crossPort}
          initialRoot={f1}
          onSelectAnalysisVersion={adoptSpy}
        />
      </StrictMode>,
    )

    const s1Card = await screen.findByTestId(`trace-sample-${s1.id}-v1`)
    const s2Card = screen.getByTestId(`trace-sample-${s2.id}-v1`)
    expect(s1Card.getAttribute('data-relation-scope')).toBe('on_reverse_path')
    expect(s1Card.textContent).toContain('当前反向链路当时状态')
    expect(s2Card.getAttribute('data-relation-scope')).toBe('shared_context_other_sample')
    expect(s2Card.textContent).toContain('同配置/站点其他样品（非当前主链）')
    expect(s2Card.textContent).toContain(
      '提示：该样品仅因共享配置/站点或上下文出现在快照中，并非当前反查主链样品。',
    )
    expect(screen.queryByTestId('trace-no-sample-banner')).toBeNull()

    // On-lineage analysis A1 can be formally adopted; off-chain analysis A2 is badged & blocked
    const a1Group = screen.getByTestId(`trace-analysis-group-${a1.id}`)
    const a2Group = screen.getByTestId(`trace-analysis-group-${a2.id}`)
    expect(a1Group.getAttribute('data-on-root-lineage')).toBe('true')
    expect(a2Group.getAttribute('data-on-root-lineage')).toBe('false')
    expect(a2Group.textContent).toContain('非当前主链关联分析（经共享上下文带出）')
    expect(a2Group.textContent).toContain(
      '提示：该分析归属其他共享上下文测量，请先切换到对应原件或测量节点后再正式采用。',
    )

    const a1Btn = within(a1Group).getByTestId(`trace-analysis-version-${a1.id}-v1`)
    const a2Btn = within(a2Group).getByTestId(`trace-analysis-version-${a2.id}-v1`)
    expect((a1Btn as HTMLButtonElement).disabled).toBe(false)
    expect((a2Btn as HTMLButtonElement).disabled).toBe(true)

    await user.click(a2Btn)
    expect(adoptSpy).not.toHaveBeenCalled()

    await user.click(a1Btn)
    await waitFor(() => {
      expect(adoptSpy).toHaveBeenCalledTimes(1)
      expect(within(a1Group).getByTestId(`trace-analysis-selection-${a1.id}`).textContent).toContain(
        '已选定采用版本：v1（正式采用已获回执）',
      )
    })

    // Local view mode (without onSelectAnalysisVersion): off-chain group remains inspectable with amber badge
    firstRender.rerender(
      <StrictMode>
        <TraceWorkspace scopeId="acct-a3-3a" port={crossPort} initialRoot={f1} />
      </StrictMode>,
    )
    const a2BtnLocal = screen.getByTestId(`trace-analysis-version-${a2.id}-v1`)
    expect((a2BtnLocal as HTMLButtonElement).disabled).toBe(false)
    await user.click(a2BtnLocal)
    expect(screen.getByTestId(`trace-analysis-selection-${a2.id}`).textContent).toContain(
      '仅本地查看：v1（不改变正式采用的版本）',
    )
    firstRender.unmount()

    // A3-3b: no-sample root sharing site with unrelated sample shows trace-no-sample-banner
    const site = { kind: 'source' as const, id: id(21), version: 1 } satisfies TraceRef
    const calcRun = { kind: 'run' as const, id: id(22), version: 1 } satisfies TraceRef
    const report = { kind: 'file' as const, id: id(23), version: 1 } satisfies TraceRef
    const otherMeas = { kind: 'measurement' as const, id: id(24), version: 1 } satisfies TraceRef
    const otherSample = { kind: 'sample' as const, id: id(25), version: 1 } satisfies TraceRef
    const sharedSiteProj = buildProjectionFromSnapshot(
      {
        root: report,
        truncated: false,
        nodes: [
          { ...site, label: '北站', availability: 'external' },
          { ...calcRun, label: '纯站点计算' },
          { ...report, label: 'report.csv', availability: 'managed' },
          { ...otherMeas, label: '他样采集' },
          { ...otherSample, label: 'S-OTHER', state: '测试态' },
        ],
        edges: [
          { id: id(31), from: site, to: calcRun, role: '站点' },
          { id: id(32), from: calcRun, to: report, role: '产出' },
          { id: id(33), from: site, to: otherMeas, role: '站点' },
          { id: id(34), from: otherSample, to: otherMeas, role: '受测样品' },
        ],
      },
      report,
    )
    expect(sharedSiteProj.hasSamples).toBe(true)
    expect(sharedSiteProj.hasReversePathSamples).toBe(false)

    const secondRender = render(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-a3-3b"
          port={{ async loadTrace() { return sharedSiteProj } }}
          initialRoot={report}
        />
      </StrictMode>,
    )
    const noSampleBanner = await screen.findByTestId('trace-no-sample-banner')
    expect(noSampleBanner.textContent).toContain(
      '当前反向追溯链不含样品节点（下方仅列出经共享配置/站点带出的其他样品上下文，未为当前主链补造样品）',
    )
    expect(
      screen.getByTestId(`trace-sample-${otherSample.id}-v1`).getAttribute('data-relation-scope'),
    ).toBe('shared_context_other_sample')
    secondRender.unmount()

    // A3-3c: path-truncated parent shows truncated_or_unconfirmed badge; downstream sample shows downstream_of_root
    const blendTrunc = buildProjectionFromSnapshot(exampleBlendTrace(), BLEND_REF, { maxPaths: 1 })
    const omitted = blendTrunc.sampleStates.find((s) => !s.onReversePath)!
    const thirdRender = render(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-a3-3c"
          port={{ async loadTrace() { return blendTrunc } }}
          initialRoot={BLEND_REF}
        />
      </StrictMode>,
    )
    const omittedCard = await screen.findByTestId(
      `trace-sample-${omitted.sampleId}-v${omitted.version}`,
    )
    expect(omittedCard.getAttribute('data-relation-scope')).toBe('truncated_or_unconfirmed')
    expect(omittedCard.textContent).toContain('快照内关联样品（已截断，未证实是否在主链）')
    thirdRender.unmount()

    const l18v2Ref: TraceRef = {
      kind: 'sample',
      id: '00000000-0000-4000-b000-000000000005',
      version: 2,
    }
    const sampleRootProj = buildProjectionFromSnapshot(
      { ...exampleTrace(), root: l18v2Ref },
      l18v2Ref,
    )
    render(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-downstream-sample"
          port={{ async loadTrace() { return sampleRootProj } }}
          initialRoot={l18v2Ref}
        />
      </StrictMode>,
    )
    const l18v3DownCard = await screen.findByTestId(
      'trace-sample-00000000-0000-4000-b000-000000000005-v3',
    )
    expect(l18v3DownCard.getAttribute('data-relation-scope')).toBe('downstream_of_root')
    expect(l18v3DownCard.textContent).toContain('下游关联样品状态')
  })

  test('25. A1-1 & Axis 4: aborted concurrent A->B->A render never silences A controller notifications, and <bdi> isolates untrusted display text without mutating raw callbacks', async () => {
    const user = userEvent.setup()

    // Part A (A1-1): Concurrent A -> B (aborted/suspended) -> A keeps A's committed controller alive
    const deferredA = createDeferred<ReverseTraceProjection>()
    const suspendB = createDeferred<void>()
    const projectionA = buildProjectionFromSnapshot(exampleTrace(), FID_1_REF)
    const projectionB = buildProjectionFromSnapshot(exampleStationTrace(), STATION_REF)
    const onLoadedA = vi.fn()
    const onLoadedB = vi.fn()

    const portA: TraceWorkspacePort = {
      loadTrace: () => deferredA.promise,
    }
    const portB: TraceWorkspacePort = {
      loadTrace: async () => projectionB,
    }

    function Suspender({ promise }: { readonly promise: Promise<void> }): null {
      throw promise
    }

    let triggerMode!: (next: 'A' | 'B') => void
    function ConcurrentTransitionShell() {
      const [mode, setMode] = useState<'A' | 'B'>('A')
      triggerMode = (next) => {
        startTransition(() => {
          setMode(next)
        })
      }
      return (
        <Suspense fallback={<div data-testid="suspense-fallback">loading</div>}>
          <TraceWorkspace
            scopeId={mode === 'A' ? 'acct-concurrent-A' : 'acct-concurrent-B'}
            port={mode === 'A' ? portA : portB}
            initialRoot={mode === 'A' ? FID_1_REF : STATION_REF}
            onTraceLoaded={mode === 'A' ? onLoadedA : onLoadedB}
          />
          {mode === 'B' ? <Suspender promise={suspendB.promise} /> : null}
        </Suspense>
      )
    }

    const concurrentRender = render(<ConcurrentTransitionShell />)
    expect(screen.getByTestId('trace-loading')).toBeTruthy()

    // Start concurrent transition to B (renders TraceWorkspace with B props, then suspends without committing)
    await act(async () => {
      triggerMode('B')
      await Promise.resolve()
    })
    // Still showing A (not fallback)
    expect(screen.queryByTestId('suspense-fallback')).toBeNull()

    // Abort B by returning to A and resolve A's pending projection
    await act(async () => {
      triggerMode('A')
      deferredA.resolve(projectionA)
      await Promise.resolve()
    })

    // A MUST receive its ready projection and fire onLoadedA (never silenced, never fires onLoadedB)
    await screen.findByTestId('trace-path-reverse-1')
    expect(screen.getByTestId('trace-workspace').getAttribute('data-scope-id')).toBe(
      'acct-concurrent-A',
    )
    expect(onLoadedA).toHaveBeenCalledTimes(1)
    expect(onLoadedA.mock.calls[0]?.[0]?.rootKey).toBe(traceRefKey(FID_1_REF))
    expect(onLoadedB).not.toHaveBeenCalled()
    concurrentRender.unmount()

    // Part B (Axis 4 <bdi>): RTL/mixed display strings are wrapped in <bdi> while callbacks stay raw
    const id = (n: number) => '00000000-0000-4000-b400-' + String(n).padStart(12, '0')
    const rawRootLabel = 'عينة fid-1'
    const rawSampleLabel = 'نمط S-1'
    const rawSampleState = 'جاهز (RTL)'
    const rawMeasLabel = 'قياس M-1'
    const rawEdgeRole = 'علاقة-إدخال'
    const rawAnalysisLabel = 'تحليل A-1'
    const rawFileLabel = 'ملف.bin'

    const rtlSample = { kind: 'sample' as const, id: id(1), version: 1 } satisfies TraceRef
    const rtlMeas = { kind: 'measurement' as const, id: id(2), version: 1 } satisfies TraceRef
    const rtlSrc = { kind: 'source' as const, id: id(3), version: 1 } satisfies TraceRef
    const rtlFile = { kind: 'file' as const, id: id(4), version: 1 } satisfies TraceRef
    const rtlDupFile = { kind: 'file' as const, id: id(5), version: 1 } satisfies TraceRef
    const rtlAna = { kind: 'analysis' as const, id: id(6), version: 1 } satisfies TraceRef

    const rtlSnap: TraceSnapshot = {
      root: rtlSrc,
      truncated: false,
      nodes: [
        { ...rtlSample, label: rawSampleLabel, state: rawSampleState },
        { ...rtlMeas, label: rawMeasLabel },
        { ...rtlSrc, label: rawRootLabel, availability: 'managed' },
        { ...rtlFile, label: rawFileLabel, availability: 'managed' },
        { ...rtlDupFile, label: rawFileLabel, availability: 'managed' },
        { ...rtlAna, label: rawAnalysisLabel },
      ],
      edges: [
        { id: id(11), from: rtlSample, to: rtlMeas, role: rawEdgeRole },
        { id: id(12), from: rtlMeas, to: rtlSrc, role: '原始数据' },
        { id: id(13), from: rtlSrc, to: rtlFile, role: '原件' },
        { id: id(14), from: rtlSrc, to: rtlDupFile, role: '副本' },
        { id: id(15), from: rtlMeas, to: rtlAna, role: '分析' },
      ],
    }

    const rtlProj = buildProjectionFromSnapshot(rtlSnap, rtlSrc)
    const selectedNodes: TraceNode[] = []
    const loadedProjections: ReverseTraceProjection[] = []

    const { container } = render(
      <StrictMode>
        <TraceWorkspace
          scopeId="acct-bdi"
          port={{ async loadTrace() { return rtlProj } }}
          initialRoot={rtlSrc}
          onSelectNode={(n) => selectedNodes.push(n)}
          onTraceLoaded={(p) => loadedProjections.push(p)}
        />
      </StrictMode>,
    )

    await screen.findByTestId('trace-path-reverse-1')
    const bdiTexts = [...container.querySelectorAll('bdi')].map((el) => el.textContent)
    expect(bdiTexts).toContain(rawRootLabel)
    expect(bdiTexts).toContain(rawSampleLabel)
    expect(bdiTexts).toContain(rawSampleState)
    expect(bdiTexts).toContain(rawMeasLabel)
    expect(bdiTexts).toContain(rawEdgeRole)
    expect(bdiTexts).toContain(rawAnalysisLabel)
    expect(bdiTexts).toContain(rawFileLabel)

    // Clicking the sample step populates activeNode inspector with <bdi> AND delivers exact raw strings to callback
    const sampleStepBtn = within(screen.getByTestId('trace-path-reverse-1'))
      .getAllByRole('button')
      .find((btn) => btn.getAttribute('data-trace-key') === traceRefKey(rtlSample))!
    await user.click(sampleStepBtn)

    const inspectorBdi = [
      ...screen.getByTestId('trace-node-inspector').querySelectorAll('bdi'),
    ].map((el) => el.textContent)
    expect(inspectorBdi).toContain(rawSampleLabel)
    expect(inspectorBdi).toContain(rawSampleState)

    expect(selectedNodes[selectedNodes.length - 1]).toEqual({
      ...rtlSample,
      label: rawSampleLabel,
      state: rawSampleState,
    })
    expect(loadedProjections[0]?.rootNode.label).toBe(rawRootLabel)
  })
})
