import { createElement, StrictMode, useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { SaveState } from '../../../../contracts/core.ts'
import type { RecordCommand, SourceRef, Undo } from '../../../../contracts/records.ts'
import { OrganizeView } from './OrganizeView.tsx'
import type {
  OrganizeRevisionEntry,
  OrganizeSourceInput,
  OrganizeTargetSummary,
  UndoImpactPreview,
} from './types.ts'

export type OrganizeHarnessEventLog = {
  commands: RecordCommand[]
  undoImpactRequests: string[]
  undoConfirmations: { revisionId: string, payload: Undo }[]
  deferredSegments: string[]
  inspectedLocators: SourceRef[]
  saveRetries: number
  conflictInspections: number
}

export type OrganizeHarnessState = {
  organizeKey?: string | number | undefined
  source: OrganizeSourceInput
  targetRecords: readonly OrganizeTargetSummary[]
  revisions: readonly OrganizeRevisionEntry[]
  undoImpactsByRevision: Readonly<Record<string, UndoImpactPreview>>
  saveState?: SaveState | undefined
  offline: boolean
  readOnly: boolean
}

export type MountOrganizeHarnessOptions = Partial<OrganizeHarnessState>

// Valid RFC 4122 UUID v4 synthetic fixture identifiers (AC06: 1 paper source -> 2 topics / 4 items).
export const HARNESS_SOURCE_ID = '11111111-1111-4111-8111-111111111111'
export const HARNESS_FILE_LOCAL_ID = '22222222-2222-4222-8222-222222222222'
export const HARNESS_FILE_ID = '33333333-3333-4333-8333-333333333333'
export const HARNESS_PARENT_RECORD_ID = '44444444-4444-4444-8444-444444444444'
export const HARNESS_RECORD_B_ID = '55555555-5555-4555-8555-555555555555'
export const HARNESS_RECORD_C_ID = '66666666-6666-4666-8666-666666666666'
export const HARNESS_REV_COMPENSATION_ID = '77777777-7777-4777-8777-777777777777'
export const HARNESS_REV_BLOCKED_ID = '88888888-8888-4888-8888-888888888888'

export const HARNESS_PREVIEW_DIGEST_COMP =
  'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
export const HARNESS_PREVIEW_DIGEST_BLOCKED =
  'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

export const DEFAULT_HARNESS_SOURCE: OrganizeSourceInput = {
  displayLabel: '2026-04-14 纸质实验本第 12 页（双课题合记）',
  textExcerpt:
    '【主题 A：Ni-Fe 催化】500 ℃ 管式炉煅烧 2 h，−1.40 V 预活化后 LSV 过电位 248 mV。\n' +
    '【主题 B：Cu 电极】1.0 M KOH 电解液下进行析氢极化曲线测试，已完成首轮。\n' +
    '【预约】已预约周四上午 09:30 XRD 2 号机测试 600 ℃ 样品。\n' +
    '【讨论】组会讨论：建议补充 550 ℃ 中间温度点对照并复核颗粒团聚。',
  sourceDetail: {
    sourceId: HARNESS_SOURCE_ID,
    version: 1,
    parentVersion: null,
    note: '扫描自实验本 A-12 页，含 2 个课题的 4 段内容。',
    createdAt: '2026-04-14T08:10:00Z',
    files: [
      {
        localFileId: HARNESS_FILE_LOCAL_ID,
        fileId: HARNESS_FILE_ID,
        state: 'verified',
      },
    ],
    source: {
      kind: 'managed',
      title: '纸质实验本第 12 页',
      files: [
        {
          localFileId: HARNESS_FILE_LOCAL_ID,
          name: 'notebook-p12.jpg',
          bytes: 1_842_300,
          sha256: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
          mediaType: 'image/jpeg',
        },
      ],
    },
  },
  segments: [
    {
      id: 'seg-exp-a',
      label: '片段 1 · 主题 A 实验（Ni-Fe 500 ℃）',
      excerpt: '500 ℃ 管式炉煅烧 2 h，−1.40 V 预活化后 10 mA/cm² 过电位 248 mV。',
      locator: { kind: 'region', page: 1, x: 0.04, y: 0.06, w: 0.92, h: 0.22 },
      status: 'unfiled',
      topicHint: '主题 A · Ni-Fe 析氧催化',
    },
    {
      id: 'seg-exp-b',
      label: '片段 2 · 主题 B 实验（Cu 电极析氢）',
      excerpt: '1.0 M KOH 电解液中完成 Cu 电极首轮析氢极化曲线测试。',
      locator: { kind: 'region', page: 1, x: 0.04, y: 0.30, w: 0.92, h: 0.22 },
      status: 'unfiled',
      topicHint: '主题 B · Cu 析氢筛选',
    },
    {
      id: 'seg-res-xrd',
      label: '片段 3 · 仪器预约（XRD 2 号机）',
      excerpt: '预约周四上午 09:30 XRD 2 号机测试 600 ℃ 煅烧样品（不计入运行次数）。',
      locator: { kind: 'region', page: 1, x: 0.04, y: 0.54, w: 0.92, h: 0.18 },
      status: 'unfiled',
      topicHint: '仪器预约',
    },
    {
      id: 'seg-disc-group',
      label: '片段 4 · 组会讨论（550 ℃ 对照建议）',
      excerpt: '组会讨论：建议补充 550 ℃ 中间温度点对照并安排 BET 比表面积测试。',
      locator: { kind: 'region', page: 1, x: 0.04, y: 0.74, w: 0.92, h: 0.20 },
      status: 'unfiled',
      topicHint: '组会讨论',
    },
  ],
}

export const DEFAULT_HARNESS_TARGETS: readonly OrganizeTargetSummary[] = [
  {
    id: HARNESS_PARENT_RECORD_ID,
    code: 'IN-2026-0414-01',
    title: '纸质本第 12 页待整理合记',
    kind: 'note',
    execution: 'draft',
    version: 2,
    topicLabel: '待整理',
    bodyExcerpt: '来自纸质实验本第 12 页的原始合记条目，待按主题拆分。',
  },
  {
    id: HARNESS_RECORD_B_ID,
    code: 'E-2026-0412-01',
    title: 'Ni-Fe 500 ℃ 预活化基准实验',
    kind: 'experiment',
    execution: 'ended',
    version: 3,
    topicLabel: '主题 A · Ni-Fe 析氧催化',
    bodyExcerpt: '500 ℃ 煅烧样品初测与跨午夜复测记录。',
  },
  {
    id: HARNESS_RECORD_C_ID,
    code: 'E-2026-0413-02',
    title: 'Cu 电极 1.0 M KOH 极化对照',
    kind: 'experiment',
    execution: 'running',
    version: 1,
    topicLabel: '主题 B · Cu 析氢筛选',
    bodyExcerpt: '1.0 M KOH 条件下析氢极化曲线对照组。',
  },
]

export const DEFAULT_HARNESS_REVISIONS: readonly OrganizeRevisionEntry[] = [
  {
    revisionId: HARNESS_REV_COMPENSATION_ID,
    action: 'merge',
    summary: '合并 IN-2026-0414-01 与 E-2026-0412-01（存在后续依赖，需补偿确认）',
    createdAt: '2026-04-14T09:15:00Z',
    baseVersion: 2,
    canUndo: true,
  },
  {
    revisionId: HARNESS_REV_BLOCKED_ID,
    action: 'split',
    summary: '拆分早期测试草稿（已有运行记录阻塞撤销）',
    createdAt: '2026-04-13T17:40:00Z',
    baseVersion: 3,
    canUndo: true,
  },
]

export const DEFAULT_HARNESS_UNDO_IMPACTS: Readonly<Record<string, UndoImpactPreview>> = {
  [HARNESS_REV_COMPENSATION_ID]: {
    revisionId: HARNESS_REV_COMPENSATION_ID,
    preview: HARNESS_PREVIEW_DIGEST_COMP,
    baseVersion: 2,
    targets: [
      {
        id: HARNESS_PARENT_RECORD_ID,
        baseVersion: 2,
        label: 'IN-2026-0414-01 · 纸质本第 12 页待整理合记',
      },
      {
        id: HARNESS_RECORD_B_ID,
        baseVersion: 3,
        label: 'E-2026-0412-01 · Ni-Fe 500 ℃ 预活化基准实验',
      },
    ],
    references: [HARNESS_RECORD_C_ID],
    later: [HARNESS_RECORD_B_ID],
    blocked: [],
    compensationRequired: true,
  },
  [HARNESS_REV_BLOCKED_ID]: {
    revisionId: HARNESS_REV_BLOCKED_ID,
    preview: HARNESS_PREVIEW_DIGEST_BLOCKED,
    baseVersion: 3,
    targets: [
      {
        id: HARNESS_RECORD_B_ID,
        baseVersion: 3,
        label: 'E-2026-0412-01 · Ni-Fe 500 ℃ 预活化基准实验',
      },
    ],
    references: [],
    later: [HARNESS_RECORD_B_ID],
    blocked: ['EXECUTION_RECORDED'],
    compensationRequired: false,
  },
}

// Dev / Playwright mount harness strictly inside web/src/views/organize/.
// Zero /api/ network requests; never imported by web/src/main.tsx.
export function mountOrganizeViewHarness(
  container: HTMLElement,
  options: MountOrganizeHarnessOptions = {},
): {
  log: OrganizeHarnessEventLog
  setState: (patch: Partial<OrganizeHarnessState>) => void
  getState: () => OrganizeHarnessState
  unmount: () => void
} {
  const log: OrganizeHarnessEventLog = {
    commands: [],
    undoImpactRequests: [],
    undoConfirmations: [],
    deferredSegments: [],
    inspectedLocators: [],
    saveRetries: 0,
    conflictInspections: 0,
  }

  let currentState: OrganizeHarnessState = {
    ...(options.organizeKey !== undefined ? { organizeKey: options.organizeKey } : {}),
    source: options.source ?? DEFAULT_HARNESS_SOURCE,
    targetRecords: options.targetRecords ?? DEFAULT_HARNESS_TARGETS,
    revisions: options.revisions ?? DEFAULT_HARNESS_REVISIONS,
    undoImpactsByRevision: options.undoImpactsByRevision ?? DEFAULT_HARNESS_UNDO_IMPACTS,
    ...(options.saveState !== undefined ? { saveState: options.saveState } : {}),
    offline: options.offline ?? false,
    readOnly: options.readOnly ?? false,
  }

  let pushStateToReact: ((next: OrganizeHarnessState) => void) | null = null

  function updateState(patch: Partial<OrganizeHarnessState>) {
    currentState = { ...currentState, ...patch }
    pushStateToReact?.(currentState)
  }

  function Harness() {
    const [state, setReactState] = useState<OrganizeHarnessState>(currentState)
    const [status, setStatus] = useState('ready')

    useEffect(() => {
      pushStateToReact = setReactState
      return () => {
        if (pushStateToReact === setReactState) {
          pushStateToReact = null
        }
      }
    }, [])

    return createElement(
      'main',
      {
        lang: 'zh-CN',
        style: { padding: '12px', maxWidth: '1200px', margin: '0 auto' },
      },
      createElement(OrganizeView, {
        organizeKey: state.organizeKey,
        source: state.source,
        targetRecords: state.targetRecords,
        revisions: state.revisions,
        saveState: state.saveState,
        offline: state.offline,
        readOnly: state.readOnly,
        onExecuteCommand: (command) => {
          log.commands.push(command)
          setStatus(`command:${command.action}:targets=${command.targets.length}`)
        },
        onRequestUndoImpact: (revisionId) => {
          log.undoImpactRequests.push(revisionId)
          setStatus(`undo-impact:${revisionId}`)
          return state.undoImpactsByRevision[revisionId]
        },
        onConfirmUndo: (revisionId, payload) => {
          log.undoConfirmations.push({ revisionId, payload })
          setStatus(
            `undo-confirmed:${revisionId}:comp=${payload.confirmCompensation === true ? 'yes' : 'no'}`,
          )
        },
        onDeferSegment: (segmentId) => {
          log.deferredSegments.push(segmentId)
          setStatus(`deferred:${segmentId}`)
        },
        onInspectLocator: (ref) => {
          log.inspectedLocators.push(ref)
          setStatus(`locate:${ref.locator?.kind ?? 'whole'}`)
        },
        onRetrySave: () => {
          log.saveRetries += 1
          setStatus('retry-save')
        },
        onInspectConflict: () => {
          log.conflictInspections += 1
          setStatus('inspect-conflict')
        },
      }),
      createElement('output', { 'data-testid': 'harness-status' }, status),
    )
  }

  const root: Root = createRoot(container)
  root.render(createElement(StrictMode, null, createElement(Harness)))

  return {
    log,
    setState: updateState,
    getState: () => currentState,
    unmount: () => {
      pushStateToReact = null
      root.unmount()
    },
  }
}
