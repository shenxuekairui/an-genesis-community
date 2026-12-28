// @vitest-environment jsdom
import { checkFieldsHarness } from './tests/fields-harness-case.ts'
import { StrictMode, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  DEFAULT_COPY_PLAN_SOURCE,
  DEFAULT_EMBEDDED_DETAIL_PROPS,
  DEFAULT_FIELDS_ENTRIES,
  DEFAULT_LATEST_TEMPLATE_V2,
  DEFAULT_PINNED_TEMPLATE_V1,
  mountFieldsViewHarness,
} from './harness.ts'
import {
  FieldsView,
  buildCopyAsPlanPayload,
  buildFieldsSavePayload,
  cloneRecordFieldEntry,
  computeArchiveCompleteness,
  computeTemplateDiff,
  createInitialFieldsDraft,
  createNullRecord,
  detectSameLabelConflicts,
  findForbiddenUnicode,
  generateUniqueTableRowId,
  getFieldDefinitionMismatchIssues,
  getOwnRecordValue,
  isFieldValueBlank,
  isScalarValueBlank,
  isValidDecimalString,
  isZeroQuantityString,
  mapFieldsError,
  validateFieldDefinition,
  validateFieldsDraft,
  validateTableColumns,
  type CopyAsPlanPayload,
  type FieldDefinition,
  type FieldTemplateVersion,
  type FieldsSavePayload,
  type FieldsViewProps,
  type RecordFieldEntry,
  type ScalarFieldValue,
  type TableFieldValue,
} from './index.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function renderFields(overrides: Partial<FieldsViewProps> = {}) {
  const user = userEvent.setup()
  const onSaveFields = vi.fn<NonNullable<FieldsViewProps['onSaveFields']>>()
  const onCopyAsPlan = vi.fn<NonNullable<FieldsViewProps['onCopyAsPlan']>>()
  const onInspectEvidence = vi.fn<NonNullable<FieldsViewProps['onInspectEvidence']>>()
  const onArchiveCheck = vi.fn<NonNullable<FieldsViewProps['onArchiveCheck']>>()

  const props: FieldsViewProps = {
    recordId: '20000000-0000-4000-a000-000000000018',
    contextKey: 'ctx-e018',
    displayCode: 'E-018',
    title: 'E-018 结构化字段与模板管理',
    pinnedTemplate: DEFAULT_PINNED_TEMPLATE_V1,
    latestTemplate: DEFAULT_LATEST_TEMPLATE_V2,
    entries: DEFAULT_FIELDS_ENTRIES,
    copyPlanSource: DEFAULT_COPY_PLAN_SOURCE,
    detailProps: DEFAULT_EMBEDDED_DETAIL_PROPS,
    onSaveFields,
    onCopyAsPlan,
    onInspectEvidence,
    onArchiveCheck,
    ...overrides,
  }

  const utils = render(
    <StrictMode>
      <FieldsView {...props} />
    </StrictMode>,
  )

  return {
    user,
    props,
    onSaveFields,
    onCopyAsPlan,
    onInspectEvidence,
    onArchiveCheck,
    ...utils,
  }
}

describe('FieldsView domain state & validation (REQ-B01-01 / R06 / R07 / AC13)', () => {
  test('validates 7 fixed kinds and strictly rejects nested table columns (1-level limit)', () => {
    const nestedCols = [
      {
        columnKey: 'col_text',
        columnVersionId: 'cv-1',
        version: 1,
        label: '编号',
        kind: 'text',
      },
      {
        columnKey: 'col_nested',
        columnVersionId: 'cv-2',
        version: 1,
        label: '子子表',
        kind: 'table',
      },
    ]

    const colIssues = validateTableColumns(nestedCols, 'bad_table', '非法嵌套表')
    expect(colIssues.some((issue) => issue.code === 'NESTED_TABLE_FORBIDDEN')).toBe(true)

    const defIssues = validateFieldDefinition({
      fieldKey: 'bad_table',
      fieldVersionId: 'fv-bad-table-v1',
      version: 1,
      label: '非法嵌套表',
      kind: 'table',
      columns: nestedCols,
    })
    expect(defIssues.some((issue) => issue.code === 'NESTED_TABLE_FORBIDDEN')).toBe(true)
  })

  test('detects forbidden Unicode classes (NUL, lone surrogate, C0, C1, BiDi) and safe error mapping', () => {
    expect(findForbiddenUnicode('normal 中文 25.0 °C')).toBeNull()
    expect(findForbiddenUnicode('abc\u0000def')).toBe('nul')
    expect(findForbiddenUnicode('abc\uD800def')).toBe('lone_surrogate')
    expect(findForbiddenUnicode('abc\u0007def')).toBe('c0_control')
    expect(findForbiddenUnicode('abc\u0085def')).toBe('c1_control')
    expect(findForbiddenUnicode('abc\u202Edef')).toBe('bidi_control')
    // Valid astral surrogate pair (e.g. chemistry/emoji) must pass
    expect(findForbiddenUnicode('测试 🧪 正常')).toBeNull()

    const mapped = mapFieldsError(
      new Error('SUPER_SECRET_TOKEN=sk_live_99999'),
      'save',
    )
    expect(mapped).not.toContain('SUPER_SECRET_TOKEN')
    expect(mapped).not.toContain('sk_live_99999')
  })

  test('distinguishes explicit zero strings from blank and detects NFC same-label conflicts', () => {
    expect(isZeroQuantityString('0')).toBe(true)
    expect(isZeroQuantityString('0.00')).toBe(true)
    expect(isZeroQuantityString('-0.0')).toBe(true)
    expect(isZeroQuantityString('001')).toBe(false)
    expect(isZeroQuantityString(null)).toBe(false)

    expect(isFieldValueBlank({ kind: 'quantity', raw: '0', unit: 'mV' })).toBe(false)
    expect(isFieldValueBlank({ kind: 'quantity', raw: '0.00', unit: 'mV' })).toBe(false)
    expect(isFieldValueBlank({ kind: 'quantity', raw: null, unit: 'mV' })).toBe(true)

    const diff = computeTemplateDiff(DEFAULT_PINNED_TEMPLATE_V1, DEFAULT_LATEST_TEMPLATE_V2)
    expect(diff.hasDiff).toBe(true)
    const tempDiff = diff.items.find((item) => item.fieldKey === 'temp_reaction')
    expect(tempDiff?.changes).toContain('unit_changed')
    expect(tempDiff?.pinned?.unit).toBe('°C')
    expect(tempDiff?.latest?.unit).toBe('K')

    const nfcConflicts = detectSameLabelConflicts([
      {
        fieldKey: 'a',
        fieldVersionId: 'fv-a-v1',
        version: 1,
        label: 'Café',
        kind: 'text',
      },
      {
        fieldKey: 'b',
        fieldVersionId: 'fv-b-v1',
        version: 1,
        label: 'Cafe\u0301',
        kind: 'text',
      },
    ])
    expect(nfcConflicts).toHaveLength(1)
    expect(nfcConflicts[0]?.fields.map((f) => f.fieldKey)).toEqual(['a', 'b'])
  })
})

