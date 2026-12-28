import { createElement, StrictMode, useEffect, useState, type CSSProperties } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Check } from '@sinclair/typebox/value'
import { folderCommand, type Folder, type FolderCommand } from '../../../../contracts/catalog.ts'
import type { SaveState } from '../../../../contracts/core.ts'
import type { PinnedViewItem } from '../../ui/index.ts'
import { LibraryView } from './LibraryView.tsx'
import { cloneFolderCommand } from './library-state.ts'
import type {
  CreateRecordFromSmartViewCommand,
  ExperimentTableColumnDef,
  LibraryRecordFieldCell,
  SmartViewDepartureNotice,
  SmartViewItem,
  SmartViewPresentation,
} from './smart-view-state.ts'
import type {
  LibraryFolderItem,
  LibraryRecordItem,
  LibraryReturnState,
  RecentLocationItem,
} from './types.ts'

export const HARNESS_SMART_VIEW_IDS = {
  malicPh25: 'sv-malic-ph25',
  malicSeriesAll: 'sv-malic-series-all',
} as const

export const HARNESS_FOLDER_IDS = {
  malicProject: '11111111-1111-4111-8111-111111111101',
  weeklyFolder: '11111111-1111-4111-8111-111111111102',
  electrolysisSeries: '11111111-1111-4111-8111-111111111103',
  pendingQuantTag: '11111111-1111-4111-8111-111111111104',
} as const

export const HARNESS_RECORD_IDS = {
  e017: '22222222-2222-4222-8222-222222222201',
  e018: '22222222-2222-4222-8222-222222222202',
  e019: '22222222-2222-4222-8222-222222222203',
  n004: '22222222-2222-4222-8222-222222222204',
  r001: '22222222-2222-4222-8222-222222222205',
} as const

export const HARNESS_RUN_IDS = {
  e017: '33333333-3333-4333-8333-333333333301',
  e018: '33333333-3333-4333-8333-333333333302',
  e019: '33333333-3333-4333-8333-333333333303',
} as const

export function createDefaultHarnessFolders(): LibraryFolderItem[] {
  return [
    {
      id: HARNESS_FOLDER_IDS.malicProject,
      kind: 'project',
      label: '苹果酸筛选',
      version: 2,
      recordIds: [HARNESS_RECORD_IDS.e017, HARNESS_RECORD_IDS.e018, HARNESS_RECORD_IDS.e019],
      removed: false,
      pinned: true,
    },
    {
      id: HARNESS_FOLDER_IDS.weeklyFolder,
      kind: 'folder',
      label: '本周复核',
      version: 1,
      recordIds: [HARNESS_RECORD_IDS.e018, HARNESS_RECORD_IDS.n004],
      removed: false,
      pinned: true,
    },
    {
      id: HARNESS_FOLDER_IDS.electrolysisSeries,
      kind: 'series',
      label: '电解系列 A',
      version: 3,
      recordIds: [HARNESS_RECORD_IDS.e017, HARNESS_RECORD_IDS.e019],
      removed: false,
    },
    {
      id: HARNESS_FOLDER_IDS.pendingQuantTag,
      kind: 'tag',
      label: '待定量',
      version: 1,
      recordIds: [HARNESS_RECORD_IDS.e019],
      removed: false,
    },
  ]
}

