// @vitest-environment jsdom
import { StrictMode, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  HARNESS_FOLDER_IDS,
  HARNESS_RECORD_IDS,
  HARNESS_SMART_VIEW_IDS,
  createDefaultHarnessFolders,
  createG13HarnessExperimentColumns,
  createG13HarnessRecords,
  createG13HarnessSmartViews,
  mountLibraryViewHarness,
} from './harness.ts'
import {
  LibraryView,
  SMART_VIEW_ERROR_MESSAGES,
  SMART_VIEW_INVALID_RECEIPT_MESSAGE,
  buildNewRecordAttributionPreview,
  classifyExperimentColumns,
  cloneSmartView,
  evaluateRecordAgainstSmartView,
  explainSmartViewConditionMismatch,
  extractSafeLibraryErrorCode,
  filterLibraryRecords,
  formatFieldCellDisplay,
  mapLibraryError,
  mapSmartViewError,
  normalizeUnit,
  resolveRecordCellDisplayForColumn,
  validateSmartViewMutationReceipt,
  type CreateRecordFromSmartViewCommand,
  type LibraryFolderItem,
  type LibraryRecordItem,
  type LibraryReturnState,
  type SmartViewDepartureNotice,
  type SmartViewItem,
} from './index.ts'

import {
  createDeferred,
  scopeBar,
  setupSemiControlled,
  pinResolvedDuringCreate,
  pinRejectedDuringCreate,
  lateCreateOnControlledReturn,
  lateRemoveOnControlledReturn,
  filterChangeDuringColumns,
  switchWithoutColumnState,
} from './tests/smart-view-switches.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('smart-view-state pure engine: attribution safety, column classification, evaluation & receipt validation', () => {
  test('buildNewRecordAttributionPreview keeps unambiguous attribution, skips conflicting projects, and strictly excludes all result thresholds even when mislabeled', () => {
    const folders: LibraryFolderItem[] = [
      ...createDefaultHarnessFolders(),
      {
        id: '11111111-1111-4111-8111-111111111199',
        kind: 'project',
        label: '柠檬酸对照课题',
        version: 1,
        recordIds: [],
        removed: false,
      },
    ]

    // 1) Unambiguous attribution + mislabeled result thresholds + scope conditions
    const singleProjectView: SmartViewItem = {
      id: 'sv-defense-check',
      label: '苹果酸 pH 2.5 精准筛查',
      version: 2,
      conditions: [
        {
          id: 'c-proj',
          kind: 'project',
          label: '课题：苹果酸筛选',
          value: '苹果酸筛选',
          targetId: HARNESS_FOLDER_IDS.malicProject,
          role: 'attribution',
        },
        {
          id: 'c-tag',
          kind: 'tag',
          label: '标签：待定量',
          value: '待定量',
          role: 'attribution',
        },
        {
          id: 'c-kind',
          kind: 'record_kind',
          label: '类型：实验',
          value: 'experiment',
          role: 'attribution',
        },
        // Mislabeled role: 'attribution' on result threshold kinds MUST STILL be excluded!
        {
          id: 'c-ph-mislabeled',
          kind: 'field_equals',
          fieldKey: 'ph',
          label: 'pH = 2.5',
          value: '2.5',
          role: 'attribution',
        },
        {
          id: 'c-range-mislabeled',
          kind: 'field_range',
          fieldKey: 'faradaic_eff',
          label: '法拉第效率 60–90%',
          value: '60..90',
          numericRange: { min: 60, max: 90, unit: '%' },
          role: 'attribution',
        },
        {
          id: 'c-unit-mislabeled',
          kind: 'unit',
          fieldKey: 'potential',
          label: '单位：V',
          value: 'V',
          role: 'attribution',
        },
        {
          id: 'c-det-mislabeled',
          kind: 'detection_state',
          fieldKey: 'byproduct_yield',
          label: '检出状态：未检出',
          value: 'not_detected',
          role: 'attribution',
        },
        // Scope-only conditions also NOT inherited
        {
          id: 'c-text',
          kind: 'text_query',
          label: '关键词：苹果酸',
          value: '苹果酸',
          role: 'attribution',
        },
        {
          id: 'c-date',
          kind: 'date_range',
          label: '日期：2026-12-22',
          value: '2026-12-22',
          role: 'scope',
        },
      ],
    }

    const preview = buildNewRecordAttributionPreview(singleProjectView, folders)
    expect(preview.suggestedAttributions).toEqual([
      expect.objectContaining({
        kind: 'folder',
        folderId: HARNESS_FOLDER_IDS.malicProject,
        label: '苹果酸筛选',
      }),
      expect.objectContaining({
        kind: 'folder',
        folderId: HARNESS_FOLDER_IDS.pendingQuantTag,
        label: '待定量',
      }),
      expect.objectContaining({
        kind: 'record_kind',
        recordKind: 'experiment',
        label: '实验',
      }),
    ])
    expect(preview.ambiguousSkipped).toEqual([])
    expect(preview.excludedResultThresholds.map((c) => c.id)).toEqual([
      'c-ph-mislabeled',
      'c-range-mislabeled',
      'c-unit-mislabeled',
      'c-det-mislabeled',
    ])
    expect(preview.nonAttributionScopeConditions.map((c) => c.id)).toEqual(['c-text', 'c-date'])

    // 2) Conflicting projects & conflicting record_kind -> moved to ambiguousSkipped!
    const conflictingView: SmartViewItem = {
      id: 'sv-conflict',
      label: '多课题对比',
      version: 1,
      conditions: [
        {
          id: 'c-p1',
          kind: 'project',
          label: '课题：苹果酸筛选',
          value: '苹果酸筛选',
          targetId: HARNESS_FOLDER_IDS.malicProject,
          role: 'attribution',
        },
        {
          id: 'c-p2',
          kind: 'project',
          label: '课题：柠檬酸对照课题',
          value: '柠檬酸对照课题',
          targetId: '11111111-1111-4111-8111-111111111199',
          role: 'attribution',
        },
        {
          id: 'c-k1',
          kind: 'record_kind',
          label: '类型：实验',
          value: 'experiment',
          role: 'attribution',
        },
        {
          id: 'c-k2',
          kind: 'record_kind',
          label: '类型：测定',
          value: 'measurement',
          role: 'attribution',
        },
      ],
    }
    const conflictPreview = buildNewRecordAttributionPreview(conflictingView, folders)
    expect(conflictPreview.suggestedAttributions).toEqual([])
    expect(conflictPreview.ambiguousSkipped).toHaveLength(2)
    expect(conflictPreview.ambiguousSkipped.map((item) => item.kind)).toEqual([
      'project',
      'record_kind',
    ])
  })

  test('classifyExperimentColumns places difference columns first, collapses common columns, and separates explicit 0 from missing/not_detected/below_loq/disputed/planned', () => {
    const records = createG13HarnessRecords().slice(0, 3) // E-017, E-018, E-019
    const columns = createG13HarnessExperimentColumns()

    const classified = classifyExperimentColumns(records, columns)
    expect(classified.differenceColumns.map((c) => c.key)).toEqual([
      'ph',
      'byproduct_yield',
      'faradaic_eff',
      'electrode',
    ])
    expect(classified.commonColumns.map((c) => c.key)).toEqual(['potential', 'duration'])
    expect(classified.commonColumns[0]?.commonValueSummary).toBe('−1.40 V vs Ag/AgCl')
    expect(classified.commonColumns[1]?.commonValueSummary).toBe('3 h')

    // Single record -> all columns in differenceColumns, commonColumns empty
    const singleClassified = classifyExperimentColumns([records[0]!], columns)
    expect(singleClassified.differenceColumns).toHaveLength(columns.length)
    expect(singleClassified.commonColumns).toEqual([])

    // Canonical signatures strictly distinguish explicit zero vs missing vs not_detected vs below_loq vs disputed vs planned
    const explicitZero = formatFieldCellDisplay({
      key: 'y',
      label: '收率',
      value: '0',
      unit: '%',
      status: 'confirmed',
    })
    const missingCell = formatFieldCellDisplay({
      key: 'y',
      label: '收率',
      value: null,
      unit: '%',
      status: 'missing',
    })
    const notDetected = formatFieldCellDisplay({
      key: 'y',
      label: '收率',
      value: null,
      unit: '%',
      status: 'not_detected',
    })
    const belowLoq = formatFieldCellDisplay({
      key: 'y',
      label: '收率',
      value: '<0.05',
      unit: '%',
      status: 'below_loq',
    })
    const disputedZero = formatFieldCellDisplay({
      key: 'y',
      label: '收率',
      value: '0',
      unit: '%',
      status: 'disputed',
    })
    const plannedZero = formatFieldCellDisplay({
      key: 'y',
      label: '收率',
      value: '0',
      unit: '%',
      status: 'planned',
    })

    expect(explicitZero.text).toBe('0 %')
    expect(explicitZero.isExplicitZero).toBe(true)
    expect(explicitZero.showStatusBadge).toBe(false)
    expect(missingCell.text).toBe('未记录')
    expect(notDetected.text).toBe('未检出')
    expect(belowLoq.text).toBe('<0.05 %')
    expect(belowLoq.statusLabel).toBe('低于定量限')

    const signatures = new Set([
      explicitZero.canonicalSignature,
      missingCell.canonicalSignature,
      notDetected.canonicalSignature,
      belowLoq.canonicalSignature,
      disputedZero.canonicalSignature,
      plannedZero.canonicalSignature,
    ])
    expect(signatures.size).toBe(6)
  })

  test('evaluateRecordAgainstSmartView never lets disputed or planned cells silently match confirmed field_equals / field_range conditions', () => {
    const folders = createDefaultHarnessFolders()
    const baseRecord = createG13HarnessRecords()[1]! // E-018, pH 2.5 confirmed
    const view = createG13HarnessSmartViews()[0]! // requires pH = 2.5

    expect(evaluateRecordAgainstSmartView(baseRecord, view, folders).matches).toBe(true)

    const disputedRecord: LibraryRecordItem = {
      ...baseRecord,
      fields: baseRecord.fields?.map((c) => (c.key === 'ph' ? { ...c, status: 'disputed' } : c)),
    }
    const disputedEval = evaluateRecordAgainstSmartView(disputedRecord, view, folders)
    expect(disputedEval.matches).toBe(false)
    expect(disputedEval.unmetConditionLabels).toEqual(['pH = 2.5'])
    expect(explainSmartViewConditionMismatch(disputedRecord, view, folders)?.reason).toMatch(
      /争议状态/,
    )

    const plannedRecord: LibraryRecordItem = {
      ...baseRecord,
      fields: baseRecord.fields?.map((c) => (c.key === 'ph' ? { ...c, status: 'planned' } : c)),
    }
    const plannedEval = evaluateRecordAgainstSmartView(plannedRecord, view, folders)
    expect(plannedEval.matches).toBe(false)
    expect(explainSmartViewConditionMismatch(plannedRecord, view, folders)?.reason).toMatch(
      /计划值/,
    )
  })

  test('validateSmartViewMutationReceipt rejects tampered versions, symbol keys, extra props, throwing getters, and state mismatches', () => {
    const view = createG13HarnessSmartViews()[0]!
    const baseline = { label: view.label, conditionIds: view.conditions.map((c) => c.id) }

    // Valid pin receipt
    const validPin = validateSmartViewMutationReceipt(
      { action: 'pin', id: view.id, baseVersion: 1, pinned: true },
      { ...view, version: 2, pinned: true },
      baseline,
    )
    expect(validPin.ok).toBe(true)

    // Wrong version
    expect(
      validateSmartViewMutationReceipt(
        { action: 'pin', id: view.id, baseVersion: 1, pinned: true },
        { ...view, version: 1, pinned: true },
        baseline,
      ).ok,
    ).toBe(false)

    // Symbol key
    const withSymbol = { ...view, version: 2, pinned: true, [Symbol('leak')]: 1 }
    expect(
      validateSmartViewMutationReceipt(
        { action: 'pin', id: view.id, baseVersion: 1, pinned: true },
        withSymbol,
        baseline,
      ).ok,
    ).toBe(false)

    // Extra unknown key
    expect(
      validateSmartViewMutationReceipt(
        { action: 'pin', id: view.id, baseVersion: 1, pinned: true },
        { ...view, version: 2, pinned: true, extraProp: 'nope' },
        baseline,
      ).ok,
    ).toBe(false)

    // Throwing getter
    const throwingReceipt = { ...view, version: 2, pinned: true }
    Object.defineProperty(throwingReceipt, 'label', {
      enumerable: true,
      get() {
        throw new Error('boom')
      },
    })
    expect(
      validateSmartViewMutationReceipt(
        { action: 'pin', id: view.id, baseVersion: 1, pinned: true },
        throwingReceipt,
        baseline,
      ).ok,
    ).toBe(false)

    // Remove condition receipt still containing removed condition -> rejected
    expect(
      validateSmartViewMutationReceipt(
        { action: 'remove_condition', id: view.id, baseVersion: 1, conditionId: 'cond-ph-25' },
        { ...view, version: 2 },
        baseline,
      ).ok,
    ).toBe(false)

    // Update columns receipt with mismatched keys -> rejected
    expect(
      validateSmartViewMutationReceipt(
        {
          action: 'update_columns',
          id: view.id,
          baseVersion: 1,
          visibleColumnKeys: ['ph', 'electrode'],
          showCommonColumns: false,
        },
        { ...view, version: 2, visibleColumnKeys: ['ph'], showCommonColumns: false },
        baseline,
      ).ok,
    ).toBe(false)
  })
})

