// @vitest-environment jsdom
import { StrictMode, useState } from 'react'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  FindView,
  MAX_SMART_VIEW_LABEL_CODE_POINTS,
  classifyFindChipsForNewRecordPreview,
  clearAllFilters,
  cloneFindFilters,
  cloneFindSmartViewSaveCommand,
  deriveActiveFilterChips,
  extractSafeFindErrorCode,
  formatExcludedFromMeasuredReason,
  formatFindValueStatus,
  mapFindError,
  partitionMeasuredFilterItems,
  removeAutoParsedFilters,
  removeFilterChip,
  validateFindSmartViewReceipt,
  validateSmartViewLabel,
  type FindFilters,
  type FindMode,
  type FindResultItem,
  type FindSmartViewReceipt,
  type FindSmartViewSaveCommand,
  type FindViewProps,
} from './index.ts'
import { mountFindViewHarness } from './harness.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createKeyDownEvent(init: {
  key: string
  isComposing?: boolean
  keyCode?: number
  timeStamp?: number
}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: init.key,
    bubbles: true,
    cancelable: true,
  })
  if (init.isComposing !== undefined) {
    Object.defineProperty(event, 'isComposing', {
      configurable: true,
      value: init.isComposing,
    })
  }
  if (init.keyCode !== undefined) {
    Object.defineProperty(event, 'keyCode', {
      configurable: true,
      value: init.keyCode,
    })
  }
  if (init.timeStamp !== undefined) {
    Object.defineProperty(event, 'timeStamp', {
      configurable: true,
      value: init.timeStamp,
    })
  }
  return event
}

function renderFindView(props: FindViewProps) {
  return render(
    <StrictMode>
      <FindView {...props} />
    </StrictMode>,
  )
}

const EXPLAINABLE_MALATE_FILTERS: FindFilters = {
  folderId: '00000000-0000-4000-a000-000000000201',
  folderLabel: '电催化筛选',
  chips: [
    {
      id: 'auto:substrate',
      kind: 'auto_parsed',
      label: '底物 苹果酸',
      value: '苹果酸',
      autoParsed: true,
      removable: true,
      explanation: '从搜索词“苹果酸 pH 2.5”识别为底物条件，匹配结构化底物字段',
      role: 'result_threshold',
    },
    {
      id: 'auto:ph',
      kind: 'field_range',
      label: 'pH 2.5',
      value: '2.5',
      autoParsed: true,
      removable: true,
      explanation: '按测定 pH = 2.5 过滤实验记录（不限定原文出现次序）',
      role: 'result_threshold',
    },
  ],
}

const MIXED_MEASURED_ITEMS: readonly FindResultItem[] = [
  {
    kind: 'experiment',
    id: 'rec-confirmed-e018',
    code: 'E-018',
    label: 'B 组电解实验：苹果酸底物 pH 2.5 实测',
    matchKind: 'exact_code',
    matchReason: '已确认实测条件匹配底物苹果酸与 pH 2.5',
    snippet: '实测 pH 2.50，−1.40 V 恒电位 3 h，取样 L-18。',
    valueStatus: 'confirmed',
    filing: 'archived',
    execution: 'ended',
  },
  {
    kind: 'plan',
    id: 'rec-planned-next',
    code: 'P-09',
    label: '下周计划：将 pH 2.5 条件下搅拌速率提高至 800 rpm',
    matchKind: 'body',
    snippet: '计划值：预期在 pH 2.5 下重复苹果酸反应并提高搅拌速率。',
    valueStatus: 'planned',
    excludedFromMeasuredReason: '属于下周实验计划参数，尚未执行实测。',
    filing: 'partial',
    execution: 'planned',
  },
  {
    kind: 'discussion',
    id: 'rec-disputed-s04',
    code: 'S-04',
    label: '晚间讨论摘要：B 组电位存在争议记录',
    matchKind: 'related',
    snippet: '讨论摘要曾误记电位为 −1.50 V，与原始日志 −1.40 V 冲突。',
    valueStatus: 'disputed',
    excludedFromMeasuredReason: '电位读数存在争议（−1.50 V vs −1.40 V），不计入实测对比。',
    filing: 'partial',
  },
  {
    kind: 'note',
    id: 'rec-raw-text-only',
    label: '文献摘录：苹果酸 pH 2.5 文献参考条件',
    matchKind: 'source_text',
    snippet: '仅原文提及苹果酸 pH 2.5，未在本实验台实测。',
    valueStatus: 'raw_text_only',
    excludedFromMeasuredReason: '仅原文提及参考条件，非本实验已确认实测值。',
  },
  {
    kind: 'unfiled_source',
    id: 'src-unfiled-raw-01',
    label: '未整理快记：苹果酸 pH 2.5 现场气泡记录',
    matchKind: 'unfiled_raw',
    snippet: '未整理原文记录，尚待核对归档。',
    filing: 'unfiled',
  },
  {
    kind: 'measurement',
    id: 'rec-pending-nmr',
    code: 'M-18',
    label: 'L-18 核磁定量测定（待核对）',
    matchKind: 'body',
    snippet: '已回传峰面积，待复核内标换算。',
    valueStatus: 'pending',
    filing: 'archived',
  },
]