describe('FieldsView component integration & interactions', () => {
  test('renders all 7 fixed field types with Modern Web Guidance semantics and exact decimal strings', async () => {
    const { user, onSaveFields } = renderFields()

    expect(screen.getByTestId('fields-view-root')).toBeTruthy()

    // Quantity uses type="text" inputMode="decimal" (never type="number")
    const potentialInput = screen.getByTestId('field-input-preact_potential') as HTMLInputElement
    expect(potentialInput.type).toBe('text')
    expect(potentialInput.inputMode).toBe('decimal')
    expect(potentialInput.value).toBe('-1.40')

    // Explicit zero "0" confirmed valid
    const zeroInput = screen.getByTestId('field-input-zero_drift_offset') as HTMLInputElement
    expect(zeroInput.value).toBe('0')
    expect(screen.getByTestId('field-zero-confirmed-zero_drift_offset')).toBeTruthy()

    // Exact decimal preservation for leading/trailing zeros ("001", "0.00")
    const ovenInput = screen.getByTestId('field-input-temp_oven') as HTMLInputElement
    await user.clear(ovenInput)
    await user.type(ovenInput, '001')
    expect(ovenInput.value).toBe('001')

    // Single with 2-5 options renders visible radio buttons
    const electrolyteRow = screen.getByTestId('field-row-electrolyte_medium')
    const radios = within(electrolyteRow).getAllByRole('radio')
    expect(radios).toHaveLength(3)

    // Single with 6+ options renders native <select>
    const refElectrodeSelect = screen.getByTestId(
      'field-input-reference_electrode',
    ) as HTMLSelectElement
    expect(refElectrodeSelect.tagName).toBe('SELECT')

    // Multiple renders native checkboxes
    const charRow = screen.getByTestId('field-row-char_tags')
    const checkboxes = within(charRow).getAllByRole('checkbox')
    expect(checkboxes).toHaveLength(4)

    // Datetime precision switching: day never fabricates localTime, unknown clears localDate to null
    const precisionSelect = screen.getByTestId(
      'field-datetime-precision-measured_at',
    ) as HTMLSelectElement
    await user.selectOptions(precisionSelect, 'day')
    expect(screen.queryByTestId('field-datetime-time-measured_at')).toBeNull()

    // 1-level repeating table inside keyboard-scrollable region with semantic table/thead/tbody/th[scope=col]
    const tableEl = screen.getByTestId('field-table-scan_points')
    const region = tableEl.closest('[role="region"]')
    expect(region?.getAttribute('tabindex')).toBe('0')
    expect(tableEl.querySelectorAll('thead th[scope="col"]').length).toBeGreaterThanOrEqual(5)

    // Add row to repeating table
    await user.click(screen.getByTestId('field-table-add-row-scan_points'))
    expect(tableEl.querySelectorAll('tbody tr')).toHaveLength(3)

    // Save and verify exact payload precision & day datetime without fabricated localTime
    await user.click(screen.getByTestId('save-fields-btn'))
    await waitFor(() => expect(onSaveFields).toHaveBeenCalledTimes(1))

    const saved = onSaveFields.mock.calls[0]?.[0] as FieldsSavePayload
    const ovenField = saved.fields.find((f) => f.fieldKey === 'temp_oven')
    expect(ovenField?.value).toEqual({ kind: 'quantity', raw: '001', unit: '°C' })

    const zeroField = saved.fields.find((f) => f.fieldKey === 'zero_drift_offset')
    expect(zeroField?.value).toEqual({ kind: 'quantity', raw: '0', unit: 'mV' })
    expect(zeroField?.blankDisposition).toBe('filled')

    const dtField = saved.fields.find((f) => f.fieldKey === 'measured_at')
    expect(dtField?.value).toEqual({
      kind: 'datetime',
      value: { localDate: '2026-04-12', precision: 'day', zone: 'Asia/Shanghai' },
    })
  })

  test('renders template diff (°C -> K) without silent migration and same-label warning without auto-merging', async () => {
    const { user, onSaveFields } = renderFields()

    const diffPanel = screen.getByTestId('template-diff-panel')
    expect(diffPanel.textContent).toContain('v1')
    expect(diffPanel.textContent).toContain('v2')
    expect(diffPanel.textContent).toContain('°C')
    expect(diffPanel.textContent).toContain('K')
    expect(diffPanel.textContent).toContain('禁止静默迁移')

    const sameLabelBanner = screen.getByTestId('same-label-warning')
    expect(sameLabelBanner.textContent).toContain('temp_reaction')
    expect(sameLabelBanner.textContent).toContain('反应体系')
    expect(sameLabelBanner.textContent).toContain('temp_oven')
    expect(sameLabelBanner.textContent).toContain('干燥烘箱')
    expect(sameLabelBanner.textContent).toContain('绝不自动合并')

    // Editing temp_reaction does NOT alter temp_oven
    const rxnInput = screen.getByTestId('field-input-temp_reaction') as HTMLInputElement
    const ovenInput = screen.getByTestId('field-input-temp_oven') as HTMLInputElement
    await user.clear(rxnInput)
    await user.type(rxnInput, '28.5')
    expect(rxnInput.value).toBe('28.5')
    expect(ovenInput.value).toBe('60')

    await user.click(screen.getByTestId('save-fields-btn'))
    await waitFor(() => expect(onSaveFields).toHaveBeenCalledTimes(1))
    const payload = onSaveFields.mock.calls[0]?.[0] as FieldsSavePayload
    expect(payload.templateVersion).toBe(1)
    expect(payload.fields.find((f) => f.fieldKey === 'temp_reaction')?.unit).toBe('°C')
    expect(payload.fields.find((f) => f.fieldKey === 'temp_reaction')?.value).toEqual({
      kind: 'quantity',
      raw: '28.5',
      unit: '°C',
    })
    expect(payload.fields.find((f) => f.fieldKey === 'temp_oven')?.value).toEqual({
      kind: 'quantity',
      raw: '60',
      unit: '°C',
    })
  })

  test('blocks malformed nested table column in UI and refuses save', async () => {
    const malformedTemplate: FieldTemplateVersion = {
      templateId: 'tpl-bad',
      title: '含嵌套表的异常模板',
      version: 1,
      fields: [
        {
          fieldKey: 'nested_tbl',
          fieldVersionId: 'fv-nested-v1',
          version: 1,
          label: '嵌套表测试',
          kind: 'table',
          columns: [
            {
              columnKey: 'illegal_sub_table',
              columnVersionId: 'cv-bad-v1',
              version: 1,
              label: '非法二级表',
              kind: 'table' as unknown as 'text',
            },
          ],
        },
      ],
    }

    const { user, onSaveFields } = renderFields({
      pinnedTemplate: malformedTemplate,
      latestTemplate: null,
      entries: [],
      detailProps: undefined,
    })

    expect(screen.getByTestId('field-row-nested_tbl').textContent).toContain('禁止嵌套表格')
    await user.click(screen.getByTestId('save-fields-btn'))
    expect(screen.getByTestId('fields-validation-summary')).toBeTruthy()
    expect(onSaveFields).not.toHaveBeenCalled()
  })

  test('supports explicit clear vs kept blank, temporary field, reorder, hide/show, compare toggle, evidence click, and non-blocking archive hints', async () => {
    const { user, onSaveFields, onInspectEvidence } = renderFields({ detailProps: undefined })

    // Archive completeness hint lists missing calibration_note but NEVER blocks save
    const archiveBanner = screen.getByTestId('archive-completeness-banner')
    expect(archiveBanner.textContent).toContain('归档复核结论')
    expect((screen.getByTestId('save-fields-btn') as HTMLButtonElement).disabled).toBe(false)

    // Explicit clear on temp_oven vs kept_blank on calibration_note
    await user.click(screen.getByTestId('field-clear-btn-temp_oven'))
    expect(screen.getByTestId('field-disposition-temp_oven').textContent).toContain('已显式清空')
    expect(screen.getByTestId('field-disposition-calibration_note').textContent).toContain('保留空白')

    // Evidence click-through on disputed preact_potential
    await user.click(screen.getByTestId('field-evidence-btn-preact_potential-0'))
    expect(onInspectEvidence).toHaveBeenCalledTimes(1)
    expect(onInspectEvidence.mock.calls[0]?.[0]?.sourceId).toBe(
      '10000000-0000-4000-a000-000000000001',
    )

    // Reorder: move temp_oven up (above temp_reaction)
    await user.click(screen.getByTestId('field-move-up-temp_oven'))
    const fieldRows = screen.getAllByTestId(/^field-row-/)
    expect(fieldRows[0]?.getAttribute('data-testid')).toBe('field-row-temp_oven')
    expect(fieldRows[1]?.getAttribute('data-testid')).toBe('field-row-temp_reaction')

    // Hide & show field preserves its value
    await user.click(screen.getByTestId('field-hide-btn-catalyst_summary'))
    expect(screen.queryByTestId('field-row-catalyst_summary')).toBeNull()
    await user.click(screen.getByTestId('field-show-btn-catalyst_summary'))
    expect(
      (screen.getByTestId('field-input-catalyst_summary') as HTMLInputElement).value,
    ).toContain('NiFe-LDH')

    // Toggle comparison column on catalyst_summary
    const compareBtn = screen.getByTestId('field-compare-toggle-catalyst_summary')
    expect(compareBtn.getAttribute('aria-pressed')).toBe('false')
    await user.click(compareBtn)
    expect(compareBtn.getAttribute('aria-pressed')).toBe('true')

    // Add temporary ad-hoc field via Dialog
    await user.click(screen.getByTestId('add-temp-field-btn'))
    const labelInput = screen.getByLabelText('字段显示名称（必填）')
    await user.type(labelInput, '搅拌转速')
    await user.selectOptions(screen.getByLabelText('字段输入类型（7 类固定）'), 'quantity')
    await user.type(screen.getByLabelText('单位（可选）'), 'rpm')
    await user.click(screen.getByTestId('temp-field-confirm-btn'))
    expect(screen.getByTestId('field-row-temp_field_1')).toBeTruthy()

    // Early save succeeds even though archive-recommended calibration_note is still blank!
    await user.click(screen.getByTestId('save-fields-btn'))
    await waitFor(() => expect(onSaveFields).toHaveBeenCalledTimes(1))

    const payload = onSaveFields.mock.calls[0]?.[0] as FieldsSavePayload
    expect(payload.clearedFieldKeys).toContain('temp_oven')
    expect(payload.keptBlankFieldKeys).toContain('calibration_note')
    expect(payload.fieldOrder[0]).toBe('temp_oven')
    expect(payload.comparisonFieldKeys).toContain('catalyst_summary')
    expect(payload.temporaryFields.map((f) => f.label)).toContain('搅拌转速')
    expect(payload.archiveCompleteness.isComplete).toBe(false)
    expect(payload.archiveCompleteness.missingFieldKeys).toEqual(['calibration_note'])
  })

  test('copy as new plan shows auditable checklists and guarantees zero actuals/samples/dates/attachments (and works with 0 samples)', async () => {
    const { user, onCopyAsPlan } = renderFields({ detailProps: undefined })

    await user.click(screen.getByTestId('copy-as-plan-btn'))

    const retainedList = screen.getByTestId('copy-plan-retained-list')
    const clearedList = screen.getByTestId('copy-plan-cleared-list')
    expect(retainedList.textContent).toContain('电化学析氧催化测试模板 v1')
    expect(clearedList.textContent).toContain('发生日期')
    expect(clearedList.textContent).toContain('实测值')
    expect(clearedList.textContent).toContain('样品身份')
    expect(clearedList.textContent).toContain('原件与附件')
    expect(clearedList.textContent).toContain('观察 / 结果 / 结论')
    expect(clearedList.textContent).toContain('planned')

    await user.click(screen.getByTestId('copy-plan-confirm-btn'))
    await waitFor(() => expect(onCopyAsPlan).toHaveBeenCalledTimes(1))

    const plan = onCopyAsPlan.mock.calls[0]?.[0] as CopyAsPlanPayload
    expect(plan.execution).toBe('planned')
    expect(plan.countedRuns).toBe(0)
    expect(plan.runId).toBeNull()
    expect(plan.occurred).toEqual({ localDate: null, precision: 'unknown' })
    expect(plan.actualFieldValues).toEqual({})
    expect(plan.sampleRefs).toEqual([])
    expect(plan.sourceRefs).toEqual([])
    expect(plan.clearedCategories).toHaveLength(6)

    const serialized = JSON.stringify(plan)
    expect(serialized).not.toContain('-1.40')
    expect(serialized).not.toContain('2026-04-12')
    expect(serialized).not.toContain('SMP-B-01')
    expect(serialized).not.toContain('E018_cathode_front.jpg')
    expect(serialized).not.toContain('NiFe-LDH')

    cleanup()

    // Also verify zero-sample source record copies cleanly!
    const zeroSampleEntries = DEFAULT_FIELDS_ENTRIES.map((e) =>
      e.fieldKey === 'sample_refs'
        ? { ...e, value: { kind: 'reference' as const, refs: [] } }
        : e,
    )
    const zeroCtx = renderFields({
      entries: zeroSampleEntries,
      copyPlanSource: { ...DEFAULT_COPY_PLAN_SOURCE, sampleCount: 0 },
      detailProps: undefined,
    })

    await zeroCtx.user.click(screen.getByTestId('copy-as-plan-btn'))
    expect(screen.getByTestId('copy-plan-cleared-list').textContent).toContain('无绑定样品')
    await zeroCtx.user.click(screen.getByTestId('copy-plan-confirm-btn'))
    await waitFor(() => expect(zeroCtx.onCopyAsPlan).toHaveBeenCalledTimes(1))
    expect(zeroCtx.onCopyAsPlan.mock.calls[0]?.[0]?.sampleRefs).toEqual([])
  })

  test('mounts embedded RecordDetailView inside embedded-detail-section', async () => {
    const { user } = renderFields()

    const detailSection = screen.getByTestId('embedded-detail-section')
    expect(detailSection.textContent).toContain('E-018')

    const toggle = screen.getByTestId('embedded-detail-toggle')
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    await user.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
  })

  test('enforces readOnly/offline locks, ref re-check on open dialogs, stable clientOperationId retry vs edit rotation, in-flight guard, and contextKey reset', async () => {
    // 1. readOnly disables mutating controls but allows inspecting evidence
    const ro = renderFields({ readOnly: true, detailProps: undefined })
    expect((screen.getByTestId('save-fields-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('copy-as-plan-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('add-temp-field-btn') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('fields-read-only-banner')).toBeTruthy()
    await ro.user.click(screen.getByTestId('field-evidence-btn-preact_potential-0'))
    expect(ro.onInspectEvidence).toHaveBeenCalledTimes(1)
    cleanup()

    // 2. offline disables mutating actions
    renderFields({ offline: true, detailProps: undefined })
    expect((screen.getByTestId('save-fields-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('copy-as-plan-btn') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('fields-offline-banner')).toBeTruthy()
    cleanup()

    // 3. clientOperationId reuse on identical retry, rotation on edit, no secret leak
    let failFirst = true
    const observedOpIds: string[] = []
    const onSave = vi.fn(async (payload: FieldsSavePayload) => {
      observedOpIds.push(payload.clientOperationId)
      if (failFirst) {
        failFirst = false
        throw Object.assign(new Error('SECRET_DB_PASSWORD_XYZ'), { code: 'TEMPORARY_FAILURE' })
      }
    })

    const retryCtx = renderFields({ onSaveFields: onSave, detailProps: undefined })
    await retryCtx.user.click(screen.getByTestId('save-fields-btn'))
    await waitFor(() => expect(screen.getByTestId('fields-error-banner')).toBeTruthy())
    expect(screen.getByTestId('fields-error-banner').textContent).not.toContain('SECRET_DB_PASSWORD_XYZ')

    // Identical retry must reuse the EXACT same clientOperationId
    await retryCtx.user.click(screen.getByTestId('save-fields-btn'))
    await waitFor(() => expect(screen.getByTestId('fields-status-banner')).toBeTruthy())
    expect(observedOpIds).toHaveLength(2)
    expect(observedOpIds[0]).toBe(observedOpIds[1])

    // Editing a field rotates clientOperationId
    const noteInput = screen.getByTestId('field-input-calibration_note')
    await retryCtx.user.type(noteInput, '已核对参比电极')
    await retryCtx.user.click(screen.getByTestId('save-fields-btn'))
    await waitFor(() => expect(observedOpIds).toHaveLength(3))
    expect(observedOpIds[2]).not.toBe(observedOpIds[1])
    cleanup()

    // 4. In-flight guard + contextKey switch resets draft and ignores late stale promise resolution
    let resolvePendingSave: (() => void) | null = null
    const slowSave = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvePendingSave = resolve
        }),
    )

    function SwitchableHost() {
      const [ctxKey, setCtxKey] = useState('ctx-A')
      const [roFlag, setRoFlag] = useState(false)
      return (
        <div>
          <button type="button" data-testid="switch-ctx-btn" onClick={() => setCtxKey('ctx-B')}>
            切换上下文
          </button>
          <button type="button" data-testid="flip-ro-btn" onClick={() => setRoFlag(true)}>
            切换只读
          </button>
          <FieldsView
            recordId="20000000-0000-4000-a000-000000000018"
            contextKey={ctxKey}
            pinnedTemplate={DEFAULT_PINNED_TEMPLATE_V1}
            entries={DEFAULT_FIELDS_ENTRIES}
            copyPlanSource={DEFAULT_COPY_PLAN_SOURCE}
            readOnly={roFlag}
            onSaveFields={slowSave}
            onCopyAsPlan={vi.fn()}
          />
        </div>
      )
    }

    const user = userEvent.setup()
    render(
      <StrictMode>
        <SwitchableHost />
      </StrictMode>,
    )

    // Edit in ctx-A then double-click Save rapidly while in-flight
    const inputA = screen.getByTestId('field-input-calibration_note') as HTMLInputElement
    await user.type(inputA, '临时草稿A')
    const saveBtn = screen.getByTestId('save-fields-btn')
    fireEvent.click(saveBtn)
    fireEvent.click(saveBtn)
    expect(slowSave).toHaveBeenCalledTimes(1)

    // Switch contextKey while first save is still in-flight -> draft resets cleanly
    await user.click(screen.getByTestId('switch-ctx-btn'))
    expect((screen.getByTestId('field-input-calibration_note') as HTMLInputElement).value).toBe('')

    // Late resolution of old save MUST be ignored (no stale status banner in ctx-B)
    await act(async () => {
      resolvePendingSave?.()
    })
    expect(screen.queryByTestId('fields-status-banner')).toBeNull()

    // Open copy dialog, flip readOnly to true while dialog is open -> confirm disabled & blocked
    await user.click(screen.getByTestId('copy-as-plan-btn'))
    await user.click(screen.getByTestId('flip-ro-btn'))
    expect((screen.getByTestId('copy-plan-confirm-btn') as HTMLButtonElement).disabled).toBe(true)
  })

  test('blocks forbidden Unicode input inside fields with localized field error', async () => {
    const { user, onSaveFields } = renderFields({ detailProps: undefined })
    const summaryInput = screen.getByTestId('field-input-catalyst_summary')
    fireEvent.change(summaryInput, { target: { value: '正常文本\u202E伪装' } })
    await user.click(screen.getByTestId('save-fields-btn'))
    expect(screen.getByTestId('fields-validation-summary').textContent).toContain('BiDi')
    expect(onSaveFields).not.toHaveBeenCalled()
  })

  test('mountFieldsViewHarness mounts default fixture, logs events, and handles failNextSave & update', checkFieldsHarness)

  test('accepts Unicode minus (\\u2212) in quantity ("−1.40", "−0.00"), flags zero-confirmed, and saves verbatim', async () => {
    expect(isValidDecimalString('\u22121.40')).toBe(true)
    expect(isValidDecimalString('\u22120.00')).toBe(true)
    expect(isZeroQuantityString('\u22120.00')).toBe(true)
    expect(isZeroQuantityString('\u22121.40')).toBe(false)

    const { user, onSaveFields } = renderFields({ detailProps: undefined })
    const potentialInput = screen.getByTestId('field-input-preact_potential') as HTMLInputElement
    const zeroInput = screen.getByTestId('field-input-zero_drift_offset') as HTMLInputElement

    await user.clear(potentialInput)
    await user.type(potentialInput, '\u22121.40')
    await user.clear(zeroInput)
    await user.type(zeroInput, '\u22120.00')

    expect(screen.getByTestId('field-zero-confirmed-zero_drift_offset')).toBeTruthy()
    expect(screen.getByTestId('field-zero-confirmed-zero_drift_offset').textContent).toContain(
      '\u22120.00',
    )

    await user.click(screen.getByTestId('save-fields-btn'))
    await waitFor(() => expect(onSaveFields).toHaveBeenCalledTimes(1))

    const saved = onSaveFields.mock.calls[0]?.[0] as FieldsSavePayload
    expect(saved.fields.find((f) => f.fieldKey === 'preact_potential')?.value).toEqual({
      kind: 'quantity',
      raw: '\u22121.40',
      unit: 'V',
    })
    expect(saved.fields.find((f) => f.fieldKey === 'zero_drift_offset')?.value).toEqual({
      kind: 'quantity',
      raw: '\u22120.00',
      unit: 'mV',
    })
  })

  test('locks field inputs and mutating controls while an async onSaveFields promise is in-flight', async () => {
    let resolveSave: (() => void) | null = null
    const pendingSave = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve
        }),
    )

    const { user } = renderFields({ onSaveFields: pendingSave, detailProps: undefined })
    const noteInput = screen.getByTestId('field-input-calibration_note') as HTMLInputElement
    await user.type(noteInput, '初版复核')

    fireEvent.click(screen.getByTestId('save-fields-btn'))
    expect(pendingSave).toHaveBeenCalledTimes(1)

    // Inputs and mutating toolbar buttons must be locked while save is in-flight
    expect(noteInput.disabled).toBe(true)
    expect((screen.getByTestId('field-clear-btn-temp_oven') as HTMLButtonElement).disabled).toBe(
      true,
    )
    expect((screen.getByTestId('field-move-up-temp_oven') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('field-hide-btn-temp_oven') as HTMLButtonElement).disabled).toBe(
      true,
    )
    expect(
      (screen.getByTestId('field-compare-toggle-temp_oven') as HTMLButtonElement).disabled,
    ).toBe(true)
    expect((screen.getByTestId('add-temp-field-btn') as HTMLButtonElement).disabled).toBe(true)

    // Even programmatic change events during in-flight save must be ignored synchronously
    fireEvent.change(noteInput, { target: { value: '竞态篡改内容' } })
    expect(noteInput.value).toBe('初版复核')

    await act(async () => {
      resolveSave?.()
    })
    await waitFor(() => expect(screen.getByTestId('fields-status-banner')).toBeTruthy())
    expect(noteInput.disabled).toBe(false)
    expect(noteInput.value).toBe('初版复核')
  })

  test('treats datetime with precision day and empty/whitespace localDate as blank', async () => {
    expect(
      isScalarValueBlank({
        kind: 'datetime',
        value: { localDate: '', precision: 'day' },
      }),
    ).toBe(true)
    expect(
      isScalarValueBlank({
        kind: 'datetime',
        value: { localDate: '   ', precision: 'day' },
      }),
    ).toBe(true)
    expect(
      isScalarValueBlank({
        kind: 'datetime',
        value: { localDate: '2026-04-12', precision: 'day' },
      }),
    ).toBe(false)

    const { user } = renderFields({ detailProps: undefined })
    const precisionSelect = screen.getByTestId(
      'field-datetime-precision-measured_at',
    ) as HTMLSelectElement
    await user.selectOptions(precisionSelect, 'day')
    const dateInput = screen.getByTestId('field-datetime-date-measured_at') as HTMLInputElement
    await user.clear(dateInput)

    expect(screen.getByTestId('field-disposition-measured_at').textContent).toContain('保留空白')
    expect(screen.getByTestId('archive-completeness-banner').textContent).toContain('measured_at')
  })

  test('honestly disables save and copy-as-plan when callbacks are omitted and tolerates throwing error getters', () => {
    renderFields({
      onSaveFields: undefined,
      onCopyAsPlan: undefined,
      detailProps: undefined,
    })

    const saveBtn = screen.getByTestId('save-fields-btn') as HTMLButtonElement
    const copyBtn = screen.getByTestId('copy-as-plan-btn') as HTMLButtonElement
    expect(saveBtn.disabled).toBe(true)
    expect(copyBtn.disabled).toBe(true)

    const throwingError = Object.defineProperty({}, 'code', {
      get() {
        throw new Error('SECRET_GETTER_BOOM')
      },
    })
    const safeMsg = mapFieldsError(throwingError, 'save')
    expect(safeMsg).not.toContain('SECRET_GETTER_BOOM')
  })
})