describe('LibraryView G13 Smart Views, ExperimentTable, Departure Notice & Safe New Record UI', () => {
  test('sidebar Smart View selection, pin-to-home mirroring & receipt rejection, condition removal focus restoration, and literal find callback', async () => {
    const user = userEvent.setup()
    const onOpenSmartViewInFind = vi.fn()
    let failNextPin = false

    function StatefulSmartViewApp() {
      const [smartViews, setSmartViews] = useState<SmartViewItem[]>(() =>
        createG13HarnessSmartViews(),
      )
      return (
        <LibraryView
          libraryKey="g13-space"
          folders={createDefaultHarnessFolders()}
          records={createG13HarnessRecords()}
          smartViews={smartViews}
          experimentColumns={createG13HarnessExperimentColumns()}
          enableExperimentTable
          onTogglePinSmartView={async (viewId, nextPinned, baseVersion) => {
            if (failNextPin) {
              failNextPin = false
              // Tampered receipt: version did not increment
              const current = smartViews.find((v) => v.id === viewId)!
              return { ...current, version: baseVersion, pinned: nextPinned }
            }
            const current = smartViews.find((v) => v.id === viewId)!
            const updated: SmartViewItem = {
              ...current,
              version: baseVersion + 1,
              pinned: nextPinned,
            }
            setSmartViews((prev) => prev.map((v) => (v.id === viewId ? updated : v)))
            return updated
          }}
          onRemoveSmartViewCondition={async (viewId, conditionId, baseVersion) => {
            const current = smartViews.find((v) => v.id === viewId)!
            const updated: SmartViewItem = {
              ...current,
              version: baseVersion + 1,
              conditions: current.conditions.filter((c) => c.id !== conditionId),
            }
            setSmartViews((prev) => prev.map((v) => (v.id === viewId ? updated : v)))
            return updated
          }}
          onOpenSmartViewInFind={onOpenSmartViewInFind}
        />
      )
    }

    render(
      <StrictMode>
        <StatefulSmartViewApp />
      </StrictMode>,
    )

    // Sidebar Smart Views section is visible
    const svCard = screen.getByTestId('smart-views-sidebar-card')
    await user.click(within(svCard).getByRole('button', { name: /^苹果酸 pH 2\.5 筛选/ }))
    expect(screen.getByRole('heading', { name: '智能视图：苹果酸 pH 2.5 筛选' })).toBeTruthy()

    // Invalid pin receipt triggers alert and does not confirm
    failNextPin = true
    await user.click(scopeBar().getByRole('button', { name: '固定到首页' }))
    expect(screen.getByTestId('smart-view-error').textContent).toBe(
      SMART_VIEW_INVALID_RECEIPT_MESSAGE,
    )

    // Valid pin mirrors into 「固定入口」 with 「智能视图」 badge
    await user.click(scopeBar().getByRole('button', { name: '固定到首页' }))
    await waitFor(() => {
      expect(scopeBar().getByRole('button', { name: '已固定首页' })).toBeTruthy()
    })
    const pinnedCardHeading = screen.getByRole('heading', { name: '固定入口' })
    const pinnedCard = pinnedCardHeading.closest('div')!.parentElement!
    expect(within(pinnedCard).getByText('苹果酸 pH 2.5 筛选')).toBeTruthy()

    // Click 「按原文查找」 -> calls callback with mode 'literal'
    await user.click(scopeBar().getByRole('button', { name: '按原文查找' }))
    expect(onOpenSmartViewInFind).toHaveBeenCalledWith(
      expect.objectContaining({ id: HARNESS_SMART_VIEW_IDS.malicPh25 }),
      'literal',
    )

    // Remove first condition -> focus restores cleanly to next condition's remove button (never body!)
    const removeFirstBtn = within(screen.getByTestId('smart-view-conditions')).getByRole('button', { name: '移除条件：课题：苹果酸筛选' })
    await user.click(removeFirstBtn)
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '移除条件：课题：苹果酸筛选' })).toBeNull()
    })
    expect(document.activeElement).toBe(
      within(screen.getByTestId('smart-view-conditions')).getByRole('button', { name: '移除条件：类型：实验' }),
    )

    // Remove remaining two conditions -> focus never drops to document.body!
    await user.click(within(screen.getByTestId('smart-view-conditions')).getByRole('button', { name: '移除条件：类型：实验' }))
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '移除条件：类型：实验' })).toBeNull()
    })
    expect(document.activeElement).toBe(
      within(screen.getByTestId('smart-view-conditions')).getByRole('button', { name: '移除条件：pH = 2.5' }),
    )
    await user.click(within(screen.getByTestId('smart-view-conditions')).getByRole('button', { name: '移除条件：pH = 2.5' }))
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '移除条件：pH = 2.5' })).toBeNull()
    })
    expect(document.activeElement).not.toBe(document.body)

    // Selecting a regular folder clears Smart View cleanly
    const folderNav = screen.getByRole('navigation', { name: '实验库目录树' })
    await user.click(within(folderNav).getByRole('button', { name: /^本周复核/ }))
    expect(screen.getByRole('heading', { name: '普通文件夹：本周复核' })).toBeTruthy()
  })

  test('safe Create-Record-From-Smart-View dialog lists excluded thresholds and emits command with ZERO result thresholds', async () => {
    const user = userEvent.setup()
    const createdCommands: CreateRecordFromSmartViewCommand[] = []

    render(
      <StrictMode>
        <LibraryView
          libraryKey="g13-create"
          folders={createDefaultHarnessFolders()}
          records={createG13HarnessRecords()}
          smartViews={createG13HarnessSmartViews()}
          selectedSmartViewId={HARNESS_SMART_VIEW_IDS.malicPh25}
          experimentColumns={createG13HarnessExperimentColumns()}
          onCreateRecordFromSmartView={async (cmd) => {
            createdCommands.push(cmd)
          }}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: '基于此视图新建记录' }))
    const dialogContent = screen.getByTestId('smart-view-new-record-dialog')

    // Excluded result threshold is explicitly shown
    const excludedBox = within(dialogContent).getByTestId('excluded-thresholds-notice')
    expect(excludedBox.textContent).toContain('pH = 2.5')
    expect(excludedBox.textContent).toContain('以下结果阈值不会继承到新建记录')

    // Unambiguous project & record_kind are checked by default
    const projectCheckbox = within(dialogContent).getByLabelText(
      /课题 · 苹果酸筛选/,
    ) as HTMLInputElement
    expect(projectCheckbox.checked).toBe(true)

    await user.click(screen.getByRole('button', { name: '确认新建记录' }))
    await waitFor(() => {
      expect(createdCommands).toHaveLength(1)
    })

    expect(createdCommands[0]).toEqual({
      viewId: HARNESS_SMART_VIEW_IDS.malicPh25,
      viewVersion: 1,
      folderIds: [HARNESS_FOLDER_IDS.malicProject],
      recordKind: 'experiment',
    })
    // Structurally contains ONLY attribution metadata — zero thresholds!
    expect(Object.keys(createdCommands[0]!).sort()).toEqual([
      'folderIds',
      'recordKind',
      'viewId',
      'viewVersion',
    ])
  })

  test('ExperimentTable shows difference columns first, collapses common columns with summary, supports column picker, explicit 0, status badges, and keyboard-focusable scroll container', async () => {
    const user = userEvent.setup()
    render(
      <StrictMode>
        <LibraryView
          libraryKey="g13-table"
          folders={createDefaultHarnessFolders()}
          records={createG13HarnessRecords()}
          smartViews={createG13HarnessSmartViews()}
          selectedSmartViewId={HARNESS_SMART_VIEW_IDS.malicSeriesAll}
          experimentColumns={createG13HarnessExperimentColumns()}
          enableExperimentTable
          onOpenRecord={vi.fn()}
        />
      </StrictMode>,
    )

    const scrollRegion = screen.getByTestId('experiment-table-scroll')
    expect(scrollRegion.getAttribute('tabindex')).toBe('0')
    expect(scrollRegion.getAttribute('role')).toBe('region')
    expect(scrollRegion.getAttribute('aria-labelledby')).toBeTruthy()

    // Difference columns are shown by default; common columns (potential, duration) are collapsed
    const table = within(scrollRegion).getByRole('table')
    const colHeaders = within(table).getAllByRole('columnheader')
    const headerKeys = colHeaders
      .map((th) => th.getAttribute('data-column-key'))
      .filter((k): k is string => k !== null)
    expect(headerKeys).toEqual(['ph', 'byproduct_yield', 'faradaic_eff', 'electrode'])
    expect(
      colHeaders
        .filter((th) => th.getAttribute('data-column-key') !== null)
        .every((th) => th.getAttribute('data-column-role') === 'difference'),
    ).toBe(true)

    // Explicit 0, not_detected, below_loq, disputed, planned cells rendered distinctly
    const zeroCell = table.querySelector('td[data-explicit-zero="true"]')!
    expect(zeroCell).toBeTruthy()
    expect(zeroCell.textContent).toContain('0 %')
    expect(zeroCell.textContent).not.toContain('未检出')
    expect(zeroCell.textContent).not.toContain('未记录')

    expect(table.querySelector('td[data-field-status="not_detected"]')?.textContent).toContain(
      '未检出',
    )
    expect(table.querySelector('td[data-field-status="below_loq"]')?.textContent).toContain(
      '低于定量限',
    )
    expect(table.querySelector('td[data-field-status="disputed"]')?.textContent).toContain('争议')
    expect(table.querySelector('td[data-field-status="planned"]')?.textContent).toContain('计划')

    // Common summary strip shows collapsed common values + toggle button expands them
    const commonSummary = screen.getByTestId('experiment-common-summary')
    expect(commonSummary.textContent).toContain('−1.40 V vs Ag/AgCl')
    const toggleCommonBtn = screen.getByTestId('toggle-common-columns-btn')
    expect(toggleCommonBtn.getAttribute('aria-expanded')).toBe('false')
    expect(toggleCommonBtn.textContent).toBe('展开共同列（2 列）')

    await user.click(toggleCommonBtn)
    expect(toggleCommonBtn.getAttribute('aria-expanded')).toBe('true')
    expect(toggleCommonBtn.textContent).toBe('收起共同列')
    const expandedKeys = within(table)
      .getAllByRole('columnheader')
      .map((th) => th.getAttribute('data-column-key'))
      .filter((k): k is string => k !== null)
    expect(expandedKeys).toEqual([
      'ph',
      'byproduct_yield',
      'faradaic_eff',
      'electrode',
      'potential',
      'duration',
    ])

    // Column picker toggles columns & presets
    await user.click(screen.getByTestId('column-picker-toggle'))
    const pickerPanel = screen.getByTestId('column-picker-panel')
    await user.click(within(pickerPanel).getByRole('button', { name: '仅看差异列' }))
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((th) => th.getAttribute('data-column-key'))
        .filter((k): k is string => k !== null),
    ).toEqual(['ph', 'byproduct_yield', 'faradaic_eff', 'electrode'])

    // Uncheck pH
    await user.click(within(pickerPanel).getByLabelText(/pH/))
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((th) => th.getAttribute('data-column-key'))
        .filter((k): k is string => k !== null),
    ).toEqual(['byproduct_yield', 'faradaic_eff', 'electrode'])

    // Restore default brings pH back and collapses common columns
    await user.click(within(pickerPanel).getByRole('button', { name: '恢复默认' }))
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((th) => th.getAttribute('data-column-key'))
        .filter((k): k is string => k !== null),
    ).toEqual(['ph', 'byproduct_yield', 'faradaic_eff', 'electrode'])
  })

  test('auto-detected and prop-driven departure banner names unmet condition, opens exact record, and navigates to All Records highlighting record', async () => {
    const user = userEvent.setup()
    const onOpenRecord = vi.fn()
    const folders = createDefaultHarnessFolders()
    const initialRecords = createG13HarnessRecords()
    const smartViews = createG13HarnessSmartViews()

    const { rerender } = render(
      <StrictMode>
        <LibraryView
          libraryKey="g13-depart"
          folders={folders}
          records={initialRecords}
          smartViews={smartViews}
          selectedSmartViewId={HARNESS_SMART_VIEW_IDS.malicPh25}
          experimentColumns={createG13HarnessExperimentColumns()}
          onOpenRecord={onOpenRecord}
        />
      </StrictMode>,
    )

    // Initially E-018 matches pH = 2.5
    expect(screen.getByText(/苹果酸 pH 2\.5 电解（B 组）/)).toBeTruthy()
    expect(screen.queryByTestId('smart-view-departure-banner')).toBeNull()

    // Edit E-018 pH from 2.5 -> 3.2 (record still in library, leaves Smart View!)
    const editedRecords = initialRecords.map((rec) =>
      rec.id === HARNESS_RECORD_IDS.e018
        ? {
            ...rec,
            fields: rec.fields?.map((c) => (c.key === 'ph' ? { ...c, value: '3.2' } : c)),
          }
        : rec,
    )

    rerender(
      <StrictMode>
        <LibraryView
          libraryKey="g13-depart"
          folders={folders}
          records={editedRecords}
          smartViews={smartViews}
          selectedSmartViewId={HARNESS_SMART_VIEW_IDS.malicPh25}
          experimentColumns={createG13HarnessExperimentColumns()}
          onOpenRecord={onOpenRecord}
        />
      </StrictMode>,
    )

    const banner = screen.getByTestId('smart-view-departure-banner')
    expect(banner.textContent).toContain('E-018')
    expect(banner.textContent).toContain('pH = 2.5')
    expect(banner.textContent).toContain('未被删除')

    // Click 「回到原记录」 -> calls onOpenRecord with exact record ID & return state
    await user.click(screen.getByTestId('departure-open-record-btn'))
    expect(onOpenRecord).toHaveBeenCalledWith(
      HARNESS_RECORD_IDS.e018,
      expect.objectContaining({
        selectedSmartViewId: HARNESS_SMART_VIEW_IDS.malicPh25,
        selectedRecordId: HARNESS_RECORD_IDS.e018,
      }),
      expect.any(HTMLButtonElement),
    )

    // Click 「在全部记录中查看」 -> switches to All Records and highlights E-018
    const { rerender: rerenderUncontrolled } = render(
      <StrictMode>
        <LibraryView
          libraryKey="g13-depart-prop"
          folders={folders}
          records={editedRecords}
          smartViews={smartViews}
          initialReturnState={{ selectedSmartViewId: HARNESS_SMART_VIEW_IDS.malicPh25 }}
          experimentColumns={createG13HarnessExperimentColumns()}
          departureNotice={
            {
              recordId: HARNESS_RECORD_IDS.e018,
              recordCode: 'E-018',
              recordTitle: '苹果酸 pH 2.5 电解（B 组）',
              viewId: HARNESS_SMART_VIEW_IDS.malicPh25,
              viewLabel: '苹果酸 pH 2.5 筛选',
              unmetConditionLabels: ['pH = 2.5'],
              reason: 'pH 已修改为 3.2，不再满足 pH = 2.5。',
            } satisfies SmartViewDepartureNotice
          }
          onOpenRecord={onOpenRecord}
        />
      </StrictMode>,
    )
    const propBanners = screen.getAllByTestId('smart-view-departure-banner')
    const secondBanner = propBanners[propBanners.length - 1]!
    await user.click(within(secondBanner).getByTestId('departure-view-all-btn'))
    await waitFor(() => {
      const selectedRow = document.querySelector(
        `[data-record-id="${HARNESS_RECORD_IDS.e018}"][data-selected="true"]`,
      )
      expect(selectedRow).toBeTruthy()
    })
    void rerenderUncontrolled
  })

  test('presentation switcher defaults to cards on narrow viewport, restores return state (selectedSmartViewId, presentation, tableScrollLeft, selectedRecordId), and isolates cross-account libraryKey switch', async () => {
    const user = userEvent.setup()
    const folders = createDefaultHarnessFolders()
    const records = createG13HarnessRecords()
    const smartViews = createG13HarnessSmartViews()
    const columns = createG13HarnessExperimentColumns()

    // Mock narrow viewport (< 680px) -> defaults to 'cards'
    const originalMatchMedia = window.matchMedia
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query === '(max-width: 679.98px)',
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    })

    try {
      const onOpenRecord = vi.fn()
      const { unmount } = render(
        <StrictMode>
          <LibraryView
            libraryKey="narrow-space"
            folders={folders}
            records={records}
            smartViews={smartViews}
            initialReturnState={{ selectedSmartViewId: HARNESS_SMART_VIEW_IDS.malicSeriesAll }}
            experimentColumns={columns}
            onOpenRecord={onOpenRecord}
          />
        </StrictMode>,
      )

      // Defaults to cards on narrow viewport, showing concise field pills
      expect(screen.queryByTestId('experiment-table-scroll')).toBeNull()
      expect(screen.getAllByTestId('record-card-fields').length).toBeGreaterThan(0)

      // User can still switch to 「实验表」 on narrow viewport, scroll horizontally, and open detail
      await user.click(screen.getByRole('button', { name: '实验表' }))
      const tableScroll = screen.getByTestId('experiment-table-scroll')
      tableScroll.scrollLeft = 148
      fireEvent.scroll(tableScroll)

      await user.click(screen.getByRole('button', { name: /打开详情：E-018/ }))
      expect(onOpenRecord).toHaveBeenCalledTimes(1)
      const capturedReturn: LibraryReturnState = onOpenRecord.mock.calls[0]![1]
      expect(capturedReturn).toMatchObject({
        selectedSmartViewId: HARNESS_SMART_VIEW_IDS.malicSeriesAll,
        presentation: 'table',
        tableScrollLeft: 148,
        selectedRecordId: HARNESS_RECORD_IDS.e018,
      })

      // Remount with capturedReturn -> restores table presentation, smart view, tableScrollLeft & selected row!
      unmount()
      const latePin = createDeferred<SmartViewItem>()
      const recordsWithoutE018InPh25 = records.map((rec) =>
        rec.id === HARNESS_RECORD_IDS.e018
          ? {
              ...rec,
              fields: rec.fields?.map((c) => (c.key === 'ph' ? { ...c, value: '3.2' } : c)),
            }
          : rec,
      )
      const { rerender } = render(
        <StrictMode>
          <LibraryView
            libraryKey="space-a"
            folders={folders}
            records={recordsWithoutE018InPh25}
            smartViews={smartViews}
            experimentColumns={columns}
            initialReturnState={{
              ...capturedReturn,
              selectedSmartViewId: HARNESS_SMART_VIEW_IDS.malicPh25,
            }}
            onTogglePinSmartView={() => latePin.promise}
            onCreateRecordFromSmartView={vi.fn()}
            departureNotice={{
              recordId: HARNESS_RECORD_IDS.e018,
              recordCode: 'E-018',
              recordTitle: '苹果酸 pH 2.5 电解（B 组）',
              viewId: HARNESS_SMART_VIEW_IDS.malicPh25,
              viewLabel: '苹果酸 pH 2.5 筛选',
              unmetConditionLabels: ['pH = 2.5'],
              reason: '示例离开提示',
            }}
          />
        </StrictMode>,
      )

      expect(screen.getByRole('heading', { name: '智能视图：苹果酸 pH 2.5 筛选' })).toBeTruthy()
      expect(screen.getByTestId('smart-view-departure-banner')).toBeTruthy()

      // Remount with malicSeriesAll returnState to verify tableScrollLeft restoration
      rerender(
        <StrictMode>
          <LibraryView
            libraryKey="space-a-scroll"
            folders={folders}
            records={records}
            smartViews={smartViews}
            experimentColumns={columns}
            initialReturnState={capturedReturn}
            onTogglePinSmartView={() => latePin.promise}
            onCreateRecordFromSmartView={vi.fn()}
          />
        </StrictMode>,
      )
      expect(screen.getByRole('heading', { name: '智能视图：苹果酸对照实验表' })).toBeTruthy()
      expect(screen.getByTestId('experiment-table-scroll').scrollLeft).toBe(148)

      // Start in-flight pin mutation in space-a-scroll, then synchronously switch libraryKey to space-b
      await user.click(screen.getByRole('button', { name: '已固定首页' }))

      rerender(
        <StrictMode>
          <LibraryView
            libraryKey="space-b"
            folders={folders}
            records={records}
            smartViews={smartViews}
            experimentColumns={columns}
            onTogglePinSmartView={() => latePin.promise}
            onCreateRecordFromSmartView={vi.fn()}
          />
        </StrictMode>,
      )

      // Synchronous reset cleared departure notice & smart view selection
      expect(screen.queryByTestId('smart-view-departure-banner')).toBeNull()
      expect(screen.getByRole('heading', { name: '全部记录' })).toBeTruthy()

      // Late rejection from space-a-scroll MUST be silently ignored (zero stale alert in space-b!)
      await act(async () => {
        latePin.reject({ code: 'VERSION_CONFLICT' })
        await Promise.resolve()
      })
      expect(screen.queryByTestId('smart-view-error')).toBeNull()
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      })
    }
  })

  test('mountLibraryViewHarness G13 interactive smoke test with editRecordField departure flow and zero network calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const host = document.createElement('div')
    document.body.appendChild(host)
    const user = userEvent.setup()

    const harness = mountLibraryViewHarness(host, {
      records: createG13HarnessRecords(),
      smartViews: createG13HarnessSmartViews(),
      experimentColumns: createG13HarnessExperimentColumns(),
      enableExperimentTable: true,
    })

    try {
      await waitFor(() => {
        expect(screen.getByTestId('library-harness-status').textContent).toBe('ready')
      })

      const svCard = screen.getByTestId('smart-views-sidebar-card')
      await user.click(within(svCard).getByRole('button', { name: /^苹果酸 pH 2\.5 筛选/ }))

      // Create new record from Smart View -> zero thresholds logged
      await user.click(screen.getByRole('button', { name: '基于此视图新建记录' }))
      await user.click(screen.getByRole('button', { name: '确认新建记录' }))
      await waitFor(() => {
        expect(harness.log.createdRecordsFromSmartView).toHaveLength(1)
      })
      expect(harness.log.createdRecordsFromSmartView[0]).toEqual({
        viewId: HARNESS_SMART_VIEW_IDS.malicPh25,
        viewVersion: 1,
        folderIds: [HARNESS_FOLDER_IDS.malicProject],
        recordKind: 'experiment',
      })

      // Edit E-018 pH from 2.5 to 3.8 -> auto departure banner appears!
      act(() => {
        harness.editRecordField(HARNESS_RECORD_IDS.e018, 'ph', { value: '3.8' })
      })
      await waitFor(() => {
        expect(screen.getByTestId('smart-view-departure-banner')).toBeTruthy()
      })
      expect(screen.getByTestId('smart-view-departure-banner').textContent).toContain('pH = 2.5')

      // Click 「回到原记录」
      await user.click(screen.getByTestId('departure-open-record-btn'))
      expect(harness.log.openedRecords.at(-1)?.recordId).toBe(HARNESS_RECORD_IDS.e018)

      // Dismiss departure banner -> restores focus cleanly (never body)
      await user.click(screen.getByTestId('departure-dismiss-btn'))
      expect(screen.queryByTestId('smart-view-departure-banner')).toBeNull()
      expect(document.activeElement).not.toBe(document.body)

      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      act(() => {
        harness.unmount()
      })
      host.remove()
    }
  })
})

