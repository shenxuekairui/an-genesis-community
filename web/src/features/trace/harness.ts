import { createElement, StrictMode, useMemo, useRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  exampleBlendTrace,
  exampleStationTrace,
  exampleTrace,
} from '../../../../contracts/trace-fixture.ts'
import {
  isTraceSnapshot,
  type TraceEdge,
  type TraceNode,
  type TracePort,
  type TraceRef,
  type TraceSnapshot,
} from '../../../../contracts/trace.ts'
import '../../ui/tokens.css'
import { TraceWorkspace } from './TraceWorkspace.tsx'
import { createTracePortWorkspaceAdapter, traceRefKey } from './trace-controller.ts'
import type { TraceTargetOption } from './types.ts'

export type TraceHarnessAccountId = 'account-a' | 'account-b'

export type MountTraceHarnessOptions = {
  readonly initialAccount?: TraceHarnessAccountId | undefined
  readonly initialTargetKey?: string | undefined
  readonly slowDelayMs?: number | undefined
  readonly initialSlowMode?: boolean | undefined
}

export type TraceHarnessHandle = {
  readonly unmount: () => void
  readonly getStatusText: () => string
}

const FID_1_REF: TraceRef = exampleTrace().root
const FID_2_REF: TraceRef = {
  kind: 'source',
  id: '00000000-0000-4000-b000-000000000002',
  version: 1,
}
const BLEND_REF: TraceRef = exampleBlendTrace().root
const STATION_REF: TraceRef = exampleStationTrace().root
const CROSS_SPACE_REF: TraceRef = {
  kind: 'source',
  id: '00000000-0000-4000-b000-000000000999',
  version: 1,
}
const CORRUPT_REF: TraceRef = {
  kind: 'source',
  id: '00000000-0000-4000-b000-000000000998',
  version: 1,
}
const DUAL_ANALYSIS_ROOT_REF = {
  kind: 'sample' as const,
  id: '00000000-0000-4000-b000-000000000701',
  version: 1,
} satisfies TraceRef
const TRUNCATED_DEPTH_ROOT_REF = {
  kind: 'sample' as const,
  id: '00000000-0000-4000-b000-000000000801',
  version: 26,
} satisfies TraceRef
const ACCOUNT_B_REF = {
  kind: 'file' as const,
  id: '00000000-0000-4000-b000-000000000b01',
  version: 1,
} satisfies TraceRef

export const TRACE_HARNESS_REFS = {
  fid1: FID_1_REF,
  fid2: FID_2_REF,
  blend: BLEND_REF,
  station: STATION_REF,
  crossSpace: CROSS_SPACE_REF,
  corrupt: CORRUPT_REF,
  dualAnalysis: DUAL_ANALYSIS_ROOT_REF,
  truncatedDepth: TRUNCATED_DEPTH_ROOT_REF,
  accountBOnly: ACCOUNT_B_REF,
} as const

function buildSecondFidSnapshot(): TraceSnapshot {
  const base = exampleTrace()
  return {
    ...base,
    root: FID_2_REF,
  }
}

function buildDualAnalysisSnapshot(): TraceSnapshot {
  const m1 = {
    kind: 'measurement' as const,
    id: '00000000-0000-4000-b000-000000000703',
    version: 1,
  } satisfies TraceRef
  const m2 = {
    kind: 'measurement' as const,
    id: '00000000-0000-4000-b000-000000000704',
    version: 1,
  } satisfies TraceRef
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
    root: DUAL_ANALYSIS_ROOT_REF,
    truncated: false,
    nodes: [
      { ...DUAL_ANALYSIS_ROOT_REF, label: 'S-DUAL', state: '测试时' },
      { ...m1, label: '初测' },
      { ...m2, label: '重测' },
      { ...a1, label: '处理' },
      { ...a2, label: '处理' },
    ],
    edges: [
      {
        id: '00000000-0000-4000-b000-000000000711',
        from: DUAL_ANALYSIS_ROOT_REF,
        to: m1,
        role: '初测',
      },
      {
        id: '00000000-0000-4000-b000-000000000712',
        from: DUAL_ANALYSIS_ROOT_REF,
        to: m2,
        role: '重测',
      },
      {
        id: '00000000-0000-4000-b000-000000000713',
        from: m1,
        to: a1,
        role: '分析',
      },
      {
        id: '00000000-0000-4000-b000-000000000714',
        from: m2,
        to: a2,
        role: '分析',
      },
    ],
  }
}