export function createDefaultHarnessRecords(): LibraryRecordItem[] {
  return [
    {
      id: HARNESS_RECORD_IDS.e017,
      code: 'E-017',
      title: '苹果酸 pH 1.5 电解对照（A 组）',
      summary: '电极 T-17（来自 P-06），−1.40 V vs Ag/AgCl 恒电位 3 h，取样 L-17 待检测。',
      kind: 'experiment',
      execution: 'ended',
      filing: 'archived',
      occurred: { localDate: '2026-12-22', precision: 'day' },
      folderIds: [HARNESS_FOLDER_IDS.malicProject, HARNESS_FOLDER_IDS.electrolysisSeries],
      folderLabels: ['苹果酸筛选', '电解系列 A'],
      runId: HARNESS_RUN_IDS.e017,
      updatedAt: '2026-12-22 18:10',
      sourceCount: 2,
    },
    {
      id: HARNESS_RECORD_IDS.e018,
      code: 'E-018',
      title: '苹果酸 pH 2.5 电解（B 组）',
      summary: '电极 T-18，取样 L-18 核磁目录 NMR_L18/1/fid 已登记位置，核对电位 −1.40 V。',
      kind: 'experiment',
      execution: 'ended',
      filing: 'partial',
      occurred: {
        localDate: '2026-12-22',
        localTime: '14:30',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      },
      folderIds: [HARNESS_FOLDER_IDS.malicProject, HARNESS_FOLDER_IDS.weeklyFolder],
      folderLabels: ['苹果酸筛选', '本周复核'],
      runId: HARNESS_RUN_IDS.e018,
      updatedAt: '2026-12-23 09:40',
      sourceCount: 3,
      hasExternalOnly: true,
    },
    {
      id: HARNESS_RECORD_IDS.e019,
      code: 'E-019',
      title: '苹果酸 pH 4.2 电解（C 组）',
      summary: '电极 T-19，−1.40 V vs Ag/AgCl，取样 L-19 待定量。',
      kind: 'experiment',
      execution: 'running',
      filing: 'archived',
      occurred: { localDate: '2026-12-22', precision: 'day' },
      folderIds: [
        HARNESS_FOLDER_IDS.malicProject,
        HARNESS_FOLDER_IDS.electrolysisSeries,
        HARNESS_FOLDER_IDS.pendingQuantTag,
      ],
      folderLabels: ['苹果酸筛选', '电解系列 A', '待定量'],
      runId: HARNESS_RUN_IDS.e019,
      updatedAt: '2026-12-22 19:05',
      sourceCount: 1,
    },
    {
      id: HARNESS_RECORD_IDS.n004,
      code: 'N-004',
      title: '阴极气泡现象快记与纸本原图',
      summary: '来自 12 月 22 日纸本页原图（尚未转写），可按文件名和缩略图找回。',
      kind: 'note',
      execution: 'draft',
      filing: 'unfiled',
      occurred: { localDate: null, precision: 'unknown' },
      folderIds: [HARNESS_FOLDER_IDS.weeklyFolder],
      folderLabels: ['本周复核'],
      updatedAt: '2026-12-22 21:15',
      sourceCount: 1,
      hasUntranscribedImage: true,
    },
    {
      id: HARNESS_RECORD_IDS.r001,
      code: 'R-001',
      title: '核磁机时预约（不计入运行）',
      summary: '预约 12 月 23 日上午测试 L-17、L-18、L-19，仅作排期事务。',
      kind: 'reservation',
      execution: 'planned',
      filing: 'unfiled',
      occurred: { localDate: '2026-12-23', localTime: '09:00', precision: 'minute' },
      folderIds: [],
      folderLabels: [],
      updatedAt: '2026-12-22 16:00',
      sourceCount: 0,
    },
  ]
}

export function createDefaultHarnessPinnedViews(): PinnedViewItem[] {
  return [{ id: 'view-malic-ph25', label: '苹果酸 pH 2.5 筛选' }]
}

export function createDefaultHarnessRecentLocations(): RecentLocationItem[] {
  return [
    {
      id: HARNESS_RECORD_IDS.e018,
      label: 'E-018 · 苹果酸 pH 2.5 电解（B 组）',
      subtitle: '上次查看电位核对与回传文件',
      kind: 'record',
      visitedAt: '10 分钟前',
    },
    {
      id: HARNESS_FOLDER_IDS.malicProject,
      label: '课题：苹果酸筛选',
      subtitle: '3 条成员记录',
      kind: 'folder',
      visitedAt: '昨天 21:30',
    },
    {
      id: 'day-2026-12-22',
      label: '2026-12-22 每日记录',
      subtitle: '3 次电解与 1 条预约',
      kind: 'calendar',
      visitedAt: '昨天 18:45',
    },
    {
      id: 'find-malic-ph25',
      label: '查找：苹果酸 pH 2.5',
      subtitle: '命中 B 组与核磁目录',
      kind: 'find',
      visitedAt: '前天 15:20',
    },
  ]
}

export function createG13HarnessExperimentColumns(): ExperimentTableColumnDef[] {
  return [
    { key: 'ph', label: 'pH' },
    { key: 'byproduct_yield', label: '副产物收率', unit: '%' },
    { key: 'faradaic_eff', label: '法拉第效率', unit: '%' },
    { key: 'electrode', label: '工作电极' },
    { key: 'potential', label: '恒电位', unit: 'V vs Ag/AgCl' },
    { key: 'duration', label: '电解时长', unit: 'h' },
  ]
}