describe('G13 adversarial audit regression tests (P0-2, P0-3, P1-1..P1-7, P2-1..P2-3)', () => {
  test('P0-3 & P2-1: case-sensitive unit checks, strict fieldKey lookup, non-blank unit matching, scientific notation & strict bounds, sample guard, and strict folder attribution', () => {
    const folders = createDefaultHarnessFolders()
    const baseRecord = createG13HarnessRecords()[0]!

    // Case-sensitive normalizeUnit: mV !== MV, mM !== MM, m !== M, pA !== Pa, ms !== mS
    expect(normalizeUnit(' mV ')).not.toBe(normalizeUnit('MV'))
    expect(normalizeUnit('mM')).not.toBe(normalizeUnit('MM'))
    expect(normalizeUnit('m')).not.toBe(normalizeUnit('M'))
    expect(normalizeUnit('pA')).not.toBe(normalizeUnit('Pa'))
    expect(normalizeUnit('ms')).not.toBe(normalizeUnit('mS'))
    expect(normalizeUnit(' −1.40  V ')).toBe('-1.40 V')

    const sciRecord: LibraryRecordItem = {
      ...baseRecord,
      fields: [
        { key: 'conc', label: '浓度', value: '1.5e-4', unit: 'mM', status: 'confirmed' },
        { key: 'blank_unit', label: '空白值', value: '   ', unit: 'mV', status: 'confirmed' },
        { key: 'null_unit', label: '空值', value: null, unit: 'mV', status: 'confirmed' },
        { key: 'unitless_val', label: '浓度', value: '1.5e-4', status: 'confirmed' },
        { key: 'sample_code', label: '样品编号', value: 'L-18', status: 'disputed' },
      ],
    }

    // 1) unit without fieldKey MUST NOT pass on blank or null values
    const unitView: SmartViewItem = {
      id: 'sv-unit',
      label: 'mV 视图',
      version: 1,
      conditions: [
        { id: 'c1', kind: 'unit', label: '单位 mV', value: 'mV', role: 'result_threshold' },
      ],
    }
    expect(evaluateRecordAgainstSmartView(sciRecord, unitView, folders).matches).toBe(false)

    // 2) field_equals with expectedUnit requires case-sensitive unit match and rejects unitless cells
    const wrongCaseView: SmartViewItem = {
      id: 'sv-mm-upper',
      label: 'MM 视图',
      version: 1,
      conditions: [
        {
          id: 'c1',
          kind: 'field_equals',
          fieldKey: 'conc',
          label: '浓度 1.5e-4 MM',
          value: '1.5e-4',
          numericRange: { unit: 'MM' },
          role: 'result_threshold',
        },
      ],
    }
    expect(evaluateRecordAgainstSmartView(sciRecord, wrongCaseView, folders).matches).toBe(false)

    const unitlessTargetView: SmartViewItem = {
      id: 'sv-unitless',
      label: '单位校验',
      version: 1,
      conditions: [
        {
          id: 'c1',
          kind: 'field_equals',
          fieldKey: 'unitless_val',
          label: '浓度 1.5e-4 mM',
          value: '1.5e-4',
          numericRange: { unit: 'mM' },
          role: 'result_threshold',
        },
      ],
    }
    expect(evaluateRecordAgainstSmartView(sciRecord, unitlessTargetView, folders).matches).toBe(
      false,
    )

    // 3) Strict fieldKey match does NOT cross-fallback onto another cell with the same label
    const missingKeyView: SmartViewItem = {
      id: 'sv-key-strict',
      label: '严格键匹配',
      version: 1,
      conditions: [
        {
          id: 'c1',
          kind: 'field_equals',
          fieldKey: 'nonexistent_key',
          label: '浓度',
          value: '1.5e-4',
          role: 'result_threshold',
        },
      ],
    }
    expect(evaluateRecordAgainstSmartView(sciRecord, missingKeyView, folders).matches).toBe(false)

    // 4) Scientific notation & strict < / > bounds
    const strictBoundMatchView: SmartViewItem = {
      id: 'sv-sci-gt',
      label: '科学计数严格大于',
      version: 1,
      conditions: [
        {
          id: 'c1',
          kind: 'field_range',
          fieldKey: 'conc',
          label: '浓度 > 1e-4 mM',
          value: '> 1e-4',
          role: 'result_threshold',
        },
      ],
    }
    expect(evaluateRecordAgainstSmartView(sciRecord, strictBoundMatchView, folders).matches).toBe(
      true,
    )

    const strictBoundEdgeView: SmartViewItem = {
      id: 'sv-sci-edge',
      label: '严格小于边界',
      version: 1,
      conditions: [
        {
          id: 'c1',
          kind: 'field_range',
          fieldKey: 'conc',
          label: '浓度 < 1.5e-4',
          value: '< 1.5e-4',
          role: 'result_threshold',
        },
      ],
    }
    expect(evaluateRecordAgainstSmartView(sciRecord, strictBoundEdgeView, folders).matches).toBe(
      false,
    )

    // 5) sample rejects empty target and requires confirmed cell status
    const emptySampleView: SmartViewItem = {
      id: 'sv-empty-sample',
      label: '空样品',
      version: 1,
      conditions: [
        { id: 'c1', kind: 'sample', label: '空样品', value: '   ', role: 'scope' },
      ],
    }
    expect(evaluateRecordAgainstSmartView(sciRecord, emptySampleView, folders).matches).toBe(false)

    const disputedSampleView: SmartViewItem = {
      id: 'sv-disputed-sample',
      label: '争议样品',
      version: 1,
      conditions: [
        {
          id: 'c1',
          kind: 'sample',
          fieldKey: 'sample_code',
          label: '样品 L-18',
          value: 'L-18',
          role: 'scope',
        },
      ],
    }
    expect(evaluateRecordAgainstSmartView(sciRecord, disputedSampleView, folders).matches).toBe(
      false,
    )

    // 6) Folder label resolution has NO cross-kind fallback (project -> tag) and 2+ project conditions with 1 unresolved skips ALL
    const crossKindAndUnresolvedView: SmartViewItem = {
      id: 'sv-attr-strict',
      label: '严格归属测试',
      version: 1,
      conditions: [
        {
          id: 'c-proj-ok',
          kind: 'project',
          label: '课题：苹果酸筛选',
          value: '苹果酸筛选',
          targetId: HARNESS_FOLDER_IDS.malicProject,
          role: 'attribution',
        },
        {
          id: 'c-proj-unresolved',
          kind: 'project',
          label: '课题：待定量', // matches tag label, NOT any project!
          value: '待定量',
          role: 'attribution',
        },
        {
          id: 'c-kind-ok',
          kind: 'record_kind',
          label: '类型：实验',
          value: 'experiment',
          role: 'attribution',
        },
        {
          id: 'c-kind-unresolved',
          kind: 'record_kind',
          label: '类型：未知',
          value: 'invalid_kind',
          role: 'attribution',
        },
      ],
    }
    const strictPreview = buildNewRecordAttributionPreview(crossKindAndUnresolvedView, folders)
    expect(strictPreview.suggestedAttributions).toEqual([])
    expect(strictPreview.ambiguousSkipped.map((item) => item.kind)).toEqual([
      'project',
      'record_kind',
    ])
  })

  test('P1-3: classifyExperimentColumns preserves unit fidelity (no fabrication onto unitless cells) and keeps all-missing & all-disputed columns in differenceColumns', () => {
    const base = createG13HarnessRecords().slice(0, 2)
    const recordsWithEdgeColumns: LibraryRecordItem[] = [
      {
        ...base[0]!,
        fields: [
          { key: 'conc', label: '浓度', value: '10', unit: 'mM', status: 'confirmed' },
          { key: 'all_missing', label: '缺失项', value: null, status: 'missing' },
          { key: 'all_disputed', label: '争议项', value: '5.0', status: 'disputed' },
          { key: 'common_ok', label: '恒温', value: '25', unit: '°C', status: 'confirmed' },
        ],
      },
      {
        ...base[1]!,
        fields: [
          { key: 'conc', label: '浓度', value: '10', status: 'confirmed' }, // unitless!
          { key: 'all_missing', label: '缺失项', value: null, status: 'missing' },
          { key: 'all_disputed', label: '争议项', value: '5.0', status: 'disputed' },
          { key: 'common_ok', label: '恒温', value: '25', unit: '°C', status: 'confirmed' },
        ],
      },
    ]

    // Auto-inferred columnDefs: conc must NOT inherit 'mM' onto column def; common_ok DOES share '°C'
    const classified = classifyExperimentColumns(recordsWithEdgeColumns)
    const concCol = classified.differenceColumns.find((c) => c.key === 'conc')
    expect(concCol).toBeTruthy()
    expect(concCol?.unit).toBeUndefined()

    // All-missing & all-disputed stay visible in differenceColumns per PRD R11
    expect(classified.differenceColumns.map((c) => c.key)).toEqual([
      'conc',
      'all_missing',
      'all_disputed',
    ])
    expect(classified.commonColumns.map((c) => c.key)).toEqual(['common_ok'])
    expect(classified.commonColumns[0]?.unit).toBe('°C')

    // Unitless cell never gets unit fabricated
    expect(formatFieldCellDisplay(recordsWithEdgeColumns[1]!.fields![0]).text).toBe('10')
    expect(formatFieldCellDisplay(recordsWithEdgeColumns[0]!.fields![0]).text).toBe('10 mM')
  })

  test('P1-1, P1-7 & P2-2: receipt validation blocks baseline drift, extra array props & TOCTOU flipping getters; error mappers handle throwing getters & Smart View wording', () => {
    const view = createG13HarnessSmartViews()[0]!
    const completeBaseline = {
      label: view.label,
      conditionIds: view.conditions.map((c) => c.id),
      pinned: false,
      visibleColumnKeys: undefined,
      showCommonColumns: false,
    }

    // 1) remove_condition receipt silently flipping pinned -> rejected!
    expect(
      validateSmartViewMutationReceipt(
        { action: 'remove_condition', id: view.id, baseVersion: 1, conditionId: 'cond-ph-25' },
        {
          ...view,
          version: 2,
          pinned: true,
          conditions: view.conditions.filter((c) => c.id !== 'cond-ph-25'),
        },
        completeBaseline,
      ).ok,
    ).toBe(false)

    // 2) update_columns receipt silently dropping conditions -> rejected!
    expect(
      validateSmartViewMutationReceipt(
        {
          action: 'update_columns',
          id: view.id,
          baseVersion: 1,
          visibleColumnKeys: ['ph'],
          showCommonColumns: false,
        },
        {
          ...view,
          version: 2,
          conditions: [],
          visibleColumnKeys: ['ph'],
          showCommonColumns: false,
        },
        completeBaseline,
      ).ok,
    ).toBe(false)

    // 3) Extra non-index property on visibleColumnKeys array -> rejected!
    const taintedCols = Object.assign(['ph'], { injected: 'bad' })
    expect(
      validateSmartViewMutationReceipt(
        {
          action: 'update_columns',
          id: view.id,
          baseVersion: 1,
          visibleColumnKeys: ['ph'],
          showCommonColumns: false,
        },
        {
          ...view,
          version: 2,
          visibleColumnKeys: taintedCols,
          showCommonColumns: false,
        },
        completeBaseline,
      ).ok,
    ).toBe(false)

    // 4) Single-read TOCTOU: flipping getter returning invalid value on 2nd access does NOT crash or leak
    let reads = 0
    const flippingReceipt: Record<string, unknown> = {
      ...view,
      version: 2,
      pinned: true,
    }
    Object.defineProperty(flippingReceipt, 'query', {
      enumerable: true,
      get() {
        reads += 1
        return reads === 1 ? '苹果酸 pH 2.5' : 12345
      },
    })
    const res = validateSmartViewMutationReceipt(
      { action: 'pin', id: view.id, baseVersion: 1, pinned: true },
      flippingReceipt,
      completeBaseline,
    )
    expect(res.ok).toBe(true)
    expect(reads).toBe(1)

    // 5) Throwing getter on error objects safely returns UNKNOWN_FAILURE in both library & smart-view mappers
    const throwingErr = {}
    Object.defineProperty(throwingErr, 'code', {
      get() {
        throw new Error('hostile getter')
      },
    })
    expect(extractSafeLibraryErrorCode(throwingErr)).toBe('UNKNOWN_FAILURE')
    expect(mapLibraryError(throwingErr).code).toBe('UNKNOWN_FAILURE')
    expect(mapSmartViewError(throwingErr).code).toBe('UNKNOWN_FAILURE')

    // 6) Smart View error wording uses 智能视图 (including RATE_LIMITED), NOT 目录
    expect(mapSmartViewError({ code: 'RATE_LIMITED' }).message).toBe(
      SMART_VIEW_ERROR_MESSAGES.RATE_LIMITED,
    )
    expect(mapSmartViewError({ code: 'VERSION_CONFLICT' }).message).toContain('智能视图')
    expect(mapSmartViewError({ code: 'VERSION_CONFLICT' }).message).not.toContain('目录')

    // 7) cloneSmartView isolates nested arrays/objects
    const cloned = cloneSmartView(view)
    ;(cloned.conditions as unknown[]).push({ id: 'mutated' })
    expect(view.conditions).toHaveLength(3)
  })

  test('P0-2: new-record dialog detects stale view/folder baseline, blocks confirmation, and closes synchronously without zombie resurrection on view switch', async () => {
    const user = userEvent.setup()
    const onCreate = vi.fn()
    const initialFolders = createDefaultHarnessFolders()
    const initialRecords = createG13HarnessRecords()
    const initialViews = createG13HarnessSmartViews()

    const { rerender } = render(
      <StrictMode>
        <LibraryView
          libraryKey="p02-space"
          folders={initialFolders}
          records={initialRecords}
          smartViews={initialViews}
          selectedSmartViewId={HARNESS_SMART_VIEW_IDS.malicPh25}
          experimentColumns={createG13HarnessExperimentColumns()}
          onCreateRecordFromSmartView={onCreate}
        />
      </StrictMode>,
    )

    // Open new-record dialog
    await user.click(screen.getByRole('button', { name: '基于此视图新建记录' }))
    const dialogBody = screen.getByTestId('smart-view-new-record-dialog')
    const confirmBtn = screen.getByRole('button', { name: '确认新建记录' }) as HTMLButtonElement
    expect(confirmBtn.disabled).toBe(false)

    // Bump suggested folder version while dialog is open -> MUST disable confirm & show role="alert"
    const bumpedFolders = initialFolders.map((f) =>
      f.id === HARNESS_FOLDER_IDS.malicProject ? { ...f, version: f.version + 1 } : f,
    )
    rerender(
      <StrictMode>
        <LibraryView
          libraryKey="p02-space"
          folders={bumpedFolders}
          records={initialRecords}
          smartViews={initialViews}
          selectedSmartViewId={HARNESS_SMART_VIEW_IDS.malicPh25}
          experimentColumns={createG13HarnessExperimentColumns()}
          onCreateRecordFromSmartView={onCreate}
        />
      </StrictMode>,
    )

    expect(confirmBtn.disabled).toBe(true)
    expect(within(dialogBody).getByRole('alert').textContent).toContain('苹果酸筛选')
    expect(onCreate).not.toHaveBeenCalled()

    // Switch controlled selectedSmartViewId -> dialog closes synchronously and NEVER resurrects when switching back!
    rerender(
      <StrictMode>
        <LibraryView
          libraryKey="p02-space"
          folders={bumpedFolders}
          records={initialRecords}
          smartViews={initialViews}
          selectedSmartViewId={HARNESS_SMART_VIEW_IDS.malicSeriesAll}
          experimentColumns={createG13HarnessExperimentColumns()}
          onCreateRecordFromSmartView={onCreate}
        />
      </StrictMode>,
    )
    expect(screen.queryByRole('dialog')).toBeNull()

    rerender(
      <StrictMode>
        <LibraryView
          libraryKey="p02-space"
          folders={bumpedFolders}
          records={initialRecords}
          smartViews={initialViews}
          selectedSmartViewId={HARNESS_SMART_VIEW_IDS.malicPh25}
          experimentColumns={createG13HarnessExperimentColumns()}
          onCreateRecordFromSmartView={onCreate}
        />
      </StrictMode>,
    )
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  test('P1-1, P1-4, P1-5 & P2-3: in-place column mutation isolation, departure auto-invalidation on condition removal + focus restore on view-all, controlled view reset of column picker, and partial common-column toggle', async () => {
    const user = userEvent.setup()
    const folders = createDefaultHarnessFolders()
    const baseRecords = createG13HarnessRecords()
    const baseViews = createG13HarnessSmartViews()
    const columns = createG13HarnessExperimentColumns()

    // 1) P1-1: callback mutates visibleColumnKeys in place -> receipt validation still verifies snapshot & UI stays intact
    const onUpdateCols = vi.fn(
      async (viewId: string, cols: readonly string[], showCommon: boolean, baseVersion: number) => {
        const expectedCopy = [...cols]
        // Hostile in-place mutation of passed array
        ;(cols as string[]).push('tampered_col')
        const current = baseViews.find((v) => v.id === viewId)!
        return {
          ...current,
          version: baseVersion + 1,
          visibleColumnKeys: expectedCopy,
          showCommonColumns: showCommon,
        }
      },
    )

    const { rerender } = render(
      <StrictMode>
        <LibraryView
          libraryKey="p1-space"
          folders={folders}
          records={baseRecords}
          smartViews={baseViews}
          selectedSmartViewId={HARNESS_SMART_VIEW_IDS.malicSeriesAll}
          experimentColumns={columns}
          enableExperimentTable
          onUpdateSmartViewColumns={onUpdateCols}
        />
      </StrictMode>,
    )

    // P2-3: open column picker & check ONLY 1 of 2 common columns ('恒电位') -> showCommonColumns stays false!
    await user.click(screen.getByTestId('column-picker-toggle'))
    expect(screen.getByTestId('column-picker-panel')).toBeTruthy()
    await user.click(within(screen.getByTestId('column-picker-panel')).getByLabelText(/恒电位/))
    await waitFor(() => {
      expect(onUpdateCols).toHaveBeenCalledTimes(1)
    })
    expect(onUpdateCols.mock.calls[0]![2]).toBe(false)
    expect(screen.getByTestId('toggle-common-columns-btn').getAttribute('aria-expanded')).toBe(
      'false',
    )
    expect(screen.queryByTestId('smart-view-error')).toBeNull()

    // P1-5: controlled selectedSmartViewId switch resets ExperimentTable pickerOpen!
    rerender(
      <StrictMode>
        <LibraryView
          libraryKey="p1-space"
          folders={folders}
          records={baseRecords}
          smartViews={baseViews}
          selectedSmartViewId={HARNESS_SMART_VIEW_IDS.malicPh25}
          experimentColumns={columns}
          enableExperimentTable
          onUpdateSmartViewColumns={onUpdateCols}
        />
      </StrictMode>,
    )
    expect(screen.queryByTestId('column-picker-panel')).toBeNull()

    // P1-4: edit E-018 to leave malicPh25 -> auto departure banner appears -> remove pH condition (version bumps 1 -> 2, E-018 returns) -> banner clears immediately!
    const editedRecords = baseRecords.map((rec) =>
      rec.id === HARNESS_RECORD_IDS.e018
        ? {
            ...rec,
            fields: rec.fields?.map((c) => (c.key === 'ph' ? { ...c, value: '3.2' } : c)),
          }
        : rec,
    )
    rerender(
      <StrictMode>
        <LibraryView
          libraryKey="p1-space"
          folders={folders}
          records={editedRecords}
          smartViews={baseViews}
          selectedSmartViewId={HARNESS_SMART_VIEW_IDS.malicPh25}
          experimentColumns={columns}
          enableExperimentTable
          onUpdateSmartViewColumns={onUpdateCols}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('smart-view-departure-banner')).toBeTruthy()

    // Remove pH=2.5 condition (bumps version 1 -> 2) so E-018 matches again -> stale banner clears!
    const relaxedViews = baseViews.map((v) =>
      v.id === HARNESS_SMART_VIEW_IDS.malicPh25
        ? {
            ...v,
            version: v.version + 1,
            conditions: v.conditions.filter((c) => c.id !== 'cond-ph-25'),
          }
        : v,
    )
    rerender(
      <StrictMode>
        <LibraryView
          libraryKey="p1-space"
          folders={folders}
          records={editedRecords}
          smartViews={relaxedViews}
          selectedSmartViewId={HARNESS_SMART_VIEW_IDS.malicPh25}
          experimentColumns={columns}
          enableExperimentTable
          onUpdateSmartViewColumns={onUpdateCols}
        />
      </StrictMode>,
    )
    expect(screen.queryByTestId('smart-view-departure-banner')).toBeNull()

    // P1-4: prop-driven departureNotice is suppressed when record already matches activeSmartView,
    // and clicking 「在全部记录中查看」 restores focus cleanly (never document.body!)
    rerender(
      <StrictMode>
        <LibraryView
          libraryKey="p1-space-focus"
          folders={folders}
          records={editedRecords}
          smartViews={baseViews}
          initialReturnState={{ selectedSmartViewId: HARNESS_SMART_VIEW_IDS.malicPh25 }}
          experimentColumns={columns}
          departureNotice={{
            recordId: HARNESS_RECORD_IDS.e018,
            recordCode: 'E-018',
            recordTitle: '苹果酸 pH 2.5 电解（B 组）',
            viewId: HARNESS_SMART_VIEW_IDS.malicPh25,
            viewLabel: '苹果酸 pH 2.5 筛选',
            unmetConditionLabels: ['pH = 2.5'],
            reason: 'pH 不再为 2.5',
          }}
          onOpenRecord={vi.fn()}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('smart-view-departure-banner')).toBeTruthy()
    await user.click(screen.getByTestId('departure-view-all-btn'))
    await waitFor(() => {
      expect(screen.queryByTestId('smart-view-departure-banner')).toBeNull()
    })
    expect(document.activeElement).not.toBe(document.body)
  })

  test('e37460f P1 pure-engine regressions: planned/unconfirmed cells rejected, exact BigInt decimal comparison (1e-400 !== 0, 9007199254740993 !== 9007199254740992, 2.5 === 2.50), ambiguous same-label rejected order-independently, and full condition receipt equality', () => {
    const folders = createDefaultHarnessFolders()
    const baseExp = createG13HarnessRecords()[0]!

    // 1. P1: kind='plan', execution='planned' with { key:'ph', label:'pH', value:'2.5' } (no status) MUST NOT match field_equals or field_range
    const phEqualsView: SmartViewItem = {
      id: 'sv-ph-eq',
      label: 'pH = 2.5',
      version: 1,
      conditions: [
        {
          id: 'c-ph',
          kind: 'field_equals',
          label: 'pH = 2.5',
          value: '2.5',
          fieldKey: 'ph',
          role: 'result_threshold',
        },
      ],
    }
    const planNoStatusRecord: LibraryRecordItem = {
      ...baseExp,
      id: 'rec-plan-nostatus',
      kind: 'plan',
      execution: 'planned',
      filing: 'archived',
      fields: [{ key: 'ph', label: 'pH', value: '2.5' }],
    }
    const expNoStatusRecord: LibraryRecordItem = {
      ...baseExp,
      id: 'rec-exp-nostatus',
      kind: 'experiment',
      execution: 'ended',
      filing: 'archived',
      fields: [{ key: 'ph', label: 'pH', value: '2.5' }],
    }
    const planWithConfirmedStatus: LibraryRecordItem = {
      ...baseExp,
      id: 'rec-plan-confirmed',
      kind: 'plan',
      execution: 'planned',
      filing: 'archived',
      fields: [{ key: 'ph', label: 'pH', value: '2.5', status: 'confirmed' }],
    }
    const confirmedExpRecord: LibraryRecordItem = {
      ...baseExp,
      id: 'rec-exp-confirmed',
      kind: 'experiment',
      execution: 'ended',
      filing: 'archived',
      fields: [{ key: 'ph', label: 'pH', value: '2.50', status: 'confirmed' }],
    }

    expect(evaluateRecordAgainstSmartView(planNoStatusRecord, phEqualsView, folders).matches).toBe(false)
    expect(evaluateRecordAgainstSmartView(expNoStatusRecord, phEqualsView, folders).matches).toBe(false)
    expect(evaluateRecordAgainstSmartView(planWithConfirmedStatus, phEqualsView, folders).matches).toBe(false)
    expect(evaluateRecordAgainstSmartView(confirmedExpRecord, phEqualsView, folders).matches).toBe(true)

    // 2. P1: Exact decimal comparison (1e-400 !== 0, 9007199254740993 !== 9007199254740992, 2.5 === 2.50)
    const makeValRecord = (val: string): LibraryRecordItem => ({
      ...confirmedExpRecord,
      id: `rec-val-${val}`,
      fields: [{ key: 'metric', label: '指标', value: val, status: 'confirmed' }],
    })
    const makeEqView = (expected: string): SmartViewItem => ({
      id: `sv-eq-${expected}`,
      label: `指标 = ${expected}`,
      version: 1,
      conditions: [
        {
          id: 'c-eq',
          kind: 'field_equals',
          label: `指标 = ${expected}`,
          value: expected,
          fieldKey: 'metric',
          role: 'result_threshold',
        },
      ],
    })
    expect(evaluateRecordAgainstSmartView(makeValRecord('1e-400'), makeEqView('0'), folders).matches).toBe(false)
    expect(evaluateRecordAgainstSmartView(makeValRecord('0e-400'), makeEqView('0'), folders).matches).toBe(true)
    expect(
      evaluateRecordAgainstSmartView(
        makeValRecord('9007199254740993'),
        makeEqView('9007199254740992'),
        folders,
      ).matches,
    ).toBe(false)
    expect(
      evaluateRecordAgainstSmartView(
        makeValRecord('9007199254740993'),
        makeEqView('9007199254740993'),
        folders,
      ).matches,
    ).toBe(true)
    expect(evaluateRecordAgainstSmartView(makeValRecord('2.50'), makeEqView('2.5'), folders).matches).toBe(true)

    // Exact decimal field_range
    const gtZeroView: SmartViewItem = {
      id: 'sv-gt-0',
      label: '指标 > 0',
      version: 1,
      conditions: [
        {
          id: 'c-gt-0',
          kind: 'field_range',
          label: '指标 > 0',
          value: '> 0',
          fieldKey: 'metric',
          numericRange: { min: 0, minExclusive: true },
          role: 'result_threshold',
        },
      ],
    }
    expect(evaluateRecordAgainstSmartView(makeValRecord('1e-400'), gtZeroView, folders).matches).toBe(true)
    expect(evaluateRecordAgainstSmartView(makeValRecord('0'), gtZeroView, folders).matches).toBe(false)

    const bigIntRangeView: SmartViewItem = {
      id: 'sv-bigint-range',
      label: '大整数范围',
      version: 1,
      conditions: [
        {
          id: 'c-big',
          kind: 'field_range',
          label: '大整数范围',
          value: '>= 9007199254740993',
          fieldKey: 'metric',
          role: 'result_threshold',
        },
      ],
    }
    expect(evaluateRecordAgainstSmartView(makeValRecord('9007199254740993'), bigIntRangeView, folders).matches).toBe(true)
    expect(evaluateRecordAgainstSmartView(makeValRecord('9007199254740992'), bigIntRangeView, folders).matches).toBe(false)

    // Unreliable JS number bound above MAX_SAFE_INTEGER is rejected cleanly
    const unreliableNumericRangeView: SmartViewItem = {
      id: 'sv-unreliable-range',
      label: '超精度边界',
      version: 1,
      conditions: [
        {
          id: 'c-unreliable',
          kind: 'field_range',
          label: '超精度边界',
          value: '>= 9007199254740994',
          fieldKey: 'metric',
          numericRange: { min: 9007199254740994 },
          role: 'result_threshold',
        },
      ],
    }
    expect(
      evaluateRecordAgainstSmartView(
        makeValRecord('9007199254740994'),
        unreliableNumericRangeView,
        folders,
      ).matches,
    ).toBe(false)

    // 3. P1: Omitted fieldKey + two distinct keys with same label '温度' (20 & 50), field_range min=40 -> BOTH orders rejected!
    const ambiguousTempView: SmartViewItem = {
      id: 'sv-temp-ambig',
      label: '温度 >= 40',
      version: 1,
      conditions: [
        {
          id: 'c-temp',
          kind: 'field_range',
          label: '温度',
          value: '>= 40',
          numericRange: { min: 40 },
          role: 'result_threshold',
        },
      ],
    }
    const orderAB: LibraryRecordItem = {
      ...confirmedExpRecord,
      id: 'rec-temp-ab',
      fields: [
        { key: 'temp_bath', label: '温度', value: '20', status: 'confirmed' },
        { key: 'temp_oven', label: '温度', value: '50', status: 'confirmed' },
      ],
    }
    const orderBA: LibraryRecordItem = {
      ...confirmedExpRecord,
      id: 'rec-temp-ba',
      fields: [
        { key: 'temp_oven', label: '温度', value: '50', status: 'confirmed' },
        { key: 'temp_bath', label: '温度', value: '20', status: 'confirmed' },
      ],
    }
    expect(evaluateRecordAgainstSmartView(orderAB, ambiguousTempView, folders).matches).toBe(false)
    expect(evaluateRecordAgainstSmartView(orderBA, ambiguousTempView, folders).matches).toBe(false)

    // With explicit fieldKey, evaluation is deterministic and order-independent
    const boundOvenView: SmartViewItem = {
      ...ambiguousTempView,
      conditions: [{ ...ambiguousTempView.conditions[0]!, fieldKey: 'temp_oven' }],
    }
    expect(evaluateRecordAgainstSmartView(orderAB, boundOvenView, folders).matches).toBe(true)
    expect(evaluateRecordAgainstSmartView(orderBA, boundOvenView, folders).matches).toBe(true)

    // 4. Static: validateSmartViewMutationReceipt rejects receipt keeping identical conditionIds while tampering threshold/value/unit!
    const view = createG13HarnessSmartViews()[0]!
    const baselineWithConditions = {
      label: view.label,
      conditionIds: view.conditions.map((c) => c.id),
      conditions: view.conditions,
      pinned: false,
      visibleColumnKeys: undefined,
      showCommonColumns: false,
    }
    const tamperedThresholdConditions = view.conditions.map((c) =>
      c.id === 'cond-ph-25' ? { ...c, value: '9.9' } : c,
    )
    expect(
      validateSmartViewMutationReceipt(
        { action: 'pin', id: view.id, baseVersion: 1, pinned: true },
        { ...view, version: 2, pinned: true, conditions: tamperedThresholdConditions },
        baselineWithConditions,
      ).ok,
    ).toBe(false)
    expect(
      validateSmartViewMutationReceipt(
        {
          action: 'update_columns',
          id: view.id,
          baseVersion: 1,
          visibleColumnKeys: ['ph'],
          showCommonColumns: false,
        },
        {
          ...view,
          version: 2,
          visibleColumnKeys: ['ph'],
          showCommonColumns: false,
          conditions: tamperedThresholdConditions,
        },
        baselineWithConditions,
      ).ok,
    ).toBe(false)
  })

  test('e37460f static UI regressions: delayed column receipt dropped across A->B and A->B->A, reset-to-default clears visibleColumnKeys without stale backfill, and long ExperimentTable captures/restores vertical scrollTop', async () => {
    const user = userEvent.setup()
    const folders = createDefaultHarnessFolders()
    const records = createG13HarnessRecords()
    const baseViews = createG13HarnessSmartViews()
    const viewA: SmartViewItem = {
      ...baseViews[0]!,
      id: 'sv-race-a',
      label: '视图 A',
      version: 1,
      visibleColumnKeys: ['ph', 'faradaic_eff'],
      showCommonColumns: false,
    }
    const viewB: SmartViewItem = {
      ...baseViews[1]!,
      id: 'sv-race-b',
      label: '视图 B',
      version: 1,
      visibleColumnKeys: ['electrode'],
      showCommonColumns: false,
    }
    const columns = createG13HarnessExperimentColumns()

    let resolvePendingColA: ((v: SmartViewItem) => void) | null = null
    const onUpdateCols = vi.fn(
      (viewId: string, visibleKeys: readonly string[], showCommon: boolean, baseVersion: number) =>
        new Promise<SmartViewItem>((resolve) => {
          if (viewId === viewA.id) {
            resolvePendingColA = resolve
          } else {
            const target = viewId === viewB.id ? viewB : viewA
            resolve({
              ...target,
              version: baseVersion + 1,
              visibleColumnKeys: [...visibleKeys],
              showCommonColumns: showCommon,
            })
          }
        }),
    )
    const returnStates: LibraryReturnState[] = []

    // 1) Delayed A column receipt across same-account A -> B -> A MUST NOT overwrite columns or emit stale returnState
    render(
      <StrictMode>
        <LibraryView
          libraryKey="same-account-col-race"
          folders={folders}
          records={records}
          smartViews={[viewA, viewB]}
          initialReturnState={{ selectedSmartViewId: viewA.id, presentation: 'table' }}
          experimentColumns={columns}
          enableExperimentTable
          onUpdateSmartViewColumns={onUpdateCols}
          onReturnStateChange={(state) => returnStates.push(state)}
        />
      </StrictMode>,
    )

    await user.click(screen.getByTestId('column-picker-toggle'))
    await user.click(screen.getByRole('button', { name: '显示全部列' }))
    expect(onUpdateCols).toHaveBeenCalledTimes(1)

    // Switch same-account A -> B while A's update is still in flight; B MUST NOT stay locked!
    await user.click(screen.getAllByRole('button', { name: /视图 B/ })[0]!)
    expect(
      (screen.getByTestId('column-picker-toggle') as HTMLButtonElement).disabled,
    ).toBe(false)

    // Switch back B -> A (A -> B -> A), then resolve the OLD A request
    await user.click(screen.getAllByRole('button', { name: /视图 A/ })[0]!)
    const countBeforeLateResolve = returnStates.length

    await act(async () => {
      resolvePendingColA?.({
        ...viewA,
        version: 2,
        visibleColumnKeys: columns.map((c) => c.key),
        showCommonColumns: true,
      })
    })

    // Late A receipt MUST be ignored (no stale returnState, columns stay at viewA's original 2 columns)
    expect(returnStates.length).toBe(countBeforeLateResolve)
    const renderedHeaderKeys = Array.from(document.querySelectorAll('th[data-column-key]')).map(
      (el) => el.getAttribute('data-column-key'),
    )
    expect(renderedHeaderKeys).toEqual(['ph', 'faradaic_eff'])

    // 2) Reset to default columns ("恢复默认列") MUST NOT backfill old visibleColumnKeys into returnState!
    cleanup()
    const resetReturnStates: LibraryReturnState[] = []
    render(
      <StrictMode>
        <LibraryView
          libraryKey="reset-default-cols"
          folders={folders}
          records={records}
          smartViews={[viewA]}
          initialReturnState={{
            selectedSmartViewId: viewA.id,
            presentation: 'table',
            visibleColumnKeys: ['ph'],
          }}
          experimentColumns={columns}
          enableExperimentTable
          onReturnStateChange={(state) => resetReturnStates.push(state)}
        />
      </StrictMode>,
    )

    await user.click(screen.getByTestId('column-picker-toggle'))
    await user.click(screen.getByRole('button', { name: '恢复默认' }))
    const lastResetState = resetReturnStates[resetReturnStates.length - 1]
    expect(lastResetState).toBeTruthy()
    expect(lastResetState?.visibleColumnKeys).toBeUndefined()
    expect(lastResetState?.showCommonColumns).toBe(false)

    // 3) Long ExperimentTable captures and restores vertical scrollTop AND horizontal tableScrollLeft
    cleanup()
    const openedReturnStates: LibraryReturnState[] = []
    render(
      <StrictMode>
        <LibraryView
          libraryKey="long-table-scroll"
          folders={folders}
          records={records}
          smartViews={[viewA]}
          initialReturnState={{ selectedSmartViewId: viewA.id, presentation: 'table' }}
          experimentColumns={columns}
          enableExperimentTable
          onOpenRecord={(_id, ret) => openedReturnStates.push(ret)}
        />
      </StrictMode>,
    )

    const tableScroll = screen.getByTestId('experiment-table-scroll')
    tableScroll.scrollTop = 260
    tableScroll.scrollLeft = 120
    fireEvent.scroll(tableScroll)

    const openButtons = screen.getAllByRole('button', { name: /打开详情/ })
    await user.click(openButtons[0]!)
    expect(openedReturnStates).toHaveLength(1)
    expect(openedReturnStates[0]?.scrollTop).toBe(260)
    expect(openedReturnStates[0]?.tableScrollLeft).toBe(120)

    // Remount with captured returnState -> restores BOTH vertical scrollTop and horizontal scrollLeft
    cleanup()
    render(
      <StrictMode>
        <LibraryView
          libraryKey="long-table-scroll-return"
          folders={folders}
          records={records}
          smartViews={[viewA]}
          initialReturnState={openedReturnStates[0]}
          experimentColumns={columns}
          enableExperimentTable
          onOpenRecord={vi.fn()}
        />
      </StrictMode>,
    )
    const restoredTableScroll = screen.getByTestId('experiment-table-scroll')
    expect(restoredTableScroll.scrollTop).toBe(260)
    expect(restoredTableScroll.scrollLeft).toBe(120)
  })

  test('3ec6fd0 P1-1: Pin A resolves during Create B without unlocking or duplicate submit', pinResolvedDuringCreate)
  test('3ec6fd0 P1-1: Pin A rejects during Create B without unlocking or injecting an error', pinRejectedDuringCreate)
  test('3ec6fd0 P1-1: controlled A->B->A preserves the new dialog and busy state after late create', lateCreateOnControlledReturn)
  test('3ec6fd0 P1-1: controlled A->B->A ignores late remove rejection', lateRemoveOnControlledReturn)
  test('3ec6fd0 P1-1: column receipt preserves newer search and kind', filterChangeDuringColumns)
  test('3ec6fd0 P1-1: view and folder switches reset scroll and column preferences', switchWithoutColumnState)

  test('3ec6fd0 P1-2: sample condition forbids title fallback, rejects disputed/planned/pending/omitted status, rejects multi-sample ambiguity order-independently, matches exact complete ID only (L-180 !== L-18), and preserves text_query', () => {
    const folders = createDefaultHarnessFolders()
    const baseExp = createG13HarnessRecords()[0]!

    const sampleThresholdView: SmartViewItem = {
      id: 'sv-sample-l18',
      label: '样品 L-18',
      version: 1,
      conditions: [
        {
          id: 'c-sample',
          kind: 'sample',
          label: '样品 L-18',
          value: 'L-18',
          role: 'result_threshold',
        },
      ],
    }

    // Ended & archived experiment with title 'L-18': disputed, planned, pending, omitted status, or missing sample field MUST ALL fail!
    const makeTitledExp = (fields: LibraryRecordItem['fields']): LibraryRecordItem => ({
      ...baseExp,
      id: 'rec-sample-title',
      title: 'L-18',
      kind: 'experiment',
      execution: 'ended',
      filing: 'archived',
      fields,
    })

    expect(
      evaluateRecordAgainstSmartView(
        makeTitledExp([{ key: 'sample_id', label: '样品编号', value: 'L-18', status: 'disputed' }]),
        sampleThresholdView,
        folders,
      ).matches,
    ).toBe(false)
    expect(
      evaluateRecordAgainstSmartView(
        makeTitledExp([{ key: 'sample_id', label: '样品编号', value: 'L-18', status: 'planned' }]),
        sampleThresholdView,
        folders,
      ).matches,
    ).toBe(false)
    expect(
      evaluateRecordAgainstSmartView(
        makeTitledExp([{ key: 'sample_id', label: '样品编号', value: 'L-18', status: 'pending' }]),
        sampleThresholdView,
        folders,
      ).matches,
    ).toBe(false)
    expect(
      evaluateRecordAgainstSmartView(
        makeTitledExp([{ key: 'sample_id', label: '样品编号', value: 'L-18' }]),
        sampleThresholdView,
        folders,
      ).matches,
    ).toBe(false)
    expect(
      evaluateRecordAgainstSmartView(makeTitledExp([]), sampleThresholdView, folders).matches,
    ).toBe(false)

    // Confirmed single sample field matches exact identifier
    expect(
      evaluateRecordAgainstSmartView(
        makeTitledExp([{ key: 'sample_id', label: '样品编号', value: 'L-18', status: 'confirmed' }]),
        sampleThresholdView,
        folders,
      ).matches,
    ).toBe(true)

    // Two confirmed sample fields (sample_id=A, sample=B) with omitted fieldKey -> rejected in BOTH orders!
    const targetBView: SmartViewItem = {
      ...sampleThresholdView,
      conditions: [
        {
          id: 'c-sample-b',
          kind: 'sample',
          label: '样品 B',
          value: 'B',
          role: 'result_threshold',
        },
      ],
    }
    const orderAB = makeTitledExp([
      { key: 'sample_id', label: '样品编号', value: 'A', status: 'confirmed' },
      { key: 'sample', label: '样品', value: 'B', status: 'confirmed' },
    ])
    const orderBA = makeTitledExp([
      { key: 'sample', label: '样品', value: 'B', status: 'confirmed' },
      { key: 'sample_id', label: '样品编号', value: 'A', status: 'confirmed' },
    ])
    expect(evaluateRecordAgainstSmartView(orderAB, targetBView, folders).matches).toBe(false)
    expect(evaluateRecordAgainstSmartView(orderBA, targetBView, folders).matches).toBe(false)

    // Explicit fieldKey sample_id = 'L-180' MUST NOT match target 'L-18' (exact complete identifier only)
    const explicitSampleView: SmartViewItem = {
      id: 'sv-sample-explicit',
      label: '样品 L-18（显式键）',
      version: 1,
      conditions: [
        {
          id: 'c-sample-exp',
          kind: 'sample',
          fieldKey: 'sample_id',
          label: '样品 L-18',
          value: 'L-18',
          role: 'result_threshold',
        },
      ],
    }
    expect(
      evaluateRecordAgainstSmartView(
        makeTitledExp([{ key: 'sample_id', label: '样品编号', value: 'L-180', status: 'confirmed' }]),
        explicitSampleView,
        folders,
      ).matches,
    ).toBe(false)
    expect(
      evaluateRecordAgainstSmartView(
        makeTitledExp([
          { key: 'sample_id', label: '样品编号', value: 'L-18, L-19', status: 'confirmed' },
        ]),
        explicitSampleView,
        folders,
      ).matches,
    ).toBe(true)

    // Independent text_query raw text search still matches title 'L-18'
    const textQueryView: SmartViewItem = {
      id: 'sv-raw-text',
      label: '原文检索 L-18',
      version: 1,
      conditions: [
        {
          id: 'c-text',
          kind: 'text_query',
          label: '原文：L-18',
          value: 'L-18',
          role: 'scope',
        },
      ],
    }
    expect(
      evaluateRecordAgainstSmartView(makeTitledExp([]), textQueryView, folders).matches,
    ).toBe(true)
  })

  test('3ec6fd0 P1-3: missing status maps to pending (not confirmed), duplicate same-key cells are handled order-independently as ambiguous without collapsing to commonColumns, and numericRange vs lossless text conflict rejects underflow/rounding', () => {
    const folders = createDefaultHarnessFolders()
    const baseRecords = createG13HarnessRecords().slice(0, 2)

    // 1) formatFieldCellDisplay without status MUST return pending / 待核对, NEVER confirmed!
    const missingStatusDisplay = formatFieldCellDisplay({
      key: 'ph',
      label: 'pH',
      value: '2.5',
    })
    expect(missingStatusDisplay.status).toBe('pending')
    expect(missingStatusDisplay.statusLabel).toBe('待核对')
    expect(missingStatusDisplay.showStatusBadge).toBe(true)
    expect(missingStatusDisplay.badgeTone).toBe('warning')

    // Missing-status '2.5' vs confirmed '2.5' MUST NOT collapse into commonColumns
    const mixedStatusRecords: LibraryRecordItem[] = [
      { ...baseRecords[0]!, fields: [{ key: 'ph', label: 'pH', value: '2.5' }] },
      { ...baseRecords[1]!, fields: [{ key: 'ph', label: 'pH', value: '2.5', status: 'confirmed' }] },
    ]
    const mixedClassified = classifyExperimentColumns(mixedStatusRecords)
    expect(mixedClassified.commonColumns).toHaveLength(0)
    expect(mixedClassified.differenceColumns.map((c) => c.key)).toEqual(['ph'])

    // All-pending column also stays out of commonColumns
    const allPendingRecords: LibraryRecordItem[] = [
      { ...baseRecords[0]!, fields: [{ key: 'ph', label: 'pH', value: '2.5' }] },
      { ...baseRecords[1]!, fields: [{ key: 'ph', label: 'pH', value: '2.5' }] },
    ]
    expect(classifyExperimentColumns(allPendingRecords).commonColumns).toHaveLength(0)

    // 2) Duplicate same-key cells (20/50 vs 50/20 on row 1, single 20 on row 2) -> order-independent ambiguity, commonColumns.length === 0!
    const dupOrder2050: LibraryRecordItem[] = [
      {
        ...baseRecords[0]!,
        fields: [
          { key: 'temp', label: '温度', value: '20', unit: '°C', status: 'confirmed' },
          { key: 'temp', label: '温度', value: '50', unit: '°C', status: 'confirmed' },
        ],
      },
      {
        ...baseRecords[1]!,
        fields: [{ key: 'temp', label: '温度', value: '20', unit: '°C', status: 'confirmed' }],
      },
    ]
    const dupOrder5020: LibraryRecordItem[] = [
      {
        ...baseRecords[0]!,
        fields: [
          { key: 'temp', label: '温度', value: '50', unit: '°C', status: 'confirmed' },
          { key: 'temp', label: '温度', value: '20', unit: '°C', status: 'confirmed' },
        ],
      },
      {
        ...baseRecords[1]!,
        fields: [{ key: 'temp', label: '温度', value: '20', unit: '°C', status: 'confirmed' }],
      },
    ]
    const cls2050 = classifyExperimentColumns(dupOrder2050)
    const cls5020 = classifyExperimentColumns(dupOrder5020)
    expect(cls2050.commonColumns).toHaveLength(0)
    expect(cls5020.commonColumns).toHaveLength(0)
    expect(cls2050.differenceColumns[0]?.hasDuplicateKeyAmbiguity).toBe(true)
    expect(cls5020.differenceColumns[0]?.hasDuplicateKeyAmbiguity).toBe(true)

    const cell2050 = resolveRecordCellDisplayForColumn(dupOrder2050[0]!, 'temp')
    const cell5020 = resolveRecordCellDisplayForColumn(dupOrder5020[0]!, 'temp')
    expect(cell2050.isDuplicateKeyAmbiguous).toBe(true)
    expect(cell2050.statusLabel).toBe('同键歧义')
    expect(cell2050.canonicalSignature).toBe(cell5020.canonicalSignature)
    expect(cell2050.text).toBe(cell5020.text)

    // ExperimentTable renders explicit 「同键歧义」 badge cleanly
    render(
      <StrictMode>
        <LibraryView
          libraryKey="dup-key-table"
          folders={folders}
          records={dupOrder2050}
          enableExperimentTable
          initialPresentation="table"
        />
      </StrictMode>,
    )
    const ambigCell = document.querySelector('td[data-duplicate-key-ambiguous="true"]')
    expect(ambigCell).toBeTruthy()
    expect(ambigCell?.textContent).toContain('同键歧义')

    // 3) numericRange vs lossless text precision conflict (1e-400 underflow -> 0, 9007199254740993 rounding -> 9007199254740992)
    const makeConfirmedMetric = (val: string): LibraryRecordItem => ({
      ...baseRecords[0]!,
      id: `rec-metric-${val}`,
      kind: 'experiment',
      execution: 'ended',
      filing: 'archived',
      fields: [{ key: 'metric', label: '指标', value: val, status: 'confirmed' }],
    })

    // Text-only '>= 1e-400'
    const textOnlySubnormalView: SmartViewItem = {
      id: 'sv-subnormal-text',
      label: '指标 >= 1e-400',
      version: 1,
      conditions: [
        {
          id: 'c-sub-text',
          kind: 'field_range',
          fieldKey: 'metric',
          label: '指标 >= 1e-400',
          value: '>= 1e-400',
          role: 'result_threshold',
        },
      ],
    }
    expect(
      evaluateRecordAgainstSmartView(makeConfirmedMetric('0'), textOnlySubnormalView, folders).matches,
    ).toBe(false)
    expect(
      evaluateRecordAgainstSmartView(makeConfirmedMetric('1e-400'), textOnlySubnormalView, folders)
        .matches,
    ).toBe(true)

    // Conflicting numericRange.min = Number('1e-400') (underflows to 0!) MUST be rejected with explanation!
    const conflictingSubnormalView: SmartViewItem = {
      id: 'sv-subnormal-conflict',
      label: '指标 >= 1e-400（冲突数值范围）',
      version: 1,
      conditions: [
        {
          id: 'c-sub-conflict',
          kind: 'field_range',
          fieldKey: 'metric',
          label: '指标 >= 1e-400',
          value: '>= 1e-400',
          numericRange: { min: Number('1e-400') },
          role: 'result_threshold',
        },
      ],
    }
    const zeroConflictEval = evaluateRecordAgainstSmartView(
      makeConfirmedMetric('0'),
      conflictingSubnormalView,
      folders,
    )
    expect(zeroConflictEval.matches).toBe(false)
    expect(zeroConflictEval.reasons[0]).toMatch(/冲突/)

    // Conflicting big-int rounding Number('9007199254740993') -> 9007199254740992 MUST ALSO be rejected!
    const conflictingBigIntView: SmartViewItem = {
      id: 'sv-bigint-conflict',
      label: '指标 >= 9007199254740993',
      version: 1,
      conditions: [
        {
          id: 'c-big-conflict',
          kind: 'field_range',
          fieldKey: 'metric',
          label: '指标 >= 9007199254740993',
          value: '>= 9007199254740993',
          numericRange: { min: Number('9007199254740993') },
          role: 'result_threshold',
        },
      ],
    }
    expect(
      evaluateRecordAgainstSmartView(
        makeConfirmedMetric('9007199254740992'),
        conflictingBigIntView,
        folders,
      ).matches,
    ).toBe(false)

    // Positive controls: agreeing exact text + numericRange match cleanly
    const agreeingRangeView: SmartViewItem = {
      id: 'sv-agree-range',
      label: '指标 2.0..3.0',
      version: 1,
      conditions: [
        {
          id: 'c-agree',
          kind: 'field_range',
          fieldKey: 'metric',
          label: '指标 2.0..3.0',
          value: '2.0..3.0',
          numericRange: { min: 2, max: 3 },
          role: 'result_threshold',
        },
      ],
    }
    expect(
      evaluateRecordAgainstSmartView(makeConfirmedMetric('2.5'), agreeingRangeView, folders).matches,
    ).toBe(true)
    expect(
      evaluateRecordAgainstSmartView(makeConfirmedMetric('3.1'), agreeingRangeView, folders).matches,
    ).toBe(false)
  })

  test('Rehearsal G13-P2: fieldKey-less unit/detection_state exclude duplicate-key ambiguous fields, date_range rejects unknown precision with residual localDate, and controlled LibraryView scope click does not corrupt active view when host vetoes', async () => {
    const folders = createDefaultHarnessFolders()
    const dupRecord: LibraryRecordItem = {
      id: 'rec-dup-unit-detect',
      code: 'E-DUP-1',
      title: '同键歧义复核',
      kind: 'experiment',
      execution: 'ended',
      filing: 'archived',
      occurred: { precision: 'unknown', localDate: '2026-12-22' },
      folderIds: [HARNESS_FOLDER_IDS.malicProject],
      folderLabels: ['苹果酸筛选'],
      updatedAt: '2026-12-22T10:00:00Z',
      sourceCount: 1,
      summary: '同键歧义',
      fields: [
        { key: 'conc', label: '浓度', value: '10', unit: 'mM', status: 'confirmed' },
        { key: 'conc', label: '浓度', value: '10', unit: 'MM', status: 'disputed' },
      ],
    }

    const baseView: SmartViewItem = {
      id: 'sv-rehearsal-p2',
      label: '复核视图',
      version: 1,
      conditions: [],
    }

    // 1. Duplicate-key ambiguous field rejected in BOTH orders when fieldKey is omitted,
    //    while a distinct unique sibling field on the same record still matches normally.
    const dupWithUniqueSibling = (reverseDupOrder: boolean): LibraryRecordItem => ({
      ...dupRecord,
      fields: [
        ...(reverseDupOrder
          ? [
              { key: 'conc', label: '浓度', value: '10', unit: 'MM', status: 'disputed' as const },
              { key: 'conc', label: '浓度', value: '10', unit: 'mM', status: 'confirmed' as const },
            ]
          : [
              { key: 'conc', label: '浓度', value: '10', unit: 'mM', status: 'confirmed' as const },
              { key: 'conc', label: '浓度', value: '10', unit: 'MM', status: 'disputed' as const },
            ]),
        { key: 'temp', label: '温度', value: '25', unit: '°C', status: 'confirmed' as const },
      ],
    })

    for (const reversed of [false, true]) {
      const onlyDup: LibraryRecordItem = {
        ...dupRecord,
        fields: reversed ? [...dupRecord.fields!].reverse() : dupRecord.fields,
      }
      expect(
        evaluateRecordAgainstSmartView(
          onlyDup,
          {
            ...baseView,
            conditions: [{ id: 'c1', kind: 'unit', label: '单位 mM', value: 'mM', role: 'result_threshold' }],
          },
          folders,
        ).matches,
      ).toBe(false)
      expect(
        evaluateRecordAgainstSmartView(
          onlyDup,
          {
            ...baseView,
            conditions: [
              { id: 'c2', kind: 'detection_state', label: '已确认', value: 'confirmed', role: 'result_threshold' },
            ],
          },
          folders,
        ).matches,
      ).toBe(false)

      const withSibling = dupWithUniqueSibling(reversed)
      expect(
        evaluateRecordAgainstSmartView(
          withSibling,
          {
            ...baseView,
            conditions: [{ id: 'c1b', kind: 'unit', label: '单位 °C', value: '°C', role: 'result_threshold' }],
          },
          folders,
        ).matches,
      ).toBe(true)
      expect(
        evaluateRecordAgainstSmartView(
          withSibling,
          {
            ...baseView,
            conditions: [
              { id: 'c2b', kind: 'detection_state', label: '已确认', value: 'confirmed', role: 'result_threshold' },
            ],
          },
          folders,
        ).matches,
      ).toBe(true)
    }

    // 2. date_range & library search reject precision='unknown' even with residual localDate,
    //    while normal precision='day' matches cleanly.
    const dayPrecisionRecord: LibraryRecordItem = {
      ...dupRecord,
      id: 'rec-day-precision',
      occurred: { precision: 'day', localDate: '2026-12-22' },
    }
    const decRangeView: SmartViewItem = {
      ...baseView,
      conditions: [
        { id: 'c3', kind: 'date_range', label: '12月', value: '2026-12-01..2026-12-31', role: 'attribution' },
      ],
    }
    expect(evaluateRecordAgainstSmartView(dupRecord, decRangeView, folders).matches).toBe(false)
    expect(evaluateRecordAgainstSmartView(dayPrecisionRecord, decRangeView, folders).matches).toBe(true)
    expect(
      filterLibraryRecords([dupRecord, dayPrecisionRecord], folders, {
        selectedFolderId: null,
        kindFilter: 'all',
        searchText: '2026-12-22',
      }).map((r) => r.id),
    ).toEqual(['rec-day-precision'])
    expect(
      filterLibraryRecords([dupRecord, dayPrecisionRecord], folders, {
        selectedFolderId: null,
        kindFilter: 'all',
        searchText: '日期待补',
      }).map((r) => r.id),
    ).toEqual(['rec-dup-unit-detect'])

    // 3. Controlled LibraryView scope click: veto keeps svA intact; subsequent host acceptance transitions to svB and back to svA cleanly
    const user = userEvent.setup()
    const [svA, svB] = createG13HarnessSmartViews()
    const controlledSvA: SmartViewItem = {
      ...svA!,
      defaultPresentation: 'table',
      visibleColumnKeys: ['ph'],
      showCommonColumns: false,
    }
    const controlledSvB: SmartViewItem = {
      ...svB!,
      defaultPresentation: 'cards',
      visibleColumnKeys: ['electrode'],
      showCommonColumns: true,
    }
    const onSelectSmartView = vi.fn()
    const onReturnStateChange = vi.fn()
    const records = createG13HarnessRecords()
    const columns = createG13HarnessExperimentColumns()

    const { rerender } = render(
      <StrictMode>
        <LibraryView
          folders={folders}
          records={records}
          smartViews={[controlledSvA, controlledSvB]}
          selectedSmartViewId={controlledSvA.id}
          experimentColumns={columns}
          onSelectSmartView={onSelectSmartView}
          onReturnStateChange={onReturnStateChange}
        />
      </StrictMode>,
    )

    expect(screen.getByTestId('experiment-table-scroll')).toBeTruthy()
    const sidebarCard = screen.getByTestId('smart-views-sidebar-card')
    await user.click(
      within(sidebarCard).getByRole('button', {
        name: new RegExp(controlledSvB.label),
      }),
    )
    expect(onSelectSmartView).toHaveBeenCalledWith(controlledSvB.id, expect.any(Object))
    // Because host vetoed (did not update selectedSmartViewId), svA's table stays mounted untouched!
    expect(screen.getByTestId('experiment-table-scroll')).toBeTruthy()
    expect(onReturnStateChange).not.toHaveBeenCalled()

    // Now host accepts switch to svB -> cards presentation applies cleanly
    rerender(
      <StrictMode>
        <LibraryView
          folders={folders}
          records={records}
          smartViews={[controlledSvA, controlledSvB]}
          selectedSmartViewId={controlledSvB.id}
          experimentColumns={columns}
          onSelectSmartView={onSelectSmartView}
          onReturnStateChange={onReturnStateChange}
        />
      </StrictMode>,
    )
    expect(screen.queryByTestId('experiment-table-scroll')).toBeNull()

    // Host switches back to svA -> table presentation restores cleanly
    rerender(
      <StrictMode>
        <LibraryView
          folders={folders}
          records={records}
          smartViews={[controlledSvA, controlledSvB]}
          selectedSmartViewId={controlledSvA.id}
          experimentColumns={columns}
          onSelectSmartView={onSelectSmartView}
          onReturnStateChange={onReturnStateChange}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('experiment-table-scroll')).toBeTruthy()
  })

  test('G13 semi-controlled scope veto and delayed acceptance with selectedFolderId only', async () => {
    const { user, folders, records, smartViews, columns, getVisibleRecordCount } = setupSemiControlled()
    const [sv1, sv2] = smartViews

    // --- Direction 1: selectedFolderId={null} (controlled), selectedSmartViewId omitted (uncontrolled) ---
    const onSelectFolder1 = vi.fn()
    const onSelectSmartView1 = vi.fn()
    const onReturnState1 = vi.fn()
    const pendingCreate = createDeferred<void>()
    const onCreateRecord = vi.fn(() => pendingCreate.promise)

    const dir1 = render(
      <StrictMode>
        <LibraryView
          folders={folders}
          records={records}
          smartViews={smartViews}
          selectedFolderId={null}
          experimentColumns={columns}
          onSelectFolder={onSelectFolder1}
          onSelectSmartView={onSelectSmartView1}
          onReturnStateChange={onReturnState1}
          onCreateRecordFromSmartView={onCreateRecord}
        />
      </StrictMode>,
    )

    // Initial: All 5 records
    expect(getVisibleRecordCount()).toBe(5)

    // 1a. Select first Smart View (uncontrolled) -> 1 record (E-017)
    const svSidebar1 = screen.getByTestId('smart-views-sidebar-card')
    await user.click(within(svSidebar1).getByRole('button', { name: new RegExp(sv1!.label) }))
    expect(screen.getByRole('heading', { name: `智能视图：${sv1!.label}` })).toBeTruthy()
    expect(getVisibleRecordCount()).toBe(1)

    // Open new-record dialog and start an in-flight create on SV1 to prove veto does NOT clear lock/dialog
    await user.click(scopeBar().getByRole('button', { name: '基于此视图新建记录' }))
    expect(screen.getByTestId('smart-view-new-record-dialog')).toBeTruthy()
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '确认新建记录' }))
    expect(onCreateRecord).toHaveBeenCalledTimes(1)

    onReturnState1.mockClear()

    // 1b. Click controlled folder 「苹果酸筛选」 while host vetoes (selectedFolderId remains null)
    const folderNav1 = screen.getByRole('navigation', { name: '实验库目录树' })
    await user.click(within(folderNav1).getByRole('button', { name: /苹果酸筛选/ }))
    expect(onSelectFolder1).toHaveBeenCalledWith(HARNESS_FOLDER_IDS.malicProject, expect.any(Object))
    expect(onSelectSmartView1).toHaveBeenCalledWith(null, expect.any(Object))
    // MUST stay on SV1 (1 record), MUST NOT jump to 5, MUST NOT emit onReturnStateChange, MUST keep dialog/lock!
    expect(screen.getByRole('heading', { name: `智能视图：${sv1!.label}` })).toBeTruthy()
    expect(getVisibleRecordCount()).toBe(1)
    expect(screen.getByTestId('smart-view-new-record-dialog')).toBeTruthy()
    expect(onReturnState1).not.toHaveBeenCalled()

    // 1c. Delayed host acceptance: host updates selectedFolderId to malicProject -> SV1 clears & 3 folder records show!
    dir1.rerender(
      <StrictMode>
        <LibraryView
          folders={folders}
          records={records}
          smartViews={smartViews}
          selectedFolderId={HARNESS_FOLDER_IDS.malicProject}
          experimentColumns={columns}
          onSelectFolder={onSelectFolder1}
          onSelectSmartView={onSelectSmartView1}
          onReturnStateChange={onReturnState1}
          onCreateRecordFromSmartView={onCreateRecord}
        />
      </StrictMode>,
    )
    expect(screen.getByRole('heading', { name: '课题：苹果酸筛选' })).toBeTruthy()
    expect(getVisibleRecordCount()).toBe(3)
    expect(screen.queryByTestId('smart-view-new-record-dialog')).toBeNull()

    // Late settle from old SV1 create MUST be ignored cleanly
    await act(async () => {
      pendingCreate.resolve()
      await Promise.resolve()
    })
    expect(screen.getByRole('heading', { name: '课题：苹果酸筛选' })).toBeTruthy()

    // 1d. While host holds selectedFolderId={malicProject}, clicking SV1 is vetoed -> stays on folder (3 records)
    await user.click(
      within(screen.getByTestId('smart-views-sidebar-card')).getByRole('button', {
        name: new RegExp(sv1!.label),
      }),
    )
    expect(screen.getByRole('heading', { name: '课题：苹果酸筛选' })).toBeTruthy()
    expect(getVisibleRecordCount()).toBe(3)

    // 1e. Host releases folder back to null -> All 5 records, then normal uncontrolled SV1 -> SV2 -> 全部记录 works
    dir1.rerender(
      <StrictMode>
        <LibraryView
          folders={folders}
          records={records}
          smartViews={smartViews}
          selectedFolderId={null}
          experimentColumns={columns}
          onSelectFolder={onSelectFolder1}
          onSelectSmartView={onSelectSmartView1}
          onReturnStateChange={onReturnState1}
          onCreateRecordFromSmartView={onCreateRecord}
        />
      </StrictMode>,
    )
    expect(screen.getByRole('heading', { name: '全部记录' })).toBeTruthy()
    expect(getVisibleRecordCount()).toBe(5)

    await user.click(
      within(screen.getByTestId('smart-views-sidebar-card')).getByRole('button', {
        name: new RegExp(sv1!.label),
      }),
    )
    expect(getVisibleRecordCount()).toBe(1)
    await user.click(
      within(screen.getByTestId('smart-views-sidebar-card')).getByRole('button', {
        name: new RegExp(sv2!.label),
      }),
    )
    expect(getVisibleRecordCount()).toBe(3)
    await user.click(
      within(screen.getByRole('navigation', { name: '实验库目录树' })).getByRole('button', {
        name: /全部记录/,
      }),
    )
    expect(screen.getByRole('heading', { name: '全部记录' })).toBeTruthy()
    expect(getVisibleRecordCount()).toBe(5)
    dir1.unmount()
  })

  test('G13 semi-controlled scope veto and delayed acceptance with selectedSmartViewId only', async () => {
    const { user, folders, records, smartViews, columns, getVisibleRecordCount } = setupSemiControlled()
    const [sv1] = smartViews

    // --- Direction 2: selectedSmartViewId={null} (controlled), selectedFolderId omitted (uncontrolled) ---
    const onSelectFolder2 = vi.fn()
    const onSelectSmartView2 = vi.fn()
    const onReturnState2 = vi.fn()

    const dir2 = render(
      <StrictMode>
        <LibraryView
          folders={folders}
          records={records}
          smartViews={smartViews}
          selectedSmartViewId={null}
          experimentColumns={columns}
          onSelectFolder={onSelectFolder2}
          onSelectSmartView={onSelectSmartView2}
          onReturnStateChange={onReturnState2}
        />
      </StrictMode>,
    )

    expect(getVisibleRecordCount()).toBe(5)

    // 2a. Select uncontrolled folder 「苹果酸筛选」 -> 3 records
    await user.click(
      within(screen.getByRole('navigation', { name: '实验库目录树' })).getByRole('button', {
        name: /苹果酸筛选/,
      }),
    )
    expect(screen.getByRole('heading', { name: '课题：苹果酸筛选' })).toBeTruthy()
    expect(getVisibleRecordCount()).toBe(3)

    onReturnState2.mockClear()

    // 2b. Click controlled first Smart View while host vetoes (selectedSmartViewId stays null)
    await user.click(
      within(screen.getByTestId('smart-views-sidebar-card')).getByRole('button', {
        name: new RegExp(sv1!.label),
      }),
    )
    expect(onSelectSmartView2).toHaveBeenCalledWith(sv1!.id, expect.any(Object))
    expect(onSelectFolder2).toHaveBeenCalledWith(null, expect.any(Object))
    // MUST stay on folder 「苹果酸筛选」 (3 records), MUST NOT jump to 5, MUST NOT emit onReturnStateChange!
    expect(screen.getByRole('heading', { name: '课题：苹果酸筛选' })).toBeTruthy()
    expect(getVisibleRecordCount()).toBe(3)
    expect(onReturnState2).not.toHaveBeenCalled()

    // 2c. Normal uncontrolled folder switching still works cleanly while selectedSmartViewId={null}
    await user.click(
      within(screen.getByRole('navigation', { name: '实验库目录树' })).getByRole('button', {
        name: /本周复核/,
      }),
    )
    expect(screen.getByRole('heading', { name: '普通文件夹：本周复核' })).toBeTruthy()
    await user.click(
      within(screen.getByRole('navigation', { name: '实验库目录树' })).getByRole('button', {
        name: /苹果酸筛选/,
      }),
    )
    expect(screen.getByRole('heading', { name: '课题：苹果酸筛选' })).toBeTruthy()
    expect(getVisibleRecordCount()).toBe(3)

    // 2d. Delayed host acceptance: host updates selectedSmartViewId to sv1 -> switches cleanly to SV1 (1 record)!
    dir2.rerender(
      <StrictMode>
        <LibraryView
          folders={folders}
          records={records}
          smartViews={smartViews}
          selectedSmartViewId={sv1!.id}
          experimentColumns={columns}
          onSelectFolder={onSelectFolder2}
          onSelectSmartView={onSelectSmartView2}
          onReturnStateChange={onReturnState2}
        />
      </StrictMode>,
    )
    expect(screen.getByRole('heading', { name: `智能视图：${sv1!.label}` })).toBeTruthy()
    expect(getVisibleRecordCount()).toBe(1)

    // 2e. While host holds selectedSmartViewId={sv1}, clicking folder is vetoed -> stays on SV1 (1 record)
    await user.click(
      within(screen.getByRole('navigation', { name: '实验库目录树' })).getByRole('button', {
        name: /苹果酸筛选/,
      }),
    )
    expect(screen.getByRole('heading', { name: `智能视图：${sv1!.label}` })).toBeTruthy()
    expect(getVisibleRecordCount()).toBe(1)

    // 2f. Host clears selectedSmartViewId back to null -> All 5 records (NEVER resurrects stale folder!)
    dir2.rerender(
      <StrictMode>
        <LibraryView
          folders={folders}
          records={records}
          smartViews={smartViews}
          selectedSmartViewId={null}
          experimentColumns={columns}
          onSelectFolder={onSelectFolder2}
          onSelectSmartView={onSelectSmartView2}
          onReturnStateChange={onReturnState2}
        />
      </StrictMode>,
    )
    expect(screen.getByRole('heading', { name: '全部记录' })).toBeTruthy()
    expect(getVisibleRecordCount()).toBe(5)
    dir2.unmount()
  })

  test('G13 semi-controlled scope normal synchronous switching in both directions', async () => {
    const { user, folders, records, smartViews, columns, getVisibleRecordCount } = setupSemiControlled()
    const [sv1, sv2] = smartViews

    // --- Synchronous semi-controlled hosts: single-axis controlled host accepting switches ---
    function FolderOnlyHost() {
      const [folderId, setFolderId] = useState<string | null>(HARNESS_FOLDER_IDS.malicProject)
      return (
        <LibraryView
          folders={folders}
          records={records}
          smartViews={smartViews}
          selectedFolderId={folderId}
          experimentColumns={columns}
          onSelectFolder={(nextId) => setFolderId(nextId)}
        />
      )
    }

    const folderHost = render(
      <StrictMode>
        <FolderOnlyHost />
      </StrictMode>,
    )
    expect(screen.getByRole('heading', { name: '课题：苹果酸筛选' })).toBeTruthy()
    expect(getVisibleRecordCount()).toBe(3)
    // Clicking uncontrolled SV1 clears controlled folder synchronously and lands on SV1 (1 record), not 全部记录
    await user.click(
      within(screen.getByTestId('smart-views-sidebar-card')).getByRole('button', {
        name: new RegExp(sv1!.label),
      }),
    )
    expect(screen.getByRole('heading', { name: `智能视图：${sv1!.label}` })).toBeTruthy()
    expect(getVisibleRecordCount()).toBe(1)
    // Clicking controlled folder clears uncontrolled SV1 and lands on 苹果酸筛选 (3 records)
    await user.click(
      within(screen.getByRole('navigation', { name: '实验库目录树' })).getByRole('button', {
        name: /苹果酸筛选/,
      }),
    )
    expect(screen.getByRole('heading', { name: '课题：苹果酸筛选' })).toBeTruthy()
    expect(getVisibleRecordCount()).toBe(3)
    folderHost.unmount()

    function SmartViewOnlyHost() {
      const [svId, setSvId] = useState<string | null>(sv1!.id)
      return (
        <LibraryView
          folders={folders}
          records={records}
          smartViews={smartViews}
          selectedSmartViewId={svId}
          experimentColumns={columns}
          onSelectSmartView={(nextId) => setSvId(nextId)}
        />
      )
    }

    const svHost = render(
      <StrictMode>
        <SmartViewOnlyHost />
      </StrictMode>,
    )
    expect(screen.getByRole('heading', { name: `智能视图：${sv1!.label}` })).toBeTruthy()
    expect(getVisibleRecordCount()).toBe(1)
    // Clicking uncontrolled folder clears controlled SV1 synchronously and lands on 苹果酸筛选 (3 records), not 全部记录
    await user.click(
      within(screen.getByRole('navigation', { name: '实验库目录树' })).getByRole('button', {
        name: /苹果酸筛选/,
      }),
    )
    expect(screen.getByRole('heading', { name: '课题：苹果酸筛选' })).toBeTruthy()
    expect(getVisibleRecordCount()).toBe(3)
    // Clicking controlled SV2 clears uncontrolled folder and lands on SV2 (3 records)
    await user.click(
      within(screen.getByTestId('smart-views-sidebar-card')).getByRole('button', {
        name: new RegExp(sv2!.label),
      }),
    )
    expect(screen.getByRole('heading', { name: `智能视图：${sv2!.label}` })).toBeTruthy()
    expect(getVisibleRecordCount()).toBe(3)
    svHost.unmount()
  })
})
