import { createElement, StrictMode, useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { SaveState } from '../../../../contracts/core.ts'
import { FindView } from './FindView.tsx'
import {
  cloneFindFilters,
  cloneFindSmartViewSaveCommand,
  partitionMeasuredFilterItems,
} from './find-state.ts'
import type {
  FindErrorInput,
  FindFilters,
  FindMode,
  FindResultItem,
  FindSearchRequest,
  FindSmartViewReceipt,
  FindSmartViewSaveCommand,
  FindViewProps,
  FindViewReturnState,
} from './types.ts'

// Clean static synthetic 160x160 raster PNG gel thumbnail (zero SVG, zero external refs, zero scripts).
export const SYNTHETIC_GEL_THUMBNAIL_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAKAAAACgCAMAAAC8EZcfAAAADFBMVEXu9PINSk6n89D+88dM2pGJAAAAmklEQVR42u3YQQrAIAwAQav//7OHHhsQEUoMsy+YiyGxNUmSpEI9CQIEBAQEBAQEBAQEBHzrnwABswFHGOA1wHVlgD0MEPC/ZQEQENDK7yYBBCwJNGYAAQEBAQEBD4E71xogIGBGoDkICAgICOiXHxDQKwYEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEPAVKkiRd1gQRDkgB8bW9rQAAAABJRU5ErkJggg=='

export const DEFAULT_HARNESS_FIND_FILTERS: FindFilters = {
  chips: [
    {
      id: 'auto:substrate',
      kind: 'auto_parsed',
      label: '底物 苹果酸',
      value: '苹果酸',
      autoParsed: true,
      removable: true,
    },
    {
      id: 'auto:ph',
      kind: 'auto_parsed',
      label: 'pH 2.5',
      value: '2.5',
      autoParsed: true,
      removable: true,
    },
  ],
}

export const DEFAULT_HARNESS_FIND_ITEMS: readonly FindResultItem[] = [
  {
    kind: 'experiment',
    id: 'rec-e018',
    code: 'E-018',
    label: 'B 组电解实验：苹果酸底物 pH 2.5 恒电位筛选',
    matchKind: 'exact_code',
    matchReason: '编号 E-018 与筛选条件“底物 苹果酸”“pH 2.5”精确命中',
    snippet:
      'B 组：苹果酸 0.1 M，pH 2.5，−1.40 V (vs Ag/AgCl) 反应 3 h；使用电极 T-18（来自制备批次 P-06），取样 L-18。',
    availability: 'managed',
    occurred: {
      localDate: '2026-12-22',
      localTime: '14:20',
      zone: 'Asia/Shanghai',
      precision: 'minute',
    },
    filing: 'archived',
    execution: 'ended',
    folderLabels: ['电催化筛选', '苹果酸系列'],
    sourceRefs: [
      { sourceId: '00000000-0000-4000-a000-000000000018', version: 1 },
      { sourceId: '00000000-0000-4000-a000-000000000019', version: 1 },
    ],
    updatedAt: '2026-12-23 10:15',
  },
  {
    kind: 'file',
    id: 'ext-nmr-l18-fid',
    code: 'F-01',
    label: 'L-18 核磁原始 FID 数据目录',
    filename: 'NMR_L18/1/fid',
    matchKind: 'filename',
    matchReason: '文件名精确命中 NMR_L18/1/fid（关联 E-018 / L-18）',
    snippet: '12 月 23 日仪器回传登记，挂接在 B 组（E-018）名下，待定量分析。',
    availability: 'external',
    externalDevice: '核磁工作站-400MHz',
    externalLocator: 'NMR_L18/1/fid',
    occurred: {
      localDate: '2026-12-23',
      localTime: '09:40',
      zone: 'Asia/Shanghai',
      precision: 'minute',
    },
    filing: 'archived',
    folderLabels: ['电催化筛选', 'L-18 检测回传'],
    updatedAt: '2026-12-23 09:45',
  },
  {
    kind: 'unfiled_source',
    id: 'src-unfiled-malate-01',
    label: '未整理现场快记：B 组苹果酸溶液持续气泡观察',
    matchKind: 'unfiled_raw',
    matchReason: '未整理原文命中“苹果酸”“pH 2.5”“气泡”',
    snippet:
      '未整理原文：12月22日下午仅 B 组（苹果酸 pH 2.5）观察到电极表面持续微气泡，尚待归档到正式实验。',
    availability: 'managed',
    occurred: {
      localDate: '2026-12-22',
      precision: 'day',
    },
    filing: 'unfiled',
    folderLabels: ['待整理收件箱'],
    updatedAt: '2026-12-22 16:10',
  },
  {
    kind: 'file',
    id: 'img-page34-gel',
    label: '实验记录本第 34 页凝胶原图',
    filename: 'page34-gel.png',
    matchKind: 'thumbnail_visual',
    matchReason: '无转写图片：按文件名 page34-gel.png、拍摄日期与缩略图找回',
    availability: 'untranscribed_image',
    unTranscribed: true,
    thumbnailUrl: SYNTHETIC_GEL_THUMBNAIL_DATA_URL,
    thumbnailAlt: '实验记录本第 34 页凝胶拍照缩略图（page34-gel.png）',
    occurred: {
      localDate: '2026-12-22',
      localTime: '17:05',
      zone: 'Asia/Shanghai',
      precision: 'minute',
    },
    filing: 'unfiled',
    folderLabels: ['待整理收件箱', '实验记录本照片'],
    updatedAt: '2026-12-22 17:06',
  },
]

export const DEFAULT_HARNESS_PAGE2_ITEMS: readonly FindResultItem[] = [
  {
    kind: 'experiment',
    id: 'rec-e017',
    code: 'E-017',
    label: 'A 组对照实验：苹果酸底物 pH 1.5',
    matchKind: 'body',
    matchReason: '正文命中“苹果酸”并属于同批对比系列',
    snippet: 'A 组：苹果酸 0.1 M，pH 1.5，−1.40 V 反应 3 h，电极 T-17，取样 L-17 待检测。',
    availability: 'managed',
    occurred: {
      localDate: '2026-12-22',
      localTime: '10:30',
      zone: 'Asia/Shanghai',
      precision: 'minute',
    },
    filing: 'archived',
    execution: 'ended',
    folderLabels: ['电催化筛选', '苹果酸系列'],
    updatedAt: '2026-12-22 15:00',
  },
  {
    kind: 'discussion',
    id: 'disc-b-potential',
    code: 'S-04',
    label: '晚间讨论摘要：B 组电位核对与搅拌建议',
    matchKind: 'related',
    matchReason: '关联命中 E-018（B 组苹果酸实验）',
    snippet:
      '讨论摘要误记 B 组电位为 −1.50 V，已对照原始日志核准为 −1.40 V；搅拌速率建议留作下次计划。',
    availability: 'managed',
    occurred: {
      localDate: '2026-12-22',
      localTime: '21:10',
      zone: 'Asia/Shanghai',
      precision: 'minute',
    },
    filing: 'partial',
    statusNotice: '含历史争议电位说法（−1.50 V vs −1.40 V）与下次计划建议，未计入独立运行次数。',
    folderLabels: ['组会讨论'],
    updatedAt: '2026-12-22 21:15',
  },
]

export type FindHarnessEventLog = {
  searches: FindSearchRequest[]
  loadMores: { cursor: string, request: FindSearchRequest }[]
  openedItems: { item: FindResultItem, state: FindViewReturnState }[]
  inspectedSources: { item: FindResultItem, state: FindViewReturnState }[]
  filterChanges: { filters: FindFilters, mode?: FindMode | undefined }[]
  savedReturnStates: FindViewReturnState[]
  savedSmartViews: {
    command: FindSmartViewSaveCommand
    receipt: FindSmartViewReceipt
  }[]
  newRecordClicks: number
}

export type FindHarnessState = {
  findKey?: string | number | undefined
  query: string
  mode: FindMode
  filters: FindFilters
  items: readonly FindResultItem[]
  page2Items: readonly FindResultItem[]
  distinctRunCount: number | null
  asOf: string | null
  scopeLabel: string
  nextCursor: string | null
  loading: boolean
  loadingMore: boolean
  offline: boolean
  error: FindErrorInput
  selectedId?: string | null | undefined
  returnState: FindViewReturnState | null
  saveState?: SaveState | undefined
  readOnly: boolean
  simulateDetailNavigation: boolean
  showMeasuredOnlyFilter?: boolean | undefined
  enableSmartViewSave?: boolean | undefined
  showSmartViewActions?: boolean | undefined
  existingSmartViewIds?: readonly string[] | undefined
  onSaveSmartViewOverride?: FindViewProps['onSaveSmartView'] | undefined
}

export type MountFindHarnessOptions = Partial<FindHarnessState>

function matchesSyntheticItem(
  item: FindResultItem,
  query: string,
  filters: FindFilters,
  mode: FindMode,
): boolean {
  if (filters.unfiledOnly && item.filing !== 'unfiled') {
    return false
  }
  if (
    filters.untranscribedImagesOnly &&
    item.availability !== 'untranscribed_image' &&
    item.unTranscribed !== true &&
    item.matchKind !== 'thumbnail_visual'
  ) {
    return false
  }
  if (filters.kinds && filters.kinds.length > 0 && !filters.kinds.includes(item.kind)) {
    return false
  }
  if (
    filters.filing &&
    filters.filing.length > 0 &&
    (!item.filing || !filters.filing.includes(item.filing))
  ) {
    return false
  }

  const haystack = [
    item.code ?? '',
    item.label,
    item.filename ?? '',
    item.snippet ?? '',
    item.matchReason ?? '',
    ...(item.folderLabels ?? []),
  ]
    .join(' ')
    .toLowerCase()

  const trimmed = query.trim().toLowerCase()
  if (trimmed.length === 0) return true

  if (mode === 'literal') {
    return haystack.includes(trimmed)
  }

  // Smart mode matches any token when multi-term, or exact phrase/filename/code.
  const tokens = trimmed.split(/\s+/).filter((token) => token.length > 0)
  return tokens.some((token) => haystack.includes(token))
}

function countSyntheticRuns(items: readonly FindResultItem[]): number {
  const runIds = new Set<string>()
  for (const item of items) {
    if (
      (item.kind === 'experiment' || item.kind === 'plan') &&
      (item.execution === 'running' ||
        item.execution === 'ended' ||
        item.execution === 'aborted')
    ) {
      runIds.add(item.id)
    }
  }
  return runIds.size
}

// Dev / Playwright mount harness strictly inside web/src/views/find/.
// Zero network requests; never imported by web/src/main.tsx or bundled into production builds.
export function mountFindViewHarness(
  container: HTMLElement,
  options: MountFindHarnessOptions = {},
): {
  log: FindHarnessEventLog
  setState: (patch: Partial<FindHarnessState>) => void
  getState: () => FindHarnessState
  unmount: () => void
} {
  const log: FindHarnessEventLog = {
    searches: [],
    loadMores: [],
    openedItems: [],
    inspectedSources: [],
    filterChanges: [],
    savedReturnStates: [],
    savedSmartViews: [],
    newRecordClicks: 0,
  }

  let smartViewSeq = 0
  const baseItems = options.items ?? DEFAULT_HARNESS_FIND_ITEMS
  const basePage2 = options.page2Items ?? DEFAULT_HARNESS_PAGE2_ITEMS

  let currentState: FindHarnessState = {
    findKey: options.findKey ?? 'account-a-space',
    query: options.query ?? '苹果酸 pH 2.5',
    mode: options.mode ?? 'smart',
    filters: options.filters ?? cloneFindFilters(DEFAULT_HARNESS_FIND_FILTERS),
    items: baseItems,
    page2Items: basePage2,
    distinctRunCount:
      options.distinctRunCount !== undefined
        ? options.distinctRunCount
        : countSyntheticRuns(
            partitionMeasuredFilterItems(baseItems, options.filters?.measuredOnly)
              .visible,
          ),
    asOf: options.asOf !== undefined ? options.asOf : '2026-12-23 18:30 UTC',
    scopeLabel: options.scopeLabel ?? '当前个人空间（合成 AC08 数据集）',
    nextCursor:
      options.nextCursor !== undefined ? options.nextCursor : 'cursor-page-2',
    loading: options.loading ?? false,
    loadingMore: options.loadingMore ?? false,
    offline: options.offline ?? false,
    error: options.error ?? null,
    ...(options.selectedId !== undefined ? { selectedId: options.selectedId } : {}),
    returnState: options.returnState ?? null,
    ...(options.saveState !== undefined ? { saveState: options.saveState } : {}),
    readOnly: options.readOnly ?? false,
    simulateDetailNavigation: options.simulateDetailNavigation ?? false,
    ...(options.showMeasuredOnlyFilter !== undefined
      ? { showMeasuredOnlyFilter: options.showMeasuredOnlyFilter }
      : {}),
    ...(options.enableSmartViewSave !== undefined
      ? { enableSmartViewSave: options.enableSmartViewSave }
      : {}),
    ...(options.showSmartViewActions !== undefined
      ? { showSmartViewActions: options.showSmartViewActions }
      : {}),
    ...(options.existingSmartViewIds !== undefined
      ? { existingSmartViewIds: options.existingSmartViewIds }
      : {}),
    ...(options.onSaveSmartViewOverride !== undefined
      ? { onSaveSmartViewOverride: options.onSaveSmartViewOverride }
      : {}),
  }

  let pushStateToReact: ((next: FindHarnessState) => void) | null = null

  function updateState(patch: Partial<FindHarnessState>) {
    currentState = { ...currentState, ...patch }
    pushStateToReact?.(currentState)
  }

  function Harness() {
    const [state, setReactState] = useState<FindHarnessState>(currentState)
    const [detailOverlay, setDetailOverlay] = useState<{
      item: FindResultItem
      returnState: FindViewReturnState
    } | null>(null)
    const [status, setStatus] = useState('ready')

    useEffect(() => {
      pushStateToReact = setReactState
      return () => {
        if (pushStateToReact === setReactState) {
          pushStateToReact = null
        }
      }
    }, [])

    function runSyntheticFilter(
      nextQuery: string,
      nextFilters: FindFilters,
      nextMode: FindMode,
    ) {
      const pool = [...baseItems, ...basePage2]
      const matched = pool.filter((item) =>
        matchesSyntheticItem(item, nextQuery, nextFilters, nextMode),
      )
      const firstPage = matched.slice(0, 4)
      const hasMore = matched.length > 4
      const visibleForRuns = partitionMeasuredFilterItems(
        matched,
        nextFilters.measuredOnly,
      ).visible
      updateState({
        query: nextQuery,
        filters: cloneFindFilters(nextFilters),
        mode: nextMode,
        items: firstPage,
        page2Items: matched.slice(4),
        distinctRunCount: countSyntheticRuns(visibleForRuns),
        nextCursor: hasMore ? 'cursor-page-2' : null,
        error: null,
      })
      setStatus(
        `searched:${nextMode}:q=${nextQuery}:count=${firstPage.length}:more=${hasMore}`,
      )
    }

    if (detailOverlay) {
      return createElement(
        'main',
        {
          lang: 'zh-CN',
          style: { padding: '16px', maxWidth: '960px', margin: '0 auto' },
          'data-testid': 'harness-detail-screen',
        },
        createElement('h1', null, `详情页模拟：${detailOverlay.item.label}`),
        createElement(
          'p',
          null,
          `已记录返回状态：activeResultId=${detailOverlay.returnState.activeResultId ?? 'none'}, scrollTop=${detailOverlay.returnState.scrollTop}`,
        ),
        createElement(
          'button',
          {
            type: 'button',
            style: { minHeight: '44px', padding: '10px 16px' },
            'data-testid': 'harness-back-to-find',
            onClick: () => {
              const saved = detailOverlay.returnState
              setDetailOverlay(null)
              updateState({
                query: saved.query,
                mode: saved.mode ?? state.mode,
                filters: cloneFindFilters(saved.filters),
                returnState: saved,
              })
              setStatus(
                `returned:${saved.activeResultId ?? 'none'}:scroll=${saved.scrollTop}`,
              )
            },
          },
          '返回查找',
        ),
        createElement('output', { 'data-testid': 'harness-status' }, status),
      )
    }

    return createElement(
      'main',
      {
        lang: 'zh-CN',
        style: { padding: '12px', maxWidth: '1180px', margin: '0 auto' },
      },
      createElement(FindView, {
        findKey: state.findKey,
        query: state.query,
        mode: state.mode,
        filters: state.filters,
        items: state.items,
        distinctRunCount: state.distinctRunCount,
        asOf: state.asOf,
        scopeLabel: state.scopeLabel,
        nextCursor: state.nextCursor,
        loading: state.loading,
        loadingMore: state.loadingMore,
        offline: state.offline,
        error: state.error,
        selectedId: state.selectedId,
        returnState: state.returnState,
        saveState: state.saveState,
        readOnly: state.readOnly,
        showMeasuredOnlyFilter: state.showMeasuredOnlyFilter,
        showSmartViewActions:
          state.showSmartViewActions ?? state.enableSmartViewSave,
        existingSmartViewIds: state.existingSmartViewIds,
        ...(state.onSaveSmartViewOverride
          ? { onSaveSmartView: state.onSaveSmartViewOverride }
          : state.enableSmartViewSave
            ? {
                onSaveSmartView: (cmd: FindSmartViewSaveCommand) => {
                  const used = new Set(
                    (state.existingSmartViewIds ?? []).map((id) =>
                      id.toLowerCase(),
                    ),
                  )
                  for (const entry of log.savedSmartViews) {
                    used.add(entry.receipt.id.toLowerCase())
                  }
                  let receiptId = ''
                  do {
                    smartViewSeq += 1
                    receiptId = `00000000-0000-4000-a000-${String(smartViewSeq).padStart(12, '0')}`
                  } while (used.has(receiptId.toLowerCase()))

                  const receipt: FindSmartViewReceipt = {
                    id: receiptId,
                    label: cmd.label,
                    version: 1,
                    pinned: cmd.pinToHome,
                  }
                  log.savedSmartViews.push({
                    command: cloneFindSmartViewSaveCommand(cmd),
                    receipt,
                  })
                  setStatus(
                    `saved-smart-view:${receipt.id}:pin=${Boolean(receipt.pinned)}`,
                  )
                  return receipt
                },
              }
            : {}),
        onSearch: (request) => {
          log.searches.push(request)
          runSyntheticFilter(request.query, request.filters, request.mode)
        },
        onFilterChange: (nextFilters, nextMode) => {
          log.filterChanges.push({ filters: nextFilters, mode: nextMode })
          runSyntheticFilter(
            state.query,
            nextFilters,
            nextMode ?? state.mode,
          )
        },
        onLoadMore: (cursor, request) => {
          log.loadMores.push({ cursor, request })
          const combined = [...state.items, ...state.page2Items]
          updateState({
            items: combined,
            page2Items: [],
            distinctRunCount: countSyntheticRuns(combined),
            nextCursor: null,
          })
          setStatus(`loaded-more:${cursor}:total=${combined.length}`)
        },
        onOpenItem: (item, returnState) => {
          log.openedItems.push({ item, state: returnState })
          setStatus(`open:${item.id}:scroll=${returnState.scrollTop}`)
          if (state.simulateDetailNavigation) {
            setDetailOverlay({ item, returnState })
          }
        },
        onInspectSource: (item, returnState) => {
          log.inspectedSources.push({ item, state: returnState })
          setStatus(`inspect:${item.id}`)
        },
        onSaveReturnState: (returnState) => {
          log.savedReturnStates.push(returnState)
        },
        onOpenNewRecord: () => {
          log.newRecordClicks += 1
          setStatus('open-new-record')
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