export function createG13HarnessRecords(): LibraryRecordItem[] {
  const base = createDefaultHarnessRecords()
  return base.map((record) => {
    if (record.id === HARNESS_RECORD_IDS.e017) {
      return {
        ...record,
        fields: [
          { key: 'ph', label: 'pH', value: '1.5', status: 'confirmed' },
          { key: 'byproduct_yield', label: '副产物收率', value: '0', unit: '%', status: 'confirmed' },
          { key: 'faradaic_eff', label: '法拉第效率', value: '62.4', unit: '%', status: 'confirmed' },
          { key: 'electrode', label: '工作电极', value: 'T-17', status: 'confirmed' },
          { key: 'potential', label: '恒电位', value: '−1.40', unit: 'V vs Ag/AgCl', status: 'confirmed' },
          { key: 'duration', label: '电解时长', value: '3', unit: 'h', status: 'confirmed' },
        ],
      }
    }
    if (record.id === HARNESS_RECORD_IDS.e018) {
      return {
        ...record,
        fields: [
          { key: 'ph', label: 'pH', value: '2.5', status: 'confirmed' },
          { key: 'byproduct_yield', label: '副产物收率', value: null, unit: '%', status: 'not_detected' },
          { key: 'faradaic_eff', label: '法拉第效率', value: '78.2', unit: '%', status: 'disputed', note: '待复核峰积分' },
          { key: 'electrode', label: '工作电极', value: 'T-18', status: 'confirmed' },
          { key: 'potential', label: '恒电位', value: '−1.40', unit: 'V vs Ag/AgCl', status: 'confirmed' },
          { key: 'duration', label: '电解时长', value: '3', unit: 'h', status: 'confirmed' },
        ],
      }
    }
    if (record.id === HARNESS_RECORD_IDS.e019) {
      return {
        ...record,
        fields: [
          { key: 'ph', label: 'pH', value: '4.2', status: 'confirmed' },
          { key: 'byproduct_yield', label: '副产物收率', value: '<0.05', unit: '%', status: 'below_loq' },
          { key: 'faradaic_eff', label: '法拉第效率', value: '75.0', unit: '%', status: 'planned' },
          { key: 'electrode', label: '工作电极', value: 'T-19', status: 'confirmed' },
          { key: 'potential', label: '恒电位', value: '−1.40', unit: 'V vs Ag/AgCl', status: 'confirmed' },
          { key: 'duration', label: '电解时长', value: '3', unit: 'h', status: 'confirmed' },
        ],
      }
    }
    return record
  })
}

export function createG13HarnessSmartViews(): SmartViewItem[] {
  return [
    {
      id: HARNESS_SMART_VIEW_IDS.malicPh25,
      label: '苹果酸 pH 2.5 筛选',
      version: 1,
      query: '苹果酸 pH 2.5',
      mode: 'smart',
      pinned: false,
      conditions: [
        {
          id: 'cond-project-malic',
          kind: 'project',
          label: '课题：苹果酸筛选',
          value: '苹果酸筛选',
          targetId: HARNESS_FOLDER_IDS.malicProject,
          role: 'attribution',
          explanation: '限定在苹果酸筛选课题下',
          removable: true,
        },
        {
          id: 'cond-kind-exp',
          kind: 'record_kind',
          label: '类型：实验',
          value: 'experiment',
          role: 'attribution',
          removable: true,
        },
        {
          id: 'cond-ph-25',
          kind: 'field_equals',
          fieldKey: 'ph',
          label: 'pH = 2.5',
          value: '2.5',
          role: 'result_threshold',
          explanation: '仅筛选已确认 pH 为 2.5 的实测记录',
          removable: true,
        },
      ],
    },
    {
      id: HARNESS_SMART_VIEW_IDS.malicSeriesAll,
      label: '苹果酸对照实验表',
      version: 1,
      query: '苹果酸筛选 实验',
      mode: 'smart',
      pinned: true,
      conditions: [
        {
          id: 'cond-series-project',
          kind: 'project',
          label: '课题：苹果酸筛选',
          value: '苹果酸筛选',
          targetId: HARNESS_FOLDER_IDS.malicProject,
          role: 'attribution',
          removable: true,
        },
        {
          id: 'cond-series-kind',
          kind: 'record_kind',
          label: '类型：实验',
          value: 'experiment',
          role: 'attribution',
          removable: true,
        },
      ],
    },
  ]
}