function buildTruncatedDepth24Snapshot(): TraceSnapshot {
  const sampleId = TRUNCATED_DEPTH_ROOT_REF.id
  const nodes: TraceNode[] = []
  const edges: TraceEdge[] = []
  for (let ver = 2; ver <= 26; ver += 1) {
    nodes.push({
      kind: 'sample',
      id: sampleId,
      version: ver,
      label: 'S',
      state: `演变态 v${ver}`,
    })
    if (ver > 2) {
      edges.push({
        id: `00000000-0000-4000-b000-${String(820 + ver).padStart(12, '0')}`,
        from: { kind: 'sample', id: sampleId, version: ver - 1 },
        to: { kind: 'sample', id: sampleId, version: ver },
        role: '演变',
      })
    }
  }
  return {
    root: TRUNCATED_DEPTH_ROOT_REF,
    truncated: true,
    nodes,
    edges,
  }
}

function buildCorruptSnapshot(): TraceSnapshot {
  const base = exampleBlendTrace()
  return {
    ...base,
    root: CORRUPT_REF,
    // Intentionally drops the connecting edge and mismatches root node so isTraceSnapshot rejects it
    edges: base.edges.slice(0, 1),
  }
}

function buildAccountBStationSnapshot(): TraceSnapshot {
  const execRef = {
    kind: 'run' as const,
    id: '00000000-0000-4000-b000-000000000b02',
    version: 1,
  } satisfies TraceRef
  return {
    root: ACCOUNT_B_REF,
    truncated: false,
    nodes: [
      { ...ACCOUNT_B_REF, label: '账号 B 独立配置原件', availability: 'managed' },
      { ...execRef, label: '账号 B 独立站点运行' },
    ],
    edges: [
      {
        id: '00000000-0000-4000-b000-000000000b10',
        from: ACCOUNT_B_REF,
        to: execRef,
        role: '输入配置',
      },
    ],
  }
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    signal?.throwIfAborted()
    return Promise.resolve()
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function createHarnessTracePort(
  account: TraceHarnessAccountId,
  getDelayMs: () => number,
): TracePort {
  const snapshotsForAccount =
    account === 'account-a'
      ? [
          exampleTrace(),
          buildSecondFidSnapshot(),
          exampleBlendTrace(),
          exampleStationTrace(),
          buildDualAnalysisSnapshot(),
          buildTruncatedDepth24Snapshot(),
        ]
      : [buildAccountBStationSnapshot()]

  return {
    async read(root, signal) {
      await sleepWithAbort(getDelayMs(), signal)
      signal?.throwIfAborted()

      if (traceRefKey(root) === traceRefKey(CORRUPT_REF)) {
        return structuredClone(buildCorruptSnapshot())
      }

      const match = snapshotsForAccount.find((snapshot) => isTraceSnapshot(snapshot, root))
      return match ? structuredClone(match) : null
    },
  }
}

const ACCOUNT_A_TARGETS: readonly TraceTargetOption[] = [
  {
    ref: FID_1_REF,
    title: 'fid #1（初测主链）',
    subtitle: 'source/…0001/v1 · L-18 v2 取样后',
  },
  {
    ref: FID_2_REF,
    title: 'fid #2（同名重测链）',
    subtitle: 'source/…0002/v1 · L-18 v3 转移后',
  },
  {
    ref: BLEND_REF,
    title: '合批同名原件（双分支）',
    subtitle: 'file/…0101/v1 · 分装 A + 分装 B -> 母液 v4',
  },
  {
    ref: STATION_REF,
    title: '无样品站点配置（截断/缺失）',
    subtitle: 'file/…0301/v1 · missing · 0 样品',
  },
  {
    ref: CROSS_SPACE_REF,
    title: '跨空间/不存在目标（404）',
    subtitle: 'source/…0999/v1 · 隐藏他空间',
  },
  {
    ref: CORRUPT_REF,
    title: '损坏快照故障演练（INVALID_GRAPH）',
    subtitle: 'source/…0998/v1 · 结构校验拦截',
  },
  {
    ref: DUAL_ANALYSIS_ROOT_REF,
    title: '同名同尾号双分析（完整标识区分）',
    subtitle: 'sample/…0701/v1 · 1111…1234 vs 2222…1234',
  },
  {
    ref: TRUNCATED_DEPTH_ROOT_REF,
    title: '深度 24 截断链（快照内边界）',
    subtitle: 'sample/…0801/v26 · S@2..S@26 · truncated',
  },
]

const ACCOUNT_B_TARGETS: readonly TraceTargetOption[] = [
  {
    ref: ACCOUNT_B_REF,
    title: '账号 B 独立原件',
    subtitle: 'file/…0b01/v1 · 仅账号 B 可见',
  },
  {
    ref: FID_1_REF,
    title: '尝试访问账号 A 的 fid #1（应 404）',
    subtitle: '跨账号隔离验证',
  },
]

function resolveInitialRoot(
  account: TraceHarnessAccountId,
  initialTargetKey?: string,
): TraceRef {
  const targets = account === 'account-a' ? ACCOUNT_A_TARGETS : ACCOUNT_B_TARGETS
  if (initialTargetKey) {
    const matched = targets.find((t) => traceRefKey(t.ref) === initialTargetKey)
    if (matched) return matched.ref
  }
  return targets[0]?.ref ?? FID_1_REF
}

export function mountTraceWorkspaceHarness(
  container: HTMLElement,
  options: MountTraceHarnessOptions = {},
): TraceHarnessHandle {
  const defaultDelay = options.slowDelayMs ?? 600
  let latestStatusText = '就绪（合成追溯预览）'

  function HarnessApp() {
    const [account, setAccount] = useState<TraceHarnessAccountId>(
      options.initialAccount ?? 'account-a',
    )
    const [slowMode, setSlowMode] = useState<boolean>(options.initialSlowMode ?? false)
    const slowModeRef = useRef<boolean>(slowMode)
    slowModeRef.current = slowMode
    const [statusText, setStatusText] = useState<string>(latestStatusText)
    const [initialRoot, setInitialRoot] = useState<TraceRef>(() =>
      resolveInitialRoot(options.initialAccount ?? 'account-a', options.initialTargetKey),
    )

    const updateStatus = (text: string) => {
      latestStatusText = text
      setStatusText(text)
    }

    const workspacePort = useMemo(
      () =>
        createTracePortWorkspaceAdapter(
          createHarnessTracePort(account, () => (slowModeRef.current ? defaultDelay : 0)),
        ),
      [account],
    )

    const targets = account === 'account-a' ? ACCOUNT_A_TARGETS : ACCOUNT_B_TARGETS

    const handleSwitchAccount = (nextAccount: TraceHarnessAccountId) => {
      setAccount(nextAccount)
      const nextRoot = resolveInitialRoot(nextAccount)
      setInitialRoot(nextRoot)
      updateStatus(`已切换账号空间至 ${nextAccount}（旧空间在途请求已中止并清空）`)
    }

    return createElement(
      'div',
      {
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: '12px',
          minHeight: '100dvh',
          background: 'var(--eln-surface-bg)',
          color: 'var(--eln-text)',
          fontFamily: 'var(--eln-font-sans)',
          maxWidth: '100%',
          overflowX: 'clip',
        },
      },
      createElement(
        'aside',
        {
          'aria-label': '合成追溯开发预览控制栏',
          'data-testid': 'trace-harness-banner',
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
            padding: '12px 16px',
            background: 'var(--eln-nav-bg)',
            color: 'var(--eln-nav-text)',
            borderBottom: '1px solid var(--eln-nav-border)',
          },
        },
        createElement(
          'div',
          {
            style: {
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '8px',
            },
          },
          createElement(
            'strong',
            { style: { fontSize: '16px' } },
            '开发预览样例（仅合成追溯数据，无后台写入）',
          ),
          createElement(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: '8px' } },
            createElement(
              'button',
              {
                type: 'button',
                'data-testid': 'trace-harness-account-a',
                'aria-pressed': account === 'account-a',
                onClick: () => handleSwitchAccount('account-a'),
                style: {
                  minHeight: '44px',
                  padding: '8px 12px',
                  borderRadius: '8px',
                  border: '1px solid var(--eln-nav-border)',
                  background:
                    account === 'account-a' ? 'var(--eln-primary)' : 'var(--eln-nav-bg-hover)',
                  color: 'var(--eln-nav-text)',
                  fontSize: '14px',
                  fontWeight: 600,
                  cursor: 'pointer',
                },
              },
              '账号空间 A',
            ),
            createElement(
              'button',
              {
                type: 'button',
                'data-testid': 'trace-harness-account-b',
                'aria-pressed': account === 'account-b',
                onClick: () => handleSwitchAccount('account-b'),
                style: {
                  minHeight: '44px',
                  padding: '8px 12px',
                  borderRadius: '8px',
                  border: '1px solid var(--eln-nav-border)',
                  background:
                    account === 'account-b' ? 'var(--eln-primary)' : 'var(--eln-nav-bg-hover)',
                  color: 'var(--eln-nav-text)',
                  fontSize: '14px',
                  fontWeight: 600,
                  cursor: 'pointer',
                },
              },
              '账号空间 B',
            ),
            createElement(
              'button',
              {
                type: 'button',
                'data-testid': 'trace-harness-slow-toggle',
                'aria-pressed': slowMode,
                onClick: () => {
                  const next = !slowMode
                  setSlowMode(next)
                  updateStatus(
                    next
                      ? `已开启慢响应模拟（${defaultDelay}ms），可用于切号竞态测试`
                      : '已关闭慢响应模拟',
                  )
                },
                style: {
                  minHeight: '44px',
                  padding: '8px 12px',
                  borderRadius: '8px',
                  border: '1px solid var(--eln-nav-border)',
                  background: slowMode ? 'var(--eln-amber)' : 'var(--eln-nav-bg-hover)',
                  color: 'var(--eln-nav-text)',
                  fontSize: '14px',
                  fontWeight: 600,
                  cursor: 'pointer',
                },
              },
              slowMode ? `慢响应已开启 (${defaultDelay}ms)` : '开启慢响应模拟',
            ),
          ),
        ),
        createElement(
          'p',
          {
            'data-testid': 'trace-harness-status',
            style: {
              margin: 0,
              fontSize: '14px',
              color: 'var(--eln-nav-muted)',
              overflowWrap: 'anywhere',
            },
          },
          `当前空间：${account} ｜ ${statusText}`,
        ),
      ),
      createElement(
        'main',
        { style: { flex: '1 1 auto', minWidth: 0 } },
        createElement(TraceWorkspace, {
          scopeId: account,
          port: workspacePort,
          initialRoot,
          availableTargets: targets,
          onTraceLoaded: (projection) => {
            updateStatus(
              `已加载 ${projection.rootNode.label} (${traceRefKey(projection.root)})，反向路径 ${projection.paths.length} 条`,
            )
          },
          onSelectNode: (node) => {
            updateStatus(`查看节点：${node.label} (${traceRefKey(node)})`)
          },
          onSelectAnalysisVersion: (analysisId, version, root) => {
            updateStatus(
              `正式采用分析版本：${analysisId} v${version}（起点 ${traceRefKey(root)}）`,
            )
          },
        }),
      ),
    )
  }

  const root: Root = createRoot(container)
  root.render(createElement(StrictMode, null, createElement(HarnessApp)))

  return {
    unmount: () => {
      root.unmount()
    },
    getStatusText: () => {
      const statusEl = container.querySelector('[data-testid="trace-harness-status"]')
      return statusEl?.textContent ?? latestStatusText
    },
  }
}