describe('FieldsView Codex 0148ec6 regressions (F1 / F2 / F3)', () => {
  test('F1: generateUniqueTableRowId avoids collisions across mounts, custom suffixes, minSeq, and regex metacharacters', () => {
    expect(generateUniqueTableRowId('m', [])).toBe('row-m-1')
    expect(
      generateUniqueTableRowId('m', [{ rowId: 'row-m-1', cells: {} }]),
    ).toBe('row-m-2')
    expect(
      generateUniqueTableRowId('m', [
        { rowId: 'row-m-1', cells: {} },
        { rowId: 'row-m-5', cells: {} },
      ]),
    ).toBe('row-m-6')
    expect(
      generateUniqueTableRowId('m', [{ rowId: 'row-m-1', cells: {} }], 4),
    ).toBe('row-m-4')
    expect(
      generateUniqueTableRowId('m.1+a', [{ rowId: 'row-m.1+a-2', cells: {} }]),
    ).toBe('row-m.1+a-3')
  })

  test('F1: cross-mount table row additions generate unique rowIds, keep edits isolated, and delete only target row', async () => {
    const tableTemplate: FieldTemplateVersion = {
      templateId: 'tpl-f1-table',
      title: '电压表测试模板',
      version: 1,
      fields: [
        {
          fieldKey: 'm',
          fieldVersionId: 'fv-m-v1',
          version: 1,
          label: '测量表',
          kind: 'table',
          columns: [
            {
              columnKey: 'voltage',
              columnVersionId: 'cv-v-v1',
              version: 1,
              label: '电压',
              kind: 'quantity',
              unit: 'V',
            },
          ],
        },
      ],
    }

    // Mount #1: add row-m-1, fill 10 V, save
    const first = renderFields({
      pinnedTemplate: tableTemplate,
      latestTemplate: null,
      entries: [],
      detailProps: undefined,
    })

    await first.user.click(screen.getByTestId('field-table-add-row-m'))
    const row1Input = screen.getByLabelText('测量表 第 1 行 电压 (V)') as HTMLInputElement
    fireEvent.change(row1Input, { target: { value: '10' } })
    await first.user.click(screen.getByTestId('save-fields-btn'))
    await waitFor(() => expect(first.onSaveFields).toHaveBeenCalledTimes(1))

    const firstPayload = first.onSaveFields.mock.calls[0]?.[0] as FieldsSavePayload
    const savedTableField = firstPayload.fields.find((f) => f.fieldKey === 'm')
    expect(savedTableField?.value).toEqual({
      kind: 'table',
      rows: [
        {
          rowId: 'row-m-1',
          cells: { voltage: { kind: 'quantity', raw: '10', unit: 'V' } },
        },
      ],
    })
    cleanup()

    // Mount #2 (remount with saved entry): add second row -> MUST NOT reuse row-m-1!
    const remountEntries: RecordFieldEntry[] = [
      {
        fieldKey: 'm',
        fieldVersionId: 'fv-m-v1',
        version: 1,
        value: savedTableField!.value,
        blankDisposition: 'filled',
      },
    ]

    const second = renderFields({
      pinnedTemplate: tableTemplate,
      latestTemplate: null,
      entries: remountEntries,
      detailProps: undefined,
    })

    await second.user.click(screen.getByTestId('field-table-add-row-m'))
    const remountRow1Input = screen.getByLabelText('测量表 第 1 行 电压 (V)') as HTMLInputElement
    const remountRow2Input = screen.getByLabelText('测量表 第 2 行 电压 (V)') as HTMLInputElement
    expect(remountRow1Input.value).toBe('10')

    // Editing row #2 to 20 MUST NOT mutate row #1!
    fireEvent.change(remountRow2Input, { target: { value: '20' } })
    expect(remountRow1Input.value).toBe('10')
    expect(remountRow2Input.value).toBe('20')

    await second.user.click(screen.getByTestId('save-fields-btn'))
    await waitFor(() => expect(second.onSaveFields).toHaveBeenCalledTimes(1))

    const secondPayload = second.onSaveFields.mock.calls[0]?.[0] as FieldsSavePayload
    const twoRowVal = secondPayload.fields.find((f) => f.fieldKey === 'm')?.value as TableFieldValue
    expect(twoRowVal.rows.map((r) => r.rowId)).toEqual(['row-m-1', 'row-m-2'])
    expect(twoRowVal.rows.map((r) => r.cells.voltage)).toEqual([
      { kind: 'quantity', raw: '10', unit: 'V' },
      { kind: 'quantity', raw: '20', unit: 'V' },
    ])

    // Deleting row #2 MUST delete ONLY row #2, keeping row #1 intact!
    const deleteBtns = within(screen.getByTestId('field-table-m')).getAllByRole('button', {
      name: '删除行',
    })
    expect(deleteBtns).toHaveLength(2)
    await second.user.click(deleteBtns[1]!)

    const remainingRows = screen.getByTestId('field-table-m').querySelectorAll('tbody tr')
    expect(remainingRows).toHaveLength(1)
    expect((screen.getByLabelText('测量表 第 1 行 电压 (V)') as HTMLInputElement).value).toBe('10')

    // Rapid double-click under StrictMode MUST issue strictly unique rowIds
    const addBtn = screen.getByTestId('field-table-add-row-m')
    fireEvent.click(addBtn)
    fireEvent.click(addBtn)
    await second.user.click(screen.getByTestId('save-fields-btn'))
    await waitFor(() => expect(second.onSaveFields).toHaveBeenCalledTimes(2))
    const afterRapid = second.onSaveFields.mock.calls[1]?.[0]?.fields.find((f) => f.fieldKey === 'm')
      ?.value as TableFieldValue
    const rapidIds = afterRapid.rows.map((r) => r.rowId)
    expect(new Set(rapidIds).size).toBe(3)
    expect(rapidIds).toEqual(['row-m-1', 'row-m-3', 'row-m-4'])
  })

  test('F1: blocks save on pre-existing duplicate/empty/forbidden rowIds while allowing safe index-based edit and deletion', async () => {
    const tableTemplate: FieldTemplateVersion = {
      templateId: 'tpl-f1-dup',
      title: '存量重复行校验模板',
      version: 1,
      fields: [
        {
          fieldKey: 'm',
          fieldVersionId: 'fv-m-v1',
          version: 1,
          label: '测量表',
          kind: 'table',
          columns: [
            {
              columnKey: 'voltage',
              columnVersionId: 'cv-v-v1',
              version: 1,
              label: '电压',
              kind: 'quantity',
              unit: 'V',
            },
          ],
        },
      ],
    }

    // Validate empty & forbidden rowId directly in validateFieldsDraft
    const badIdsDraft = createInitialFieldsDraft(tableTemplate, [
      {
        fieldKey: 'm',
        fieldVersionId: 'fv-m-v1',
        version: 1,
        value: {
          kind: 'table',
          rows: [
            { rowId: '   ', cells: { voltage: { kind: 'quantity', raw: '1', unit: 'V' } } },
            {
              rowId: 'bad\u202Eid',
              cells: { voltage: { kind: 'quantity', raw: '2', unit: 'V' } },
            },
          ],
        },
      },
    ])
    const badIssues = validateFieldsDraft(badIdsDraft)
    expect(badIssues.some((i) => i.code === 'MISSING_TABLE_ROW_ID')).toBe(true)
    expect(badIssues.some((i) => i.code === 'FORBIDDEN_UNICODE')).toBe(true)

    // Pre-existing corrupt duplicate rowIds in UI
    const dupEntries: RecordFieldEntry[] = [
      {
        fieldKey: 'm',
        fieldVersionId: 'fv-m-v1',
        version: 1,
        value: {
          kind: 'table',
          rows: [
            {
              rowId: 'row-m-1',
              cells: { voltage: { kind: 'quantity', raw: '10', unit: 'V' } },
            },
            {
              rowId: 'row-m-1',
              cells: { voltage: { kind: 'quantity', raw: '15', unit: 'V' } },
            },
          ],
        },
      },
    ]

    const { user, onSaveFields } = renderFields({
      pinnedTemplate: tableTemplate,
      latestTemplate: null,
      entries: dupEntries,
      detailProps: undefined,
    })

    // Inline warning displayed & no duplicate HTML input IDs
    expect(screen.getByTestId('field-table-rowid-warning-m')).toBeTruthy()
    const tableEl = screen.getByTestId('field-table-m')
    const inputIds = Array.from(tableEl.querySelectorAll('input')).map((el) => el.id)
    expect(new Set(inputIds).size).toBe(inputIds.length)

    // Save is blocked with DUPLICATE_TABLE_ROW_ID
    await user.click(screen.getByTestId('save-fields-btn'))
    expect(screen.getByTestId('fields-validation-summary').textContent).toContain('row-m-1')
    expect(onSaveFields).not.toHaveBeenCalled()

    // Editing row #2 by index NEVER mutates row #1
    const row1Input = screen.getByLabelText('测量表 第 1 行 电压 (V)') as HTMLInputElement
    const row2Input = screen.getByLabelText('测量表 第 2 行 电压 (V)') as HTMLInputElement
    fireEvent.change(row2Input, { target: { value: '20' } })
    expect(row1Input.value).toBe('10')
    expect(row2Input.value).toBe('20')

    // Still blocked until duplicate is resolved
    await user.click(screen.getByTestId('save-fields-btn'))
    expect(onSaveFields).not.toHaveBeenCalled()

    // Deleting row #2 leaves row #1 intact (10 V), clears duplicate warning, and allows Save!
    const deleteBtns = within(tableEl).getAllByRole('button', { name: '删除行' })
    await user.click(deleteBtns[1]!)
    expect(screen.queryByTestId('field-table-rowid-warning-m')).toBeNull()
    expect(tableEl.querySelectorAll('tbody tr')).toHaveLength(1)
    expect((screen.getByLabelText('测量表 第 1 行 电压 (V)') as HTMLInputElement).value).toBe('10')

    await user.click(screen.getByTestId('save-fields-btn'))
    await waitFor(() => expect(onSaveFields).toHaveBeenCalledTimes(1))
    const resolvedVal = onSaveFields.mock.calls[0]?.[0]?.fields.find((f) => f.fieldKey === 'm')
      ?.value as TableFieldValue
    expect(resolvedVal.rows).toEqual([
      { rowId: 'row-m-1', cells: { voltage: { kind: 'quantity', raw: '10', unit: 'V' } } },
    ])
  })

  test('F2: blocks silent unit/version drift (pinned a2/v2 K vs entry a1/v1 25.0 °C) and protects payload honesty', async () => {
    const pinnedV2K: FieldTemplateVersion = {
      templateId: 'tpl-f2-drift',
      title: '漂移模板',
      version: 2,
      fields: [
        {
          fieldKey: 'temp',
          fieldVersionId: 'a2',
          version: 2,
          label: '温度',
          kind: 'quantity',
          unit: 'K',
        },
      ],
    }

    const oldEntryC: RecordFieldEntry[] = [
      {
        fieldKey: 'temp',
        fieldVersionId: 'a1',
        version: 1,
        value: { kind: 'quantity', raw: '25.0', unit: '°C' },
        blankDisposition: 'filled',
      },
    ]

    const draft = createInitialFieldsDraft(pinnedV2K, oldEntryC)
    const entry = draft.entriesByKey.temp!
    const def = draft.definitions[0]!
    expect(entry.value).toEqual({ kind: 'quantity', raw: '25.0', unit: '°C' })
    expect(entry.blankDisposition).toBe('filled')

    const mismatchIssues = getFieldDefinitionMismatchIssues(def, entry)
    expect(mismatchIssues.map((i) => i.code)).toContain('FIELD_VERSION_MISMATCH')
    expect(mismatchIssues.map((i) => i.code)).toContain('QUANTITY_UNIT_MISMATCH')
    expect(validateFieldsDraft(draft).length).toBeGreaterThanOrEqual(2)

    // Direct buildFieldsSavePayload MUST NOT emit outer unit 'K' with inner '°C'
    const directPayload = buildFieldsSavePayload({
      clientOperationId: 'op-direct-1',
      recordId: 'rec-f2-1',
      pinnedTemplate: pinnedV2K,
      draft,
    })
    const directField = directPayload.fields.find((f) => f.fieldKey === 'temp')
    expect(directField?.fieldVersionId).toBe('a1')
    expect(directField?.version).toBe(1)
    expect(directField?.unit).toBe('°C')
    expect(directField?.value).toEqual({ kind: 'quantity', raw: '25.0', unit: '°C' })

    // In UI: alert shown, locked read-only/non-clearable, unit stays °C, save blocked
    const { user, onSaveFields } = renderFields({
      pinnedTemplate: pinnedV2K,
      latestTemplate: null,
      entries: oldEntryC,
      detailProps: undefined,
    })

    const mismatchAlert = screen.getByTestId('field-version-mismatch-temp')
    expect(mismatchAlert.textContent).toContain('a1')
    expect(mismatchAlert.textContent).toContain('v1')
    expect(mismatchAlert.textContent).toContain('25.0 °C')
    expect(mismatchAlert.textContent).toContain('a2')
    expect(mismatchAlert.textContent).toContain('v2')
    expect(mismatchAlert.textContent).toContain('K')

    const input = screen.getByTestId('field-input-temp') as HTMLInputElement
    expect(input.value).toBe('25.0')
    expect(input.readOnly).toBe(true)
    expect(input.disabled).toBe(true)
    expect((screen.getByTestId('field-clear-btn-temp') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('field-hide-btn-temp') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('field-compare-toggle-temp') as HTMLButtonElement).disabled).toBe(
      true,
    )

    // Programmatic mutation attempts cannot alter or clear mismatched field
    fireEvent.change(input, { target: { value: '300' } })
    expect(input.value).toBe('25.0')

    await user.click(screen.getByTestId('save-fields-btn'))
    expect(screen.getByTestId('fields-validation-summary')).toBeTruthy()
    expect(onSaveFields).not.toHaveBeenCalled()
  })

  test('F2: blocks silent kind drift & value clearing (pinned a2/v2 quantity K vs entry a1/v1 text 25.0°C) and table/scalar kind mismatches', async () => {
    const pinnedV2K: FieldTemplateVersion = {
      templateId: 'tpl-f2-kind',
      title: '类型漂移模板',
      version: 2,
      fields: [
        {
          fieldKey: 'temp',
          fieldVersionId: 'a2',
          version: 2,
          label: '温度',
          kind: 'quantity',
          unit: 'K',
        },
        {
          fieldKey: 'tbl_slot',
          fieldVersionId: 't2',
          version: 2,
          label: '表格槽位',
          kind: 'table',
          columns: [
            {
              columnKey: 'c1',
              columnVersionId: 'cv-1',
              version: 1,
              label: '数值',
              kind: 'quantity',
              unit: 'K',
            },
          ],
        },
      ],
    }

    const oldEntries: RecordFieldEntry[] = [
      {
        fieldKey: 'temp',
        fieldVersionId: 'a1',
        version: 1,
        value: { kind: 'text', value: '25.0°C' },
      },
      {
        fieldKey: 'tbl_slot',
        fieldVersionId: 't1',
        version: 1,
        value: { kind: 'text', value: 'legacy-non-table-text' },
      },
    ]

    const draft = createInitialFieldsDraft(pinnedV2K, oldEntries)
    // MUST preserve text '25.0°C' verbatim with blankDisposition: 'filled' (NEVER raw: null / kept_blank!)
    expect(draft.entriesByKey.temp?.value).toEqual({ kind: 'text', value: '25.0°C' })
    expect(draft.entriesByKey.temp?.blankDisposition).toBe('filled')
    expect(draft.entriesByKey.tbl_slot?.value).toEqual({
      kind: 'text',
      value: 'legacy-non-table-text',
    })

    const issues = validateFieldsDraft(draft)
    expect(issues.some((i) => i.fieldKey === 'temp' && i.code === 'FIELD_VERSION_MISMATCH')).toBe(
      true,
    )
    expect(issues.some((i) => i.fieldKey === 'temp' && i.code === 'FIELD_KIND_MISMATCH')).toBe(true)
    expect(issues.some((i) => i.fieldKey === 'tbl_slot' && i.code === 'FIELD_KIND_MISMATCH')).toBe(
      true,
    )

    const directPayload = buildFieldsSavePayload({
      clientOperationId: 'op-direct-kind',
      recordId: 'rec-f2-kind',
      pinnedTemplate: pinnedV2K,
      draft,
    })
    const tempOut = directPayload.fields.find((f) => f.fieldKey === 'temp')
    expect(tempOut?.kind).toBe('text')
    expect(tempOut?.unit).toBeUndefined()
    expect(tempOut?.blankDisposition).toBe('filled')
    expect(tempOut?.value).toEqual({ kind: 'text', value: '25.0°C' })

    // UI renders BOTH mismatches cleanly with zero crash and blocks save
    const { user, onSaveFields } = renderFields({
      pinnedTemplate: pinnedV2K,
      latestTemplate: null,
      entries: oldEntries,
      detailProps: undefined,
    })

    expect(screen.getByTestId('field-version-mismatch-temp').textContent).toContain('25.0°C')
    expect(screen.getByTestId('field-disposition-temp').textContent).toContain('已填有效值')
    const tempInput = screen.getByTestId('field-input-temp') as HTMLInputElement
    expect(tempInput.value).toBe('25.0°C')
    expect(tempInput.readOnly).toBe(true)
    expect(tempInput.disabled).toBe(true)
    expect((screen.getByTestId('field-input-tbl_slot') as HTMLInputElement).value).toBe(
      'legacy-non-table-text',
    )

    await user.click(screen.getByTestId('save-fields-btn'))
    expect(screen.getByTestId('fields-validation-summary')).toBeTruthy()
    expect(onSaveFields).not.toHaveBeenCalled()
  })

  test('F2: historicalDefinitions resolves exact old field definition (a1/v1 °C and a1/v1 text) for clean editing and submission', async () => {
    const pinnedV2K: FieldTemplateVersion = {
      templateId: 'tpl-f2-hist',
      title: '历史精确定义恢复模板',
      version: 2,
      fields: [
        {
          fieldKey: 'temp',
          fieldVersionId: 'a2',
          version: 2,
          label: '温度',
          kind: 'quantity',
          unit: 'K',
        },
        {
          fieldKey: 'note_legacy',
          fieldVersionId: 'n2',
          version: 2,
          label: '备注数值',
          kind: 'quantity',
          unit: 'K',
        },
      ],
    }

    const historicalDefs: FieldDefinition[] = [
      {
        fieldKey: 'temp',
        fieldVersionId: 'a1',
        version: 1,
        label: '温度',
        kind: 'quantity',
        unit: '°C',
      },
      {
        fieldKey: 'note_legacy',
        fieldVersionId: 'n1',
        version: 1,
        label: '旧文本备注',
        kind: 'text',
      },
    ]

    const oldEntries: RecordFieldEntry[] = [
      {
        fieldKey: 'temp',
        fieldVersionId: 'a1',
        version: 1,
        value: { kind: 'quantity', raw: '25.0', unit: '°C' },
      },
      {
        fieldKey: 'note_legacy',
        fieldVersionId: 'n1',
        version: 1,
        value: { kind: 'text', value: '25.0°C' },
      },
    ]

    const { user, onSaveFields } = renderFields({
      pinnedTemplate: pinnedV2K,
      latestTemplate: null,
      entries: oldEntries,
      historicalDefinitions: historicalDefs,
      detailProps: undefined,
    })

    // Exact historical definitions retained -> NO mismatch alert, editable under °C and text!
    expect(screen.queryByTestId('field-version-mismatch-temp')).toBeNull()
    expect(screen.queryByTestId('field-version-mismatch-note_legacy')).toBeNull()

    const tempInput = screen.getByTestId('field-input-temp') as HTMLInputElement
    const noteInput = screen.getByTestId('field-input-note_legacy') as HTMLInputElement
    expect(tempInput.disabled).toBe(false)
    expect(noteInput.disabled).toBe(false)

    fireEvent.change(tempInput, { target: { value: '26.5' } })
    fireEvent.change(noteInput, { target: { value: '26.5°C 复核' } })

    await user.click(screen.getByTestId('save-fields-btn'))
    await waitFor(() => expect(onSaveFields).toHaveBeenCalledTimes(1))

    const payload = onSaveFields.mock.calls[0]?.[0] as FieldsSavePayload
    const savedTemp = payload.fields.find((f) => f.fieldKey === 'temp')
    expect(savedTemp?.fieldVersionId).toBe('a1')
    expect(savedTemp?.version).toBe(1)
    expect(savedTemp?.kind).toBe('quantity')
    expect(savedTemp?.unit).toBe('°C')
    expect(savedTemp?.value).toEqual({ kind: 'quantity', raw: '26.5', unit: '°C' })

    const savedNote = payload.fields.find((f) => f.fieldKey === 'note_legacy')
    expect(savedNote?.fieldVersionId).toBe('n1')
    expect(savedNote?.version).toBe(1)
    expect(savedNote?.kind).toBe('text')
    expect(savedNote?.unit).toBeUndefined()
    expect(savedNote?.value).toEqual({ kind: 'text', value: '26.5°C 复核' })
  })

  test('F2: detects table cell-level kind and quantity unit mismatches and blocks save', async () => {
    const tblTemplate: FieldTemplateVersion = {
      templateId: 'tpl-f2-cell',
      title: '表单元格漂移模板',
      version: 1,
      fields: [
        {
          fieldKey: 'm',
          fieldVersionId: 'fv-m-v1',
          version: 1,
          label: '采样表',
          kind: 'table',
          columns: [
            {
              columnKey: 'temp',
              columnVersionId: 'cv-t-v2',
              version: 2,
              label: '温度',
              kind: 'quantity',
              unit: 'K',
            },
            {
              columnKey: 'code',
              columnVersionId: 'cv-c-v1',
              version: 1,
              label: '编码',
              kind: 'text',
            },
          ],
        },
      ],
    }

    const entries: RecordFieldEntry[] = [
      {
        fieldKey: 'm',
        fieldVersionId: 'fv-m-v1',
        version: 1,
        value: {
          kind: 'table',
          rows: [
            {
              rowId: 'r1',
              cells: {
                temp: { kind: 'quantity', raw: '25.0', unit: '°C' },
                code: { kind: 'quantity', raw: '100', unit: 'mV' },
              },
            },
          ],
        },
      },
    ]

    const { user, onSaveFields } = renderFields({
      pinnedTemplate: tblTemplate,
      latestTemplate: null,
      entries,
      detailProps: undefined,
    })

    const mismatchBanner = screen.getByTestId('field-version-mismatch-m')
    expect(mismatchBanner.textContent).toContain('°C')
    expect(mismatchBanner.textContent).toContain('K')
    await user.click(screen.getByTestId('save-fields-btn'))
    expect(screen.getByTestId('fields-validation-summary')).toBeTruthy()
    expect(onSaveFields).not.toHaveBeenCalled()
  })

  test('F3: table datetime cell preserves seconds & timezone on date edit and supports explicit precision conversion', async () => {
    const dtTableTemplate: FieldTemplateVersion = {
      templateId: 'tpl-f3-dt',
      title: '表内时间测试模板',
      version: 1,
      fields: [
        {
          fieldKey: 'logs',
          fieldVersionId: 'fv-logs-v1',
          version: 1,
          label: '采样日志',
          kind: 'table',
          columns: [
            {
              columnKey: 'recorded_at',
              columnVersionId: 'cv-rec-v1',
              version: 1,
              label: '采集时刻',
              kind: 'datetime',
            },
          ],
        },
      ],
    }

    const entries: RecordFieldEntry[] = [
      {
        fieldKey: 'logs',
        fieldVersionId: 'fv-logs-v1',
        version: 1,
        value: {
          kind: 'table',
          rows: [
            {
              rowId: 'row-logs-1',
              cells: {
                recorded_at: {
                  kind: 'datetime',
                  value: {
                    localDate: '2026-04-12',
                    localTime: '08:15:30',
                    zone: 'Asia/Shanghai',
                    precision: 'second',
                  },
                },
              },
            },
          ],
        },
      },
    ]

    const { user, onSaveFields } = renderFields({
      pinnedTemplate: dtTableTemplate,
      latestTemplate: null,
      entries,
      detailProps: undefined,
    })

    const dateInput = screen.getByLabelText('采样日志 第 1 行 采集时刻') as HTMLInputElement
    const timeInput = screen.getByTestId(
      'field-table-datetime-time-logs-0-recorded_at',
    ) as HTMLInputElement
    const zoneInput = screen.getByTestId(
      'field-table-datetime-zone-logs-0-recorded_at',
    ) as HTMLInputElement
    const precisionSelect = screen.getByTestId(
      'field-table-datetime-precision-logs-0-recorded_at',
    ) as HTMLSelectElement

    expect(dateInput.value).toBe('2026-04-12')
    expect(timeInput.value).toBe('08:15:30')
    expect(zoneInput.value).toBe('Asia/Shanghai')
    expect(precisionSelect.value).toBe('second')

    // Editing date MUST preserve second precision, localTime (08:15:30), and zone (Asia/Shanghai)!
    await user.clear(dateInput)
    await user.type(dateInput, '2026-04-13')

    expect(precisionSelect.value).toBe('second')
    expect(timeInput.value).toBe('08:15:30')
    expect(zoneInput.value).toBe('Asia/Shanghai')

    await user.click(screen.getByTestId('save-fields-btn'))
    await waitFor(() => expect(onSaveFields).toHaveBeenCalledTimes(1))
    const saved1 = onSaveFields.mock.calls[0]?.[0]?.fields.find((f) => f.fieldKey === 'logs')
      ?.value as TableFieldValue
    expect(saved1.rows[0]?.cells.recorded_at).toEqual({
      kind: 'datetime',
      value: {
        localDate: '2026-04-13',
        localTime: '08:15:30',
        zone: 'Asia/Shanghai',
        precision: 'second',
      },
    })

    // Explicit precision conversion: second -> day explicitly drops localTime while preserving zone
    await user.selectOptions(precisionSelect, 'day')
    expect(screen.queryByTestId('field-table-datetime-time-logs-0-recorded_at')).toBeNull()
    expect(
      (screen.getByTestId('field-table-datetime-zone-logs-0-recorded_at') as HTMLInputElement)
        .value,
    ).toBe('Asia/Shanghai')

    await user.click(screen.getByTestId('save-fields-btn'))
    await waitFor(() => expect(onSaveFields).toHaveBeenCalledTimes(2))
    const saved2 = onSaveFields.mock.calls[1]?.[0]?.fields.find((f) => f.fieldKey === 'logs')
      ?.value as TableFieldValue
    expect(saved2.rows[0]?.cells.recorded_at).toEqual({
      kind: 'datetime',
      value: {
        localDate: '2026-04-13',
        zone: 'Asia/Shanghai',
        precision: 'day',
      },
    })

    // Explicit switch to unknown clears date & time; entering a date from unknown transitions to day
    await user.selectOptions(precisionSelect, 'unknown')
    expect(dateInput.value).toBe('')
    fireEvent.change(dateInput, { target: { value: '2026-05-01' } })
    expect(precisionSelect.value).toBe('day')
  })

  test('F3: table reference cell preserves equipment type & label when appending new IDs, supports explicit type conversion, removal, and contextKey reset', async () => {
    const refTableTemplate: FieldTemplateVersion = {
      templateId: 'tpl-f3-ref',
      title: '表内关联引用测试模板',
      version: 1,
      fields: [
        {
          fieldKey: 'runs',
          fieldVersionId: 'fv-runs-v1',
          version: 1,
          label: '设备与样品表',
          kind: 'table',
          columns: [
            {
              columnKey: 'related',
              columnVersionId: 'cv-rel-v1',
              version: 1,
              label: '关联对象',
              kind: 'reference',
              referenceTargets: [
                { refId: 'T9', label: '标准样品T9', refType: 'sample' },
              ],
            },
          ],
        },
      ],
    }

    const entries: RecordFieldEntry[] = [
      {
        fieldKey: 'runs',
        fieldVersionId: 'fv-runs-v1',
        version: 1,
        value: {
          kind: 'table',
          rows: [
            {
              rowId: 'row-runs-1',
              cells: {
                related: {
                  kind: 'reference',
                  refs: [{ refId: 'A1', label: 'HPLC-A1', refType: 'equipment' }],
                },
              },
            },
          ],
        },
      },
    ]

    const { user, onSaveFields } = renderFields({
      pinnedTemplate: refTableTemplate,
      latestTemplate: null,
      entries,
      detailProps: undefined,
    })

    const refInput = screen.getByLabelText('设备与样品表 第 1 行 关联对象') as HTMLInputElement
    expect(refInput.value).toBe('A1')
    expect(screen.getByTestId('field-table-runs').textContent).toContain('仪器：HPLC-A1')

    // Appending ", B1" via userEvent.type MUST preserve A1's equipment type & label "HPLC-A1"!
    await user.type(refInput, ', B1')
    expect(refInput.value).toBe('A1, B1')

    await user.click(screen.getByTestId('save-fields-btn'))
    await waitFor(() => expect(onSaveFields).toHaveBeenCalledTimes(1))
    const saved1 = onSaveFields.mock.calls[0]?.[0]?.fields.find((f) => f.fieldKey === 'runs')
      ?.value as TableFieldValue
    expect(saved1.rows[0]?.cells.related).toEqual({
      kind: 'reference',
      refs: [
        { refId: 'A1', label: 'HPLC-A1', refType: 'equipment' },
        { refId: 'B1', label: 'B1', refType: 'other' },
      ],
    })

    // Appending known referenceTarget T9 + duplicate A1 resolves T9 metadata and deduplicates A1
    fireEvent.change(refInput, { target: { value: 'A1, B1, T9, A1' } })
    await user.click(screen.getByTestId('save-fields-btn'))
    await waitFor(() => expect(onSaveFields).toHaveBeenCalledTimes(2))
    const saved2 = onSaveFields.mock.calls[1]?.[0]?.fields.find((f) => f.fieldKey === 'runs')
      ?.value as TableFieldValue
    expect(saved2.rows[0]?.cells.related).toEqual({
      kind: 'reference',
      refs: [
        { refId: 'A1', label: 'HPLC-A1', refType: 'equipment' },
        { refId: 'B1', label: 'B1', refType: 'other' },
        { refId: 'T9', label: '标准样品T9', refType: 'sample' },
      ],
    })

    // Explicit per-item refType conversion on A1 preserves label "HPLC-A1"
    const a1TypeSelect = screen.getByTestId(
      'field-table-ref-type-runs-0-related-A1',
    ) as HTMLSelectElement
    await user.selectOptions(a1TypeSelect, 'reagent')

    // Explicit remove of B1 via chip remove button
    await user.click(screen.getByTestId('field-table-ref-remove-runs-0-related-B1'))
    expect(refInput.value).toBe('A1, T9')

    await user.click(screen.getByTestId('save-fields-btn'))
    await waitFor(() => expect(onSaveFields).toHaveBeenCalledTimes(3))
    const saved3 = onSaveFields.mock.calls[2]?.[0]?.fields.find((f) => f.fieldKey === 'runs')
      ?.value as TableFieldValue
    expect(saved3.rows[0]?.cells.related).toEqual({
      kind: 'reference',
      refs: [
        { refId: 'A1', label: 'HPLC-A1', refType: 'reagent' },
        { refId: 'T9', label: '标准样品T9', refType: 'sample' },
      ],
    })
  })

  test('F3: table reference cell supports explicit new-ref type selection, backspace/retype recovery, and contextKey draft reset', async () => {
    const refTableTemplate: FieldTemplateVersion = {
      templateId: 'tpl-f3-ref-ctx',
      title: '表内关联上下文切换模板',
      version: 1,
      fields: [
        {
          fieldKey: 'runs',
          fieldVersionId: 'fv-runs-v1',
          version: 1,
          label: '设备表',
          kind: 'table',
          columns: [
            {
              columnKey: 'related',
              columnVersionId: 'cv-rel-v1',
              version: 1,
              label: '关联对象',
              kind: 'reference',
            },
          ],
        },
      ],
    }

    const entriesA: RecordFieldEntry[] = [
      {
        fieldKey: 'runs',
        fieldVersionId: 'fv-runs-v1',
        version: 1,
        value: {
          kind: 'table',
          rows: [
            {
              rowId: 'row-runs-1',
              cells: {
                related: {
                  kind: 'reference',
                  refs: [{ refId: 'A1', label: 'HPLC-A1', refType: 'equipment' }],
                },
              },
            },
          ],
        },
      },
    ]

    const entriesB: RecordFieldEntry[] = [
      {
        fieldKey: 'runs',
        fieldVersionId: 'fv-runs-v1',
        version: 1,
        value: {
          kind: 'table',
          rows: [
            {
              rowId: 'row-runs-1',
              cells: {
                related: {
                  kind: 'reference',
                  refs: [{ refId: 'Z9', label: 'Sensor-Z9', refType: 'other' }],
                },
              },
            },
          ],
        },
      },
    ]

    const onSave = vi.fn<NonNullable<FieldsViewProps['onSaveFields']>>()
    function CtxHost() {
      const [ctx, setCtx] = useState<'A' | 'B'>('A')
      return (
        <div>
          <button type="button" data-testid="switch-ref-ctx" onClick={() => setCtx('B')}>
            切换记录
          </button>
          <FieldsView
            recordId={ctx === 'A' ? 'rec-a' : 'rec-b'}
            contextKey={ctx}
            pinnedTemplate={refTableTemplate}
            entries={ctx === 'A' ? entriesA : entriesB}
            onSaveFields={onSave}
          />
        </div>
      )
    }

    const user = userEvent.setup()
    render(
      <StrictMode>
        <CtxHost />
      </StrictMode>,
    )

    const refInput = screen.getByLabelText('设备表 第 1 行 关联对象') as HTMLInputElement
    const newTypeSelect = screen.getByTestId(
      'field-table-ref-new-type-runs-0-related',
    ) as HTMLSelectElement
    expect(newTypeSelect.value).toBe('other')

    // Select 'reagent' for brand-new IDs, temporarily clear A1 then retype "A1, R5" -> A1 recovers HPLC-A1/equipment, R5 gets reagent!
    await user.selectOptions(newTypeSelect, 'reagent')
    fireEvent.change(refInput, { target: { value: '' } })
    fireEvent.change(refInput, { target: { value: 'A1, R5, ' } })

    await user.click(screen.getByTestId('save-fields-btn'))
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    const saved = onSave.mock.calls[0]?.[0]?.fields.find((f) => f.fieldKey === 'runs')
      ?.value as TableFieldValue
    expect(saved.rows[0]?.cells.related).toEqual({
      kind: 'reference',
      refs: [
        { refId: 'A1', label: 'HPLC-A1', refType: 'equipment' },
        { refId: 'R5', label: 'R5', refType: 'reagent' },
      ],
    })

    // Switching contextKey MUST clear local trailing-comma draft & new-type state cleanly!
    await user.click(screen.getByTestId('switch-ref-ctx'))
    expect((screen.getByLabelText('设备表 第 1 行 关联对象') as HTMLInputElement).value).toBe('Z9')
    expect(
      (screen.getByTestId('field-table-ref-new-type-runs-0-related') as HTMLSelectElement).value,
    ).toBe('other')
  })

  test('P1-2: safely handles prototype keys (toString, constructor, __proto__) in entriesByKey, table cells, customRefDrafts, and archive completeness', async () => {
    const protoTemplate: FieldTemplateVersion = {
      templateId: 'tpl-proto-keys',
      title: '原型键安全模板',
      version: 1,
      fields: [
        {
          fieldKey: 'toString',
          fieldVersionId: 'fv-tostring-v1',
          version: 1,
          label: '关联原型键字段',
          kind: 'reference',
          archiveRecommended: true,
        },
        {
          fieldKey: 'constructor',
          fieldVersionId: 'fv-constructor-v1',
          version: 1,
          label: '构造器键字段',
          kind: 'text',
          archiveRecommended: true,
        },
        {
          fieldKey: '__proto__',
          fieldVersionId: 'fv-proto-v1',
          version: 1,
          label: '原型表字段',
          kind: 'table',
          columns: [
            {
              columnKey: 'toString',
              columnVersionId: 'cv-tostring-v1',
              version: 1,
              label: '数值列',
              kind: 'quantity',
              unit: 'V',
            },
            {
              columnKey: '__proto__',
              columnVersionId: 'cv-proto-v1',
              version: 1,
              label: '文本列',
              kind: 'text',
            },
          ],
        },
      ],
    }

    const row2Cells = createNullRecord<ScalarFieldValue>()
    row2Cells['toString'] = { kind: 'quantity', raw: '5.5', unit: 'V' }
    row2Cells['__proto__'] = { kind: 'text', value: 'row2-safe' }

    const protoEntries: RecordFieldEntry[] = [
      {
        fieldKey: 'toString',
        fieldVersionId: 'fv-tostring-v1',
        version: 1,
        value: { kind: 'reference', refs: [] },
      },
      {
        fieldKey: 'constructor',
        fieldVersionId: 'fv-constructor-v1',
        version: 1,
        value: { kind: 'text', value: 'filled-ok' },
      },
      {
        fieldKey: '__proto__',
        fieldVersionId: 'fv-proto-v1',
        version: 1,
        value: {
          kind: 'table',
          rows: [
            // Row 1 intentionally uses a normal-prototype empty object {} so missing keys would hit Object.prototype!
            { rowId: 'row-p-1', cells: {} },
            { rowId: 'row-p-2', cells: row2Cells },
          ],
        },
      },
    ]

    const draft = createInitialFieldsDraft(protoTemplate, protoEntries)
    expect(Object.getPrototypeOf(draft.entriesByKey)).toBeNull()
    expect(getOwnRecordValue(draft.entriesByKey, 'toString')?.fieldKey).toBe('toString')
    expect(getOwnRecordValue(draft.entriesByKey, '__proto__')?.fieldKey).toBe('__proto__')

    // computeArchiveCompleteness must also guard against normal-prototype empty entriesByKey!
    const emptyPlainCheck = computeArchiveCompleteness(protoTemplate.fields, {})
    expect(emptyPlainCheck.filledRecommended).toBe(0)
    expect(emptyPlainCheck.missingFields.map((f) => f.fieldKey)).toEqual([
      'toString',
      'constructor',
    ])

    const draftCheck = computeArchiveCompleteness(protoTemplate.fields, draft.entriesByKey)
    expect(draftCheck.filledRecommended).toBe(1)
    expect(draftCheck.missingFields.map((f) => f.fieldKey)).toEqual(['toString'])

    // Render full FieldsView without throwing on fieldKey: 'toString' (reference) or table cells
    const { user, onSaveFields } = renderFields({
      pinnedTemplate: protoTemplate,
      latestTemplate: null,
      entries: protoEntries,
      detailProps: undefined,
    })

    // Add a custom reference on fieldKey: 'toString' (exercises customRefDrafts null-prototype record)
    const refIdInput = screen.getByLabelText('新增关联编号') as HTMLInputElement
    fireEvent.change(refIdInput, { target: { value: 'SMP-P1' } })
    await user.click(screen.getByRole('button', { name: '添加引用' }))

    // Edit row 1 cells whose columnKeys are 'toString' and '__proto__'
    const row1NumInput = screen.getByLabelText('原型表字段 第 1 行 数值列 (V)') as HTMLInputElement
    const row1TxtInput = screen.getByLabelText('原型表字段 第 1 行 文本列') as HTMLInputElement
    expect(row1NumInput.value).toBe('')
    expect(row1TxtInput.value).toBe('')
    fireEvent.change(row1NumInput, { target: { value: '12.3' } })
    fireEvent.change(row1TxtInput, { target: { value: 'proto-val' } })

    await user.click(screen.getByTestId('save-fields-btn'))
    await waitFor(() => expect(onSaveFields).toHaveBeenCalledTimes(1))

    const payload = onSaveFields.mock.calls[0]?.[0] as FieldsSavePayload
    const savedRef = payload.fields.find((f) => f.fieldKey === 'toString')
    expect(savedRef?.value).toEqual({
      kind: 'reference',
      refs: [{ refId: 'SMP-P1', label: 'SMP-P1', refType: 'sample' }],
    })
    const savedTbl = payload.fields.find((f) => f.fieldKey === '__proto__')
      ?.value as TableFieldValue
    expect(Object.getPrototypeOf(savedTbl.rows[0]?.cells)).toBeNull()
    expect(getOwnRecordValue(savedTbl.rows[0]?.cells, 'toString')).toEqual({
      kind: 'quantity',
      raw: '12.3',
      unit: 'V',
    })
    expect(getOwnRecordValue(savedTbl.rows[0]?.cells, '__proto__')).toEqual({
      kind: 'text',
      value: 'proto-val',
    })
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  test('P2-2: version-mismatched quantity entry without unit never displays or emits mismatched def.unit', async () => {
    const pinnedV2K: FieldTemplateVersion = {
      templateId: 'tpl-p2-2',
      title: '无单位旧条目漂移模板',
      version: 2,
      fields: [
        {
          fieldKey: 'temp',
          fieldVersionId: 'a2',
          version: 2,
          label: '温度',
          kind: 'quantity',
          unit: 'K',
        },
      ],
    }

    const oldEntryNoUnit: RecordFieldEntry[] = [
      {
        fieldKey: 'temp',
        fieldVersionId: 'a1',
        version: 1,
        value: { kind: 'quantity', raw: '25.0' },
        blankDisposition: 'filled',
      },
    ]

    const draft = createInitialFieldsDraft(pinnedV2K, oldEntryNoUnit)
    const directPayload = buildFieldsSavePayload({
      clientOperationId: 'op-p2-2',
      recordId: 'rec-p2-2',
      pinnedTemplate: pinnedV2K,
      draft,
    })
    const outField = directPayload.fields.find((f) => f.fieldKey === 'temp')
    expect(outField?.unit).toBeUndefined()
    expect(outField?.value).toEqual({ kind: 'quantity', raw: '25.0' })

    const { user, onSaveFields } = renderFields({
      pinnedTemplate: pinnedV2K,
      latestTemplate: null,
      entries: oldEntryNoUnit,
      detailProps: undefined,
    })

    const fieldRow = screen.getByTestId('field-row-temp')
    expect(screen.getByTestId('field-version-mismatch-temp')).toBeTruthy()
    const input = screen.getByTestId('field-input-temp') as HTMLInputElement
    expect(input.value).toBe('25.0')
    expect(input.readOnly).toBe(true)
    expect(input.disabled).toBe(true)

    // Field control label and unit badge MUST NOT stamp 'K' onto unit-less a1/v1 value!
    const labelEl = fieldRow.querySelector(`label[for="${input.id}"]`)
    expect(labelEl?.textContent).toBe('温度')
    expect(input.parentElement?.querySelector('span')).toBeNull()

    await user.click(screen.getByTestId('save-fields-btn'))
    expect(screen.getByTestId('fields-validation-summary')).toBeTruthy()
    expect(onSaveFields).not.toHaveBeenCalled()
  })

  test('P2-3: temporaryFields never hijack pinned slots, and orphan historical entries are preserved (editable with historicalDefinitions, read-only & blocked without)', async () => {
    const pinnedV2K: FieldTemplateVersion = {
      templateId: 'tpl-p2-3',
      title: '孤立条目与临时字段隔离模板',
      version: 2,
      fields: [
        {
          fieldKey: 'temp',
          fieldVersionId: 'a2',
          version: 2,
          label: '温度',
          kind: 'quantity',
          unit: 'K',
        },
      ],
    }

    // 1. temporaryFields containing same fieldKey as pinned slot MUST NOT hijack the pinned slot
    const conflictingTempFields: FieldDefinition[] = [
      {
        fieldKey: 'temp',
        fieldVersionId: 'a1',
        version: 1,
        label: '临时温度劫持',
        kind: 'quantity',
        unit: '°C',
      },
    ]
    const hijackDraft = createInitialFieldsDraft(
      pinnedV2K,
      [
        {
          fieldKey: 'temp',
          fieldVersionId: 'a1',
          version: 1,
          value: { kind: 'quantity', raw: '25.0', unit: '°C' },
        },
      ],
      conflictingTempFields,
    )
    expect(hijackDraft.definitions[0]?.fieldVersionId).toBe('a2')
    expect(hijackDraft.definitions[0]?.isTemporary).not.toBe(true)
    expect(validateFieldsDraft(hijackDraft).some((i) => i.code === 'FIELD_VERSION_MISMATCH')).toBe(
      true,
    )

    // 2. Orphan entry WITH exact historicalDefinition -> included, editable, saves cleanly
    const orphanHistDef: FieldDefinition = {
      fieldKey: 'legacy_pressure',
      fieldVersionId: 'p1',
      version: 1,
      label: '历史反应釜压力',
      kind: 'quantity',
      unit: 'bar',
    }
    const orphanWithHistEntries: RecordFieldEntry[] = [
      {
        fieldKey: 'temp',
        fieldVersionId: 'a2',
        version: 2,
        value: { kind: 'quantity', raw: '298.15', unit: 'K' },
      },
      {
        fieldKey: 'legacy_pressure',
        fieldVersionId: 'p1',
        version: 1,
        value: { kind: 'quantity', raw: '42.0', unit: 'bar' },
      },
    ]

    const withHist = renderFields({
      pinnedTemplate: pinnedV2K,
      latestTemplate: null,
      entries: orphanWithHistEntries,
      historicalDefinitions: [orphanHistDef],
      detailProps: undefined,
    })

    expect(screen.queryByTestId('field-version-mismatch-legacy_pressure')).toBeNull()
    const pressureInput = screen.getByTestId('field-input-legacy_pressure') as HTMLInputElement
    expect(pressureInput.value).toBe('42.0')
    expect(pressureInput.disabled).toBe(false)
    fireEvent.change(pressureInput, { target: { value: '43.5' } })
    await withHist.user.click(screen.getByTestId('save-fields-btn'))
    await waitFor(() => expect(withHist.onSaveFields).toHaveBeenCalledTimes(1))
    const savedOrphan = withHist.onSaveFields.mock.calls[0]?.[0]?.fields.find(
      (f) => f.fieldKey === 'legacy_pressure',
    )
    expect(savedOrphan?.fieldVersionId).toBe('p1')
    expect(savedOrphan?.unit).toBe('bar')
    expect(savedOrphan?.value).toEqual({ kind: 'quantity', raw: '43.5', unit: 'bar' })
    cleanup()

    // 3. Orphan entry WITHOUT historicalDefinition -> preserved verbatim, read-only, save blocked!
    const orphanWithoutHistEntries: RecordFieldEntry[] = [
      {
        fieldKey: 'temp',
        fieldVersionId: 'a2',
        version: 2,
        value: { kind: 'quantity', raw: '298.15', unit: 'K' },
      },
      {
        fieldKey: 'orphan_lost',
        fieldVersionId: 'ol1',
        version: 1,
        value: { kind: 'text', value: 'preserved-legacy-note' },
      },
    ]

    const orphanDraft = createInitialFieldsDraft(pinnedV2K, orphanWithoutHistEntries)
    expect(orphanDraft.order).toContain('orphan_lost')
    expect(getOwnRecordValue(orphanDraft.entriesByKey, 'orphan_lost')?.value).toEqual({
      kind: 'text',
      value: 'preserved-legacy-note',
    })
    expect(validateFieldsDraft(orphanDraft).some((i) => i.code === 'ORPHAN_HISTORICAL_ENTRY')).toBe(
      true,
    )

    const withoutHist = renderFields({
      pinnedTemplate: pinnedV2K,
      latestTemplate: null,
      entries: orphanWithoutHistEntries,
      detailProps: undefined,
    })

    const orphanBanner = screen.getByTestId('field-version-mismatch-orphan_lost')
    expect(orphanBanner.textContent).toContain('preserved-legacy-note')
    expect(orphanBanner.textContent).toContain('ol1')
    const orphanInput = screen.getByTestId('field-input-orphan_lost') as HTMLInputElement
    expect(orphanInput.value).toBe('preserved-legacy-note')
    expect(orphanInput.readOnly).toBe(true)
    expect(orphanInput.disabled).toBe(true)
    expect((screen.getByTestId('field-clear-btn-orphan_lost') as HTMLButtonElement).disabled).toBe(
      true,
    )

    await withoutHist.user.click(screen.getByTestId('save-fields-btn'))
    expect(screen.getByTestId('fields-validation-summary')).toBeTruthy()
    expect(withoutHist.onSaveFields).not.toHaveBeenCalled()
  })

  test('P2-4: generateUniqueTableRowId trims whitespace-padded rowIds and guards MAX_SAFE_INTEGER suffixes', () => {
    expect(
      generateUniqueTableRowId('m', [{ rowId: ' row-m-1 ', cells: {} }]),
    ).toBe('row-m-2')

    expect(
      generateUniqueTableRowId('m', [
        { rowId: `row-m-${Number.MAX_SAFE_INTEGER}`, cells: {} },
      ]),
    ).toBe('row-m-1')

    expect(
      generateUniqueTableRowId('m', [
        { rowId: `row-m-${Number.MAX_SAFE_INTEGER - 1}`, cells: {} },
        { rowId: `row-m-${Number.MAX_SAFE_INTEGER}`, cells: {} },
      ]),
    ).toBe('row-m-1')
  })

  test('P2-6: harness forwards historicalDefinitions, datetime placeholder matches precision, and rapid chip updates compose functionally', async () => {
    // 1. Harness forwards historicalDefinitions cleanly
    const pinnedV2K: FieldTemplateVersion = {
      templateId: 'tpl-p2-6-harness',
      title: 'Harness 历史定义模板',
      version: 2,
      fields: [
        {
          fieldKey: 'temp',
          fieldVersionId: 'a2',
          version: 2,
          label: '温度',
          kind: 'quantity',
          unit: 'K',
        },
      ],
    }
    const histV1C: FieldDefinition[] = [
      {
        fieldKey: 'temp',
        fieldVersionId: 'a1',
        version: 1,
        label: '温度',
        kind: 'quantity',
        unit: '°C',
      },
    ]
    const container = document.createElement('div')
    document.body.appendChild(container)
    const handle = mountFieldsViewHarness(container, {
      pinnedTemplate: pinnedV2K,
      latestTemplate: null,
      entries: [
        {
          fieldKey: 'temp',
          fieldVersionId: 'a1',
          version: 1,
          value: { kind: 'quantity', raw: '25.0', unit: '°C' },
        },
      ],
      historicalDefinitions: histV1C,
      includeDetail: false,
    })

    try {
      await waitFor(() => expect(within(container).getByTestId('field-input-temp')).toBeTruthy())
      expect(within(container).queryByTestId('field-version-mismatch-temp')).toBeNull()
      fireEvent.click(within(container).getByTestId('save-fields-btn'))
      await waitFor(() => expect(handle.getLog().saves).toHaveLength(1))
      expect(handle.getLog().saves[0]?.fields[0]?.unit).toBe('°C')
    } finally {
      handle.unmount()
      container.remove()
    }

    // 2. Datetime placeholder switches cleanly between unknown vs explicit precision,
    //    and rapid synchronous chip type+remove updates compose functionally without clobbering
    const comboTemplate: FieldTemplateVersion = {
      templateId: 'tpl-p2-6-ux',
      title: '表内 UX 模板',
      version: 1,
      fields: [
        {
          fieldKey: 'tbl',
          fieldVersionId: 'fv-tbl-v1',
          version: 1,
          label: '联合表',
          kind: 'table',
          columns: [
            {
              columnKey: 'when',
              columnVersionId: 'cv-when-v1',
              version: 1,
              label: '时间',
              kind: 'datetime',
            },
            {
              columnKey: 'refs',
              columnVersionId: 'cv-refs-v1',
              version: 1,
              label: '引用',
              kind: 'reference',
            },
          ],
        },
      ],
    }

    const { user, onSaveFields } = renderFields({
      pinnedTemplate: comboTemplate,
      latestTemplate: null,
      entries: [
        {
          fieldKey: 'tbl',
          fieldVersionId: 'fv-tbl-v1',
          version: 1,
          value: {
            kind: 'table',
            rows: [
              {
                rowId: 'r1',
                cells: {
                  when: {
                    kind: 'datetime',
                    value: { localDate: '2026-04-12', precision: 'day' },
                  },
                  refs: {
                    kind: 'reference',
                    refs: [
                      { refId: 'A1', label: 'HPLC-A1', refType: 'equipment' },
                      { refId: 'B1', label: 'B1', refType: 'other' },
                    ],
                  },
                },
              },
            ],
          },
        },
      ],
      detailProps: undefined,
    })

    const dateInput = screen.getByLabelText('联合表 第 1 行 时间') as HTMLInputElement
    expect(dateInput.placeholder).toBe('YYYY-MM-DD')
    await user.selectOptions(
      screen.getByTestId('field-table-datetime-precision-tbl-0-when'),
      'unknown',
    )
    expect(dateInput.placeholder).toBe('YYYY-MM-DD（留空为未知）')

    // Rapid synchronous chip type conversion on A1 + remove on B1 in the same tick
    const a1Select = screen.getByTestId('field-table-ref-type-tbl-0-refs-A1')
    const b1Remove = screen.getByTestId('field-table-ref-remove-tbl-0-refs-B1')
    fireEvent.change(a1Select, { target: { value: 'reagent' } })
    fireEvent.click(b1Remove)

    await user.click(screen.getByTestId('save-fields-btn'))
    await waitFor(() => expect(onSaveFields).toHaveBeenCalledTimes(1))
    const savedTbl = onSaveFields.mock.calls[0]?.[0]?.fields.find((f) => f.fieldKey === 'tbl')
      ?.value as TableFieldValue
    expect(savedTbl.rows[0]?.cells.refs).toEqual({
      kind: 'reference',
      refs: [{ refId: 'A1', label: 'HPLC-A1', refType: 'reagent' }],
    })
  })
})

describe('FieldsView Codex 6ba3e0f regressions (duplicate fieldKey preservation & blocking)', () => {
  const pinnedV2TempTemplate: FieldTemplateVersion = {
    templateId: 'tpl-6ba3e0f-v2',
    title: '温度版本演化模板',
    version: 2,
    fields: [
      {
        fieldKey: 't',
        fieldVersionId: 'a2',
        version: 2,
        label: '温度',
        kind: 'quantity',
        unit: 'K',
      },
    ],
  }

  const pinnedV1TempTemplate: FieldTemplateVersion = {
    templateId: 'tpl-6ba3e0f-v1',
    title: '温度版本演化模板',
    version: 1,
    fields: [
      {
        fieldKey: 't',
        fieldVersionId: 'a1',
        version: 1,
        label: '温度',
        kind: 'quantity',
        unit: '°C',
      },
    ],
  }

  const histV1CDef: FieldDefinition = {
    fieldKey: 't',
    fieldVersionId: 'a1',
    version: 1,
    label: '温度',
    kind: 'quantity',
    unit: '°C',
  }

  const histV2KDef: FieldDefinition = {
    fieldKey: 't',
    fieldVersionId: 'a2',
    version: 2,
    label: '温度',
    kind: 'quantity',
    unit: 'K',
  }

  const entryA1C: RecordFieldEntry = {
    fieldKey: 't',
    fieldVersionId: 'a1',
    version: 1,
    value: { kind: 'quantity', raw: '25.0', unit: '°C' },
    blankDisposition: 'filled',
  }

  const entryA2K: RecordFieldEntry = {
    fieldKey: 't',
    fieldVersionId: 'a2',
    version: 2,
    value: { kind: 'quantity', raw: '300', unit: 'K' },
    blankDisposition: 'filled',
  }

  test('F1 Order 1 ([a1@1 25.0 °C, a2@2 300 K]): preserves both entries without silent Map overwrite, blocks save, and locks UI', async () => {
    // Verify pure cloneRecordFieldEntry deep-clones without aliasing
    const sourceEntry: RecordFieldEntry = {
      ...entryA1C,
      evidenceRefs: [{ sourceId: 'src-1', version: 1, locator: { kind: 'page', page: 2 } }],
    }
    const clonedEntry = cloneRecordFieldEntry(sourceEntry)
    expect(clonedEntry).toEqual(sourceEntry)
    expect(clonedEntry).not.toBe(sourceEntry)
    expect(clonedEntry.value).not.toBe(sourceEntry.value)

    // Both pinnedTemplate (a2@2 K) and historicalDefinitions (a1@1 °C) exist!
    const draft = createInitialFieldsDraft(
      pinnedV2TempTemplate,
      [entryA1C, entryA2K],
      [],
      [histV1CDef],
    )

    expect(draft.definitions[0]?.fieldVersionId).toBe('a2')
    expect(draft.definitions[0]?.unit).toBe('K')
    const draftEntry = getOwnRecordValue(draft.entriesByKey, 't')
    expect(draftEntry?.duplicateEntries).toHaveLength(2)
    expect(draftEntry?.duplicateEntries?.[0]?.fieldVersionId).toBe('a1')
    expect(draftEntry?.duplicateEntries?.[0]?.value).toEqual({
      kind: 'quantity',
      raw: '25.0',
      unit: '°C',
    })
    expect(draftEntry?.duplicateEntries?.[1]?.fieldVersionId).toBe('a2')
    expect(draftEntry?.duplicateEntries?.[1]?.value).toEqual({
      kind: 'quantity',
      raw: '300',
      unit: 'K',
    })

    expect(Object.getPrototypeOf(draft.duplicateEntriesByKey)).toBeNull()
    const dupList = getOwnRecordValue(draft.duplicateEntriesByKey, 't')
    expect(dupList).toHaveLength(2)
    expect(dupList?.map((e) => `${e.fieldVersionId}@${e.version}`)).toEqual(['a1@1', 'a2@2'])

    const issues = validateFieldsDraft(draft)
    expect(issues.some((i) => i.fieldKey === 't' && i.code === 'DUPLICATE_FIELD_ENTRY_KEY')).toBe(
      true,
    )

    // Mirror template pin (pinned has a1@1 °C, historicalDefinitions has a2@2 K) MUST behave identically
    const mirrorDraft = createInitialFieldsDraft(
      pinnedV1TempTemplate,
      [entryA1C, entryA2K],
      [],
      [histV2KDef],
    )
    expect(getOwnRecordValue(mirrorDraft.entriesByKey, 't')?.duplicateEntries).toHaveLength(2)
    expect(
      validateFieldsDraft(mirrorDraft).some(
        (i) => i.fieldKey === 't' && i.code === 'DUPLICATE_FIELD_ENTRY_KEY',
      ),
    ).toBe(true)

    // Real <FieldsView /> (StrictMode + jsdom) renders BOTH values, locks editing/clearing, and blocks Save
    const { user, onSaveFields, onCopyAsPlan } = renderFields({
      pinnedTemplate: pinnedV2TempTemplate,
      latestTemplate: null,
      entries: [entryA1C, entryA2K],
      historicalDefinitions: [histV1CDef],
      detailProps: undefined,
    })

    const mismatchBanner = screen.getByTestId('field-version-mismatch-t')
    const dupBox = screen.getByTestId('field-duplicate-entries-t')
    expect(mismatchBanner.contains(dupBox)).toBe(true)
    expect(dupBox.textContent).toContain('a1')
    expect(dupBox.textContent).toContain('v1')
    expect(dupBox.textContent).toContain('25.0 °C')
    expect(dupBox.textContent).toContain('a2')
    expect(dupBox.textContent).toContain('v2')
    expect(dupBox.textContent).toContain('300 K')

    const input = screen.getByTestId('field-input-t') as HTMLInputElement
    expect(input.value).toBe('25.0')
    expect(input.readOnly).toBe(true)
    expect(input.disabled).toBe(true)
    expect((screen.getByTestId('field-clear-btn-t') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('field-hide-btn-t') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('field-compare-toggle-t') as HTMLButtonElement).disabled).toBe(true)

    // Programmatic edit attempts MUST NOT mutate locked duplicate field
    fireEvent.change(input, { target: { value: '999' } })
    expect(input.value).toBe('25.0')

    await user.click(screen.getByTestId('save-fields-btn'))
    const summary = screen.getByTestId('fields-validation-summary')
    expect(summary.textContent).toContain('a1@v1 / a2@v2')
    expect(onSaveFields).not.toHaveBeenCalled()

    // P2-1 positive case: when only entries has duplicates (pinnedTemplate.fields is clean),
    // Copy-As-Plan remains enabled and creates a clean plan with 0 actual values
    const copyBtn = screen.getByTestId('copy-as-plan-btn') as HTMLButtonElement
    expect(copyBtn.disabled).toBe(false)
    await user.click(copyBtn)
    await user.click(screen.getByTestId('copy-plan-confirm-btn'))
    await waitFor(() => expect(onCopyAsPlan).toHaveBeenCalledTimes(1))
    const planPayload = onCopyAsPlan.mock.calls[0]?.[0] as CopyAsPlanPayload
    expect(planPayload.retainedFields).toHaveLength(1)
    expect(planPayload.retainedFields[0]?.fieldKey).toBe('t')
    expect(planPayload.actualFieldValues).toEqual({})

    // Adding an unrelated temporary field MUST preserve duplicate state and continue blocking Save
    await user.click(screen.getByTestId('add-temp-field-btn'))
    await user.type(screen.getByLabelText('字段显示名称（必填）'), '附加备注')
    await user.click(screen.getByTestId('temp-field-confirm-btn'))
    expect(screen.getByTestId('field-duplicate-entries-t')).toBeTruthy()
    await user.click(screen.getByTestId('save-fields-btn'))
    expect(screen.getByTestId('fields-validation-summary')).toBeTruthy()
    expect(onSaveFields).not.toHaveBeenCalled()
  })

  test('F1 Order 2 REVERSED ([a2@2 300 K, a1@1 25.0 °C]): preserves both entries without silent Map overwrite, blocks save, and locks UI', async () => {
    // Both pinnedTemplate (a2@2 K) and historicalDefinitions (a1@1 °C) exist!
    const draft = createInitialFieldsDraft(
      pinnedV2TempTemplate,
      [entryA2K, entryA1C],
      [],
      [histV1CDef],
    )

    expect(draft.definitions[0]?.fieldVersionId).toBe('a2')
    expect(draft.definitions[0]?.unit).toBe('K')
    const draftEntry = getOwnRecordValue(draft.entriesByKey, 't')
    expect(draftEntry?.duplicateEntries).toHaveLength(2)
    expect(draftEntry?.duplicateEntries?.[0]?.fieldVersionId).toBe('a2')
    expect(draftEntry?.duplicateEntries?.[0]?.value).toEqual({
      kind: 'quantity',
      raw: '300',
      unit: 'K',
    })
    expect(draftEntry?.duplicateEntries?.[1]?.fieldVersionId).toBe('a1')
    expect(draftEntry?.duplicateEntries?.[1]?.value).toEqual({
      kind: 'quantity',
      raw: '25.0',
      unit: '°C',
    })

    const dupList = getOwnRecordValue(draft.duplicateEntriesByKey, 't')
    expect(dupList?.map((e) => `${e.fieldVersionId}@${e.version}`)).toEqual(['a2@2', 'a1@1'])

    const issues = validateFieldsDraft(draft)
    expect(issues.some((i) => i.fieldKey === 't' && i.code === 'DUPLICATE_FIELD_ENTRY_KEY')).toBe(
      true,
    )

    // Mirror template pin (pinned has a1@1 °C, historicalDefinitions has a2@2 K) with REVERSED order
    const mirrorDraft = createInitialFieldsDraft(
      pinnedV1TempTemplate,
      [entryA2K, entryA1C],
      [],
      [histV2KDef],
    )
    expect(getOwnRecordValue(mirrorDraft.entriesByKey, 't')?.duplicateEntries).toHaveLength(2)
    expect(
      validateFieldsDraft(mirrorDraft).some(
        (i) => i.fieldKey === 't' && i.code === 'DUPLICATE_FIELD_ENTRY_KEY',
      ),
    ).toBe(true)

    const { user, onSaveFields } = renderFields({
      pinnedTemplate: pinnedV2TempTemplate,
      latestTemplate: null,
      entries: [entryA2K, entryA1C],
      historicalDefinitions: [histV1CDef],
      detailProps: undefined,
    })

    const mismatchBanner = screen.getByTestId('field-version-mismatch-t')
    const dupBox = screen.getByTestId('field-duplicate-entries-t')
    expect(mismatchBanner.contains(dupBox)).toBe(true)
    expect(dupBox.textContent).toContain('a2')
    expect(dupBox.textContent).toContain('v2')
    expect(dupBox.textContent).toContain('300 K')
    expect(dupBox.textContent).toContain('a1')
    expect(dupBox.textContent).toContain('v1')
    expect(dupBox.textContent).toContain('25.0 °C')

    const input = screen.getByTestId('field-input-t') as HTMLInputElement
    expect(input.value).toBe('300')
    expect(input.readOnly).toBe(true)
    expect(input.disabled).toBe(true)
    expect((screen.getByTestId('field-clear-btn-t') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('field-hide-btn-t') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('field-compare-toggle-t') as HTMLButtonElement).disabled).toBe(true)

    fireEvent.change(input, { target: { value: '273.15' } })
    expect(input.value).toBe('300')

    await user.click(screen.getByTestId('save-fields-btn'))
    const summary = screen.getByTestId('fields-validation-summary')
    expect(summary.textContent).toContain('a2@v2 / a1@v1')
    expect(onSaveFields).not.toHaveBeenCalled()
  })

  test('F1 orphan duplicate fieldKey (with and without historicalDefinitions) preserves all entries and blocks save', async () => {
    const orphanEntries: RecordFieldEntry[] = [
      {
        fieldKey: 'legacy_p',
        fieldVersionId: 'p1',
        version: 1,
        value: { kind: 'quantity', raw: '1.5', unit: 'bar' },
      },
      {
        fieldKey: 'legacy_p',
        fieldVersionId: 'p2',
        version: 2,
        value: { kind: 'quantity', raw: '150', unit: 'kPa' },
      },
    ]

    // 1. Without historicalDefinitions -> BOTH DUPLICATE_FIELD_ENTRY_KEY and ORPHAN_HISTORICAL_ENTRY
    const orphanNoHistDraft = createInitialFieldsDraft(pinnedV2TempTemplate, orphanEntries)
    expect(getOwnRecordValue(orphanNoHistDraft.duplicateEntriesByKey, 'legacy_p')).toHaveLength(2)
    const noHistIssues = validateFieldsDraft(orphanNoHistDraft)
    expect(
      noHistIssues.some((i) => i.fieldKey === 'legacy_p' && i.code === 'DUPLICATE_FIELD_ENTRY_KEY'),
    ).toBe(true)
    expect(
      noHistIssues.some((i) => i.fieldKey === 'legacy_p' && i.code === 'ORPHAN_HISTORICAL_ENTRY'),
    ).toBe(true)

    const noHistUi = renderFields({
      pinnedTemplate: pinnedV2TempTemplate,
      latestTemplate: null,
      entries: orphanEntries,
      detailProps: undefined,
    })
    const dupBox = screen.getByTestId('field-duplicate-entries-legacy_p')
    expect(dupBox.textContent).toContain('1.5 bar')
    expect(dupBox.textContent).toContain('150 kPa')
    expect((screen.getByTestId('field-input-legacy_p') as HTMLInputElement).disabled).toBe(true)
    await noHistUi.user.click(screen.getByTestId('save-fields-btn'))
    expect(screen.getByTestId('fields-validation-summary')).toBeTruthy()
    expect(noHistUi.onSaveFields).not.toHaveBeenCalled()
    cleanup()

    // 2. With historicalDefinitions for BOTH versions -> STILL emits DUPLICATE_FIELD_ENTRY_KEY and blocks save!
    const orphanHistDefs: FieldDefinition[] = [
      {
        fieldKey: 'legacy_p',
        fieldVersionId: 'p1',
        version: 1,
        label: '历史压强',
        kind: 'quantity',
        unit: 'bar',
      },
      {
        fieldKey: 'legacy_p',
        fieldVersionId: 'p2',
        version: 2,
        label: '历史压强',
        kind: 'quantity',
        unit: 'kPa',
      },
    ]
    const orphanWithHistDraft = createInitialFieldsDraft(
      pinnedV2TempTemplate,
      orphanEntries,
      [],
      orphanHistDefs,
    )
    expect(
      validateFieldsDraft(orphanWithHistDraft).some(
        (i) => i.fieldKey === 'legacy_p' && i.code === 'DUPLICATE_FIELD_ENTRY_KEY',
      ),
    ).toBe(true)
  })

  test('F1 prototype fieldKeys (__proto__ / toString) with duplicate entries stay null-prototype safe and block save', async () => {
    const protoDupTemplate: FieldTemplateVersion = {
      templateId: 'tpl-proto-dup',
      title: '原型键重复条目安全模板',
      version: 2,
      fields: [
        {
          fieldKey: '__proto__',
          fieldVersionId: 'p2',
          version: 2,
          label: '原型温度',
          kind: 'quantity',
          unit: 'K',
        },
        {
          fieldKey: 'toString',
          fieldVersionId: 's2',
          version: 2,
          label: '字符串键温度',
          kind: 'quantity',
          unit: 'K',
        },
      ],
    }

    const protoDupEntries: RecordFieldEntry[] = [
      {
        fieldKey: '__proto__',
        fieldVersionId: 'p1',
        version: 1,
        value: { kind: 'quantity', raw: '25.0', unit: '°C' },
      },
      {
        fieldKey: '__proto__',
        fieldVersionId: 'p2',
        version: 2,
        value: { kind: 'quantity', raw: '300', unit: 'K' },
      },
      {
        fieldKey: 'toString',
        fieldVersionId: 's2',
        version: 2,
        value: { kind: 'quantity', raw: '310', unit: 'K' },
      },
      {
        fieldKey: 'toString',
        fieldVersionId: 's1',
        version: 1,
        value: { kind: 'quantity', raw: '36.8', unit: '°C' },
      },
    ]

    const draft = createInitialFieldsDraft(protoDupTemplate, protoDupEntries)
    expect(Object.getPrototypeOf(draft.entriesByKey)).toBeNull()
    expect(Object.getPrototypeOf(draft.duplicateEntriesByKey)).toBeNull()
    expect(getOwnRecordValue(draft.duplicateEntriesByKey, '__proto__')).toHaveLength(2)
    expect(getOwnRecordValue(draft.duplicateEntriesByKey, 'toString')).toHaveLength(2)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()

    const issues = validateFieldsDraft(draft)
    expect(
      issues.some((i) => i.fieldKey === '__proto__' && i.code === 'DUPLICATE_FIELD_ENTRY_KEY'),
    ).toBe(true)
    expect(
      issues.some((i) => i.fieldKey === 'toString' && i.code === 'DUPLICATE_FIELD_ENTRY_KEY'),
    ).toBe(true)

    const { user, onSaveFields } = renderFields({
      pinnedTemplate: protoDupTemplate,
      latestTemplate: null,
      entries: protoDupEntries,
      detailProps: undefined,
    })

    expect(screen.getByTestId('field-duplicate-entries-__proto__').textContent).toContain('25.0 °C')
    expect(screen.getByTestId('field-duplicate-entries-__proto__').textContent).toContain('300 K')
    expect(screen.getByTestId('field-duplicate-entries-toString').textContent).toContain('310 K')
    expect(screen.getByTestId('field-duplicate-entries-toString').textContent).toContain('36.8 °C')

    await user.click(screen.getByTestId('save-fields-btn'))
    expect(screen.getByTestId('fields-validation-summary')).toBeTruthy()
    expect(onSaveFields).not.toHaveBeenCalled()
  })

  test('F1 duplicate fieldKey inside pinnedTemplate.fields is detected, locked read-only, and blocks save', async () => {
    const dupDefTemplate: FieldTemplateVersion = {
      templateId: 'tpl-dup-def',
      title: '重复字段定义模板',
      version: 2,
      fields: [histV1CDef, histV2KDef],
    }

    const draft = createInitialFieldsDraft(dupDefTemplate, [entryA1C])
    expect(draft.duplicateDefinitionKeys).toEqual(['t'])
    const issues = validateFieldsDraft(draft)
    expect(
      issues.some((i) => i.fieldKey === 't' && i.code === 'DUPLICATE_FIELD_DEFINITION_KEY'),
    ).toBe(true)

    // P2-1: buildCopyAsPlanPayload MUST reject duplicate fieldKeys in pinnedTemplate.fields
    const copyBuilt = buildCopyAsPlanPayload({
      clientOperationId: 'op-copy-dup-def',
      sourceRecordId: 'rec-dup-def',
      title: '冲突模板新计划',
      pinnedTemplate: dupDefTemplate,
      selectedFieldKeys: ['t'],
      selectedStepIds: [],
      availableSteps: [],
      selectedConditionIds: [],
      availableConditions: [],
    })
    expect(copyBuilt.ok).toBe(false)
    if (!copyBuilt.ok) {
      expect(copyBuilt.code).toBe('DUPLICATE_FIELD_DEFINITION_KEY')
      expect(copyBuilt.message).toContain('t')
    }

    // Also verify validateFieldsDraft detects standalone duplicateEntriesByKey without double-emitting
    const manualDupMap = createNullRecord<readonly RecordFieldEntry[]>()
    manualDupMap['t'] = [entryA1C, entryA2K]
    const manualIssues = validateFieldsDraft({
      definitions: [histV2KDef],
      order: ['t'],
      entriesByKey: createInitialFieldsDraft(pinnedV2TempTemplate, [entryA2K]).entriesByKey,
      duplicateEntriesByKey: manualDupMap,
    })
    expect(manualIssues.filter((i) => i.code === 'DUPLICATE_FIELD_ENTRY_KEY')).toHaveLength(1)

    const { user, onSaveFields, onCopyAsPlan } = renderFields({
      pinnedTemplate: dupDefTemplate,
      latestTemplate: null,
      entries: [entryA1C],
      detailProps: undefined,
    })

    const mismatchBanner = screen.getByTestId('field-version-mismatch-t')
    expect(mismatchBanner.textContent).toContain('重复字段键')
    const input = screen.getByTestId('field-input-t') as HTMLInputElement
    expect(input.readOnly).toBe(true)
    expect(input.disabled).toBe(true)
    expect((screen.getByTestId('field-clear-btn-t') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('field-hide-btn-t') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('field-compare-toggle-t') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('copy-as-plan-btn') as HTMLButtonElement).disabled).toBe(true)
    expect(onCopyAsPlan).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: '88.8' } })
    expect(input.value).toBe('25.0')

    await user.click(screen.getByTestId('save-fields-btn'))
    expect(screen.getByTestId('fields-validation-summary').textContent).toContain('重复字段键')
    expect(onSaveFields).not.toHaveBeenCalled()
  })

  test('Positive control: single valid t (a1@1 25.0 °C) resolved via historicalDefinitions still edits and saves cleanly', async () => {
    const draft = createInitialFieldsDraft(
      pinnedV2TempTemplate,
      [entryA1C],
      [],
      [histV1CDef],
    )
    expect(draft.duplicateEntriesByKey).toBeUndefined()
    expect(draft.duplicateDefinitionKeys).toBeUndefined()
    expect(getOwnRecordValue(draft.entriesByKey, 't')?.duplicateEntries).toBeUndefined()
    expect(validateFieldsDraft(draft)).toEqual([])

    const { user, onSaveFields } = renderFields({
      pinnedTemplate: pinnedV2TempTemplate,
      latestTemplate: null,
      entries: [entryA1C],
      historicalDefinitions: [histV1CDef],
      detailProps: undefined,
    })

    expect(screen.queryByTestId('field-version-mismatch-t')).toBeNull()
    expect(screen.queryByTestId('field-duplicate-entries-t')).toBeNull()
    const input = screen.getByTestId('field-input-t') as HTMLInputElement
    expect(input.value).toBe('25.0')
    expect(input.disabled).toBe(false)

    fireEvent.change(input, { target: { value: '27.5' } })
    await user.click(screen.getByTestId('save-fields-btn'))
    await waitFor(() => expect(onSaveFields).toHaveBeenCalledTimes(1))

    const payload = onSaveFields.mock.calls[0]?.[0] as FieldsSavePayload
    const savedT = payload.fields.find((f) => f.fieldKey === 't')
    expect(savedT?.fieldVersionId).toBe('a1')
    expect(savedT?.version).toBe(1)
    expect(savedT?.unit).toBe('°C')
    expect(savedT?.value).toEqual({ kind: 'quantity', raw: '27.5', unit: '°C' })
  })
})