function syncRecordFolderLinks(
  records: readonly LibraryRecordItem[],
  folders: readonly LibraryFolderItem[],
): LibraryRecordItem[] {
  const activeFolders = folders.filter((entry) => !entry.removed)
  return records.map((record) => {
    const matched = activeFolders.filter((entry) => entry.recordIds.includes(record.id))
    return {
      ...record,
      folderIds: matched.map((entry) => entry.id),
      folderLabels: matched.map((entry) => entry.label),
    }
  })
}

export function applyHarnessFolderCommand(
  folders: readonly LibraryFolderItem[],
  records: readonly LibraryRecordItem[],
  cmd: FolderCommand,
  nextCreateSeq: number,
): { folders: LibraryFolderItem[]; records: LibraryRecordItem[]; mutated: Folder } {
  if (!Check(folderCommand, cmd)) {
    throw { code: 'INVALID_INPUT' }
  }

  if (cmd.action === 'create') {
    const suffix = String(nextCreateSeq).padStart(12, '0')
    const created: LibraryFolderItem = {
      id: `44444444-4444-4444-8444-${suffix}`,
      kind: cmd.kind,
      label: cmd.label,
      version: 1,
      recordIds: [],
      removed: false,
    }
    const nextFolders = [...folders, created]
    return {
      folders: nextFolders,
      records: syncRecordFolderLinks(records, nextFolders),
      mutated: created,
    }
  }

  const index = folders.findIndex((entry) => entry.id === cmd.id)
  if (index === -1) {
    throw { code: 'NOT_FOUND' }
  }
  const existing = folders[index]!
  if (existing.removed) {
    throw { code: 'NOT_FOUND' }
  }
  if (existing.version !== cmd.baseVersion) {
    throw { code: 'VERSION_CONFLICT' }
  }

  let updated: LibraryFolderItem
  if (cmd.action === 'link') {
    const merged = Array.from(new Set([...existing.recordIds, ...cmd.recordIds]))
    updated = {
      ...existing,
      version: existing.version + 1,
      recordIds: merged,
    }
  } else if (cmd.action === 'unlink') {
    const removeSet = new Set(cmd.recordIds)
    updated = {
      ...existing,
      version: existing.version + 1,
      recordIds: existing.recordIds.filter((rid) => !removeSet.has(rid)),
    }
  } else {
    updated = {
      ...existing,
      version: existing.version + 1,
      recordIds: [],
      removed: true,
      pinned: false,
    }
  }

  const nextFolders = folders.map((entry, idx) => (idx === index ? updated : entry))
  const { pinned: _pinned, ...contractMutated } = updated
  return {
    folders: nextFolders,
    records: syncRecordFolderLinks(records, nextFolders),
    mutated: contractMutated,
  }
}

export type LibraryHarnessEventLog = {
  commands: FolderCommand[]
  openedRecords: { recordId: string; returnState: LibraryReturnState }[]
  selectedFolders: { folderId: string | null; returnState: LibraryReturnState }[]
  openedRecent: { item: RecentLocationItem; returnState: LibraryReturnState }[]
  openedPinnedViews: { viewId: string; returnState: LibraryReturnState }[]
  pinToggles: { folderId: string; nextPinned: boolean }[]
  selectedSmartViews: { viewId: string | null; returnState: LibraryReturnState }[]
  smartViewPins: { viewId: string; nextPinned: boolean; baseVersion: number }[]
  removedSmartViewConditions: { viewId: string; conditionId: string; baseVersion: number }[]
  updatedSmartViewColumns: {
    viewId: string
    visibleColumnKeys: readonly string[]
    showCommonColumns: boolean
    baseVersion: number
  }[]
  createdRecordsFromSmartView: CreateRecordFromSmartViewCommand[]
  openedSmartViewsInFind: { viewId: string; mode: 'smart' | 'literal' }[]
}