describe('G13 find-state pure helpers', () => {
  test('cloneFindFilters, deriveActiveFilterChips, removeFilterChip, removeAutoParsedFilters, and clearAllFilters handle all new structured fields', () => {
    const original: FindFilters = {
      scopeId: 'space-1',
      scopeLabel: '电催化个人空间',
      folderId: 'folder-1',
      folderLabel: '苹果酸系列',
      measuredOnly: true,
      sampleLabel: 'L-18',
      seriesLabel: '2026-12 筛选批次',
      detectionStates: ['待检测', '已定量'],
      fieldConditions: [
        {
          id: 'ph',
          label: 'pH',
          value: '2.5',
          explanation: '按测定 pH = 2.5 筛选',
        },
        {
          id: 'potential',
          label: '电位 −1.40 V',
          value: '−1.40 V',
          explanation: '恒电位 −1.40 V',
        },
      ],
      chips: [
        {
          id: 'auto:substrate',
          kind: 'auto_parsed',
          label: '底物 苹果酸',
          value: '苹果酸',
          autoParsed: true,
          explanation: '自动识别底物条件',
        },
      ],
    }

    const cloned = cloneFindFilters(original)
    expect(cloned).toEqual(original)
    expect(cloned.detectionStates).not.toBe(original.detectionStates)
    expect(cloned.fieldConditions).not.toBe(original.fieldConditions)
    expect(cloned.fieldConditions?.[0]).not.toBe(original.fieldConditions?.[0])

    const chips = deriveActiveFilterChips(original)
    expect(chips.map((c) => c.id)).toEqual([
      'auto:substrate',
      'filter:scope',
      'filter:folder',
      'filter:measured_only',
      'filter:sample',
      'filter:series',
      'filter:detection:待检测',
      'filter:detection:已定量',
      'filter:field:ph',
      'filter:field:potential',
    ])
    expect(chips.find((c) => c.id === 'filter:field:ph')?.label).toBe('pH：2.5')
    expect(chips.find((c) => c.id === 'filter:field:potential')?.label).toBe(
      '电位 −1.40 V',
    )

    // Remove each new chip individually without mutating original
    const noMeasured = removeFilterChip(original, 'filter:measured_only')
    expect(noMeasured.measuredOnly).toBeUndefined()
    expect(original.measuredOnly).toBe(true)

    const noSample = removeFilterChip(noMeasured, 'filter:sample')
    expect(noSample.sampleLabel).toBeUndefined()

    const noSeries = removeFilterChip(noSample, 'filter:series')
    expect(noSeries.seriesLabel).toBeUndefined()

    const oneDetection = removeFilterChip(noSeries, 'filter:detection:待检测')
    expect(oneDetection.detectionStates).toEqual(['已定量'])
    const noDetection = removeFilterChip(oneDetection, 'filter:detection:已定量')
    expect(noDetection.detectionStates).toBeUndefined()

    const oneField = removeFilterChip(noDetection, 'filter:field:ph')
    expect(oneField.fieldConditions?.map((f) => f.id)).toEqual(['potential'])
    const noField = removeFilterChip(oneField, 'filter:field:potential')
    expect(noField.fieldConditions).toBeUndefined()

    // removeAutoParsedFilters strips auto-parsed chips while preserving structured non-auto filters
    const noAuto = removeAutoParsedFilters(original)
    expect(noAuto.chips).toBeUndefined()
    expect(noAuto.measuredOnly).toBe(true)
    expect(noAuto.sampleLabel).toBe('L-18')
    expect(noAuto.seriesLabel).toBe('2026-12 筛选批次')
    expect(noAuto.detectionStates).toEqual(['待检测', '已定量'])
    expect(noAuto.fieldConditions).toHaveLength(2)

    expect(deriveActiveFilterChips(clearAllFilters())).toEqual([])
  })

  test('partitionMeasuredFilterItems preserves all items when measuredOnly !== true and strictly isolates pending/planned/disputed/raw_text_only/unfiled/non-measured kinds/executions when measuredOnly === true', () => {
    const unfiltered = partitionMeasuredFilterItems(MIXED_MEASURED_ITEMS, undefined)
    expect(unfiltered.visible).toBe(MIXED_MEASURED_ITEMS)
    expect(unfiltered.excludedNonMeasured).toEqual([])

    const explicitlyFalse = partitionMeasuredFilterItems(MIXED_MEASURED_ITEMS, false)
    expect(explicitlyFalse.visible).toBe(MIXED_MEASURED_ITEMS)
    expect(explicitlyFalse.excludedNonMeasured).toEqual([])

    const sneakyItems: readonly FindResultItem[] = [
      // Even with valueStatus === 'confirmed', unfiled_raw / plan / planned / unfiled MUST be excluded!
      {
        kind: 'unfiled_source',
        id: 'src-confirmed-unfiled-raw',
        label: '标称已确认但未整理原件',
        matchKind: 'unfiled_raw',
        valueStatus: 'confirmed',
      },
      {
        kind: 'plan',
        id: 'plan-no-status',
        label: '无 valueStatus 的计划条目',
        matchKind: 'body',
      },
      {
        kind: 'discussion',
        id: 'disc-no-status',
        label: '无 valueStatus 的讨论条目',
        matchKind: 'body',
      },
      {
        kind: 'reservation',
        id: 'resv-no-status',
        label: '核磁预约记录',
        matchKind: 'body',
      },
      {
        kind: 'todo',
        id: 'todo-no-status',
        label: '补测 pH 待办',
        matchKind: 'body',
      },
      {
        kind: 'experiment',
        id: 'exp-draft-exec',
        label: '草稿实验记录',
        matchKind: 'body',
        execution: 'draft',
        valueStatus: 'confirmed',
      },
      {
        kind: 'experiment',
        id: 'exp-cancelled-exec',
        label: '已取消实验记录',
        matchKind: 'body',
        execution: 'cancelled',
      },
      {
        kind: 'experiment',
        id: 'exp-unfiled-filing',
        label: '未整理实验记录',
        matchKind: 'body',
        filing: 'unfiled',
        valueStatus: 'confirmed',
      },
    ]

    const filtered = partitionMeasuredFilterItems(
      [...MIXED_MEASURED_ITEMS, ...sneakyItems],
      true,
    )
    expect(filtered.visible.map((i) => i.id)).toEqual(['rec-confirmed-e018'])
    expect(filtered.excludedNonMeasured.map((i) => i.id)).toEqual([
      'rec-planned-next',
      'rec-disputed-s04',
      'rec-raw-text-only',
      'src-unfiled-raw-01',
      'rec-pending-nmr',
      'src-confirmed-unfiled-raw',
      'plan-no-status',
      'disc-no-status',
      'resv-no-status',
      'todo-no-status',
      'exp-draft-exec',
      'exp-cancelled-exec',
      'exp-unfiled-filing',
    ])

    // Explicit Chinese exclusion reasons for pending and structural kind/execution/filing exclusions
    expect(formatExcludedFromMeasuredReason(MIXED_MEASURED_ITEMS[5]!)).toContain('待核对')
    expect(formatExcludedFromMeasuredReason(sneakyItems[1]!)).toContain('计划')
    expect(formatExcludedFromMeasuredReason(sneakyItems[2]!)).toContain('讨论')
    expect(formatExcludedFromMeasuredReason(sneakyItems[3]!)).toContain('预约')
    expect(formatExcludedFromMeasuredReason(sneakyItems[4]!)).toContain('待办')
    expect(formatExcludedFromMeasuredReason(sneakyItems[5]!)).toContain('草稿')
    expect(formatExcludedFromMeasuredReason(sneakyItems[6]!)).toContain('已取消')
    expect(formatExcludedFromMeasuredReason(sneakyItems[7]!)).toContain('未整理')
  })

  test('validateSmartViewLabel enforces 1-255 code points, UTF-16 <= 255, non-empty trimmed, and rejects NUL / lone surrogates', () => {
    const ok = validateSmartViewLabel('  苹果酸 pH 2.5 已确认实测  ')
    expect(ok).toEqual({
      ok: true,
      label: '苹果酸 pH 2.5 已确认实测',
      codePoints: 16,
    })

    const empty = validateSmartViewLabel('   \t\n  ')
    expect(empty.ok).toBe(false)
    if (!empty.ok) expect(empty.code).toBe('EMPTY_LABEL')

    const nul = validateSmartViewLabel('视图\u0000名称')
    expect(nul.ok).toBe(false)
    if (!nul.ok) expect(nul.code).toBe('FORBIDDEN_NUL')

    const highSurrogate = validateSmartViewLabel('视图\uD800名称')
    expect(highSurrogate.ok).toBe(false)
    if (!highSurrogate.ok) expect(highSurrogate.code).toBe('FORBIDDEN_SURROGATE')

    const lowSurrogate = validateSmartViewLabel('视图\uDC00名称')
    expect(lowSurrogate.ok).toBe(false)
    if (!lowSurrogate.ok) expect(lowSurrogate.code).toBe('FORBIDDEN_SURROGATE')

    const exact255 = validateSmartViewLabel('a'.repeat(MAX_SMART_VIEW_LABEL_CODE_POINTS))
    expect(exact255.ok).toBe(true)

    const tooManyCodePoints = validateSmartViewLabel(
      'a'.repeat(MAX_SMART_VIEW_LABEL_CODE_POINTS + 1),
    )
    expect(tooManyCodePoints.ok).toBe(false)
    if (!tooManyCodePoints.ok) expect(tooManyCodePoints.code).toBe('LABEL_TOO_LONG')

    // 128 surrogate-pair emojis = 128 code points, 256 UTF-16 code units -> rejected for contract safety!
    const utf16Overflow = validateSmartViewLabel('🧪'.repeat(128))
    expect(utf16Overflow.ok).toBe(false)
    if (!utf16Overflow.ok) expect(utf16Overflow.code).toBe('LABEL_TOO_LONG')
  })

  test('classifyFindChipsForNewRecordPreview keeps ONLY a single unambiguous explicit folder in inheritedAttribution, excludes scope/multi-folder ambiguity, and isolates all result thresholds', () => {
    const filters: FindFilters = {
      scopeId: 'space-a',
      scopeLabel: '个人实验空间',
      folderId: 'folder-malate',
      folderLabel: '电催化筛选',
      measuredOnly: true,
      detectionStates: ['待检测'],
      fieldConditions: [{ id: 'ph', label: 'pH', value: '2.5' }],
      sampleLabel: 'L-18',
      chips: [
        {
          id: 'auto:sub',
          kind: 'auto_parsed',
          label: '底物 苹果酸',
          value: '苹果酸',
          autoParsed: true,
        },
        {
          id: 'unit:conc',
          kind: 'unit',
          label: '浓度单位 M',
          value: 'M',
        },
        {
          id: 'run:custom',
          kind: 'run',
          label: '产率 > 80%',
          value: '>80%',
          role: 'result_threshold',
        },
        {
          id: 'folder:auto',
          kind: 'folder',
          label: '自动猜测目录',
          value: 'folder-guess',
          autoParsed: true,
        },
        {
          id: 'folder:scope-only',
          kind: 'folder',
          label: '目录范围限定',
          value: 'folder-scope',
          role: 'scope',
        },
      ],
    }

    const classified = classifyFindChipsForNewRecordPreview(filters)
    expect(classified.inheritedAttribution.map((item) => item.id)).toEqual([
      'filter:folder',
    ])
    expect(classified.ambiguousAttributions).toEqual([])
    expect(classified.excludedResultThresholds.map((chip) => chip.id)).toEqual([
      'auto:sub',
      'unit:conc',
      'run:custom',
      'folder:auto',
      'filter:measured_only',
      'filter:detection:待检测',
      'filter:field:ph',
    ])
    expect(classified.otherNonInheritedFilters.map((chip) => chip.id)).toEqual([
      'folder:scope-only',
      'filter:scope',
      'filter:sample',
    ])

    // Two distinct folder chips -> ambiguous -> ALL excluded from inheritedAttribution!
    const multiFolderFilters: FindFilters = {
      folderId: 'folder-malate',
      folderLabel: '电催化筛选',
      chips: [
        {
          id: 'folder:second',
          kind: 'folder',
          label: '目录：对照组系列',
          value: 'folder-control',
          role: 'attribution',
        },
      ],
    }
    const multiClassified = classifyFindChipsForNewRecordPreview(multiFolderFilters)
    expect(multiClassified.inheritedAttribution).toEqual([])
    expect(multiClassified.ambiguousAttributions.map((c) => c.id)).toEqual([
      'folder:second',
      'filter:folder',
    ])
    expect(multiClassified.otherNonInheritedFilters.map((c) => c.id)).toEqual([
      'folder:second',
      'filter:folder',
    ])
  })

  test('validateFindSmartViewReceipt enforces closed plain object, version === 1, strict pinned semantics, duplicate ID rejection, and throwing getter safety', () => {
    const cmd: FindSmartViewSaveCommand = {
      label: '苹果酸 pH 2.5 视图',
      query: '苹果酸 pH 2.5',
      mode: 'smart',
      filters: EXPLAINABLE_MALATE_FILTERS,
      pinToHome: true,
    }
    const unpinnedCmd: FindSmartViewSaveCommand = {
      ...cmd,
      pinToHome: false,
    }

    // Void return allowed
    expect(validateFindSmartViewReceipt(cmd, undefined)).toEqual({
      ok: true,
      receipt: null,
    })

    // Valid receipt passes
    const validReceipt: FindSmartViewReceipt = {
      id: '00000000-0000-4000-a000-000000000501',
      label: '苹果酸 pH 2.5 视图',
      version: 1,
      pinned: true,
    }
    expect(validateFindSmartViewReceipt(cmd, validReceipt, ['other-id'])).toEqual({
      ok: true,
      receipt: validReceipt,
    })

    // Unpinned command accepts pinned: false OR omitted pinned (without own `pinned: undefined`)
    expect(
      validateFindSmartViewReceipt(unpinnedCmd, {
        id: 'sv-unpinned-1',
        label: unpinnedCmd.label,
        version: 1,
        pinned: false,
      }).ok,
    ).toBe(true)
    expect(
      validateFindSmartViewReceipt(unpinnedCmd, {
        id: 'sv-unpinned-2',
        label: unpinnedCmd.label,
        version: 1,
      }).ok,
    ).toBe(true)

    // P1-2: Reject version > 1 for brand-new Smart View creation
    expect(
      validateFindSmartViewReceipt(cmd, { ...validReceipt, version: 2 }).ok,
    ).toBe(false)

    // P1-2: Reject explicit own `pinned: undefined`
    expect(
      validateFindSmartViewReceipt(unpinnedCmd, {
        id: 'sv-undef-pin',
        label: unpinnedCmd.label,
        version: 1,
        pinned: undefined,
      }).ok,
    ).toBe(false)

    // P1-2: When pinToHome === true, omitted `pinned` in non-void receipt MUST be rejected!
    expect(
      validateFindSmartViewReceipt(cmd, {
        id: 'sv-missing-pin',
        label: cmd.label,
        version: 1,
      }).ok,
    ).toBe(false)

    // P1-2: When pinToHome === false, pinned: true MUST be rejected!
    expect(
      validateFindSmartViewReceipt(unpinnedCmd, {
        id: 'sv-unexpected-pin',
        label: unpinnedCmd.label,
        version: 1,
        pinned: true,
      }).ok,
    ).toBe(false)

    // Cloned command is independent of mutations
    const clonedCmd = cloneFindSmartViewSaveCommand(cmd)
    clonedCmd.label = 'tampered'
    clonedCmd.filters.folderLabel = 'tampered-folder'
    expect(cmd.label).toBe('苹果酸 pH 2.5 视图')
    expect(cmd.filters.folderLabel).toBe('电催化筛选')

    // Reject duplicate ID (case-insensitive)
    const dup = validateFindSmartViewReceipt(cmd, validReceipt, [
      '00000000-0000-4000-A000-000000000501',
    ])
    expect(dup.ok).toBe(false)
    if (!dup.ok) expect(dup.code).toBe('INVALID_RECEIPT')

    // Reject extra keys
    expect(
      validateFindSmartViewReceipt(cmd, { ...validReceipt, extra: 'nope' }).ok,
    ).toBe(false)

    // Reject symbol keys
    const withSymbol = { ...validReceipt, [Symbol('leak')]: true }
    expect(validateFindSmartViewReceipt(cmd, withSymbol).ok).toBe(false)

    // Reject non-plain prototype
    class CustomReceipt {
      id = validReceipt.id
      label = validReceipt.label
      version = 1
      pinned = true
    }
    expect(validateFindSmartViewReceipt(cmd, new CustomReceipt()).ok).toBe(false)

    // Reject invalid versions, empty/NUL ID, mismatched label, mismatched pinned
    expect(validateFindSmartViewReceipt(cmd, null).ok).toBe(false)
    expect(
      validateFindSmartViewReceipt(cmd, { ...validReceipt, version: 0 }).ok,
    ).toBe(false)
    expect(
      validateFindSmartViewReceipt(cmd, { ...validReceipt, version: 1.5 }).ok,
    ).toBe(false)
    expect(
      validateFindSmartViewReceipt(cmd, { ...validReceipt, id: '   ' }).ok,
    ).toBe(false)
    expect(
      validateFindSmartViewReceipt(cmd, { ...validReceipt, id: 'sv\u00001' }).ok,
    ).toBe(false)
    expect(
      validateFindSmartViewReceipt(cmd, { ...validReceipt, label: '其他名字' }).ok,
    ).toBe(false)
    expect(
      validateFindSmartViewReceipt(cmd, { ...validReceipt, pinned: false }).ok,
    ).toBe(false)

    // Throwing getter safely maps to INVALID_RECEIPT
    const throwingGetter = {
      id: validReceipt.id,
      version: 1,
      get label() {
        throw new Error('secret getter explosion https://internal.example')
      },
    }
    const getterResult = validateFindSmartViewReceipt(cmd, throwingGetter)
    expect(getterResult.ok).toBe(false)
    if (!getterResult.ok) {
      expect(getterResult.code).toBe('INVALID_RECEIPT')
      expect(getterResult.message).not.toContain('internal.example')
    }
  })

  test('P1-7: extractSafeFindErrorCode and mapFindError never throw or leak secrets on throwing getters', () => {
    const throwingCodeError = {
      get code() {
        throw new Error('https://secret.internal/leak?token=abc')
      },
    }
    expect(extractSafeFindErrorCode(throwingCodeError)).toBe('UNKNOWN_FAILURE')
    const mapped1 = mapFindError(throwingCodeError)
    expect(mapped1.code).toBe('UNKNOWN_FAILURE')
    expect(mapped1.message).not.toContain('secret.internal')
    expect(mapped1.message).not.toContain('token=abc')

    const throwingNestedError = {
      code: undefined,
      get error() {
        throw new Error('https://nested.secret.internal/db')
      },
    }
    expect(extractSafeFindErrorCode(throwingNestedError)).toBe('UNKNOWN_FAILURE')

    const throwingInnerCode = {
      error: {
        get code() {
          throw new Error('inner-secret')
        },
      },
    }
    expect(extractSafeFindErrorCode(throwingInnerCode)).toBe('UNKNOWN_FAILURE')

    const throwingMessageErr = new Error('ok')
    Object.defineProperty(throwingMessageErr, 'message', {
      get() {
        throw new Error('https://message.secret.internal')
      },
    })
    expect(extractSafeFindErrorCode(throwingMessageErr)).toBe('UNKNOWN_FAILURE')
  })
})

