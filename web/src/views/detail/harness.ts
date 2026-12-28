import { createElement, StrictMode, useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { RecordDetailView } from './RecordDetailView.tsx'
import type {
  CreateRecord,
  DetailRevisionSummary,
  DetailSourceSummary,
  DomainClaimDispute,
  DomainClaimDisputeResolution,
  PatchRecord,
  RecordDetail,
  RestoreRecordPayload,
  SaveState,
  SourceRef,
  VersionConflictResolution,
  VersionConflictState,
} from './types.ts'

export type RecordDetailHarnessEventLog = {
  saves: PatchRecord[]
  saveAsNew: CreateRecord[]
  versionConflictResolutions: VersionConflictResolution[]
  disputeResolutions: DomainClaimDisputeResolution[]
  restores: { revisionId: string; payload: RestoreRecordPayload }[]
  inspectedSources: SourceRef[]
  reloads: number
}

export type RecordDetailHarnessState = {
  record: RecordDetail
  recordKey?: string | number | undefined
  displayCode?: string | undefined
  title?: string | undefined
  topicLabel?: string | undefined
  sources: readonly DetailSourceSummary[]
  revisions: readonly DetailRevisionSummary[]
  disputes: readonly DomainClaimDispute[]
  versionConflict: VersionConflictState | null
  saveState?: SaveState | undefined
  offline: boolean
  readOnly: boolean
}

export type MountRecordDetailHarnessOptions = Partial<RecordDetailHarnessState>

const SOURCE_TEXT_ID = '10000000-0000-4000-a000-000000000001'
const SOURCE_MANAGED_ID = '10000000-0000-4000-a000-000000000002'
const SOURCE_EXTERNAL_ID = '10000000-0000-4000-a000-000000000003'
const RECORD_E018_ID = '20000000-0000-4000-a000-000000000018'
const RECORD_R004_ID = '20000000-0000-4000-a000-000000000004'
const REV_1_ID = '30000000-0000-4000-a000-000000000001'
const REV_2_ID = '30000000-0000-4000-a000-000000000002'
const REV_R1_ID = '30000000-0000-4000-a000-000000000004'
const EVENT_1_ID = '40000000-0000-4000-a000-000000000001'

export const DEFAULT_HARNESS_SOURCES: readonly DetailSourceSummary[] = [
  {
    sourceId: SOURCE_TEXT_ID,
    version: 1,
    kind: 'text',
    title: 'S-01 手写实验本摘录（E-018）',
    excerpt: 'B组阴极预活化电位记作 -1.40 V，恒流保持 10 min 后执行 LSV。',
    createdAt: '2026-04-12T14:20:00Z',
  },
  {
    sourceId: SOURCE_MANAGED_ID,
    version: 1,
    kind: 'managed',
    title: 'S-02 电极外观与标样照片',
    fileNames: ['E018_cathode_front.jpg', 'E018_cell_setup.jpg'],
    createdAt: '2026-04-12T14:25:00Z',
  },
  {
    sourceId: SOURCE_EXTERNAL_ID,
    version: 1,
    kind: 'external',
    title: 'S-03 电化学工作站原始导出日志',
    locator: '电化学工作站-2号机 / D:\\Raw\\20260412_B_group_E018.dta',
    device: 'CHI-760E-02',
    checkedAt: '2026-04-12T15:10:00Z',
  },
]

export const DEFAULT_HARNESS_RECORD_E018: RecordDetail = {
  recordId: RECORD_E018_ID,
  version: 2,
  revisionId: REV_2_ID,
  kind: 'experiment',
  body: 'E-018 B组电解预活化与阻抗测试：1.0 M KOH 体系下开展预活化扫描，等待进一步核对工作站导出电位。',
  sections: {
    purpose: '验证 B组电极在低电位预活化后的析氧过电位稳定性',
    result: '10 mA/cm² 处过电位 246 mV，曲线重合度良好。',
  },
  occurred: {
    localDate: '2026-04-12',
    localTime: '22:15',
    zone: 'Asia/Shanghai',
    precision: 'minute',
  },
  execution: 'planned',
  filing: 'partial',
  sourceRefs: [
    { sourceId: SOURCE_TEXT_ID, version: 1, locator: { kind: 'text', start: 0, end: 24 } },
    { sourceId: SOURCE_MANAGED_ID, version: 1, locator: { kind: 'page', page: 1 } },
    { sourceId: SOURCE_EXTERNAL_ID, version: 1 },
  ],
  relatedIds: [],
  createdAt: '2026-04-12T14:15:00Z',
  modifiedAt: '2026-04-12T15:30:00Z',
  events: [
    {
      id: EVENT_1_ID,
      kind: 'return',
      occurred: {
        localDate: '2026-04-13',
        localTime: '00:40',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      },
      body: '跨午夜复测回传：恒流保持 2 h 后过电位漂移小于 2.5 mV。',
      sourceRefs: [{ sourceId: SOURCE_EXTERNAL_ID, version: 1 }],
      recordedAt: '2026-04-12T16:45:00Z',
    },
  ],
  mergedInto: null,
  mergedIds: [],
}

export const DEFAULT_HARNESS_RECORD_R004: RecordDetail = {
  recordId: RECORD_R004_ID,
  version: 1,
  revisionId: REV_R1_ID,
  kind: 'reservation',
  body: '预约电化学工作站-2号机用于下周 B组补充扫描（尚未确定实际实验日）。',
  sections: {},
  occurred: {
    localDate: null,
    precision: 'unknown',
  },
  execution: 'draft',
  filing: 'unfiled',
  sourceRefs: [],
  relatedIds: [],
  createdAt: '2026-04-13T09:00:00Z',
  modifiedAt: '2026-04-13T09:00:00Z',
  events: [],
  mergedInto: null,
  mergedIds: [],
}

export const DEFAULT_HARNESS_REVISIONS: readonly DetailRevisionSummary[] = [
  {
    revisionId: REV_1_ID,
    version: 1,
    authorLabel: '林研究员',
    reason: '首次录入 E-018 B组电解原始记录',
    createdAt: '2026-04-12T14:15:00Z',
    summary: '建立自由正文与实验目的',
  },
  {
    revisionId: REV_2_ID,
    version: 2,
    authorLabel: '林研究员',
    reason: '补录实测过电位与外部工作站位置引用',
    createdAt: '2026-04-12T15:30:00Z',
    summary: '补充实测结果模块与 S-03 外部引用',
  },
]

export const DEFAULT_HARNESS_DISPUTES: readonly DomainClaimDispute[] = [
  {
    id: 'dispute-b-potential',
    fieldLabel: 'B组阴极电位',
    status: 'open',
    positions: [
      {
        id: 'pos-notebook',
        label: '来源 A：手写实验本',
        value: '-1.40 V',
        sourceLabel: 'S-01 手写实验本摘录（E-018）',
        sourceRef: {
          sourceId: SOURCE_TEXT_ID,
          version: 1,
          locator: { kind: 'text', start: 0, end: 24 },
        },
        excerpt: 'B组阴极预活化电位记作 -1.40 V。',
      },
      {
        id: 'pos-workstation',
        label: '来源 B：电化学工作站导出日志',
        value: '-1.50 V',
        sourceLabel: 'S-03 电化学工作站原始导出日志',
        sourceRef: { sourceId: SOURCE_EXTERNAL_ID, version: 1 },
        excerpt: '导出方法参数头记录设定电位 E = -1.50 V vs. Hg/HgO。',
      },
    ],
  },
]

export const DEFAULT_HARNESS_VERSION_CONFLICT: VersionConflictState = {
  targetId: RECORD_E018_ID,
  baseVersion: 2,
  currentVersion: 3,
  base: {
    body: DEFAULT_HARNESS_RECORD_E018.body,
    sections: { ...DEFAULT_HARNESS_RECORD_E018.sections },
    execution: DEFAULT_HARNESS_RECORD_E018.execution,
    occurred: { ...DEFAULT_HARNESS_RECORD_E018.occurred },
    filing: DEFAULT_HARNESS_RECORD_E018.filing,
  },
  current: {
    body: 'E-018 B组电解预活化与阻抗测试（电脑端同步更新）：补充参比电极校准偏差 +4 mV。',
    sections: {
      purpose: '验证 B组电极在低电位预活化后的析氧过电位稳定性',
      result: '10 mA/cm² 处过电位 244 mV（扣除参比电极校准偏差）。',
      observation: '电极表面析气均匀，未见气泡滞留。',
    },
    execution: 'planned',
    occurred: { ...DEFAULT_HARNESS_RECORD_E018.occurred },
    filing: 'archived',
    modifiedAt: '2026-04-12T17:05:00Z',
    authorLabel: '陈助理（电脑端）',
  },
  actions: ['adopt_server', 'keep_local', 'merge_fields', 'save_as_new'],
}

// Dev / Playwright mount harness strictly inside web/src/views/detail/.
// Zero /api/ network requests; never imported by web/src/main.tsx or bundled into production builds.
export function mountRecordDetailHarness(
  container: HTMLElement,
  options: MountRecordDetailHarnessOptions = {},
): {
  log: RecordDetailHarnessEventLog
  setState: (patch: Partial<RecordDetailHarnessState>) => void
  getState: () => RecordDetailHarnessState
  unmount: () => void
} {
  const log: RecordDetailHarnessEventLog = {
    saves: [],
    saveAsNew: [],
    versionConflictResolutions: [],
    disputeResolutions: [],
    restores: [],
    inspectedSources: [],
    reloads: 0,
  }

  let currentState: RecordDetailHarnessState = {
    record: options.record ?? DEFAULT_HARNESS_RECORD_E018,
    recordKey: options.recordKey ?? 'detail-e018',
    displayCode: options.displayCode ?? 'E-018',
    title: options.title ?? 'E-018 B组电解预活化与阻抗测试',
    topicLabel: options.topicLabel ?? 'Ni-Fe 析氧催化剂筛选',
    sources: options.sources ?? DEFAULT_HARNESS_SOURCES,
    revisions: options.revisions ?? DEFAULT_HARNESS_REVISIONS,
    disputes: options.disputes ?? DEFAULT_HARNESS_DISPUTES,
    versionConflict: options.versionConflict ?? null,
    ...(options.saveState !== undefined ? { saveState: options.saveState } : {}),
    offline: options.offline ?? false,
    readOnly: options.readOnly ?? false,
  }

  let pushState: ((next: RecordDetailHarnessState) => void) | null = null

  function updateState(patch: Partial<RecordDetailHarnessState>) {
    currentState = { ...currentState, ...patch }
    pushState?.(currentState)
  }

  function Harness() {
    const [state, setReactState] = useState<RecordDetailHarnessState>(currentState)
    const [status, setStatus] = useState('ready')

    useEffect(() => {
      pushState = setReactState
      return () => {
        if (pushState === setReactState) {
          pushState = null
        }
      }
    }, [])

    return createElement(
      'main',
      {
        lang: 'zh-CN',
        style: { padding: '12px', maxWidth: '1040px', margin: '0 auto' },
      },
      createElement(
        'div',
        {
          style: {
            display: 'flex',
            flexWrap: 'wrap',
            gap: '8px',
            marginBottom: '12px',
          },
        },
        createElement(
          'button',
          {
            type: 'button',
            onClick: () => {
              updateState({
                record: DEFAULT_HARNESS_RECORD_E018,
                recordKey: 'detail-e018',
                displayCode: 'E-018',
                title: 'E-018 B组电解预活化与阻抗测试',
                sources: DEFAULT_HARNESS_SOURCES,
                revisions: DEFAULT_HARNESS_REVISIONS,
                disputes: DEFAULT_HARNESS_DISPUTES,
                versionConflict: null,
              })
              setStatus('switched:E-018')
            },
          },
          '切换至 E-018',
        ),
        createElement(
          'button',
          {
            type: 'button',
            onClick: () => {
              updateState({
                record: DEFAULT_HARNESS_RECORD_R004,
                recordKey: 'detail-r004',
                displayCode: 'R-004',
                title: 'R-004 电化学工作站-2号机预约',
                sources: [],
                revisions: [],
                disputes: [],
                versionConflict: null,
              })
              setStatus('switched:R-004')
            },
          },
          '切换至 R-004（预约）',
        ),
        createElement(
          'button',
          {
            type: 'button',
            onClick: () => {
              updateState({
                versionConflict: DEFAULT_HARNESS_VERSION_CONFLICT,
                saveState: { state: 'conflict', baseVersion: 2, currentVersion: 3 },
              })
              setStatus('injected:version-conflict')
            },
          },
          '注入三方版本冲突',
        ),
        createElement(
          'button',
          {
            type: 'button',
            onClick: () => {
              updateState({
                versionConflict: {
                  targetId: state.record.recordId,
                  baseVersion: state.record.version,
                  currentVersion: null,
                  base: null,
                  current: null,
                },
              })
              setStatus('injected:malformed-conflict')
            },
          },
          '注入畸形冲突载荷',
        ),
      ),
      createElement(RecordDetailView, {
        record: state.record,
        recordKey: state.recordKey,
        displayCode: state.displayCode,
        title: state.title,
        topicLabel: state.topicLabel,
        sources: state.sources,
        revisions: state.revisions,
        disputes: state.disputes,
        versionConflict: state.versionConflict,
        saveState: state.saveState,
        offline: state.offline,
        readOnly: state.readOnly,
        onSaveRecord: (patch) => {
          log.saves.push(patch)
          const nextVersion = Math.max(state.record.version, patch.baseVersion) + 1
          const nextRecord: RecordDetail = {
            ...state.record,
            version: nextVersion,
            revisionId: `30000000-0000-4000-a000-${String(nextVersion).padStart(12, '0')}`,
            ...(patch.changes.body !== undefined ? { body: patch.changes.body } : {}),
            ...(patch.changes.execution !== undefined
              ? { execution: patch.changes.execution }
              : {}),
            ...(patch.changes.occurred !== undefined
              ? { occurred: patch.changes.occurred }
              : {}),
            ...(patch.changes.filing !== undefined ? { filing: patch.changes.filing } : {}),
            sections: patch.changes.sections
              ? { ...state.record.sections, ...patch.changes.sections }
              : state.record.sections,
            events: patch.changes.event
              ? [
                  ...state.record.events,
                  {
                    ...patch.changes.event,
                    id: `40000000-0000-4000-a000-${String(state.record.events.length + 2).padStart(12, '0')}`,
                    recordedAt: '2026-04-13T10:00:00Z',
                  },
                ]
              : state.record.events,
            modifiedAt: '2026-04-13T10:00:00Z',
          }
          updateState({
            record: nextRecord,
            versionConflict: null,
            saveState: { state: 'synced' },
          })
          setStatus(`saved:v${nextVersion}`)
          return nextRecord
        },
        onSaveAsNewRecord: (payload) => {
          log.saveAsNew.push(payload)
          setStatus(`save-as-new:${payload.kind}`)
        },
        onReloadRecord: () => {
          log.reloads += 1
          setStatus(`reloaded:${log.reloads}`)
        },
        onResolveVersionConflict: (resolution) => {
          log.versionConflictResolutions.push(resolution)
          if (resolution.strategy === 'adopt_server') {
            updateState({ versionConflict: null, saveState: { state: 'synced' } })
          }
          setStatus(`conflict-resolved:${resolution.strategy}`)
        },
        onResolveDispute: (resolution) => {
          log.disputeResolutions.push(resolution)
          const nextDisputes = state.disputes.map((item) => {
            if (item.id !== resolution.disputeId) return item
            if (resolution.action === 'defer') {
              return { ...item, status: 'deferred' as const }
            }
            return {
              ...item,
              status: 'resolved' as const,
              resolvedValue: resolution.resolvedValue,
              resolutionReason: resolution.reason,
            }
          })
          updateState({ disputes: nextDisputes })
          setStatus(`dispute:${resolution.disputeId}:${resolution.action}`)
        },
        onRestoreRevision: (revisionId, payload) => {
          log.restores.push({ revisionId, payload })
          setStatus(`restore:${revisionId}:base=v${payload.baseVersion}`)
        },
        onInspectSource: (ref) => {
          log.inspectedSources.push(ref)
          setStatus(`inspect-source:${ref.sourceId}:v${ref.version}`)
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
      pushState = null
      root.unmount()
    },
  }
}