export type LibraryHarnessState = {
  libraryKey?: string | number | null | undefined
  folders: LibraryFolderItem[]
  records: LibraryRecordItem[]
  recentLocations: RecentLocationItem[]
  pinnedViews: PinnedViewItem[]
  smartViews?: SmartViewItem[] | undefined
  selectedSmartViewId?: string | null | undefined
  experimentColumns?: ExperimentTableColumnDef[] | undefined
  enableExperimentTable?: boolean | undefined
  initialPresentation?: SmartViewPresentation | undefined
  departureNotice?: SmartViewDepartureNotice | null | undefined
  saveState?: SaveState | undefined
  initialReturnState?: Partial<LibraryReturnState> | undefined
  omitMutations: boolean
  simulateNextErrorCode?: string | null | undefined
  simulateNextMutationResult?: { hasValue: boolean; value: unknown } | null | undefined
  simulateNextCommandTamper?:
    | {
        mutateFields?: Record<string, unknown> | undefined
        replaceRecordIds?: readonly string[] | undefined
        returnValue: unknown
      }
    | null
    | undefined
  simulatedDelayMs: number
}

export type MountLibraryHarnessOptions = Partial<LibraryHarnessState>

// Synthetic StrictMode mount harness strictly inside web/src/views/library/.
// Zero /api/ or network requests; never bundled into production main.tsx.
export function mountLibraryViewHarness(
  container: HTMLElement,
  options: MountLibraryHarnessOptions = {},
): {
  log: LibraryHarnessEventLog
  setState: (patch: Partial<LibraryHarnessState>) => void
  getState: () => LibraryHarnessState
  editRecordField: (
    recordId: string,
    fieldKey: string,
    patch: Partial<Omit<LibraryRecordFieldCell, 'key'>>,
  ) => void
  unmount: () => void
} {
  const log: LibraryHarnessEventLog = {
    commands: [],
    openedRecords: [],
    selectedFolders: [],
    openedRecent: [],
    openedPinnedViews: [],
    pinToggles: [],
    selectedSmartViews: [],
    smartViewPins: [],
    removedSmartViewConditions: [],
    updatedSmartViewColumns: [],
    createdRecordsFromSmartView: [],
    openedSmartViewsInFind: [],
  }

  let currentState: LibraryHarnessState = {
    ...(options.libraryKey !== undefined ? { libraryKey: options.libraryKey } : {}),
    folders: options.folders ?? createDefaultHarnessFolders(),
    records: options.records ?? createDefaultHarnessRecords(),
    recentLocations: options.recentLocations ?? createDefaultHarnessRecentLocations(),
    pinnedViews: options.pinnedViews ?? createDefaultHarnessPinnedViews(),
    ...(options.smartViews !== undefined ? { smartViews: options.smartViews } : {}),
    ...(options.selectedSmartViewId !== undefined
      ? { selectedSmartViewId: options.selectedSmartViewId }
      : {}),
    ...(options.experimentColumns !== undefined
      ? { experimentColumns: options.experimentColumns }
      : {}),
    ...(options.enableExperimentTable !== undefined
      ? { enableExperimentTable: options.enableExperimentTable }
      : {}),
    ...(options.initialPresentation !== undefined
      ? { initialPresentation: options.initialPresentation }
      : {}),
    ...(options.departureNotice !== undefined ? { departureNotice: options.departureNotice } : {}),
    ...(options.saveState !== undefined ? { saveState: options.saveState } : {}),
    ...(options.initialReturnState !== undefined
      ? { initialReturnState: options.initialReturnState }
      : {}),
    omitMutations: options.omitMutations ?? false,
    ...(options.simulateNextErrorCode !== undefined
      ? { simulateNextErrorCode: options.simulateNextErrorCode }
      : {}),
    ...(options.simulateNextMutationResult !== undefined
      ? { simulateNextMutationResult: options.simulateNextMutationResult }
      : {}),
    ...(options.simulateNextCommandTamper !== undefined
      ? { simulateNextCommandTamper: options.simulateNextCommandTamper }
      : {}),
    simulatedDelayMs: options.simulatedDelayMs ?? 0,
  }

  let pushStateToReact: ((next: LibraryHarnessState) => void) | null = null
  let unmounted = false
  let createSeq = 1
  let createdRecordSeq = 1

  function updateState(patch: Partial<LibraryHarnessState>) {
    currentState = { ...currentState, ...patch }
    pushStateToReact?.(currentState)
  }

  function editRecordField(
    recordId: string,
    fieldKey: string,
    patch: Partial<Omit<LibraryRecordFieldCell, 'key'>>,
  ) {
    const nextRecords = currentState.records.map((record) => {
      if (record.id !== recordId) return record
      const existing = record.fields ?? []
      const hasField = existing.some((cell) => cell.key === fieldKey)
      const nextFields: LibraryRecordFieldCell[] = hasField
        ? existing.map((cell) => (cell.key === fieldKey ? { ...cell, ...patch } : cell))
        : [
            ...existing,
            {
              key: fieldKey,
              label: patch.label ?? fieldKey,
              value: patch.value ?? null,
              ...(patch.unit !== undefined ? { unit: patch.unit } : {}),
              ...(patch.status !== undefined ? { status: patch.status } : {}),
            },
          ]
      return {
        ...record,
        fields: nextFields,
      }
    })
    updateState({ records: nextRecords })
  }

  async function runCommand(cmd: FolderCommand): Promise<Folder> {
    log.commands.push(cloneFolderCommand(cmd))

    const delay = currentState.simulatedDelayMs
    if (Number.isFinite(delay) && delay > 0) {
      await new Promise<void>((resolve) => {
        window.setTimeout(resolve, delay)
      })
    }

    if (unmounted) {
      throw { code: 'TEMPORARY_FAILURE' }
    }

    if (currentState.simulateNextErrorCode) {
      const code = currentState.simulateNextErrorCode
      updateState({ simulateNextErrorCode: null })
      throw { code }
    }

    if (currentState.simulateNextCommandTamper) {
      const tamper = currentState.simulateNextCommandTamper
      updateState({ simulateNextCommandTamper: null })
      if (tamper.mutateFields) {
        Object.assign(cmd as Record<string, unknown>, tamper.mutateFields)
      }
      if (tamper.replaceRecordIds && 'recordIds' in cmd && Array.isArray(cmd.recordIds)) {
        cmd.recordIds.splice(0, cmd.recordIds.length, ...tamper.replaceRecordIds)
      }
      return tamper.returnValue as Folder
    }

    if (currentState.simulateNextMutationResult?.hasValue) {
      const fakeValue = currentState.simulateNextMutationResult.value
      updateState({ simulateNextMutationResult: null })
      return fakeValue as Folder
    }

    const applied = applyHarnessFolderCommand(
      currentState.folders,
      currentState.records,
      cmd,
      createSeq,
    )
    if (cmd.action === 'create') {
      createSeq += 1
    }
    updateState({
      folders: applied.folders,
      records: applied.records,
    })
    return applied.mutated
  }

  function Harness() {
    const [state, setReactState] = useState<LibraryHarnessState>(currentState)
    const [status, setStatus] = useState('ready')

    useEffect(() => {
      pushStateToReact = setReactState
      return () => {
        if (pushStateToReact === setReactState) {
          pushStateToReact = null
        }
      }
    }, [])

    const mainStyle: CSSProperties = {
      padding: '16px',
      maxWidth: '1240px',
      margin: '0 auto',
    }

    function formatHarnessResultStatus(prefix: string, value: unknown): string {
      try {
        if (value && typeof value === 'object') {
          const labelDesc = Object.getOwnPropertyDescriptor(value, 'label')
          if (labelDesc && 'value' in labelDesc && typeof labelDesc.value === 'string') {
            const versionDesc = Object.getOwnPropertyDescriptor(value, 'version')
            if (
              prefix !== 'created' &&
              versionDesc &&
              'value' in versionDesc &&
              typeof versionDesc.value === 'number'
            ) {
              return `${prefix}:${labelDesc.value}:v${versionDesc.value}`
            }
            return `${prefix}:${labelDesc.value}`
          }
        }
      } catch {
        return `${prefix}:raw`
      }
      return `${prefix}:raw`
    }

    const mutationProps = state.omitMutations
      ? {}
      : {
          onCreateFolder: async (cmd: FolderCommand) => {
            const mutated = await runCommand(cmd)
            setStatus(formatHarnessResultStatus('created', mutated))
            return mutated
          },
          onLinkRecords: async (cmd: FolderCommand) => {
            const mutated = await runCommand(cmd)
            setStatus(formatHarnessResultStatus('linked', mutated))
            return mutated
          },
          onUnlinkRecord: async (cmd: FolderCommand) => {
            const mutated = await runCommand(cmd)
            setStatus(formatHarnessResultStatus('unlinked', mutated))
            return mutated
          },
          onRemoveFolder: async (cmd: FolderCommand) => {
            const mutated = await runCommand(cmd)
            setStatus(formatHarnessResultStatus('removed', mutated))
            return mutated
          },
          onTogglePinFolder: async (folderId: string, nextPinned: boolean) => {
            log.pinToggles.push({ folderId, nextPinned })
            updateState({
              folders: currentState.folders.map((entry) =>
                entry.id === folderId ? { ...entry, pinned: nextPinned } : entry,
              ),
            })
            setStatus(`pin:${folderId}:${String(nextPinned)}`)
          },
        }

    const hasSmartViewProps =
      state.smartViews !== undefined ||
      state.experimentColumns !== undefined ||
      state.enableExperimentTable !== undefined ||
      state.departureNotice !== undefined ||
      state.selectedSmartViewId !== undefined

    const smartViewProps = hasSmartViewProps
      ? {
          ...(state.smartViews !== undefined ? { smartViews: state.smartViews } : {}),
          ...(state.selectedSmartViewId !== undefined
            ? { selectedSmartViewId: state.selectedSmartViewId }
            : {}),
          ...(state.experimentColumns !== undefined
            ? { experimentColumns: state.experimentColumns }
            : {}),
          ...(state.enableExperimentTable !== undefined
            ? { enableExperimentTable: state.enableExperimentTable }
            : {}),
          ...(state.initialPresentation !== undefined
            ? { initialPresentation: state.initialPresentation }
            : {}),
          ...(state.departureNotice !== undefined
            ? {
                departureNotice: state.departureNotice,
                onDismissDepartureNotice: () => {
                  updateState({ departureNotice: null })
                  setStatus('departure-dismissed')
                },
              }
            : {}),
          onSelectSmartView: (viewId: string | null, returnState: LibraryReturnState) => {
            log.selectedSmartViews.push({ viewId, returnState })
            if (currentState.selectedSmartViewId !== undefined) {
              updateState({ selectedSmartViewId: viewId })
            }
            setStatus(`smart-view:${viewId ?? 'none'}`)
          },
          ...(state.omitMutations
            ? {}
            : {
                onTogglePinSmartView: async (
                  viewId: string,
                  nextPinned: boolean,
                  baseVersion: number,
                ) => {
                  log.smartViewPins.push({ viewId, nextPinned, baseVersion })
                  const list = currentState.smartViews ?? []
                  const existing = list.find((v) => v.id === viewId)
                  if (!existing || existing.version !== baseVersion) {
                    throw { code: 'VERSION_CONFLICT' }
                  }
                  const updated: SmartViewItem = {
                    ...existing,
                    version: existing.version + 1,
                    pinned: nextPinned,
                  }
                  updateState({
                    smartViews: list.map((v) => (v.id === viewId ? updated : v)),
                  })
                  setStatus(`sv-pin:${viewId}:${String(nextPinned)}:v${updated.version}`)
                  return updated
                },
                onRemoveSmartViewCondition: async (
                  viewId: string,
                  conditionId: string,
                  baseVersion: number,
                ) => {
                  log.removedSmartViewConditions.push({ viewId, conditionId, baseVersion })
                  const list = currentState.smartViews ?? []
                  const existing = list.find((v) => v.id === viewId)
                  if (!existing || existing.version !== baseVersion) {
                    throw { code: 'VERSION_CONFLICT' }
                  }
                  const updated: SmartViewItem = {
                    ...existing,
                    version: existing.version + 1,
                    conditions: existing.conditions.filter((c) => c.id !== conditionId),
                  }
                  updateState({
                    smartViews: list.map((v) => (v.id === viewId ? updated : v)),
                  })
                  setStatus(`sv-remove-cond:${viewId}:${conditionId}:v${updated.version}`)
                  return updated
                },
                onUpdateSmartViewColumns: async (
                  viewId: string,
                  visibleColumnKeys: readonly string[],
                  showCommonColumns: boolean,
                  baseVersion: number,
                ) => {
                  log.updatedSmartViewColumns.push({
                    viewId,
                    visibleColumnKeys: [...visibleColumnKeys],
                    showCommonColumns,
                    baseVersion,
                  })
                  const list = currentState.smartViews ?? []
                  const existing = list.find((v) => v.id === viewId)
                  if (!existing || existing.version !== baseVersion) {
                    throw { code: 'VERSION_CONFLICT' }
                  }
                  const updated: SmartViewItem = {
                    ...existing,
                    version: existing.version + 1,
                    visibleColumnKeys: [...visibleColumnKeys],
                    showCommonColumns,
                  }
                  updateState({
                    smartViews: list.map((v) => (v.id === viewId ? updated : v)),
                  })
                  setStatus(`sv-cols:${viewId}:v${updated.version}`)
                  return updated
                },
                onCreateRecordFromSmartView: async (cmd: CreateRecordFromSmartViewCommand) => {
                  log.createdRecordsFromSmartView.push({
                    viewId: cmd.viewId,
                    viewVersion: cmd.viewVersion,
                    folderIds: [...cmd.folderIds],
                    ...(cmd.recordKind !== undefined ? { recordKind: cmd.recordKind } : {}),
                  })
                  const suffix = String(createdRecordSeq).padStart(12, '0')
                  const newId = `66666666-6666-4666-8666-${suffix}`
                  const newCode = `E-NEW-${createdRecordSeq}`
                  createdRecordSeq += 1
                  const nextFolders = currentState.folders.map((folder) =>
                    cmd.folderIds.includes(folder.id) && !folder.removed
                      ? { ...folder, recordIds: [...folder.recordIds, newId] }
                      : folder,
                  )
                  const newRecord: LibraryRecordItem = {
                    id: newId,
                    code: newCode,
                    title: `新建空白记录（来自视图 ${cmd.viewId}）`,
                    kind: cmd.recordKind ?? 'experiment',
                    execution: 'draft',
                    filing: 'unfiled',
                    occurred: { localDate: '2026-12-24', precision: 'day' },
                    folderIds: [...cmd.folderIds],
                    folderLabels: nextFolders
                      .filter((f) => cmd.folderIds.includes(f.id))
                      .map((f) => f.label),
                    updatedAt: '2026-12-24 10:00',
                    sourceCount: 0,
                  }
                  updateState({
                    folders: nextFolders,
                    records: syncRecordFolderLinks([...currentState.records, newRecord], nextFolders),
                  })
                  setStatus(`sv-created-record:${newCode}`)
                },
                onOpenSmartViewInFind: (view: SmartViewItem, mode: 'smart' | 'literal') => {
                  log.openedSmartViewsInFind.push({ viewId: view.id, mode })
                  setStatus(`sv-find:${view.id}:${mode}`)
                },
              }),
        }
      : {}

    return createElement(
      'main',
      { lang: 'zh-CN', style: mainStyle },
      createElement(LibraryView, {
        libraryKey: state.libraryKey,
        folders: state.folders,
        records: state.records,
        recentLocations: state.recentLocations,
        pinnedViews: state.pinnedViews,
        saveState: state.saveState,
        initialReturnState: state.initialReturnState,
        onSelectFolder: (folderId, returnState) => {
          log.selectedFolders.push({ folderId, returnState })
          if (currentState.selectedSmartViewId !== undefined && currentState.selectedSmartViewId !== null) {
            updateState({ selectedSmartViewId: null })
          }
          setStatus(`folder:${folderId ?? 'all'}`)
        },
        onOpenRecord: (recordId, returnState) => {
          log.openedRecords.push({ recordId, returnState })
          setStatus(`open-record:${recordId}`)
        },
        onOpenRecentLocation: (item, returnState) => {
          log.openedRecent.push({ item, returnState })
          setStatus(`recent:${item.kind}:${item.id}`)
        },
        onOpenPinnedView: (viewId, returnState) => {
          log.openedPinnedViews.push({ viewId, returnState })
          setStatus(`pinned-view:${viewId}`)
        },
        ...mutationProps,
        ...smartViewProps,
      }),
      createElement('output', { 'data-testid': 'library-harness-status' }, status),
    )
  }

  const root: Root = createRoot(container)
  root.render(createElement(StrictMode, null, createElement(Harness)))

  return {
    log,
    setState: updateState,
    getState: () => currentState,
    editRecordField,
    unmount: () => {
      unmounted = true
      pushStateToReact = null
      root.unmount()
    },
  }
}
