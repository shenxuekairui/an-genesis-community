import { createElement, StrictMode, useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { SaveState } from '../../../../contracts/core.ts'
import { CalendarView } from './CalendarView.tsx'
import { yearMonthOf } from './calendar-state.ts'
import type {
  CalendarDayEntry,
  CalendarDaySummaryMap,
  CalendarLibrarySwitchContext,
  CalendarReturnState,
  CalendarTabId,
  UndatedItem,
} from './types.ts'

export type CalendarHarnessEventLog = {
  selectDates: { isoDate: string, nextMonth: string }[]
  changeMonths: string[]
  tabChanges: CalendarTabId[]
  topicFilters: (string | null)[]
  openedEntries: { entry: CalendarDayEntry | UndatedItem, returnState: CalendarReturnState }[]
  openedOrigins: {
    originRecordId: string
    originDate: string | undefined
    returnState: CalendarReturnState
  }[]
  assignedDates: { item: UndatedItem, isoDate: string }[]
  createdForDates: { isoDate: string, topicFilter: string | null }[]
  switchedToLibrary: CalendarLibrarySwitchContext[]
  retries: number
}

export type CalendarHarnessState = {
  calendarKey?: string | number | undefined
  selectedMonth: string
  selectedDate: string
  todayDate: string
  activeTab: CalendarTabId
  topicFilter: string | null
  entriesByDate: Readonly<Record<string, readonly CalendarDayEntry[]>>
  undatedItems: readonly UndatedItem[]
  daySummaries?: CalendarDaySummaryMap | undefined
  loading: boolean
  offline: boolean
  error?: unknown
  saveState?: SaveState | undefined
  returnState?: CalendarReturnState | null | undefined
}

export type MountCalendarHarnessOptions = Partial<CalendarHarnessState>

export const DEFAULT_HARNESS_ENTRIES_BY_DATE: Readonly<
  Record<string, readonly CalendarDayEntry[]>
> = {
  '2026-12-22': [
    {
      entryId: 'ent-e017',
      recordId: 'rec-e017',
      runId: 'run-e017',
      code: 'E-017',
      title: 'A 组苹果酸对照电解（pH 1.5）',
      summary: '电极 T-17（来自 P-06），3 h，−1.40 V vs Ag/AgCl，取样 L-17 待检测。',
      entryKind: 'experiment',
      topicLabel: '苹果酸筛选',
      occurred: {
        localDate: '2026-12-22',
        localTime: '09:30',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      },
      recordedAt: '2026-12-22T12:45:00+08:00',
      countsAsRun: true,
      orderIndex: 0,
      execution: 'ended',
      availability: 'managed',
    },
    {
      entryId: 'ent-e018',
      recordId: 'rec-e018',
      runId: 'run-e018',
      code: 'E-018',
      title: 'B 组苹果酸跨午夜电解（pH 2.5）',
      summary:
        '电极 T-18（来自 P-06），−1.40 V vs Ag/AgCl，22:40 启动跨午夜至次日凌晨完成，取样 L-18，次日补录核磁回传。',
      entryKind: 'experiment',
      topicLabel: '苹果酸筛选',
      occurred: {
        localDate: '2026-12-22',
        localTime: '22:40',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      },
      recordedAt: '2026-12-22T22:45:00+08:00',
      countsAsRun: true,
      orderIndex: 1,
      execution: 'ended',
      availability: 'managed',
    },
    {
      entryId: 'ent-e019',
      recordId: 'rec-e019',
      runId: 'run-e019',
      code: 'E-019',
      title: 'C 组苹果酸对照电解（pH 4.2）',
      summary: '电极 T-19（来自 P-06），3 h，−1.40 V vs Ag/AgCl，取样 L-19 待检测。',
      entryKind: 'experiment',
      topicLabel: '苹果酸筛选',
      occurred: {
        localDate: '2026-12-22',
        precision: 'day',
      },
      recordedAt: '2026-12-22T18:20:00+08:00',
      countsAsRun: true,
      orderIndex: 2,
      execution: 'ended',
      availability: 'managed',
    },
    {
      entryId: 'ent-res-1222',
      recordId: 'rec-res-1222',
      title: '预约次日核磁机时（L-18 样品）',
      summary: '仅仪器预约事项，不计入实验运行次数。',
      entryKind: 'reservation',
      topicLabel: '实验室事务',
      occurred: {
        localDate: '2026-12-22',
        precision: 'day',
      },
      recordedAt: '2026-12-22T19:00:00+08:00',
      countsAsRun: false,
      orderIndex: 3,
    },
  ],
  '2026-12-23': [
    {
      entryId: 'ent-e020',
      recordId: 'rec-e020',
      runId: 'run-e020',
      code: 'E-020',
      title: 'TNT 阳极氧化',
      summary: '20 V，第 10 分钟约 12 mA。总时长待补。',
      entryKind: 'experiment',
      topicLabel: '材料制备',
      occurred: {
        localDate: '2026-12-23',
        precision: 'day',
      },
      recordedAt: '2026-12-23T10:05:00+08:00',
      countsAsRun: true,
      orderIndex: 0,
      execution: 'running',
      availability: 'managed',
    },
    {
      entryId: 'ent-nmr-return-e018',
      recordId: 'rec-nmr-return-e018',
      runId: 'run-e018',
      code: 'L-18',
      title: '收到昨日 B 组的核磁数据',
      summary: '登记 NMR_L18/1/fid 与 NMR_L18/1/acqus 外部目录位置；B 组待定量，A、C 待检测。',
      entryKind: 'return_event',
      topicLabel: '苹果酸筛选',
      occurred: {
        localDate: '2026-12-23',
        precision: 'day',
      },
      recordedAt: '2026-12-23T11:20:00+08:00',
      originDate: '2026-12-22',
      originRecordId: 'rec-e018',
      originRecordCode: 'E-018',
      isCrossDayEvent: true,
      countsAsRun: false,
      orderIndex: 1,
      availability: 'external',
    },
    {
      entryId: 'ent-disc-1223',
      recordId: 'rec-disc-1223',
      title: '气泡是否与搅拌条件有关？',
      summary: '保留讨论原话和待验证假设，可派生后续计划。',
      entryKind: 'discussion',
      topicLabel: '苹果酸筛选',
      occurred: {
        localDate: '2026-12-23',
        precision: 'day',
      },
      recordedAt: '2026-12-23T15:10:00+08:00',
      countsAsRun: false,
      orderIndex: 2,
    },
    {
      entryId: 'ent-todo-1223',
      recordId: 'rec-todo-1223',
      title: '预约显微镜，确认样品尺寸',
      summary: '完成预约后可勾选，不自动生成表征结果。',
      entryKind: 'todo',
      topicLabel: '实验室事务',
      occurred: {
        localDate: '2026-12-23',
        precision: 'day',
      },
      recordedAt: '2026-12-23T16:30:00+08:00',
      countsAsRun: false,
      orderIndex: 3,
    },
  ],
  '2026-12-24': [
    {
      entryId: 'ent-file-append-1224',
      recordId: 'rec-file-append-1224',
      runId: 'run-e018',
      title: '补充上传 L-18 核磁处理说明文档',
      summary: '仅追加文件说明，归属于 2026-12-22 的原实验 E-018。',
      entryKind: 'file_append',
      topicLabel: '苹果酸筛选',
      occurred: {
        localDate: '2026-12-24',
        precision: 'day',
      },
      recordedAt: '2026-12-24T09:15:00+08:00',
      originDate: '2026-12-22',
      originRecordId: 'rec-e018',
      originRecordCode: 'E-018',
      isCrossDayEvent: true,
      countsAsRun: false,
      orderIndex: 0,
      availability: 'external',
    },
    {
      entryId: 'ent-chore-1224',
      recordId: 'rec-chore-1224',
      title: '整理电解槽与参比电极清洗清单',
      summary: '实验室日常维护事项，当日无新增实验运行。',
      entryKind: 'todo',
      topicLabel: '实验室事务',
      occurred: {
        localDate: '2026-12-24',
        precision: 'day',
      },
      recordedAt: '2026-12-24T14:00:00+08:00',
      countsAsRun: false,
      orderIndex: 1,
    },
  ],
}

export const DEFAULT_HARNESS_UNDATED_ITEMS: readonly UndatedItem[] = [
  {
    entryId: 'undated-hist-01',
    recordId: 'rec-hist-01',
    version: 1,
    code: 'N-004',
    title: '历史白板照片：pH 梯度筛选思路草图',
    summary: '未标注拍摄与实验发生日期，保留原始录入时间以备检索与后续核对。',
    entryKind: 'note',
    topicLabel: '苹果酸筛选',
    occurred: {
      localDate: null,
      precision: 'unknown',
    },
    recordedAt: '2026-12-21T16:40:00+08:00',
    availability: 'managed',
  },
  {
    entryId: 'undated-hist-02',
    recordId: 'rec-hist-02',
    version: 1,
    code: 'N-002',
    title: '旧实验本扫描件：早期电极预处理手记',
    summary: '纸本页眉日期缺失，系统未根据扫描上传时间推断发生日期。',
    entryKind: 'observation',
    topicLabel: '材料制备',
    occurred: {
      localDate: null,
      precision: 'unknown',
    },
    recordedAt: '2026-12-19T10:15:00+08:00',
    availability: 'managed',
  },
]

// Dev / Playwright mount harness strictly inside web/src/views/calendar/.
// Zero network requests; never imported by web/src/main.tsx or bundled into production builds.
export function mountCalendarViewHarness(
  container: HTMLElement,
  options: MountCalendarHarnessOptions = {},
): {
  log: CalendarHarnessEventLog
  setState: (patch: Partial<CalendarHarnessState>) => void
  getState: () => CalendarHarnessState
  unmount: () => void
} {
  const log: CalendarHarnessEventLog = {
    selectDates: [],
    changeMonths: [],
    tabChanges: [],
    topicFilters: [],
    openedEntries: [],
    openedOrigins: [],
    assignedDates: [],
    createdForDates: [],
    switchedToLibrary: [],
    retries: 0,
  }

  let currentState: CalendarHarnessState = {
    ...(options.calendarKey !== undefined ? { calendarKey: options.calendarKey } : {}),
    selectedMonth: options.selectedMonth ?? '2026-12',
    selectedDate: options.selectedDate ?? '2026-12-23',
    todayDate: options.todayDate ?? '2026-12-23',
    activeTab: options.activeTab ?? 'daily',
    topicFilter: options.topicFilter === undefined ? null : options.topicFilter,
    entriesByDate: options.entriesByDate ?? DEFAULT_HARNESS_ENTRIES_BY_DATE,
    undatedItems: options.undatedItems ?? DEFAULT_HARNESS_UNDATED_ITEMS,
    ...(options.daySummaries !== undefined ? { daySummaries: options.daySummaries } : {}),
    loading: options.loading ?? false,
    offline: options.offline ?? false,
    ...(options.error !== undefined ? { error: options.error } : {}),
    ...(options.saveState !== undefined ? { saveState: options.saveState } : {}),
    ...(options.returnState !== undefined ? { returnState: options.returnState } : {}),
  }

  let pushStateToReact: ((next: CalendarHarnessState) => void) | null = null

  function updateState(patch: Partial<CalendarHarnessState>) {
    currentState = { ...currentState, ...patch }
    pushStateToReact?.(currentState)
  }

  function Harness() {
    const [state, setReactState] = useState<CalendarHarnessState>(currentState)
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
        style: { padding: '12px', maxWidth: '1180px', margin: '0 auto' },
      },
      createElement(CalendarView, {
        calendarKey: state.calendarKey,
        selectedMonth: state.selectedMonth,
        selectedDate: state.selectedDate,
        todayDate: state.todayDate,
        activeTab: state.activeTab,
        topicFilter: state.topicFilter,
        entriesByDate: state.entriesByDate,
        undatedItems: state.undatedItems,
        daySummaries: state.daySummaries,
        loading: state.loading,
        offline: state.offline,
        error: state.error,
        saveState: state.saveState,
        returnState: state.returnState,
        onSelectDate: (isoDate, nextMonth) => {
          log.selectDates.push({ isoDate, nextMonth })
          updateState({ selectedDate: isoDate, selectedMonth: nextMonth })
          setStatus(`select-date:${isoDate}`)
        },
        onChangeMonth: (yearMonth) => {
          log.changeMonths.push(yearMonth)
          updateState({ selectedMonth: yearMonth })
          setStatus(`change-month:${yearMonth}`)
        },
        onTabChange: (tab) => {
          log.tabChanges.push(tab)
          updateState({ activeTab: tab })
          setStatus(`tab:${tab}`)
        },
        onTopicFilterChange: (topic) => {
          log.topicFilters.push(topic)
          updateState({ topicFilter: topic })
          setStatus(`topic:${topic ?? 'all'}`)
        },
        onOpenEntry: (entry, returnState) => {
          log.openedEntries.push({ entry, returnState })
          setStatus(`open-entry:${entry.recordId}`)
        },
        onOpenOriginRecord: (originRecordId, originDate, returnState) => {
          log.openedOrigins.push({ originRecordId, originDate, returnState })
          if (originDate) {
            const originMonth = yearMonthOf(originDate) ?? state.selectedMonth
            updateState({
              selectedDate: originDate,
              selectedMonth: originMonth,
              activeTab: 'daily',
            })
          }
          setStatus(`open-origin:${originRecordId}:${originDate ?? 'unknown'}`)
        },
        onAssignDate: (item, isoDate) => {
          log.assignedDates.push({ item, isoDate })
          const nextUndated = currentState.undatedItems.filter((u) => u.entryId !== item.entryId)
          const movedEntry: CalendarDayEntry = {
            entryId: item.entryId,
            recordId: item.recordId,
            ...(item.version !== undefined ? { version: item.version + 1 } : {}),
            ...(item.runId !== undefined ? { runId: item.runId } : {}),
            ...(item.code !== undefined ? { code: item.code } : {}),
            title: item.title,
            ...(item.summary !== undefined ? { summary: item.summary } : {}),
            entryKind: item.entryKind,
            ...(item.topicLabel !== undefined ? { topicLabel: item.topicLabel } : {}),
            occurred: { localDate: isoDate, precision: 'day' },
            recordedAt: item.recordedAt,
            countsAsRun: false,
            orderIndex: (currentState.entriesByDate[isoDate]?.length ?? 0),
            ...(item.execution !== undefined ? { execution: item.execution } : {}),
            ...(item.availability !== undefined ? { availability: item.availability } : {}),
          }
          updateState({
            undatedItems: nextUndated,
            entriesByDate: {
              ...currentState.entriesByDate,
              [isoDate]: [...(currentState.entriesByDate[isoDate] ?? []), movedEntry],
            },
          })
          setStatus(`assigned:${item.recordId}:${isoDate}`)
        },
        onCreateForDate: (isoDate, topicFilter) => {
          log.createdForDates.push({ isoDate, topicFilter })
          setStatus(`create:${isoDate}:${topicFilter ?? 'all'}`)
        },
        onSwitchToLibrary: (ctx) => {
          log.switchedToLibrary.push(ctx)
          setStatus(`library:${ctx.selectedDate}:${ctx.topicFilter ?? 'all'}`)
        },
        onRetry: () => {
          log.retries += 1
          setStatus('retry')
        },
      }),
      createElement('output', { 'data-testid': 'calendar-harness-status' }, status),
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