describe('FindView G13 smart view & explainable filtering UI', () => {
  test('0. backward compatibility: omitting optional G13 props renders zero new controls or dialogs', () => {
    renderFindView({
      query: '苹果酸 pH 2.5',
      items: [MIXED_MEASURED_ITEMS[0] ? { ...MIXED_MEASURED_ITEMS[0], valueStatus: undefined } : MIXED_MEASURED_ITEMS[0]!],
      onSearch: vi.fn(),
    })

    expect(screen.queryByTestId('find-measured-only-toggle')).toBeNull()
    expect(screen.queryByTestId('find-save-smart-view-btn')).toBeNull()
    expect(screen.queryByTestId('find-save-smart-view-disabled-hint')).toBeNull()
    expect(screen.queryByTestId('find-filter-explanations')).toBeNull()
    expect(screen.queryByTestId('find-measured-excluded-notice')).toBeNull()
    expect(document.querySelectorAll('dialog')).toHaveLength(1) // Only existing lightbox dialog
  })

  test('1. explainable removable chips ("苹果酸 pH 2.5"), focus restoration on removal, and literal / smart mode toggle', async () => {
    const user = userEvent.setup()

    function InteractiveFilterHost() {
      const [mode, setMode] = useState<FindMode>('smart')
      const [filters, setFilters] = useState<FindFilters>(EXPLAINABLE_MALATE_FILTERS)
      return (
        <FindView
          findKey="explainable-chips"
          query="苹果酸 pH 2.5"
          mode={mode}
          filters={filters}
          items={[MIXED_MEASURED_ITEMS[0]!]}
          onFilterChange={(nextFilters, nextMode) => {
            setFilters(nextFilters)
            if (nextMode) setMode(nextMode)
          }}
          onSearch={(req) => {
            setFilters(req.filters)
            setMode(req.mode)
          }}
        />
      )
    }

    render(
      <StrictMode>
        <InteractiveFilterHost />
      </StrictMode>,
    )

    // Explanation box lists both structured chips
    const explanationBox = screen.getByTestId('find-filter-explanations')
    expect(explanationBox.textContent).toContain('筛选说明')
    expect(explanationBox.textContent).toContain('底物 苹果酸')
    expect(explanationBox.textContent).toContain('pH 2.5')

    // Removing first chip via keyboard Enter restores focus to the next remaining chip!
    const substrateBtn = screen.getByRole('button', {
      name: '移除筛选条件：底物 苹果酸',
    })
    substrateBtn.focus()
    await user.keyboard('{Enter}')

    expect(
      screen.queryByRole('button', { name: '移除筛选条件：底物 苹果酸' }),
    ).toBeNull()
    const phBtn = screen.getByRole('button', { name: '移除筛选条件：pH 2.5' })
    expect(document.activeElement).toBe(phBtn)
    expect(screen.getByTestId('find-filter-explanations').textContent).not.toContain(
      '底物 苹果酸',
    )
    expect(screen.getByTestId('find-filter-explanations').textContent).toContain(
      'pH 2.5',
    )

    // Switch to literal mode ("改为搜索原话") clears auto-parsed pH chip & hides explanations
    await user.click(screen.getByRole('button', { name: '改为搜索原话' }))
    expect(screen.getByTestId('find-view').getAttribute('data-find-mode')).toBe(
      'literal',
    )
    expect(screen.queryByRole('button', { name: '移除筛选条件：pH 2.5' })).toBeNull()
    expect(screen.queryByTestId('find-filter-explanations')).toBeNull()

    // Restore smart mode ("恢复智能解析")
    await user.click(screen.getByRole('button', { name: '恢复智能解析' }))
    expect(screen.getByTestId('find-view').getAttribute('data-find-mode')).toBe(
      'smart',
    )

    // Chip explanation containing forbidden Unicode (U+0000) is suppressed safely
    cleanup()
    renderFindView({
      findKey: 'forbidden-explanation',
      query: '苹果酸',
      filters: {
        chips: [
          {
            id: 'bad-exp',
            kind: 'field_range',
            label: 'pH 2.5',
            value: '2.5',
            explanation: '异常\u0000说明',
          },
        ],
      },
      items: [],
      onSearch: vi.fn(),
    })
    expect(screen.queryByTestId('find-filter-explanations')).toBeNull()
  })

  test('2. measuredOnly separates planned, disputed, raw_text_only, and unfiled_raw hits with reasons and "按原文查看全部命中" literal fallback', async () => {
    const user = userEvent.setup()
    const onFilterChange = vi.fn()
    const onSearch = vi.fn()

    function MeasuredHost() {
      const [mode, setMode] = useState<FindMode>('smart')
      const [filters, setFilters] = useState<FindFilters>({
        ...EXPLAINABLE_MALATE_FILTERS,
        measuredOnly: true,
      })

      return (
        <FindView
          findKey="measured-partition"
          query="苹果酸 pH 2.5"
          mode={mode}
          filters={filters}
          items={MIXED_MEASURED_ITEMS}
          showMeasuredOnlyFilter={true}
          onFilterChange={(nextFilters, nextMode) => {
            onFilterChange(nextFilters, nextMode)
            setFilters(nextFilters)
            if (nextMode) setMode(nextMode)
          }}
          onSearch={(req) => {
            onSearch(req)
            setFilters(req.filters)
            setMode(req.mode)
          }}
        />
      )
    }

    render(
      <StrictMode>
        <MeasuredHost />
      </StrictMode>,
    )

    // Toggle button rendered and pressed
    const measuredToggle = screen.getByTestId('find-measured-only-toggle')
    expect(measuredToggle.getAttribute('aria-pressed')).toBe('true')
    expect(measuredToggle.textContent).toBe('仅看已确认实测')

    // Only confirmed item appears in result cards; pending/planned/disputed/raw_text_only/unfiled_raw MUST NOT appear as result cards!
    const renderedIds = Array.from(document.querySelectorAll('[data-result-id]')).map(
      (el) => el.getAttribute('data-result-id'),
    )
    expect(renderedIds).toEqual(['rec-confirmed-e018'])
    expect(screen.getByTestId('find-value-status-rec-confirmed-e018').textContent).toBe(
      formatFindValueStatus('confirmed'),
    )

    // Exclusion callout explicitly reports all 5 excluded non-measured items (including pending!) & their reasons
    const notice = screen.getByTestId('find-measured-excluded-notice')
    expect(notice.textContent).toContain('5')
    expect(notice.textContent).toContain('计划值（非实测）')
    expect(notice.textContent).toContain('存在争议（不计入实测对比）')
    expect(notice.textContent).toContain('待核对')
    expect(notice.textContent).toContain('仅原文命中')
    expect(notice.textContent).toContain('属于下周实验计划参数，尚未执行实测。')
    expect(notice.textContent).toContain(
      '电位读数存在争议（−1.50 V vs −1.40 V），不计入实测对比。',
    )
    expect(notice.textContent).toContain('L-18 核磁定量测定（待核对）')

    // Clicking "按原文查看全部命中" switches to literal mode and clears measuredOnly + auto-parsed filters
    await user.click(screen.getByRole('button', { name: '按原文查看全部命中' }))
    expect(screen.getByTestId('find-view').getAttribute('data-find-mode')).toBe(
      'literal',
    )
    expect(screen.queryByTestId('find-measured-excluded-notice')).toBeNull()
    expect(measuredToggle.getAttribute('aria-pressed')).toBe('false')

    // All 6 items now appear with clear valueStatus badges
    const allRenderedIds = Array.from(
      document.querySelectorAll('[data-result-id]'),
    ).map((el) => el.getAttribute('data-result-id'))
    expect(allRenderedIds).toHaveLength(6)
    expect(screen.getByTestId('find-value-status-rec-planned-next').textContent).toBe(
      '计划值（非实测）',
    )
    expect(screen.getByTestId('find-value-status-rec-disputed-s04').textContent).toBe(
      '存在争议（不计入实测对比）',
    )
    expect(screen.getByTestId('find-value-status-rec-raw-text-only').textContent).toBe(
      '仅原文命中',
    )
    expect(onFilterChange).toHaveBeenCalled()
    expect(onSearch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mode: 'literal',
        filters: expect.not.objectContaining({ measuredOnly: true }),
      }),
    )

    // When ALL hits are planned/disputed (0 confirmed hits), exclusion notice + fallback button still appear cleanly
    cleanup()
    renderFindView({
      findKey: 'all-excluded-measured',
      query: 'pH 2.5',
      filters: { measuredOnly: true },
      items: [MIXED_MEASURED_ITEMS[1]!, MIXED_MEASURED_ITEMS[2]!],
      onSearch: vi.fn(),
    })
    expect(screen.getByTestId('find-empty-state')).toBeTruthy()
    const allExcludedNotice = screen.getByTestId('find-measured-excluded-notice')
    expect(allExcludedNotice.textContent).toContain('2')
    expect(
      within(allExcludedNotice).getByRole('button', { name: '按原文查看全部命中' }),
    ).toBeTruthy()
  })

  test('3. Save Smart View dialog: IME-safe Enter, validation, pin-to-home, attribution vs excluded threshold preview, and receipt success', async () => {
    const user = userEvent.setup()
    const receivedCommands: FindSmartViewSaveCommand[] = []

    const onSaveSmartView = vi.fn(
      (cmd: FindSmartViewSaveCommand): FindSmartViewReceipt => {
        receivedCommands.push(cloneFindSmartViewSaveCommand(cmd))
        return {
          id: '00000000-0000-4000-a000-000000000701',
          label: cmd.label,
          version: 1,
          pinned: cmd.pinToHome,
        }
      },
    )

    renderFindView({
      findKey: 'smart-view-save-ok',
      query: '苹果酸 pH 2.5',
      filters: {
        ...EXPLAINABLE_MALATE_FILTERS,
        measuredOnly: true,
      },
      items: [MIXED_MEASURED_ITEMS[0]!],
      onSearch: vi.fn(),
      onSaveSmartView,
    })

    const triggerBtn = screen.getByTestId('find-save-smart-view-btn')
    await user.click(triggerBtn)

    const dialogForm = screen.getByTestId('find-save-smart-view-dialog')
    const nameInput = within(dialogForm).getByRole('textbox', {
      name: /智能视图名称/,
    }) as HTMLInputElement
    expect(document.activeElement).toBe(nameInput)

    // Summary shows attribution (folder) vs excluded result thresholds (auto_parsed, field_range, measured_only)
    const attributionBox = within(dialogForm).getByTestId(
      'find-smart-view-attribution',
    )
    expect(attributionBox.textContent).toContain('目录：电催化筛选')

    const thresholdWarning = within(dialogForm).getByTestId(
      'find-smart-view-excluded-thresholds',
    )
    expect(thresholdWarning.textContent).toContain(
      '以下条件属于结果/筛选阈值，后续基于此视图新建记录时不会自动继承',
    )
    expect(thresholdWarning.textContent).toContain('底物 苹果酸')
    expect(thresholdWarning.textContent).toContain('pH 2.5')
    expect(thresholdWarning.textContent).toContain('仅已确认实测')

    // Validation: empty submission keeps dialog open and marks aria-invalid="true"
    await user.click(within(dialogForm).getByTestId('find-smart-view-confirm-btn'))
    expect(onSaveSmartView).not.toHaveBeenCalled()
    expect(nameInput.getAttribute('aria-invalid')).toBe('true')
    expect(
      within(dialogForm).getByTestId('find-smart-view-label-error').textContent,
    ).toContain('请输入智能视图名称')

    // Validation: NUL and lone surrogate and >255 rejected
    fireEvent.change(nameInput, { target: { value: '坏\u0000名字' } })
    await user.click(within(dialogForm).getByTestId('find-smart-view-confirm-btn'))
    expect(onSaveSmartView).not.toHaveBeenCalled()
    expect(
      within(dialogForm).getByTestId('find-smart-view-label-error').textContent,
    ).toContain('U+0000')

    fireEvent.change(nameInput, { target: { value: '坏\uD800名字' } })
    await user.click(within(dialogForm).getByTestId('find-smart-view-confirm-btn'))
    expect(onSaveSmartView).not.toHaveBeenCalled()
    expect(
      within(dialogForm).getByTestId('find-smart-view-label-error').textContent,
    ).toContain('孤立代理')

    fireEvent.change(nameInput, { target: { value: '长'.repeat(256) } })
    await user.click(within(dialogForm).getByTestId('find-smart-view-confirm-btn'))
    expect(onSaveSmartView).not.toHaveBeenCalled()
    expect(
      within(dialogForm).getByTestId('find-smart-view-label-error').textContent,
    ).toContain('255')

    // Valid name + check "保存并固定到首页"
    fireEvent.change(nameInput, { target: { value: '苹果酸 pH 2.5 已确认实测' } })
    const pinCheckbox = within(dialogForm).getByRole('checkbox', {
      name: '保存并固定到首页',
    }) as HTMLInputElement
    expect(pinCheckbox.checked).toBe(false)
    await user.click(pinCheckbox)
    expect(pinCheckbox.checked).toBe(true)

    // IME-safe Enter guards block premature submit (isComposing, keyCode 229, Safari window)
    fireEvent(
      nameInput,
      createKeyDownEvent({ key: 'Enter', isComposing: true, keyCode: 13 }),
    )
    fireEvent(
      nameInput,
      createKeyDownEvent({ key: 'Enter', isComposing: false, keyCode: 229 }),
    )
    const compEnd = new Event('compositionend', { bubbles: true })
    Object.defineProperty(compEnd, 'timeStamp', { configurable: true, value: 400 })
    fireEvent(nameInput, compEnd)
    fireEvent(
      nameInput,
      createKeyDownEvent({
        key: 'Enter',
        isComposing: false,
        keyCode: 13,
        timeStamp: 420,
      }),
    )
    expect(onSaveSmartView).not.toHaveBeenCalled()

    // Normal Enter outside IME window submits!
    fireEvent(
      nameInput,
      createKeyDownEvent({
        key: 'Enter',
        isComposing: false,
        keyCode: 13,
        timeStamp: 600,
      }),
    )

    expect(onSaveSmartView).toHaveBeenCalledTimes(1)
    expect(receivedCommands[0]).toEqual({
      label: '苹果酸 pH 2.5 已确认实测',
      query: '苹果酸 pH 2.5',
      mode: 'smart',
      filters: {
        ...EXPLAINABLE_MALATE_FILTERS,
        measuredOnly: true,
      },
      pinToHome: true,
    })

    // Dialog closes, saved banner renders, focus restores to trigger button
    expect(screen.queryByTestId('find-save-smart-view-dialog')).toBeNull()
    expect(screen.getByTestId('find-smart-view-saved-banner').textContent).toContain(
      '已保存智能视图“苹果酸 pH 2.5 已确认实测”并已固定到首页',
    )
    expect(document.activeElement).toBe(triggerBtn)
  })

  test('4. Save Smart View keeps dialog open on tampered command / invalid receipt / duplicate ID / raw error and enforces single-flight & findKey fence', async () => {
    const user = userEvent.setup()
    let mode: 'tamper' | 'duplicate' | 'raw_error' | 'async_fence' = 'tamper'
    const pendingDeferred = createDeferred<FindSmartViewReceipt>()

    const onSaveSmartView = vi.fn((cmd: FindSmartViewSaveCommand) => {
      if (mode === 'tamper') {
        // Mutate passed command object and echo mutated label -> MUST be caught because FindView clones before call!
        cmd.label = '被篡改的名称'
        return {
          id: 'sv-tamper-1',
          label: '被篡改的名称',
          version: 1,
          pinned: cmd.pinToHome,
        }
      }
      if (mode === 'duplicate') {
        return {
          id: 'sv-existing-01',
          label: cmd.label,
          version: 1,
          pinned: cmd.pinToHome,
        }
      }
      if (mode === 'raw_error') {
        throw new Error(
          'POST https://secret-host.internal/api?token=SECRET_XYZ failed',
        )
      }
      return pendingDeferred.promise
    })

    function FenceHost() {
      const [findKey, setFindKey] = useState('account-a')
      return (
        <div>
          <button type="button" onClick={() => setFindKey('account-b')}>
            切换账号
          </button>
          <FindView
            findKey={findKey}
            query={findKey === 'account-a' ? '苹果酸 pH 2.5' : ''}
            filters={findKey === 'account-a' ? EXPLAINABLE_MALATE_FILTERS : {}}
            items={[MIXED_MEASURED_ITEMS[0]!]}
            existingSmartViewIds={['sv-existing-01']}
            onSearch={vi.fn()}
            onSaveSmartView={onSaveSmartView}
          />
        </div>
      )
    }

    render(
      <StrictMode>
        <FenceHost />
      </StrictMode>,
    )

    await user.click(screen.getByTestId('find-save-smart-view-btn'))
    const dialogForm = screen.getByTestId('find-save-smart-view-dialog')
    const nameInput = within(dialogForm).getByRole('textbox', {
      name: /智能视图名称/,
    })
    fireEvent.change(nameInput, { target: { value: '我的筛选视图' } })

    // 1) Tampered command -> rejected as INVALID_RECEIPT, dialog stays open!
    await user.click(within(dialogForm).getByTestId('find-smart-view-confirm-btn'))
    expect(screen.getByTestId('find-save-smart-view-dialog')).toBeTruthy()
    expect(
      within(dialogForm).getByTestId('find-smart-view-error').textContent,
    ).toContain('未确认生效')
    expect(screen.queryByTestId('find-smart-view-saved-banner')).toBeNull()

    // 2) Duplicate ID in existingSmartViewIds -> rejected, dialog stays open!
    mode = 'duplicate'
    await user.click(within(dialogForm).getByTestId('find-smart-view-confirm-btn'))
    expect(screen.getByTestId('find-save-smart-view-dialog')).toBeTruthy()
    expect(
      within(dialogForm).getByTestId('find-smart-view-error').textContent,
    ).toContain('未确认生效')

    // 3) Raw error with secret/URL -> mapped safely without echoing secret or URL, dialog stays open!
    mode = 'raw_error'
    await user.click(within(dialogForm).getByTestId('find-smart-view-confirm-btn'))
    const errText = within(dialogForm).getByTestId('find-smart-view-error').textContent
    expect(errText).not.toContain('secret-host.internal')
    expect(errText).not.toContain('SECRET_XYZ')
    expect(errText).toContain('未能完成')
    expect(screen.getByTestId('find-save-smart-view-dialog')).toBeTruthy()

    // 4) Single-flight guard + findKey mid-flight switch aborts/resets with zero cross-account leak!
    mode = 'async_fence'
    const callsBeforeAsync = onSaveSmartView.mock.calls.length
    const confirmBtn = within(dialogForm).getByTestId(
      'find-smart-view-confirm-btn',
    ) as HTMLButtonElement
    await user.click(confirmBtn)
    expect(onSaveSmartView).toHaveBeenCalledTimes(callsBeforeAsync + 1)
    expect(confirmBtn.disabled).toBe(true)

    // Programmatic second submit while in-flight is blocked by submittingRef
    fireEvent.submit(dialogForm)
    expect(onSaveSmartView).toHaveBeenCalledTimes(callsBeforeAsync + 1)

    // Switch findKey mid-flight -> dialog immediately closes & resets!
    await user.click(screen.getByRole('button', { name: '切换账号' }))
    expect(screen.queryByTestId('find-save-smart-view-dialog')).toBeNull()
    expect(screen.queryByTestId('find-smart-view-saved-banner')).toBeNull()

    // Late resolution from account-a MUST NOT leak banner into account-b!
    await act(async () => {
      pendingDeferred.resolve({
        id: '00000000-0000-4000-a000-000000000999',
        label: '我的筛选视图',
        version: 1,
        pinned: false,
      })
      await Promise.resolve()
    })
    expect(screen.queryByTestId('find-smart-view-saved-banner')).toBeNull()
    expect(screen.queryByTestId('find-save-smart-view-dialog')).toBeNull()

    // Also verify late REJECTION after findKey switch never leaks error into new account
    cleanup()
    const rejectDeferred = createDeferred<FindSmartViewReceipt>()
    function RejectFenceHost() {
      const [findKey, setFindKey] = useState('acct-1')
      return (
        <div>
          <button type="button" onClick={() => setFindKey('acct-2')}>
            切到acct2
          </button>
          <FindView
            findKey={findKey}
            query="苹果酸"
            items={[]}
            onSearch={vi.fn()}
            onSaveSmartView={() => rejectDeferred.promise}
          />
        </div>
      )
    }
    render(
      <StrictMode>
        <RejectFenceHost />
      </StrictMode>,
    )
    await user.click(screen.getByTestId('find-save-smart-view-btn'))
    const form2 = screen.getByTestId('find-save-smart-view-dialog')
    fireEvent.change(
      within(form2).getByRole('textbox', { name: /智能视图名称/ }),
      { target: { value: '视图A' } },
    )
    await user.click(within(form2).getByTestId('find-smart-view-confirm-btn'))
    await user.click(screen.getByRole('button', { name: '切到acct2' }))
    await act(async () => {
      rejectDeferred.reject({ code: 'SESSION_EXPIRED' })
      await Promise.resolve()
    })
    expect(screen.queryByTestId('find-save-smart-view-dialog')).toBeNull()
    expect(screen.queryByTestId('find-smart-view-error')).toBeNull()
    expect(screen.queryByTestId('find-error-banner')).toBeNull()
  })

  test('5. readOnly and missing onSaveSmartView render disabled button with honest hint', () => {
    renderFindView({
      query: '苹果酸',
      items: [],
      showSmartViewActions: true,
    })

    const disabledBtn = screen.getByTestId(
      'find-save-smart-view-btn',
    ) as HTMLButtonElement
    expect(disabledBtn.disabled).toBe(true)
    expect(
      screen.getByTestId('find-save-smart-view-disabled-hint').textContent,
    ).toContain('未连接智能视图保存能力，不会伪造保存结果')

    cleanup()
    renderFindView({
      query: '苹果酸',
      items: [],
      readOnly: true,
      onSaveSmartView: vi.fn(),
    })

    const readOnlyBtn = screen.getByTestId(
      'find-save-smart-view-btn',
    ) as HTMLButtonElement
    expect(readOnlyBtn.disabled).toBe(true)
    expect(
      screen.getByTestId('find-save-smart-view-disabled-hint').textContent,
    ).toContain('未连接智能视图保存能力，不会伪造保存结果')
  })

  test('6. harness supports optional G13 enableSmartViewSave + showMeasuredOnlyFilter while keeping defaults untouched', async () => {
    const user = userEvent.setup()

    // Default harness keeps G06 DOM untouched (no extra G13 controls)
    const defaultContainer = document.createElement('div')
    document.body.appendChild(defaultContainer)
    let defaultHarness!: ReturnType<typeof mountFindViewHarness>
    await act(async () => {
      defaultHarness = mountFindViewHarness(defaultContainer)
    })
    try {
      await waitFor(() => {
        expect(within(defaultContainer).getByTestId('find-view')).toBeTruthy()
      })
      expect(
        within(defaultContainer).queryByTestId('find-save-smart-view-btn'),
      ).toBeNull()
      expect(
        within(defaultContainer).queryByTestId('find-measured-only-toggle'),
      ).toBeNull()
    } finally {
      await act(async () => {
        defaultHarness.unmount()
      })
      defaultContainer.remove()
    }

    // Opt-in G13 harness records savedSmartViews cleanly
    const g13Container = document.createElement('div')
    document.body.appendChild(g13Container)
    let g13Harness!: ReturnType<typeof mountFindViewHarness>
    await act(async () => {
      g13Harness = mountFindViewHarness(g13Container, {
        enableSmartViewSave: true,
        showMeasuredOnlyFilter: true,
        filters: { ...EXPLAINABLE_MALATE_FILTERS, measuredOnly: true },
        items: MIXED_MEASURED_ITEMS,
        page2Items: [],
        nextCursor: null,
      })
    })
    try {
      await waitFor(() => {
        expect(
          within(g13Container).getByTestId('find-save-smart-view-btn'),
        ).toBeTruthy()
      })
      expect(
        within(g13Container).getByTestId('find-measured-excluded-notice'),
      ).toBeTruthy()

      await user.click(
        within(g13Container).getByTestId('find-save-smart-view-btn'),
      )
      const dialogForm = within(g13Container).getByTestId(
        'find-save-smart-view-dialog',
      )
      const input = within(dialogForm).getByRole('textbox', {
        name: /智能视图名称/,
      })
      await user.type(input, '苹果酸实测视图')
      await user.click(
        within(dialogForm).getByRole('checkbox', { name: '保存并固定到首页' }),
      )
      await user.click(
        within(dialogForm).getByTestId('find-smart-view-confirm-btn'),
      )

      await waitFor(() => {
        expect(g13Harness.log.savedSmartViews).toHaveLength(1)
      })
      expect(g13Harness.log.savedSmartViews[0]?.command.label).toBe(
        '苹果酸实测视图',
      )
      expect(g13Harness.log.savedSmartViews[0]?.command.pinToHome).toBe(true)
      expect(g13Harness.log.savedSmartViews[0]?.receipt.pinned).toBe(true)
      expect(
        within(g13Container).getByTestId('harness-status').textContent,
      ).toContain('saved-smart-view:')
    } finally {
      await act(async () => {
        g13Harness.unmount()
      })
      g13Container.remove()
    }
  })

  test('7. P1-2 + P1-6 + P1-7 UI regressions: stale baseline blocks submit, ambiguous folders warn, omitted pinned never overclaims, and throwing error getter is safe', async () => {
    const user = userEvent.setup()
    const onSaveSmartView = vi.fn(
      (cmd: FindSmartViewSaveCommand): FindSmartViewReceipt => ({
        id: '00000000-0000-4000-a000-000000000801',
        label: cmd.label,
        version: 1,
        // Intentionally omit `pinned` when pinToHome is false -> valid, MUST NOT claim pinned!
      }),
    )

    // (a) Stale baseline guard + multi-folder ambiguity warning in Save Smart View dialog
    function StaleAndAmbiguousHost() {
      const [queryText, setQueryText] = useState('苹果酸 pH 2.5')
      const [mode, setMode] = useState<FindMode>('smart')
      const [filters, setFilters] = useState<FindFilters>({
        folderId: 'folder-a',
        folderLabel: '电催化筛选',
        chips: [
          {
            id: 'folder:b',
            kind: 'folder',
            label: '目录：对照系列',
            value: 'folder-b',
            role: 'attribution',
          },
        ],
      })

      return (
        <div>
          <button type="button" onClick={() => setQueryText('柠檬酸 pH 3.0')}>
            外部修改搜索词
          </button>
          <button type="button" onClick={() => setMode('literal')}>
            外部切换模式
          </button>
          <button
            type="button"
            onClick={() => setFilters({ folderId: 'folder-a', folderLabel: '电催化筛选' })}
          >
            外部修改筛选
          </button>
          <FindView
            findKey="stale-baseline-scope"
            query={queryText}
            mode={mode}
            filters={filters}
            items={[]}
            onSearch={vi.fn()}
            onSaveSmartView={onSaveSmartView}
          />
        </div>
      )
    }

    render(
      <StrictMode>
        <StaleAndAmbiguousHost />
      </StrictMode>,
    )

    await user.click(screen.getByTestId('find-save-smart-view-btn'))
    const dialogForm = screen.getByTestId('find-save-smart-view-dialog')

    // Multi-folder ambiguity renders explicit ambiguity warning in attribution box
    const ambiguousBox = within(dialogForm).getByTestId(
      'find-smart-view-ambiguous-attribution',
    )
    expect(ambiguousBox.textContent).toContain('歧义')
    expect(ambiguousBox.textContent).toContain('目录：电催化筛选')
    expect(ambiguousBox.textContent).toContain('目录：对照系列')

    const nameInput = within(dialogForm).getByRole('textbox', {
      name: /智能视图名称/,
    })
    await user.type(nameInput, '测试防过期视图')

    // Mutate live query while dialog is open -> stale alert appears & confirm button disables!
    await user.click(screen.getByRole('button', { name: '外部修改搜索词' }))
    const staleAlert = within(dialogForm).getByTestId('find-smart-view-stale-notice')
    expect(staleAlert.getAttribute('role')).toBe('alert')
    expect(staleAlert.textContent).toContain('搜索词')
    const confirmBtn = within(dialogForm).getByTestId(
      'find-smart-view-confirm-btn',
    ) as HTMLButtonElement
    expect(confirmBtn.disabled).toBe(true)

    // Mutate mode & filters too -> stale alert includes all changed parts
    await user.click(screen.getByRole('button', { name: '外部切换模式' }))
    await user.click(screen.getByRole('button', { name: '外部修改筛选' }))
    expect(staleAlert.textContent).toContain('检索模式')
    expect(staleAlert.textContent).toContain('筛选条件')

    // Programmatic submit or Enter on stale baseline MUST NOT call onSaveSmartView!
    fireEvent.submit(dialogForm)
    expect(onSaveSmartView).not.toHaveBeenCalled()

    // Close and reopen captures the fresh baseline cleanly -> now submits!
    await user.click(within(dialogForm).getByRole('button', { name: '取消' }))
    await user.click(screen.getByTestId('find-save-smart-view-btn'))
    const freshForm = screen.getByTestId('find-save-smart-view-dialog')
    expect(within(freshForm).queryByTestId('find-smart-view-stale-notice')).toBeNull()
    await user.type(
      within(freshForm).getByRole('textbox', { name: /智能视图名称/ }),
      '最新条件视图',
    )

    // Checking pinToHome with a non-void receipt that omits `pinned` MUST be rejected & keep dialog open!
    const pinBox = within(freshForm).getByRole('checkbox', { name: '保存并固定到首页' })
    await user.click(pinBox)
    await user.click(within(freshForm).getByTestId('find-smart-view-confirm-btn'))
    expect(onSaveSmartView).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('find-save-smart-view-dialog')).toBeTruthy()
    expect(within(freshForm).getByTestId('find-smart-view-error').textContent).toContain('未确认生效')
    expect(screen.queryByTestId('find-smart-view-saved-banner')).toBeNull()

    // Unchecking pinToHome succeeds with omitted `pinned`, and banner MUST NOT say "并已固定到首页"
    await user.click(pinBox)
    await user.click(within(freshForm).getByTestId('find-smart-view-confirm-btn'))
    expect(onSaveSmartView).toHaveBeenCalledTimes(2)
    expect(onSaveSmartView.mock.calls[1]?.[0]?.query).toBe('柠檬酸 pH 3.0')
    expect(onSaveSmartView.mock.calls[1]?.[0]?.mode).toBe('literal')
    const savedBanner = screen.getByTestId('find-smart-view-saved-banner')
    expect(savedBanner.textContent).toBe('已保存智能视图“最新条件视图”')
    expect(savedBanner.textContent).not.toContain('已固定到首页')

    // (b) Throwing-getter error thrown by onSaveSmartView never crashes or leaks secret URL
    cleanup()
    renderFindView({
      findKey: 'throwing-getter-save',
      query: '苹果酸',
      items: [],
      onSearch: vi.fn(),
      onSaveSmartView: () => {
        throw {
          get code() {
            throw new Error('https://secret.internal/leak')
          },
        }
      },
    })
    await user.click(screen.getByTestId('find-save-smart-view-btn'))
    const formErr = screen.getByTestId('find-save-smart-view-dialog')
    await user.type(
      within(formErr).getByRole('textbox', { name: /智能视图名称/ }),
      '异常测试视图',
    )
    await user.click(within(formErr).getByTestId('find-smart-view-confirm-btn'))
    const safeErr = within(formErr).getByTestId('find-smart-view-error')
    expect(safeErr.textContent).toContain('未能完成')
    expect(safeErr.textContent).not.toContain('secret.internal')
  })

  test('e37460f regressions: measuredOnly requires explicit confirmed valueStatus, folder conflict detected before id dedup, and throwing .then getter never leaks or locks save dialog', async () => {
    // 1. P1: Missing valueStatus raw-text MUST be excluded under measuredOnly=true (0/1/0), while visible when measuredOnly is off
    const rawNoStatus: FindResultItem = {
      kind: 'note',
      id: 'n',
      label: 'pH 2.5',
      matchKind: 'body',
    }
    const confirmedItem: FindResultItem = {
      kind: 'experiment',
      id: 'exp-ok',
      label: 'pH 2.5 实测',
      matchKind: 'body',
      execution: 'ended',
      filing: 'archived',
      valueStatus: 'confirmed',
    }
    const plannedItem: FindResultItem = {
      kind: 'experiment',
      id: 'exp-plan',
      label: 'pH 2.5 计划',
      matchKind: 'body',
      execution: 'ended',
      filing: 'archived',
      valueStatus: 'planned',
    }

    const singleRaw = partitionMeasuredFilterItems([rawNoStatus], true)
    expect(singleRaw.visible).toHaveLength(0)
    expect(singleRaw.excludedNonMeasured).toHaveLength(1)

    expect(partitionMeasuredFilterItems([rawNoStatus], true).visible).toHaveLength(0)
    expect(partitionMeasuredFilterItems([confirmedItem], true).visible).toHaveLength(1)
    expect(partitionMeasuredFilterItems([plannedItem], true).visible).toHaveLength(0)

    const mixedMeasured = partitionMeasuredFilterItems([rawNoStatus, confirmedItem, plannedItem], true)
    expect(mixedMeasured.visible.map((i) => i.id)).toEqual(['exp-ok'])
    expect(mixedMeasured.excludedNonMeasured.map((i) => i.id)).toEqual(['n', 'exp-plan'])

    // Without measuredOnly filter, raw-text without status remains visible
    const unfiltered = partitionMeasuredFilterItems([rawNoStatus, confirmedItem, plannedItem], false)
    expect(unfiltered.visible.map((i) => i.id)).toEqual(['n', 'exp-ok', 'exp-plan'])
    expect(unfiltered.excludedNonMeasured).toHaveLength(0)

    // 2. P2: classifyFindChipsForNewRecordPreview checks folder conflict BEFORE id deduplication
    const conflictingFolders = classifyFindChipsForNewRecordPreview({
      folderId: 'A',
      folderLabel: '甲',
      chips: [{ id: 'filter:folder', kind: 'folder', label: '乙', value: 'B' }],
    })
    expect(conflictingFolders.inheritedAttribution).toEqual([])
    expect(conflictingFolders.ambiguousAttributions).toHaveLength(2)
    expect(conflictingFolders.ambiguousAttributions.map((c) => c.value)).toEqual(['B', 'A'])

    // Identical folder in both top-level and chips is NOT ambiguous
    const sameFolderBoth = classifyFindChipsForNewRecordPreview({
      folderId: 'A',
      folderLabel: '甲',
      chips: [{ id: 'filter:folder', kind: 'folder', label: '目录：甲', value: 'A' }],
    })
    expect(sameFolderBoth.ambiguousAttributions).toEqual([])
    expect(sameFolderBoth.inheritedAttribution).toHaveLength(1)
    expect(sameFolderBoth.inheritedAttribution[0]?.value).toBe('A')

    // 3. Static: throwing `.then` getter on onSaveSmartView return value must NOT throw uncaught, leak secret, or lock dialog
    const user = userEvent.setup()
    let callCount = 0
    const onSaveSmartView = vi.fn((cmd: FindSmartViewSaveCommand) => {
      callCount += 1
      if (callCount === 1) {
        const hostileThenable = {}
        Object.defineProperty(hostileThenable, 'then', {
          get() {
            throw new Error('https://secret.then-getter.internal/token=XYZ')
          },
        })
        return hostileThenable as unknown as Promise<FindSmartViewReceipt>
      }
      return {
        id: '00000000-0000-4000-a000-000000000999',
        label: cmd.label,
        version: 1,
        pinned: cmd.pinToHome,
      }
    })

    renderFindView({
      findKey: 'throwing-then-getter-save',
      query: '苹果酸',
      items: [confirmedItem],
      onSearch: vi.fn(),
      onSaveSmartView,
    })

    await user.click(screen.getByTestId('find-save-smart-view-btn'))
    const dialog = screen.getByTestId('find-save-smart-view-dialog')
    await user.type(
      within(dialog).getByRole('textbox', { name: /智能视图名称/ }),
      '防锁死视图',
    )
    const confirmBtn = within(dialog).getByTestId('find-smart-view-confirm-btn') as HTMLButtonElement
    await user.click(confirmBtn)

    // Dialog stays open, unlocked (not stuck submitting), and shows sanitized message without secret leak
    const errEl = within(dialog).getByTestId('find-smart-view-error')
    expect(errEl.textContent).toContain('未能完成')
    expect(errEl.textContent).not.toContain('secret.then-getter')
    expect(errEl.textContent).not.toContain('XYZ')
    expect(confirmBtn.disabled).toBe(false)

    // Retry succeeds cleanly after the throwing .then getter failure
    await user.click(confirmBtn)
    expect(onSaveSmartView).toHaveBeenCalledTimes(2)
    expect(screen.queryByTestId('find-save-smart-view-dialog')).toBeNull()
    expect(screen.getByTestId('find-smart-view-saved-banner').textContent).toContain('防锁死视图')
  })
})
