// @vitest-environment jsdom
import { StrictMode, useState } from 'react'
import { Ajv } from 'ajv'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  createRecord as createRecordSchema,
  patchRecord as patchRecordSchema,
  restore as restoreSchema,
} from '../../../../contracts/records.ts'
import {
  DEFAULT_HARNESS_DISPUTES,
  DEFAULT_HARNESS_RECORD_E018,
  DEFAULT_HARNESS_RECORD_R004,
  DEFAULT_HARNESS_REVISIONS,
  DEFAULT_HARNESS_SOURCES,
  DEFAULT_HARNESS_VERSION_CONFLICT,
  mountRecordDetailHarness,
} from './harness.ts'
import {
  RecordDetailView,
  areOccurredEqual,
  buildCreateRecordFromDraft,
  buildRecordIdentity,
  buildRecordPatch,
  buildVersionConflictSignature,
  cloneSourceRef,
  computeThreeWayDiff,
  createRecordDraft,
  draftToOccurred,
  extractVersionConflictFromError,
  inspectVersionConflict,
  isRecordDetailLike,
  isValidConflictSnapshot,
  mapDetailError,
  sourceRefKey,
  validateMutationResult,
  type CreateRecord,
  type DomainClaimDispute,
  type PatchRecord,
  type RecordDetail,
  type RecordDetailViewProps,
  type RecordReceipt,
  type RestoreRecordPayload,
  type SourceRef,
  type VersionConflictState,
} from './index.ts'

// Always use ajv.validate(schema, data) — never ajv.compile(schema) — to avoid TS inference conflicts.
const ajv = new Ajv()

function assertValidPatchRecord(patch: PatchRecord | undefined | null): asserts patch is PatchRecord {
  expect(patch).toBeDefined()
  expect(patch).not.toBeNull()
  const valid = ajv.validate(patchRecordSchema, patch)
  expect(valid, JSON.stringify(ajv.errors)).toBe(true)
  expect(Object.keys(patch!.changes).length).toBeGreaterThanOrEqual(1)
}

function assertValidCreateRecord(
  payload: CreateRecord | undefined | null,
): asserts payload is CreateRecord {
  expect(payload).toBeDefined()
  expect(payload).not.toBeNull()
  const valid = ajv.validate(createRecordSchema, payload)
  expect(valid, JSON.stringify(ajv.errors)).toBe(true)
}

function assertValidRestorePayload(
  payload: RestoreRecordPayload | undefined | null,
): asserts payload is RestoreRecordPayload {
  expect(payload).toBeDefined()
  expect(payload).not.toBeNull()
  const valid = ajv.validate(restoreSchema, payload)
  expect(valid, JSON.stringify(ajv.errors)).toBe(true)
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function renderDetail(overrides: Partial<RecordDetailViewProps> = {}) {
  const user = userEvent.setup()
  const onSaveRecord = vi.fn<NonNullable<RecordDetailViewProps['onSaveRecord']>>()
  const onSaveAsNewRecord = vi.fn<NonNullable<RecordDetailViewProps['onSaveAsNewRecord']>>()
  const onReloadRecord = vi.fn<NonNullable<RecordDetailViewProps['onReloadRecord']>>()
  const onResolveVersionConflict =
    vi.fn<NonNullable<RecordDetailViewProps['onResolveVersionConflict']>>()
  const onResolveDispute = vi.fn<NonNullable<RecordDetailViewProps['onResolveDispute']>>()
  const onRestoreRevision = vi.fn<NonNullable<RecordDetailViewProps['onRestoreRevision']>>()
  const onInspectSource = vi.fn<NonNullable<RecordDetailViewProps['onInspectSource']>>()

  const props: RecordDetailViewProps = {
    record: DEFAULT_HARNESS_RECORD_E018,
    recordKey: 'rec-e018',
    displayCode: 'E-018',
    title: 'E-018 B组电解预活化与阻抗测试',
    topicLabel: 'Ni-Fe 析氧催化剂筛选',
    sources: DEFAULT_HARNESS_SOURCES,
    revisions: DEFAULT_HARNESS_REVISIONS,
    disputes: DEFAULT_HARNESS_DISPUTES,
    onSaveRecord,
    onSaveAsNewRecord,
    onReloadRecord,
    onResolveVersionConflict,
    onResolveDispute,
    onRestoreRevision,
    onInspectSource,
    ...overrides,
  }

  const utils = render(
    <StrictMode>
      <RecordDetailView {...props} />
    </StrictMode>,
  )

  return {
    ...utils,
    user,
    onSaveRecord,
    onSaveAsNewRecord,
    onReloadRecord,
    onResolveVersionConflict,
    onResolveDispute,
    onRestoreRevision,
    onInspectSource,
  }
}

describe('RecordDetailView — free body, optional modules, execution guard & date honesty', () => {
  test('renders free body at top, expands non-empty modules, collapses empty modules by default, expands & reorders with keyboard focus preservation', async () => {
    const { user, onSaveRecord } = renderDetail()

    // Free body visible and exact content preserved
    const bodyInput = screen.getByLabelText('自由正文') as HTMLTextAreaElement
    expect(bodyInput.value).toBe(DEFAULT_HARNESS_RECORD_E018.body)

    // Non-empty sections (purpose, result) start expanded; empty sections start collapsed
    const expandedList = screen.getByTestId('expanded-modules-list')
    expect(within(expandedList).getByLabelText('实验目的')).toBeTruthy()
    expect(within(expandedList).getByLabelText('实测结果')).toBeTruthy()
    expect(within(expandedList).queryByLabelText('实验步骤')).toBeNull()

    const chips = screen.getByTestId('collapsed-module-chips')
    const addProcedureChip = within(chips).getByRole('button', { name: '＋ 添加 实验步骤' })
    expect(addProcedureChip).toBeTruthy()

    // Expand procedure on demand -> focuses its textarea
    await user.click(addProcedureChip)
    const procedureInput = screen.getByLabelText('实验步骤') as HTMLTextAreaElement
    expect(document.activeElement).toBe(procedureInput)
    await user.type(procedureInput, '  先以 -1.40 V 预活化 10 min  ')

    // Reorder visible modules via keyboard buttons while preserving contract keys & boundary focus
    const getVisibleKeys = () =>
      Array.from(
        screen.getByTestId('expanded-modules-list').querySelectorAll('[data-section-key]'),
      ).map((el) => el.getAttribute('data-section-key'))

    expect(getVisibleKeys()).toEqual(['purpose', 'procedure', 'result'])

    // Move 'procedure' up to top -> '上移' becomes disabled so focus moves to '下移' on same module
    const moveProcUp = screen.getByRole('button', { name: '上移实验步骤' })
    moveProcUp.focus()
    await user.click(moveProcUp)

    expect(getVisibleKeys()).toEqual(['procedure', 'purpose', 'result'])
    expect(screen.getByRole('button', { name: '上移实验步骤' })).toHaveProperty('disabled', true)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '下移实验步骤' }))

    // Move 'procedure' down twice to bottom -> '下移' becomes disabled so focus shifts to '上移'
    await user.click(screen.getByRole('button', { name: '下移实验步骤' }))
    expect(getVisibleKeys()).toEqual(['purpose', 'procedure', 'result'])
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '下移实验步骤' }))

    await user.click(screen.getByRole('button', { name: '下移实验步骤' }))
    expect(getVisibleKeys()).toEqual(['purpose', 'result', 'procedure'])
    expect(screen.getByRole('button', { name: '下移实验步骤' })).toHaveProperty('disabled', true)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '上移实验步骤' }))

    // Save emits minimal PatchRecord preserving exact whitespace and contract key 'procedure'
    await user.click(screen.getByTestId('save-record-btn'))
    expect(onSaveRecord).toHaveBeenCalledTimes(1)
    const patch = onSaveRecord.mock.calls[0]?.[0]
    assertValidPatchRecord(patch)
    expect(patch).toEqual({
      baseVersion: 2,
      changes: {
        sections: {
          procedure: '  先以 -1.40 V 预活化 10 min  ',
        },
      },
    })
  })

  test('preserves exact body whitespace and rejects NUL or lone surrogates before saving', async () => {
    const { user, onSaveRecord } = renderDetail()
    const bodyInput = screen.getByLabelText('自由正文') as HTMLTextAreaElement

    // Inject NUL character
    fireEvent.change(bodyInput, { target: { value: '含非法\u0000字符' } })
    await user.click(screen.getByTestId('save-record-btn'))
    expect(onSaveRecord).not.toHaveBeenCalled()
    expect(screen.getByTestId('detail-validation-alert').textContent).toContain('空字符')

    // Inject lone surrogate
    fireEvent.change(bodyInput, { target: { value: '含孤立代理\uD800文本' } })
    await user.click(screen.getByTestId('save-record-btn'))
    expect(onSaveRecord).not.toHaveBeenCalled()

    // Valid text with leading/trailing/internal spaces preserved verbatim
    fireEvent.change(bodyInput, { target: { value: '  第一行  \n  第二行  ' } })
    await user.click(screen.getByTestId('save-record-btn'))
    expect(onSaveRecord).toHaveBeenCalledTimes(1)
    const patch = onSaveRecord.mock.calls[0]?.[0]
    assertValidPatchRecord(patch)
    expect(patch.changes.body).toBe('  第一行  \n  第二行  ')
  })

  test('enforces confirmExecution checkbox on first transition to running/ended/aborted and marks reservation as non-counted', async () => {
    const { user, onSaveRecord, rerender } = renderDetail()

    // Change planned -> running on experiment record
    const execSelect = screen.getByLabelText('执行状态') as HTMLSelectElement
    await user.selectOptions(execSelect, 'running')

    // Guard checkbox appears
    const guard = screen.getByTestId('confirm-execution-guard')
    expect(guard.textContent).toContain('confirmExecution')
    expect(guard.textContent).toContain('计入一次独立运行次数')

    // Submitting without checking blocks save and focuses checkbox
    await user.click(screen.getByTestId('save-record-btn'))
    expect(onSaveRecord).not.toHaveBeenCalled()
    const checkbox = within(guard).getByRole('checkbox')
    expect(document.activeElement).toBe(checkbox)

    // Check confirmation and submit -> PatchRecord includes confirmExecution: true and passes Ajv
    await user.click(checkbox)
    await user.click(screen.getByTestId('save-record-btn'))
    expect(onSaveRecord).toHaveBeenCalledTimes(1)
    const patch = onSaveRecord.mock.calls[0]?.[0]
    assertValidPatchRecord(patch)
    expect(patch.changes).toEqual({
      execution: 'running',
      confirmExecution: true,
    })

    // Reservation record explicitly notes non-counted and locks execution to draft
    rerender(
      <StrictMode>
        <RecordDetailView
          record={DEFAULT_HARNESS_RECORD_R004}
          recordKey="rec-r004"
          displayCode="R-004"
          onSaveRecord={onSaveRecord}
        />
      </StrictMode>,
    )

    expect(screen.getByTestId('detail-non-runnable-notice').textContent).toContain(
      '此类型不计入独立运行次数',
    )
    expect((screen.getByLabelText('执行状态') as HTMLSelectElement).disabled).toBe(true)
    expect(screen.getByTestId('occurred-unknown-display').textContent).toContain(
      '日期未记录（未知，未推断发生日）',
    )
  })

  test('never fabricates date or time when toggling occurred precision and validates Gregorian dates', async () => {
    const { user, onSaveRecord } = renderDetail({
      record: {
        ...DEFAULT_HARNESS_RECORD_E018,
        occurred: { precision: 'unknown', localDate: null },
      },
    })

    expect(screen.getByTestId('occurred-unknown-display').textContent).toBe(
      '日期未记录（未知，未推断发生日）',
    )

    // Switch precision from unknown -> day: date input must remain empty (never fabricated!)
    await user.click(screen.getByRole('radio', { name: '精确到日' }))
    const dateInput = screen.getByLabelText('发生日期（YYYY-MM-DD）') as HTMLInputElement
    expect(dateInput.value).toBe('')

    // Enter invalid Gregorian date -> blocked
    await user.type(dateInput, '2026-02-30')
    await user.click(screen.getByTestId('save-record-btn'))
    expect(onSaveRecord).not.toHaveBeenCalled()
    expect(screen.getByTestId('detail-validation-alert').textContent).toContain('公历日期')

    // Enter valid date -> emits valid PatchRecord
    await user.clear(dateInput)
    await user.type(dateInput, '2026-04-14')
    await user.click(screen.getByTestId('save-record-btn'))
    expect(onSaveRecord).toHaveBeenCalledTimes(1)
    const patch = onSaveRecord.mock.calls[0]?.[0]
    assertValidPatchRecord(patch)
    expect(patch.changes.occurred).toEqual({
      precision: 'day',
      localDate: '2026-04-14',
    })
  })

  test('renders original sources (marking external as location-only), inspects sources, and appends event passing Ajv', async () => {
    const { user, onSaveRecord, onInspectSource } = renderDetail()

    const sourcesSection = screen.getByTestId('detail-sources-section')
    expect(sourcesSection.textContent).toContain('文本原件')
    expect(sourcesSection.textContent).toContain('托管原件')
    expect(sourcesSection.textContent).toContain('仅外部位置引用（未随附字节）')

    // Click inspect source on external source
    await user.click(
      within(sourcesSection).getByRole('button', {
        name: '查看原文：S-03 电化学工作站原始导出日志',
      }),
    )
    expect(onInspectSource).toHaveBeenCalledTimes(1)
    expect(onInspectSource).toHaveBeenCalledWith(DEFAULT_HARNESS_RECORD_E018.sourceRefs[2])

    // Append-only event policy visible and submitting creates valid PatchRecord with changes.event
    const eventsSection = screen.getByTestId('detail-events-section')
    expect(screen.getByTestId('append-event-policy').textContent).toContain(
      '追加回传/观察/说明不增加运行次数',
    )

    await user.click(within(eventsSection).getByRole('button', { name: '追加事件' }))
    await user.click(within(eventsSection).getByRole('radio', { name: '回传' }))
    await user.type(
      within(eventsSection).getByLabelText('事件内容（必填）'),
      '补充 SEM 表面形貌回传结果',
    )
    await user.click(within(eventsSection).getByRole('button', { name: '提交追加事件' }))

    expect(onSaveRecord).toHaveBeenCalledTimes(1)
    const eventPatch = onSaveRecord.mock.calls[0]?.[0]
    assertValidPatchRecord(eventPatch)
    expect(eventPatch.changes.event).toEqual({
      kind: 'return',
      occurred: { precision: 'unknown', localDate: null },
      body: '补充 SEM 表面形貌回传结果',
    })
  })

  test('opens restore revision Dialog with safe initial focus on 取消, restores focus on Escape, and submits valid Restore contract', async () => {
    const { user, onRestoreRevision } = renderDetail()

    const triggerBtn = screen.getByRole('button', { name: '恢复到此版本 v1' })
    triggerBtn.focus()
    await user.click(triggerBtn)

    // Dialog opens with initial focus on safe 取消 button
    const cancelBtn = screen.getByRole('button', { name: '取消' })
    expect(document.activeElement).toBe(cancelBtn)

    // Escape closes dialog and restores focus to trigger button
    await user.keyboard('{Escape}')
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '确认恢复此版本' })).toBeNull()
    })
    expect(document.activeElement).toBe(triggerBtn)

    // Re-open, attempt empty submit -> blocked; fill audit reason -> calls onRestoreRevision passing Ajv restore schema
    await user.click(triggerBtn)
    await user.click(screen.getByRole('button', { name: '确认恢复此版本' }))
    expect(onRestoreRevision).not.toHaveBeenCalled()

    const reasonInput = screen.getByLabelText('恢复原因（必填，1 至 4096 个字符）')
    await user.type(reasonInput, '回退至 v1 重新核对原始电位记录')
    await user.click(screen.getByRole('button', { name: '确认恢复此版本' }))

    expect(onRestoreRevision).toHaveBeenCalledTimes(1)
    const [revId, payload] = onRestoreRevision.mock.calls[0] ?? []
    expect(revId).toBe(DEFAULT_HARNESS_REVISIONS[0]?.revisionId)
    assertValidRestorePayload(payload)
    expect(payload).toEqual({
      baseVersion: 2,
      reason: '回退至 v1 重新核对原始电位记录',
    })
  })
})

describe('RecordDetailView — Three-Way VERSION_CONFLICT & Malformed Conflict Protection', () => {
  test('displays three-way diff (base/local/current) and supports all 4 non-destructive resolution paths', async () => {
    // 1) adopt_server
    {
      const { user, onResolveVersionConflict } = renderDetail({
        versionConflict: DEFAULT_HARNESS_VERSION_CONFLICT,
      })

      const conflictPanel = document.querySelector('[data-conflict-panel="version-conflict"]')!
      expect(conflictPanel).not.toBeNull()
      expect(conflictPanel.textContent).toContain('共同基线 (v2)')
      expect(conflictPanel.textContent).toContain('本机修改（保留中）')
      expect(conflictPanel.textContent).toContain('服务器最新版 (v3)')

      await user.click(within(conflictPanel as HTMLElement).getByRole('button', { name: '采用服务器最新版' }))
      expect(onResolveVersionConflict).toHaveBeenCalledWith({
        strategy: 'adopt_server',
        currentVersion: 3,
      })
      expect((screen.getByLabelText('自由正文') as HTMLTextAreaElement).value).toBe(
        DEFAULT_HARNESS_VERSION_CONFLICT.current?.body,
      )
      cleanup()
    }

    // 2) keep_local -> submits valid PatchRecord with baseVersion: currentVersion (3)
    {
      const { user, onSaveRecord, onResolveVersionConflict } = renderDetail()
      onSaveRecord.mockRejectedValueOnce({
        code: 'VERSION_CONFLICT',
        details: DEFAULT_HARNESS_VERSION_CONFLICT,
      })

      const bodyInput = screen.getByLabelText('自由正文')
      fireEvent.change(bodyInput, { target: { value: '本机修改后的 B组正文内容' } })
      await user.click(screen.getByTestId('save-record-btn'))

      const conflictPanel = (await screen.findByTestId('version-conflict-three-way')).closest(
        '[data-conflict-panel="version-conflict"]',
      ) as HTMLElement
      expect(conflictPanel).not.toBeNull()
      // Local edit preserved
      expect((screen.getByLabelText('自由正文') as HTMLTextAreaElement).value).toBe(
        '本机修改后的 B组正文内容',
      )

      onSaveRecord.mockResolvedValueOnce({
        ...DEFAULT_HARNESS_RECORD_E018,
        version: 4,
        body: '本机修改后的 B组正文内容',
      })
      await user.click(
        within(conflictPanel).getByRole('button', { name: '保留本机修改并基于最新版保存' }),
      )

      await waitFor(() => {
        expect(onSaveRecord).toHaveBeenCalledTimes(2)
      })
      const keepPatch = onSaveRecord.mock.calls[1]?.[0]
      assertValidPatchRecord(keepPatch)
      expect(keepPatch.baseVersion).toBe(3)
      expect(keepPatch.reason).toContain('v3')
      expect(keepPatch.changes.body).toBe('本机修改后的 B组正文内容')
      expect(onResolveVersionConflict).toHaveBeenCalledWith(
        expect.objectContaining({
          strategy: 'keep_local',
          currentVersion: 3,
        }),
      )
      cleanup()
    }

    // 3) merge_fields -> per-field toggle & editable preview, submits valid PatchRecord with baseVersion: 3
    {
      const { user, onSaveRecord, onResolveVersionConflict } = renderDetail({
        versionConflict: DEFAULT_HARNESS_VERSION_CONFLICT,
      })

      // Local edits body while server edited body, result, observation, filing
      fireEvent.change(screen.getByLabelText('自由正文'), {
        target: { value: '本机补充的现场记录' },
      })

      const conflictPanel = document.querySelector(
        '[data-conflict-panel="version-conflict"]',
      ) as HTMLElement
      await user.click(
        within(conflictPanel).getByRole('button', { name: '逐字段合并后保存' }),
      )

      // Toggle 'body' preview manually to combine both sides
      const bodyPreview = within(conflictPanel).getByLabelText(
        '合并结果预览（自由正文，可继续手动微调）',
      )
      fireEvent.change(bodyPreview, {
        target: { value: '本机补充的现场记录 + 电脑端参比电极校准偏差 +4 mV' },
      })

      // Keep server's observation and select server's result
      const resultCard = conflictPanel.querySelector('[data-diff-field="section:result"]') as HTMLElement
      await user.click(within(resultCard).getByRole('radio', { name: '采用最新' }))

      await user.click(within(conflictPanel).getByRole('button', { name: '确认合并并保存' }))

      expect(onSaveRecord).toHaveBeenCalledTimes(1)
      const mergedPatch = onSaveRecord.mock.calls[0]?.[0]
      assertValidPatchRecord(mergedPatch)
      expect(mergedPatch.baseVersion).toBe(3)
      expect(mergedPatch.changes.body).toBe(
        '本机补充的现场记录 + 电脑端参比电极校准偏差 +4 mV',
      )
      // Since result chose server, result should NOT be overwritten in minimal patch
      expect(mergedPatch.changes.sections?.result).toBeUndefined()
      expect(onResolveVersionConflict).toHaveBeenCalledWith(
        expect.objectContaining({
          strategy: 'merge_fields',
          currentVersion: 3,
        }),
      )
      cleanup()
    }

    // 4) save_as_new -> builds strictly closed CreateRecord passing Ajv createRecord schema
    {
      const { user, onSaveAsNewRecord, onResolveVersionConflict } = renderDetail({
        versionConflict: DEFAULT_HARNESS_VERSION_CONFLICT,
      })

      fireEvent.change(screen.getByLabelText('自由正文'), {
        target: { value: '需要独立保留的新实验草稿' },
      })

      const conflictPanel = document.querySelector(
        '[data-conflict-panel="version-conflict"]',
      ) as HTMLElement
      await user.click(within(conflictPanel).getByRole('button', { name: '另存为新记录' }))

      expect(onSaveAsNewRecord).toHaveBeenCalledTimes(1)
      const createPayload = onSaveAsNewRecord.mock.calls[0]?.[0]
      assertValidCreateRecord(createPayload)
      expect(createPayload.kind).toBe('experiment')
      expect(createPayload.body).toBe('需要独立保留的新实验草稿')
      expect(createPayload.sourceRefs).toEqual(DEFAULT_HARNESS_RECORD_E018.sourceRefs)
      expect('recordId' in createPayload).toBe(false)
      expect('version' in createPayload).toBe(false)
      expect(onResolveVersionConflict).toHaveBeenCalledWith({
        strategy: 'save_as_new',
        createPayload,
      })
    }
  })

  test('malformed VERSION_CONFLICT without valid currentVersion or current NEVER fabricates baseVersion + 1, preserves local input, disables version-guessing saves, and offers reload/save-as', async () => {
    const { user, onSaveRecord, onReloadRecord, onSaveAsNewRecord } = renderDetail()
    onSaveRecord.mockRejectedValueOnce({
      code: 'VERSION_CONFLICT',
      details: {
        targetId: DEFAULT_HARNESS_RECORD_E018.recordId,
        baseVersion: 2,
        // Missing currentVersion and current snapshot!
      },
    })

    const bodyInput = screen.getByLabelText('自由正文') as HTMLTextAreaElement
    fireEvent.change(bodyInput, { target: { value: '不可丢失的本机实验草稿内容' } })
    await user.click(screen.getByTestId('save-record-btn'))

    const malformed = await screen.findByTestId('version-conflict-malformed')
    expect(malformed.textContent).toContain('不会猜测或伪造版本号')
    // Must NEVER fabricate v3!
    expect(malformed.textContent).not.toContain('v3')
    // Local input fully preserved!
    expect(bodyInput.value).toBe('不可丢失的本机实验草稿内容')

    // Version-guessing actions disabled
    expect(
      within(malformed).getByRole('button', { name: /采用服务器最新版/ }),
    ).toHaveProperty('disabled', true)
    expect(
      within(malformed).getByRole('button', { name: /保留本机并基于最新版保存/ }),
    ).toHaveProperty('disabled', true)

    // Reload & save-as-new work cleanly
    await user.click(within(malformed).getByRole('button', { name: '重新载入最新记录' }))
    expect(onReloadRecord).toHaveBeenCalledTimes(1)

    await user.click(within(malformed).getByRole('button', { name: '另存为新记录' }))
    expect(onSaveAsNewRecord).toHaveBeenCalledTimes(1)
    const payload = onSaveAsNewRecord.mock.calls[0]?.[0]
    assertValidCreateRecord(payload)
    expect(payload.body).toBe('不可丢失的本机实验草稿内容')

    // Also test pure inspector rejects currentVersion < baseVersion
    const badLower: VersionConflictState = {
      targetId: DEFAULT_HARNESS_RECORD_E018.recordId,
      baseVersion: 4,
      currentVersion: 3,
      current: DEFAULT_HARNESS_VERSION_CONFLICT.current,
    }
    const inspected = inspectVersionConflict(badLower)
    expect(inspected?.valid).toBe(false)
    expect(
      extractVersionConflictFromError(
        { code: 'VERSION_CONFLICT', details: { baseVersion: 2 } },
        'id-1',
        2,
      )?.currentVersion,
    ).toBeNull()
  })
})

describe('RecordDetailView — STRICT Separation between VERSION_CONFLICT and Scientific Domain Claim Disputes', () => {
  test('resolving or deferring a domain claim dispute NEVER dismisses active VERSION_CONFLICT, and resolving VERSION_CONFLICT NEVER clears open domain disputes; preserves all sourceRefs', async () => {
    const { user, onResolveDispute, onResolveVersionConflict } = renderDetail({
      versionConflict: DEFAULT_HARNESS_VERSION_CONFLICT,
      disputes: DEFAULT_HARNESS_DISPUTES,
    })

    // Both panels coexist as completely independent landmarks
    const conflictPanel = document.querySelector(
      '[data-conflict-panel="version-conflict"]',
    ) as HTMLElement
    const disputePanel = document.querySelector(
      '[data-dispute-panel="claim-dispute"]',
    ) as HTMLElement
    expect(conflictPanel).not.toBeNull()
    expect(disputePanel).not.toBeNull()
    expect(disputePanel.textContent).toContain(
      '说法争议记录不同来源的科学分歧；未决争议项不参与汇总比较，保留各方原文依据，绝不静默覆盖。',
    )

    // 1. Defer dispute -> conflict panel stays completely untouched!
    await user.click(within(disputePanel).getByRole('radio', { name: '稍后核对' }))
    await user.click(within(disputePanel).getByRole('button', { name: '标记为稍后核对' }))

    expect(onResolveDispute).toHaveBeenCalledTimes(1)
    const deferCall = onResolveDispute.mock.calls[0]?.[0]
    expect(deferCall?.action).toBe('defer')
    expect(deferCall?.preservedSourceRefs).toHaveLength(2)
    // VERSION_CONFLICT still present!
    expect(document.querySelector('[data-conflict-panel="version-conflict"]')).not.toBeNull()

    // 2. Choose position requires mandatory audit reason
    await user.click(within(disputePanel).getByRole('radio', { name: '按某方依据核准' }))
    await user.click(within(disputePanel).getByRole('button', { name: '确认提交核准' }))
    expect(onResolveDispute).toHaveBeenCalledTimes(1) // blocked without reason!

    await user.click(
      within(disputePanel).getByRole('radio', { name: /来源 B：电化学工作站导出日志/ }),
    )
    await user.type(
      within(disputePanel).getByLabelText('核准理由（必填，用于审计留痕）'),
      '以工作站导出原始方法头电位为准，手写记录保留对照',
    )
    await user.click(within(disputePanel).getByRole('button', { name: '确认提交核准' }))

    expect(onResolveDispute).toHaveBeenCalledTimes(2)
    expect(onResolveDispute.mock.calls[1]?.[0]).toEqual({
      disputeId: 'dispute-b-potential',
      action: 'choose_position',
      positionId: 'pos-workstation',
      resolvedValue: '-1.50 V',
      reason: '以工作站导出原始方法头电位为准，手写记录保留对照',
      preservedSourceRefs: [
        DEFAULT_HARNESS_DISPUTES[0]!.positions[0]!.sourceRef,
        DEFAULT_HARNESS_DISPUTES[0]!.positions[1]!.sourceRef,
      ],
    })
    // VERSION_CONFLICT STILL intact after dispute submission!
    expect(document.querySelector('[data-conflict-panel="version-conflict"]')).not.toBeNull()

    // 3. Manual value resolution also works & preserves all sourceRefs
    await user.click(within(disputePanel).getByRole('radio', { name: '手动录入核准值' }))
    await user.type(within(disputePanel).getByLabelText('手动核准值'), '-1.45 V（复测校正）')
    await user.click(within(disputePanel).getByRole('button', { name: '确认提交核准' }))
    expect(onResolveDispute).toHaveBeenCalledTimes(3)
    expect(onResolveDispute.mock.calls[2]?.[0]).toEqual(
      expect.objectContaining({
        action: 'manual_value',
        resolvedValue: '-1.45 V（复测校正）',
      }),
    )
    expect(onResolveDispute.mock.calls[2]?.[0]?.preservedSourceRefs).toHaveLength(2)

    // 4. Now resolve VERSION_CONFLICT via adopt_server -> open domain dispute panel remains intact!
    await user.click(within(conflictPanel).getByRole('button', { name: '采用服务器最新版' }))
    expect(onResolveVersionConflict).toHaveBeenCalledWith({
      strategy: 'adopt_server',
      currentVersion: 3,
    })
    expect(document.querySelector('[data-conflict-panel="version-conflict"]')).toBeNull()
    // Domain dispute panel & both source positions still completely present and unmutated!
    const disputeAfter = document.querySelector('[data-dispute-panel="claim-dispute"]')!
    expect(disputeAfter).not.toBeNull()
    expect(disputeAfter.textContent).toContain('-1.40 V')
    expect(disputeAfter.textContent).toContain('-1.50 V')
  })
})

describe('RecordDetailView — Identity Isolation, Monotonic Version Floor, Omitted Callbacks & Zero Echo', () => {
  test('anti-collision recordIdentity synchronously hard-resets dirty draft, conflicts, errors and dialogs on switch', async () => {
    expect(buildRecordIdentity('a', 'b::1')).not.toBe(buildRecordIdentity('a::b', '1'))
    expect(buildRecordIdentity(1, 'rec')).not.toBe(buildRecordIdentity('1', 'rec'))

    const recordA: RecordDetail = {
      ...DEFAULT_HARNESS_RECORD_E018,
      recordId: 'b::1',
      body: '记录 A 初始正文',
    }
    const recordB: RecordDetail = {
      ...DEFAULT_HARNESS_RECORD_E018,
      recordId: '1',
      body: '记录 B 初始正文',
    }

    const { rerender, onSaveRecord } = renderDetail({
      record: recordA,
      recordKey: 'a',
      versionConflict: {
        ...DEFAULT_HARNESS_VERSION_CONFLICT,
        targetId: 'b::1',
      },
    })

    // Dirty Record A and verify conflict panel visible
    fireEvent.change(screen.getByLabelText('自由正文'), { target: { value: '记录 A 未保存机密草稿' } })
    expect(document.querySelector('[data-conflict-panel="version-conflict"]')).not.toBeNull()

    // Switch to ('a::b', '1') — collides if joined by '::', MUST hard-reset synchronously!
    rerender(
      <StrictMode>
        <RecordDetailView
          record={recordB}
          recordKey="a::b"
          onSaveRecord={onSaveRecord}
        />
      </StrictMode>,
    )

    expect((screen.getByLabelText('自由正文') as HTMLTextAreaElement).value).toBe('记录 B 初始正文')
    expect(document.querySelector('[data-conflict-panel="version-conflict"]')).toBeNull()
  })

  test('enforces monotonic version floor (v3 ignores late v2) and preserves dirty edits on same-version peripheral refresh', async () => {
    const v3Record: RecordDetail = {
      ...DEFAULT_HARNESS_RECORD_E018,
      version: 3,
      body: '服务器 v3 正文',
    }
    const staleV2Record: RecordDetail = {
      ...DEFAULT_HARNESS_RECORD_E018,
      version: 2,
      body: '过期 v2 正文',
    }

    const { rerender, onSaveRecord } = renderDetail({
      record: v3Record,
      recordKey: 'rec-mono',
    })

    expect(screen.getByTestId('record-detail-view').getAttribute('data-record-version')).toBe('3')

    // Late lower-version v2 arrives -> strictly ignored!
    rerender(
      <StrictMode>
        <RecordDetailView
          record={staleV2Record}
          recordKey="rec-mono"
          onSaveRecord={onSaveRecord}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('record-detail-view').getAttribute('data-record-version')).toBe('3')
    expect((screen.getByLabelText('自由正文') as HTMLTextAreaElement).value).toBe('服务器 v3 正文')

    // User edits body (dirty), then same-version v3 peripheral refresh arrives (e.g. new timestamp/event)
    fireEvent.change(screen.getByLabelText('自由正文'), {
      target: { value: '用户在 v3 上的未保存修改' },
    })

    const refreshedV3: RecordDetail = {
      ...v3Record,
      modifiedAt: '2026-04-13T18:00:00Z',
    }
    rerender(
      <StrictMode>
        <RecordDetailView
          record={refreshedV3}
          recordKey="rec-mono"
          onSaveRecord={onSaveRecord}
        />
      </StrictMode>,
    )

    // Dirty edits strictly preserved + non-destructive refresh notice displayed!
    expect((screen.getByLabelText('自由正文') as HTMLTextAreaElement).value).toBe(
      '用户在 v3 上的未保存修改',
    )
    expect(screen.getByTestId('detail-refresh-notice').textContent).toContain(
      '本机未保存修改已完整保留',
    )
  })

  test('disables save/save-as/restore/dispute honestly when callbacks are omitted and never echoes raw errors, URLs, paths, or tokens', async () => {
    // Omitted callbacks -> honest disabled state, never faking saved
    const { unmount } = render(
      <StrictMode>
        <RecordDetailView
          record={DEFAULT_HARNESS_RECORD_E018}
          sources={DEFAULT_HARNESS_SOURCES}
          revisions={DEFAULT_HARNESS_REVISIONS}
          disputes={DEFAULT_HARNESS_DISPUTES}
          versionConflict={DEFAULT_HARNESS_VERSION_CONFLICT}
        />
      </StrictMode>,
    )

    expect(screen.getByTestId('no-save-service-notice').textContent).toContain(
      '未接入保存服务，当前修改仅暂留在视图内',
    )
    expect(screen.getByTestId('save-record-btn')).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: '另存为新记录' })).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: '恢复到此版本 v1' })).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: '确认提交核准' })).toHaveProperty('disabled', true)
    unmount()

    // Zero raw error echo for URLs, file paths, bearer tokens, SQL
    const leakyError = new Error(
      'POST https://internal.lab.local/api/records failed Bearer secret_token_xyz C:\\Users\\admin\\db.sql',
    )
    const mapped = mapDetailError(leakyError, 'save')
    expect(mapped.message).not.toContain('https://')
    expect(mapped.message).not.toContain('Bearer')
    expect(mapped.message).not.toContain('secret_token_xyz')
    expect(mapped.message).not.toContain('C:\\Users')

    const { user, onSaveRecord } = renderDetail()
    onSaveRecord.mockRejectedValueOnce(leakyError)
    fireEvent.change(screen.getByLabelText('自由正文'), { target: { value: '触发未知错误测试' } })
    await user.click(screen.getByTestId('save-record-btn'))

    const errBanner = await screen.findByTestId('detail-save-error')
    expect(errBanner.textContent).not.toContain('internal.lab.local')
    expect(errBanner.textContent).not.toContain('secret_token_xyz')
    expect(errBanner.textContent).not.toContain('db.sql')
  })

  test('guards against late-resolving save promise after switching record identity', async () => {
    let resolveSave!: (value: RecordDetail) => void
    const slowSave = vi.fn(
      () =>
        new Promise<RecordDetail>((resolve) => {
          resolveSave = resolve
        }),
    )

    function Wrapper() {
      const [isFirst, setIsFirst] = useState(true)
      return (
        <>
          <button type="button" onClick={() => setIsFirst(false)}>
            切换记录
          </button>
          <RecordDetailView
            record={isFirst ? DEFAULT_HARNESS_RECORD_E018 : DEFAULT_HARNESS_RECORD_R004}
            recordKey={isFirst ? 'k-1' : 'k-2'}
            onSaveRecord={slowSave}
          />
        </>
      )
    }

    const user = userEvent.setup()
    render(
      <StrictMode>
        <Wrapper />
      </StrictMode>,
    )

    fireEvent.change(screen.getByLabelText('自由正文'), { target: { value: '旧记录慢保存' } })
    await user.click(screen.getByTestId('save-record-btn'))
    expect(slowSave).toHaveBeenCalledTimes(1)

    // Switch record before slow save resolves
    await user.click(screen.getByRole('button', { name: '切换记录' }))
    expect((screen.getByLabelText('自由正文') as HTMLTextAreaElement).value).toBe(
      DEFAULT_HARNESS_RECORD_R004.body,
    )

    // Now resolve the stale save from Record 1 -> MUST NOT leak into Record 2!
    await act(async () => {
      resolveSave({
        ...DEFAULT_HARNESS_RECORD_E018,
        version: 9,
        body: '过期慢响应内容',
      })
    })

    expect((screen.getByLabelText('自由正文') as HTMLTextAreaElement).value).toBe(
      DEFAULT_HARNESS_RECORD_R004.body,
    )
    expect(screen.queryByTestId('detail-save-notice')).toBeNull()
  })

  test('harness mounts cleanly under StrictMode with zero network requests and supports conflict/dispute flows', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const container = document.createElement('div')
    document.body.appendChild(container)

    const mounted = mountRecordDetailHarness(container)
    try {
      await waitFor(() => {
        expect(screen.getByTestId('record-detail-view')).toBeTruthy()
      })
      const user = userEvent.setup()

      await user.click(screen.getByRole('button', { name: '注入三方版本冲突' }))
      expect(document.querySelector('[data-conflict-panel="version-conflict"]')).not.toBeNull()
      expect(document.querySelector('[data-dispute-panel="claim-dispute"]')).not.toBeNull()

      await user.click(screen.getByRole('button', { name: '切换至 R-004（预约）' }))
      expect(screen.getByTestId('detail-non-runnable-notice').textContent).toContain(
        '此类型不计入独立运行次数',
      )
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      mounted.unmount()
      container.remove()
    }
  })

  test('pure buildRecordPatch omits unchanged fields and validates against Ajv patchRecord schema', () => {
    const res = buildRecordPatch(
      DEFAULT_HARNESS_RECORD_E018,
      {
        body: DEFAULT_HARNESS_RECORD_E018.body,
        sections: {
          purpose: DEFAULT_HARNESS_RECORD_E018.sections.purpose ?? '',
          plan: '',
          procedure: '',
          observation: '',
          materials: '',
          result: DEFAULT_HARNESS_RECORD_E018.sections.result ?? '',
          interpretation: '',
          todo: '复测 BET 比表面积',
        },
        execution: DEFAULT_HARNESS_RECORD_E018.execution,
        confirmExecution: false,
        occurred: {
          precision: 'minute',
          localDate: '2026-04-12',
          localTime: '22:15',
          zone: 'Asia/Shanghai',
        },
        filing: DEFAULT_HARNESS_RECORD_E018.filing,
      },
      { reason: '补充后续待办' },
    )
    expect(res.ok).toBe(true)
    if (res.ok) {
      assertValidPatchRecord(res.patch)
      expect(res.patch).toEqual({
        baseVersion: 2,
        reason: '补充后续待办',
        changes: {
          sections: { todo: '复测 BET 比表面积' },
        },
      })
    }

    // Dispute type sanity
    const dispute: DomainClaimDispute = DEFAULT_HARNESS_DISPUTES[0]!
    expect(dispute.positions.length).toBe(2)
  })

  test('supports 清空 and 收起 on optional modules and rejects >4096 code point audit reasons', async () => {
    const { user, onSaveRecord } = renderDetail()

    // Collapse non-empty 'purpose' -> preserves content with '展开 实验目的（已填写）' chip
    await user.click(screen.getByRole('button', { name: '收起实验目的' }))
    expect(screen.queryByLabelText('实验目的')).toBeNull()
    const reopenChip = screen.getByRole('button', { name: '展开 实验目的（已填写）' })
    await user.click(reopenChip)
    expect((screen.getByLabelText('实验目的') as HTMLTextAreaElement).value).toBe(
      DEFAULT_HARNESS_RECORD_E018.sections.purpose,
    )

    // Clear 'purpose' -> emits minimal PatchRecord with sections: { purpose: '' }
    await user.click(screen.getByRole('button', { name: '清空实验目的' }))
    expect((screen.getByLabelText('实验目的') as HTMLTextAreaElement).value).toBe('')

    // Over-length reason (> 4096 code points) blocked
    fireEvent.change(screen.getByLabelText('修订说明（可选）'), {
      target: { value: '说'.repeat(4097) },
    })
    await user.click(screen.getByTestId('save-record-btn'))
    expect(onSaveRecord).not.toHaveBeenCalled()

    // Valid reason succeeds and passes Ajv
    fireEvent.change(screen.getByLabelText('修订说明（可选）'), {
      target: { value: '清空旧实验目的' },
    })
    await user.click(screen.getByTestId('save-record-btn'))
    expect(onSaveRecord).toHaveBeenCalledTimes(1)
    const patch = onSaveRecord.mock.calls[0]?.[0]
    assertValidPatchRecord(patch)
    expect(patch).toEqual({
      baseVersion: 2,
      reason: '清空旧实验目的',
      changes: {
        sections: { purpose: '' },
      },
    })
  })
})

describe('RecordDetailView — Adversarial Audit Regressions (P0/P1/P2)', () => {
  test('[P0-1] concurrent remote v2 arriving while v1 save is in-flight preserves dirty draft, locks inputs while saving, and does NOT swallow VERSION_CONFLICT', async () => {
    let rejectSave!: (reason: unknown) => void
    const onSaveRecord = vi.fn(
      () =>
        new Promise<RecordDetail>((_resolve, reject) => {
          rejectSave = reject
        }),
    )

    const v1Record: RecordDetail = {
      ...DEFAULT_HARNESS_RECORD_E018,
      version: 1,
      body: 'v1 初始正文',
    }
    const remoteV2Record: RecordDetail = {
      ...DEFAULT_HARNESS_RECORD_E018,
      version: 2,
      body: '其他设备保存的 v2 正文',
    }

    function Harness() {
      const [rec, setRec] = useState<RecordDetail>(v1Record)
      return (
        <>
          <button type="button" onClick={() => setRec(remoteV2Record)}>
            推送并发远端 v2
          </button>
          <RecordDetailView record={rec} recordKey="p0-1-race" onSaveRecord={onSaveRecord} />
        </>
      )
    }

    const user = userEvent.setup()
    render(
      <StrictMode>
        <Harness />
      </StrictMode>,
    )

    const bodyInput = screen.getByLabelText('自由正文') as HTMLTextAreaElement
    fireEvent.change(bodyInput, { target: { value: '本机正在保存的修改' } })
    await user.click(screen.getByTestId('save-record-btn'))
    expect(onSaveRecord).toHaveBeenCalledTimes(1)

    // Mid-flight typing protection: inputs are readOnly/disabled while saving === true
    expect(bodyInput.readOnly).toBe(true)
    expect((screen.getByLabelText('执行状态') as HTMLSelectElement).disabled).toBe(true)
    expect((screen.getByLabelText('归档状态') as HTMLSelectElement).disabled).toBe(true)
    fireEvent.change(bodyInput, { target: { value: '飞行途中试图篡改正文' } })
    expect(bodyInput.value).toBe('本机正在保存的修改')

    // Concurrent remote v2 arrives before v1 save settles
    await user.click(screen.getByRole('button', { name: '推送并发远端 v2' }))

    // Dirty local edit MUST NOT be overwritten by remote v2!
    expect(bodyInput.value).toBe('本机正在保存的修改')
    expect(screen.getByTestId('detail-refresh-notice').textContent).toContain('v2')

    // Now v1 save rejects with VERSION_CONFLICT (baseVersion: 1, currentVersion: 2)
    await act(async () => {
      rejectSave({
        code: 'VERSION_CONFLICT',
        details: {
          targetId: v1Record.recordId,
          baseVersion: 1,
          currentVersion: 2,
          base: {
            body: v1Record.body,
            sections: { ...v1Record.sections },
            execution: v1Record.execution,
            occurred: { ...v1Record.occurred },
            filing: v1Record.filing,
          },
          current: {
            body: remoteV2Record.body,
            sections: { ...remoteV2Record.sections },
            execution: remoteV2Record.execution,
            occurred: { ...remoteV2Record.occurred },
            filing: remoteV2Record.filing,
          },
        },
      })
    })

    // Conflict MUST NOT be swallowed; three-way diff renders and local draft remains intact!
    const conflictPanel = await screen.findByTestId('version-conflict-three-way')
    expect(conflictPanel.textContent).toContain('其他设备保存的 v2 正文')
    expect(bodyInput.value).toBe('本机正在保存的修改')
    expect(bodyInput.readOnly).toBe(false)
  })

  test('[P0-1] void-returning save + matching v3 prop (both post-resolve and pre-resolve) adopts cleanly without bogus refresh banner', async () => {
    // 1) Post-void-resolve host update
    {
      const onSaveRecord = vi.fn(async () => {
        // Intentionally returns void; host updates record prop after resolve.
      })

      function PostResolveHarness() {
        const [rec, setRec] = useState<RecordDetail>(DEFAULT_HARNESS_RECORD_E018)
        return (
          <>
            <button
              type="button"
              onClick={() =>
                setRec({
                  ...DEFAULT_HARNESS_RECORD_E018,
                  version: 3,
                  body: 'void 保存后的匹配正文',
                })
              }
            >
              推送匹配 v3
            </button>
            <RecordDetailView record={rec} recordKey="void-post" onSaveRecord={onSaveRecord} />
          </>
        )
      }

      const user = userEvent.setup()
      render(
        <StrictMode>
          <PostResolveHarness />
        </StrictMode>,
      )

      fireEvent.change(screen.getByLabelText('自由正文'), {
        target: { value: 'void 保存后的匹配正文' },
      })
      await user.click(screen.getByTestId('save-record-btn'))
      await waitFor(() => {
        expect(screen.getByTestId('detail-save-notice')).toBeTruthy()
      })

      await user.click(screen.getByRole('button', { name: '推送匹配 v3' }))

      expect(screen.getByTestId('record-detail-view').getAttribute('data-record-version')).toBe('3')
      expect(screen.queryByTestId('detail-refresh-notice')).toBeNull()
      expect((screen.getByLabelText('自由正文') as HTMLTextAreaElement).value).toBe(
        'void 保存后的匹配正文',
      )
      cleanup()
    }

    // 2) Pre-resolve host update while async void save is still pending
    {
      let resolveSave!: () => void
      const onSaveRecord = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveSave = resolve
          }),
      )

      function PreResolveHarness() {
        const [rec, setRec] = useState<RecordDetail>(DEFAULT_HARNESS_RECORD_E018)
        return (
          <>
            <button
              type="button"
              onClick={() =>
                setRec({
                  ...DEFAULT_HARNESS_RECORD_E018,
                  version: 3,
                  body: 'pre-resolve 匹配正文',
                })
              }
            >
              提前推送匹配 v3
            </button>
            <RecordDetailView record={rec} recordKey="void-pre" onSaveRecord={onSaveRecord} />
          </>
        )
      }

      const user = userEvent.setup()
      render(
        <StrictMode>
          <PreResolveHarness />
        </StrictMode>,
      )

      fireEvent.change(screen.getByLabelText('自由正文'), {
        target: { value: 'pre-resolve 匹配正文' },
      })
      await user.click(screen.getByTestId('save-record-btn'))
      await user.click(screen.getByRole('button', { name: '提前推送匹配 v3' }))

      await act(async () => {
        resolveSave()
      })

      expect(screen.getByTestId('record-detail-view').getAttribute('data-record-version')).toBe('3')
      expect(screen.queryByTestId('detail-refresh-notice')).toBeNull()
      expect((screen.getByLabelText('自由正文') as HTMLTextAreaElement).readOnly).toBe(false)
    }
  })

  test('[P0-1] concurrent host prop version bump while restore or dispute is in-flight does NOT deadlock busy state', async () => {
    let resolveDispute!: () => void
    let resolveRestore!: (val: RecordDetail) => void
    const onResolveDispute = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveDispute = resolve
        }),
    )
    const onRestoreRevision = vi.fn(
      () =>
        new Promise<RecordDetail>((resolve) => {
          resolveRestore = resolve
        }),
    )

    function ConcurrentHarness() {
      const [rec, setRec] = useState<RecordDetail>(DEFAULT_HARNESS_RECORD_E018)
      return (
        <>
          <button
            type="button"
            onClick={() =>
              setRec({
                ...DEFAULT_HARNESS_RECORD_E018,
                version: 3,
                body: '并发推送的 v3',
              })
            }
          >
            推送 v3
          </button>
          <RecordDetailView
            record={rec}
            recordKey="no-deadlock"
            revisions={DEFAULT_HARNESS_REVISIONS}
            disputes={DEFAULT_HARNESS_DISPUTES}
            onResolveDispute={onResolveDispute}
            onRestoreRevision={onRestoreRevision}
          />
        </>
      )
    }

    const user = userEvent.setup()
    render(
      <StrictMode>
        <ConcurrentHarness />
      </StrictMode>,
    )

    // Start in-flight dispute submission
    const disputePanel = document.querySelector('[data-dispute-panel="claim-dispute"]') as HTMLElement
    await user.click(within(disputePanel).getByRole('radio', { name: '稍后核对' }))
    await user.click(within(disputePanel).getByRole('button', { name: '标记为稍后核对' }))
    expect(onResolveDispute).toHaveBeenCalledTimes(1)

    // Start in-flight restore submission (baseVersion: 2 -> expected version: 3)
    await user.click(screen.getByRole('button', { name: '恢复到此版本 v1' }))
    await user.type(
      screen.getByLabelText('恢复原因（必填，1 至 4096 个字符）'),
      '并发期间执行历史版本恢复',
    )
    await user.click(screen.getByRole('button', { name: '确认恢复此版本' }))
    expect(onRestoreRevision).toHaveBeenCalledTimes(1)

    // Host prop bumps version from v2 -> v3 while BOTH dispute & restore are in-flight
    await user.click(screen.getByRole('button', { name: '推送 v3' }))
    expect(screen.getByTestId('record-detail-view').getAttribute('data-record-version')).toBe('3')

    // Resolve both promises -> neither must deadlock!
    await act(async () => {
      resolveDispute()
      resolveRestore({
        ...DEFAULT_HARNESS_RECORD_E018,
        version: 3,
        revisionId: '30000000-0000-4000-a000-000000000003',
        body: '已恢复的 v1 正文',
      })
    })

    // Both settled cleanly: dispute notice shown, submit re-enabled, restore dialog closed, restored v3 loaded
    expect(screen.getByTestId('dispute-notice')).toBeTruthy()
    expect(
      within(disputePanel).getByRole('button', { name: '标记为稍后核对' }),
    ).toHaveProperty('disabled', false)
    expect(screen.queryByRole('button', { name: '确认恢复此版本' })).toBeNull()
    expect(screen.getByTestId('record-detail-view').getAttribute('data-record-version')).toBe('3')
    expect((screen.getByLabelText('自由正文') as HTMLTextAreaElement).value).toBe('已恢复的 v1 正文')
  })

  test('[P0-3] seals maxSeenVersion monotonic downgrade holes across stale conflict props, stale async responses, and clears superseded pendingRemote', async () => {
    // 1) Stale versionConflict prop (currentVersion: 3 < committedRecord.version: 4) is ignored/dismissed
    {
      const v4Record: RecordDetail = {
        ...DEFAULT_HARNESS_RECORD_E018,
        version: 4,
        body: '已是最新 v4 正文',
      }
      renderDetail({
        record: v4Record,
        versionConflict: DEFAULT_HARNESS_VERSION_CONFLICT, // currentVersion: 3
      })
      expect(document.querySelector('[data-conflict-panel="version-conflict"]')).toBeNull()
      expect(screen.getByTestId('record-detail-view').getAttribute('data-record-version')).toBe('4')
      cleanup()
    }

    // 2) Stale async save response returning v2 after v3 arrived must NOT downgrade maxSeenVersion or clear v3 pendingRemote,
    //    and subsequent conflict resolution saving v4 (baseVersion: 3 -> v4) clears superseded v3 pendingRemote!
    {
      let resolveStaleSave!: (val: RecordDetail) => void
      const onSaveRecord = vi
        .fn<NonNullable<RecordDetailViewProps['onSaveRecord']>>()
        .mockImplementationOnce(
          () =>
            new Promise<RecordDetail>((resolve) => {
              resolveStaleSave = resolve
            }),
        )
        .mockRejectedValueOnce({
          code: 'VERSION_CONFLICT',
          details: DEFAULT_HARNESS_VERSION_CONFLICT,
        })
        .mockResolvedValueOnce({
          ...DEFAULT_HARNESS_RECORD_E018,
          version: 4,
          body: '本地草稿 A',
        })

      function MonotonicHarness() {
        const [rec, setRec] = useState<RecordDetail>(DEFAULT_HARNESS_RECORD_E018)
        return (
          <>
            <button
              type="button"
              onClick={() =>
                setRec({
                  ...DEFAULT_HARNESS_RECORD_E018,
                  version: 3,
                  body: '服务器远端 v3',
                })
              }
            >
              远端推送 v3
            </button>
            <RecordDetailView record={rec} recordKey="mono-seal" onSaveRecord={onSaveRecord} />
          </>
        )
      }

      const user = userEvent.setup()
      render(
        <StrictMode>
          <MonotonicHarness />
        </StrictMode>,
      )

      fireEvent.change(screen.getByLabelText('自由正文'), { target: { value: '本地草稿 A' } })
      await user.click(screen.getByTestId('save-record-btn'))

      // Remote v3 arrives while save is pending -> maxSeenVersionRef advances to 3, pendingRemote = v3
      await user.click(screen.getByRole('button', { name: '远端推送 v3' }))
      expect(screen.getByTestId('detail-refresh-notice').textContent).toContain('v3')

      // Stale save resolves with v2 (< expected v3 and < maxSeenVersionRef 3) -> MUST be rejected, pendingRemote v3 preserved!
      await act(async () => {
        resolveStaleSave({
          ...DEFAULT_HARNESS_RECORD_E018,
          version: 2,
          body: '陈旧响应 v2',
        })
      })
      expect((screen.getByLabelText('自由正文') as HTMLTextAreaElement).value).toBe('本地草稿 A')
      expect(screen.getByTestId('detail-refresh-notice').textContent).toContain('v3')
      expect(screen.getByTestId('detail-save-error')).toBeTruthy()

      // Next save triggers VERSION_CONFLICT (currentVersion: 3); resolving via keep_local (baseVersion: 3 -> v4) adopts v4 AND clears pendingRemote!
      await user.click(screen.getByTestId('save-record-btn'))
      const conflictPanel = await screen.findByTestId('version-conflict-three-way')
      await user.click(
        within(conflictPanel).getByRole('button', { name: '保留本机修改并基于最新版保存' }),
      )
      await waitFor(() => {
        expect(screen.getByTestId('record-detail-view').getAttribute('data-record-version')).toBe('4')
      })
      expect(screen.queryByTestId('detail-refresh-notice')).toBeNull()
    }
  })

  test('[P1-1] buildCreateRecordFromDraft enforces confirmExecution honesty and never fabricates confirmExecution: true', () => {
    const plannedDraft = createRecordDraft(DEFAULT_HARNESS_RECORD_E018)
    plannedDraft.execution = 'running'
    plannedDraft.confirmExecution = false

    const blocked = buildCreateRecordFromDraft(DEFAULT_HARNESS_RECORD_E018, plannedDraft)
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) {
      expect(blocked.issues.some((i) => i.code === 'CONFIRM_EXECUTION_REQUIRED')).toBe(true)
    }

    // Explicit user confirmation passes & validates against Ajv createRecord schema
    plannedDraft.confirmExecution = true
    const confirmed = buildCreateRecordFromDraft(DEFAULT_HARNESS_RECORD_E018, plannedDraft)
    expect(confirmed.ok).toBe(true)
    if (confirmed.ok) {
      assertValidCreateRecord(confirmed.payload)
      expect(confirmed.payload.confirmExecution).toBe(true)
    }

    // Original record already an active counted run does not require re-confirming
    const activeRunRecord: RecordDetail = {
      ...DEFAULT_HARNESS_RECORD_E018,
      execution: 'running',
    }
    const activeDraft = createRecordDraft(activeRunRecord)
    expect(activeDraft.confirmExecution).toBe(false)
    const fromActive = buildCreateRecordFromDraft(activeRunRecord, activeDraft)
    expect(fromActive.ok).toBe(true)
    if (fromActive.ok) {
      assertValidCreateRecord(fromActive.payload)
      expect(fromActive.payload.confirmExecution).toBe(true)
    }
  })

  test('[P1-5] readOnly disables all mutating conflict actions, RecordReceipt syncs version on events & restores, and active conflict blocks event submission', async () => {
    // 1) readOnly disables ALL mutating conflict actions
    {
      const { onSaveRecord, onSaveAsNewRecord, onResolveVersionConflict } = renderDetail({
        readOnly: true,
        versionConflict: DEFAULT_HARNESS_VERSION_CONFLICT,
      })
      const conflictPanel = document.querySelector(
        '[data-conflict-panel="version-conflict"]',
      ) as HTMLElement
      expect(
        within(conflictPanel).getByRole('button', { name: '采用服务器最新版' }),
      ).toHaveProperty('disabled', true)
      expect(
        within(conflictPanel).getByRole('button', { name: '保留本机修改并基于最新版保存' }),
      ).toHaveProperty('disabled', true)
      expect(
        within(conflictPanel).getByRole('button', { name: '逐字段合并后保存' }),
      ).toHaveProperty('disabled', true)
      expect(
        within(conflictPanel).getByRole('button', { name: '另存为新记录' }),
      ).toHaveProperty('disabled', true)
      expect(onSaveRecord).not.toHaveBeenCalled()
      expect(onSaveAsNewRecord).not.toHaveBeenCalled()
      expect(onResolveVersionConflict).not.toHaveBeenCalled()
      cleanup()
    }

    // 2) Active conflict blocks 追加事件
    {
      const { onSaveRecord } = renderDetail({
        versionConflict: DEFAULT_HARNESS_VERSION_CONFLICT,
      })
      const eventsSection = screen.getByTestId('detail-events-section')
      expect(within(eventsSection).getByRole('button', { name: '追加事件' })).toHaveProperty(
        'disabled',
        true,
      )
      expect(eventsSection.textContent).toContain('请先处理冲突后再追加事件')
      expect(onSaveRecord).not.toHaveBeenCalled()
      cleanup()
    }

    // 3) RecordReceipt updates committedRecord.version, revisionId, runId on event;
    //    restore returning full RecordDetail advances to v4 while preserving runId (receipt-only restore locks until reloaded)
    {
      const eventReceipt: RecordReceipt = {
        recordId: DEFAULT_HARNESS_RECORD_E018.recordId,
        version: 3,
        revisionId: '30000000-0000-4000-a000-000000000003',
        runId: '50000000-0000-4000-a000-000000000001',
      }
      const restoredFullV4: RecordDetail = {
        ...DEFAULT_HARNESS_RECORD_E018,
        version: 4,
        revisionId: '30000000-0000-4000-a000-000000000004',
        runId: '50000000-0000-4000-a000-000000000001',
        body: '已恢复的 v1 原始正文',
      }

      const { user, onSaveRecord, onRestoreRevision } = renderDetail()
      onSaveRecord.mockResolvedValueOnce(eventReceipt)
      onRestoreRevision.mockResolvedValueOnce(restoredFullV4)

      const eventsSection = screen.getByTestId('detail-events-section')
      await user.click(within(eventsSection).getByRole('button', { name: '追加事件' }))
      await user.type(within(eventsSection).getByLabelText('事件内容（必填）'), '测试回执同步')
      await user.click(within(eventsSection).getByRole('button', { name: '提交追加事件' }))

      await waitFor(() => {
        expect(screen.getByTestId('record-detail-view').getAttribute('data-record-version')).toBe('3')
      })
      expect(screen.getByTestId('detail-code-badge').textContent).toContain('v3')
      expect(screen.getByText('已计入独立运行')).toBeTruthy()

      // Restore now uses updated baseVersion: 3 and advances to v4 via full RecordDetail while preserving runId!
      await user.click(screen.getByRole('button', { name: '恢复到此版本 v1' }))
      await user.type(
        screen.getByLabelText('恢复原因（必填，1 至 4096 个字符）'),
        '验证恢复版本更新',
      )
      await user.click(screen.getByRole('button', { name: '确认恢复此版本' }))

      await waitFor(() => {
        expect(screen.getByTestId('record-detail-view').getAttribute('data-record-version')).toBe('4')
      })
      expect(onRestoreRevision).toHaveBeenCalledWith(DEFAULT_HARNESS_REVISIONS[0]?.revisionId, {
        baseVersion: 3,
        reason: '验证恢复版本更新',
      })
      expect(screen.getByTestId('detail-code-badge').textContent).toContain('v4')
      expect((screen.getByLabelText('自由正文') as HTMLTextAreaElement).value).toBe(
        '已恢复的 v1 原始正文',
      )
      expect(screen.getByText('已计入独立运行')).toBeTruthy()
    }
  })

  test('[P1-6] occurred precision unknown clears hidden zone in draft & event composer and draftToOccurred skips zone validation/emission', async () => {
    // Pure draftToOccurred ignores invalid/hidden zone when precision === 'unknown'
    const parsedUnknown = draftToOccurred({
      precision: 'unknown',
      localDate: '2026-04-12',
      localTime: '22:15',
      zone: 'Invalid/HiddenZone',
    })
    expect(parsedUnknown).toEqual({
      ok: true,
      occurred: { localDate: null, precision: 'unknown' },
    })

    // Main editor: switching from minute (with Asia/Shanghai) -> unknown clears zone and emits clean Occurred
    const { user, onSaveRecord } = renderDetail()
    await user.click(screen.getByRole('radio', { name: '未知（不推断日期）' }))
    await user.click(screen.getByTestId('save-record-btn'))
    expect(onSaveRecord).toHaveBeenCalledTimes(1)
    const patch = onSaveRecord.mock.calls[0]?.[0]
    assertValidPatchRecord(patch)
    expect(patch.changes.occurred).toEqual({ localDate: null, precision: 'unknown' })
    expect('zone' in patch.changes.occurred!).toBe(false)

    // Event composer: entering invalid zone under day then switching to unknown clears zone and allows submit
    const eventsSection = screen.getByTestId('detail-events-section')
    await user.click(within(eventsSection).getByRole('button', { name: '追加事件' }))
    await user.click(within(eventsSection).getByRole('radio', { name: '精确到日' }))
    await user.type(within(eventsSection).getByLabelText('事件时区（可选）'), 'Bad/Zone')
    await user.click(within(eventsSection).getByRole('radio', { name: '未知（不推断日期）' }))
    await user.type(within(eventsSection).getByLabelText('事件内容（必填）'), '清除隐藏时区测试')
    await user.click(within(eventsSection).getByRole('button', { name: '提交追加事件' }))

    expect(onSaveRecord).toHaveBeenCalledTimes(2)
    const eventPatch = onSaveRecord.mock.calls[1]?.[0]
    assertValidPatchRecord(eventPatch)
    expect(eventPatch.changes.event?.occurred).toEqual({ localDate: null, precision: 'unknown' })
  })

  test('[P1-7] eliminates focus stranding on document.body across discard, adopt-pending, conflict-resolve, event-composer cancel/submit, and Restore Dialog fallback', async () => {
    const { user, onSaveRecord, rerender } = renderDetail()
    const bodyInput = screen.getByLabelText('自由正文') as HTMLTextAreaElement

    // 1) Discard local edits -> focuses bodyRef
    fireEvent.change(bodyInput, { target: { value: '待放弃的本地修改' } })
    await user.click(screen.getByRole('button', { name: '放弃未保存修改' }))
    expect(document.activeElement).toBe(bodyInput)

    // 2) Event composer cancel & submit -> returns focus to 追加事件 toggle button
    const eventsSection = screen.getByTestId('detail-events-section')
    const eventToggleBtn = within(eventsSection).getByRole('button', { name: '追加事件' })
    await user.click(eventToggleBtn)
    await user.click(within(eventsSection).getByRole('button', { name: '取消' }))
    expect(document.activeElement).toBe(eventToggleBtn)

    onSaveRecord.mockResolvedValueOnce({
      recordId: DEFAULT_HARNESS_RECORD_E018.recordId,
      version: 3,
      revisionId: '30000000-0000-4000-a000-000000000003',
    })
    await user.click(eventToggleBtn)
    await user.type(within(eventsSection).getByLabelText('事件内容（必填）'), '焦点回收测试事件')
    await user.click(within(eventsSection).getByRole('button', { name: '提交追加事件' }))
    await waitFor(() => {
      expect(document.activeElement).toBe(eventToggleBtn)
    })

    // 3) Adopt pending remote record -> focuses bodyRef
    fireEvent.change(bodyInput, { target: { value: '本地脏草稿' } })
    rerender(
      <StrictMode>
        <RecordDetailView
          record={{ ...DEFAULT_HARNESS_RECORD_E018, version: 4, body: '服务器最新 v4' }}
          recordKey="rec-e018"
          revisions={DEFAULT_HARNESS_REVISIONS}
          onSaveRecord={onSaveRecord}
        />
      </StrictMode>,
    )
    await user.click(screen.getByRole('button', { name: /载入最新版本 v4/ }))
    expect(document.activeElement).toBe(bodyInput)

    // 4) Conflict resolution (adopt_server) -> focuses bodyRef
    rerender(
      <StrictMode>
        <RecordDetailView
          record={{ ...DEFAULT_HARNESS_RECORD_E018, version: 4, body: '服务器最新 v4' }}
          recordKey="rec-e018"
          versionConflict={{
            ...DEFAULT_HARNESS_VERSION_CONFLICT,
            baseVersion: 4,
            currentVersion: 5,
          }}
          revisions={DEFAULT_HARNESS_REVISIONS}
          onSaveRecord={onSaveRecord}
        />
      </StrictMode>,
    )
    await user.click(screen.getByRole('button', { name: '采用服务器最新版' }))
    await waitFor(() => {
      expect(document.activeElement).toBe(bodyInput)
    })

    // 5) Restore Dialog fallback when trigger revision button unmounts before close
    const onRestore = vi.fn()
    rerender(
      <StrictMode>
        <RecordDetailView
          record={{ ...DEFAULT_HARNESS_RECORD_E018, version: 5 }}
          recordKey="rec-e018"
          revisions={DEFAULT_HARNESS_REVISIONS}
          onSaveRecord={onSaveRecord}
          onRestoreRevision={onRestore}
        />
      </StrictMode>,
    )
    await user.click(screen.getByRole('button', { name: '恢复到此版本 v1' }))
    // Remove revisions so trigger button unmounts while dialog is open
    rerender(
      <StrictMode>
        <RecordDetailView
          record={{ ...DEFAULT_HARNESS_RECORD_E018, version: 5 }}
          recordKey="rec-e018"
          revisions={[]}
          onSaveRecord={onSaveRecord}
          onRestoreRevision={onRestore}
        />
      </StrictMode>,
    )
    await user.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => {
      expect(document.activeElement).toBe(bodyInput)
      expect(document.activeElement).not.toBe(document.body)
    })
  })

  test('[P1-8 & P2-1] buildRecordPatch filing fallback, canonical closed SourceRef, UUID/version validation, and zero phantom occurred diff', () => {
    // [P1-8] buildRecordPatch falls back to record.filing when baselineSnapshot.filing is undefined
    const draftWithFilingChange = createRecordDraft(DEFAULT_HARNESS_RECORD_E018)
    draftWithFilingChange.filing = 'archived'
    const patchRes = buildRecordPatch(DEFAULT_HARNESS_RECORD_E018, draftWithFilingChange, {
      baseVersion: 3,
      baselineSnapshot: {
        body: DEFAULT_HARNESS_RECORD_E018.body,
        sections: { ...DEFAULT_HARNESS_RECORD_E018.sections },
        execution: DEFAULT_HARNESS_RECORD_E018.execution,
        occurred: { ...DEFAULT_HARNESS_RECORD_E018.occurred },
        // filing intentionally omitted!
      },
    })
    expect(patchRes.ok).toBe(true)
    if (patchRes.ok) {
      assertValidPatchRecord(patchRes.patch)
      expect(patchRes.patch.changes.filing).toBe('archived')
    }

    // [P1-8] Canonical locator key independent of JS property order + strictly closed cloneSourceRef
    const refA = {
      sourceId: '10000000-0000-4000-a000-000000000001',
      version: 1,
      locator: { kind: 'text' as const, start: 0, end: 24, stray: 'drop-me' },
      extraProp: 'strip-me',
    } as unknown as SourceRef
    const refB = {
      sourceId: '10000000-0000-4000-a000-000000000001',
      version: 1,
      locator: { end: 24, start: 0, kind: 'text' as const },
    } as SourceRef
    expect(sourceRefKey(refA)).toBe(sourceRefKey(refB))
    const cloned = cloneSourceRef(refA)
    expect(cloned).toEqual({
      sourceId: '10000000-0000-4000-a000-000000000001',
      version: 1,
      locator: { kind: 'text', start: 0, end: 24 },
    })
    expect('extraProp' in cloned).toBe(false)
    expect('stray' in (cloned.locator as Record<string, unknown>)).toBe(false)

    // [P1-8] buildCreateRecordFromDraft validates UUIDv4 and positive versions on sourceRefs & relatedIds
    const draftOk = createRecordDraft(DEFAULT_HARNESS_RECORD_E018)
    const badSourceRefRecord: RecordDetail = {
      ...DEFAULT_HARNESS_RECORD_E018,
      sourceRefs: [{ sourceId: 'not-a-uuid', version: 1 }],
    }
    const badSourceRefRes = buildCreateRecordFromDraft(badSourceRefRecord, draftOk)
    expect(badSourceRefRes.ok).toBe(false)
    if (!badSourceRefRes.ok) {
      expect(badSourceRefRes.issues.some((i) => i.code === 'INVALID_SOURCE_REF')).toBe(true)
    }

    const badRelatedRecord: RecordDetail = {
      ...DEFAULT_HARNESS_RECORD_E018,
      relatedIds: ['invalid-uuid-id'],
    }
    const badRelatedRes = buildCreateRecordFromDraft(badRelatedRecord, draftOk)
    expect(badRelatedRes.ok).toBe(false)
    if (!badRelatedRes.ok) {
      expect(badRelatedRes.issues.some((i) => i.code === 'INVALID_RELATED_ID')).toBe(true)
    }

    // [P2-1] computeThreeWayDiff produces ZERO phantom occurred diff despite key-order differences
    const diffs = computeThreeWayDiff(
      DEFAULT_HARNESS_VERSION_CONFLICT.base ?? null,
      createRecordDraft(DEFAULT_HARNESS_RECORD_E018),
      DEFAULT_HARNESS_VERSION_CONFLICT.current!,
    )
    expect(diffs.some((d) => d.key === 'occurred')).toBe(false)
  })

  test('[P2-4] defensive validation (snapshot refs, sections plain object, mismatched targetId, multi-dispute busy, NaN/Infinity/-0 identity)', async () => {
    // 1) isValidConflictSnapshot rejects non-array or invalid sourceRefs / relatedIds
    const validSnap = DEFAULT_HARNESS_VERSION_CONFLICT.current!
    expect(isValidConflictSnapshot(validSnap)).toBe(true)
    expect(isValidConflictSnapshot({ ...validSnap, sourceRefs: 'not-array' })).toBe(false)
    expect(isValidConflictSnapshot({ ...validSnap, sourceRefs: [{ sourceId: 'bad', version: 1 }] })).toBe(false)
    expect(isValidConflictSnapshot({ ...validSnap, relatedIds: 'not-array' })).toBe(false)
    expect(isValidConflictSnapshot({ ...validSnap, relatedIds: ['bad-id'] })).toBe(false)

    // 2) isRecordDetailLike rejects null/array/primitive sections
    expect(isRecordDetailLike(DEFAULT_HARNESS_RECORD_E018)).toBe(true)
    expect(isRecordDetailLike({ ...DEFAULT_HARNESS_RECORD_E018, sections: null })).toBe(false)
    expect(isRecordDetailLike({ ...DEFAULT_HARNESS_RECORD_E018, sections: [] })).toBe(false)
    expect(isRecordDetailLike({ ...DEFAULT_HARNESS_RECORD_E018, sections: 'bad' })).toBe(false)

    // 3) extractVersionConflictFromError rejects mismatched targetId as malformed conflict
    const mismatched = extractVersionConflictFromError(
      {
        code: 'VERSION_CONFLICT',
        details: {
          ...DEFAULT_HARNESS_VERSION_CONFLICT,
          targetId: '20000000-0000-4000-a000-999999999999',
        },
      },
      DEFAULT_HARNESS_RECORD_E018.recordId,
      2,
    )
    expect(mismatched).not.toBeNull()
    expect(inspectVersionConflict(mismatched)?.valid).toBe(false)

    // 4) buildRecordIdentity isolates NaN, Infinity, -Infinity, -0, and 0
    const ids = [
      buildRecordIdentity(Number.NaN, 'rec'),
      buildRecordIdentity(Number.POSITIVE_INFINITY, 'rec'),
      buildRecordIdentity(Number.NEGATIVE_INFINITY, 'rec'),
      buildRecordIdentity(-0, 'rec'),
      buildRecordIdentity(0, 'rec'),
    ]
    expect(new Set(ids).size).toBe(ids.length)

    // 5) Multi-dispute busy state disables ALL dispute submit buttons while any dispute is submitting
    let resolveFirst!: () => void
    const onResolveDispute = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveFirst = resolve
        }),
    )
    const twoDisputes: readonly DomainClaimDispute[] = [
      DEFAULT_HARNESS_DISPUTES[0]!,
      {
        id: 'dispute-second',
        fieldLabel: '恒流保持时长',
        status: 'open',
        positions: [
          { id: 'p1', label: '来源 1', value: '10 min', sourceLabel: '实验本' },
          { id: 'p2', label: '来源 2', value: '12 min', sourceLabel: '日志' },
        ],
      },
    ]

    const { user } = renderDetail({
      disputes: twoDisputes,
      onResolveDispute,
    })

    const firstCard = document.querySelector('[data-dispute-id="dispute-b-potential"]') as HTMLElement
    const secondCard = document.querySelector('[data-dispute-id="dispute-second"]') as HTMLElement

    await user.click(within(firstCard).getByRole('radio', { name: '稍后核对' }))
    await user.click(within(firstCard).getByRole('button', { name: '标记为稍后核对' }))

    // BOTH cards' submit buttons MUST be disabled while disputeBusyId !== null!
    expect(within(firstCard).getByRole('button', { name: '正在提交…' })).toHaveProperty(
      'disabled',
      true,
    )
    expect(within(secondCard).getByRole('button', { name: '确认提交核准' })).toHaveProperty(
      'disabled',
      true,
    )

    await act(async () => {
      resolveFirst()
    })

    expect(within(secondCard).getByRole('button', { name: '确认提交核准' })).toHaveProperty(
      'disabled',
      false,
    )
  })

  test('27. [2nd-Round P1 & P2] Malformed VERSION_CONFLICT (currentVersion: null) clears cleanly upon Reload -> Adopt v3 and re-enables Save & Append Event; unknown-precision occurred ignores stripped legacy zone', async () => {
    const v3Record: RecordDetail = {
      ...DEFAULT_HARNESS_RECORD_E018,
      version: 3,
      body: '服务器最新 v3 正文内容',
    }
    const onSaveRecord = vi.fn(async (input: PatchRecord) => {
      if (input.baseVersion === 2) {
        throw Object.assign(new Error('malformed conflict'), {
          code: 'VERSION_CONFLICT',
        })
      }
      return {
        ...v3Record,
        version: input.baseVersion + 1,
        body: input.changes.body ?? v3Record.body,
      }
    })
    const onReloadRecord = vi.fn(async () => v3Record)

    const { user } = renderDetail({
      record: DEFAULT_HARNESS_RECORD_E018,
      onSaveRecord,
      onReloadRecord,
    })

    // Trigger malformed VERSION_CONFLICT (currentVersion: null) on save from v2
    const bodyInput = screen.getByLabelText('自由正文') as HTMLTextAreaElement
    await user.type(bodyInput, ' + 本地未提交编辑')
    await user.click(screen.getByRole('button', { name: '保存修改' }))

    await waitFor(() => {
      expect(screen.getByTestId('version-conflict-malformed')).toBeTruthy()
    })
    expect(screen.getByRole('button', { name: '保存修改' })).toHaveProperty('disabled', true)

    // Reload latest -> receives v3 -> Adopt latest v3 -> malformed conflict MUST clear and re-enable Save & Append Event!
    await user.click(screen.getByRole('button', { name: '重新载入最新记录' }))
    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: /载入最新版本 v3/ }),
      ).toBeTruthy()
    })
    await user.click(screen.getByRole('button', { name: /载入最新版本 v3/ }))

    await waitFor(() => {
      expect(screen.queryByTestId('version-conflict-malformed')).toBeNull()
    })
    expect(bodyInput.value).toBe('服务器最新 v3 正文内容')
    expect(screen.getByRole('button', { name: '追加事件' })).toHaveProperty('disabled', false)

    // Verify Save on v3 re-enables cleanly once edited without conflict deadlock!
    await user.type(bodyInput, '（v4 补充）')
    expect(screen.getByRole('button', { name: '保存修改' })).toHaveProperty('disabled', false)
    await user.click(screen.getByRole('button', { name: '保存修改' }))
    await waitFor(() => {
      expect(onSaveRecord).toHaveBeenCalledTimes(2)
    })
    expect(onSaveRecord.mock.calls[1]![0].baseVersion).toBe(3)

    // Verify unknown-precision legacy zone does not cause false occurred dirty diff
    expect(
      areOccurredEqual(
        { precision: 'unknown', localDate: null, zone: 'Asia/Shanghai' },
        { precision: 'unknown', localDate: null },
      ),
    ).toBe(true)
  })
})

describe('RecordDetailView — Codex REQ-G05-01 Regressions (#5, #6, #7)', () => {
  test('[REQ-G05-01 #5a] Save on v2 strictly rejects stale v2 full object, stale v2 receipt, jumped v5 receipt/detail, foreign recordId, and malformed values while accepting valid v3 detail, valid v3 receipt, and void', async () => {
    const FOREIGN_RECORD_ID = '20000000-0000-4000-a000-999999999999'

    // Pure helper sanity checks
    expect(
      validateMutationResult(undefined, DEFAULT_HARNESS_RECORD_E018.recordId, 3, 'save').ok,
    ).toBe(true)
    expect(
      validateMutationResult(null, DEFAULT_HARNESS_RECORD_E018.recordId, 3, 'save').ok,
    ).toBe(false)
    expect(
      validateMutationResult(
        {
          recordId: DEFAULT_HARNESS_RECORD_E018.recordId,
          version: 3,
          revisionId: '30000000-0000-4000-a000-000000000003',
          sections: null,
        },
        DEFAULT_HARNESS_RECORD_E018.recordId,
        3,
        'save',
      ).ok,
    ).toBe(false)

    const { user, onSaveRecord } = renderDetail()
    const bodyInput = screen.getByLabelText('自由正文') as HTMLTextAreaElement
    fireEvent.change(bodyInput, { target: { value: 'v2 上的重要未保存修改' } })

    const invalidResponses: unknown[] = [
      // Stale v2 full RecordDetail
      {
        ...DEFAULT_HARNESS_RECORD_E018,
        version: 2,
        body: '服务器陈旧 v2 正文',
      },
      // Stale v2 RecordReceipt
      {
        recordId: DEFAULT_HARNESS_RECORD_E018.recordId,
        version: 2,
        revisionId: '30000000-0000-4000-a000-000000000002',
      },
      // Jumped v5 RecordReceipt
      {
        recordId: DEFAULT_HARNESS_RECORD_E018.recordId,
        version: 5,
        revisionId: '30000000-0000-4000-a000-000000000005',
      },
      // Jumped v5 full RecordDetail
      {
        ...DEFAULT_HARNESS_RECORD_E018,
        version: 5,
        body: '跳跃 v5 正文',
      },
      // Foreign recordId receipt (even with matching version 3)
      {
        recordId: FOREIGN_RECORD_ID,
        version: 3,
        revisionId: '30000000-0000-4000-a000-000000000003',
      },
      // Foreign recordId full RecordDetail (even with matching version 3)
      {
        ...DEFAULT_HARNESS_RECORD_E018,
        recordId: FOREIGN_RECORD_ID,
        version: 3,
        body: '其他记录的正文',
      },
      // Malformed null return
      null,
      // Malformed incomplete object
      {
        recordId: DEFAULT_HARNESS_RECORD_E018.recordId,
        version: 3,
        revisionId: '30000000-0000-4000-a000-000000000003',
        body: '缺少必要字段',
      },
    ]

    for (const badRes of invalidResponses) {
      onSaveRecord.mockResolvedValueOnce(badRes as unknown as RecordDetail)
      await user.click(screen.getByTestId('save-record-btn'))
      await waitFor(() => {
        expect(screen.getByTestId('detail-save-error')).toBeTruthy()
      })
      // NEVER clear local edits, NEVER bump committedRecord, NEVER report save success!
      expect(bodyInput.value).toBe('v2 上的重要未保存修改')
      expect(screen.getByTestId('record-detail-view').getAttribute('data-record-version')).toBe('2')
      expect(screen.queryByTestId('detail-save-notice')).toBeNull()
    }

    // Valid v3 RecordReceipt -> succeeds cleanly
    onSaveRecord.mockResolvedValueOnce({
      recordId: DEFAULT_HARNESS_RECORD_E018.recordId,
      version: 3,
      revisionId: '30000000-0000-4000-a000-000000000003',
    })
    await user.click(screen.getByTestId('save-record-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('record-detail-view').getAttribute('data-record-version')).toBe('3')
    })
    expect(screen.getByTestId('detail-save-notice').textContent).toContain('v3')
    expect(screen.queryByTestId('detail-save-error')).toBeNull()
    expect(bodyInput.value).toBe('v2 上的重要未保存修改')

    // Valid v4 full RecordDetail -> succeeds cleanly
    fireEvent.change(bodyInput, { target: { value: 'v3 上的第二次修改' } })
    onSaveRecord.mockResolvedValueOnce({
      ...DEFAULT_HARNESS_RECORD_E018,
      version: 4,
      revisionId: '30000000-0000-4000-a000-000000000004',
      body: 'v3 上的第二次修改',
    })
    await user.click(screen.getByTestId('save-record-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('record-detail-view').getAttribute('data-record-version')).toBe('4')
    })
    expect(screen.getByTestId('detail-save-notice').textContent).toContain('v4')

    // Valid void/undefined return -> succeeds cleanly
    fireEvent.change(bodyInput, { target: { value: 'v4 上使用 void 保存' } })
    onSaveRecord.mockResolvedValueOnce(undefined)
    await user.click(screen.getByTestId('save-record-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('detail-save-notice').textContent).toContain('已提交保存')
    })
    expect(screen.queryByTestId('detail-save-error')).toBeNull()
  })

  test('[REQ-G05-01 #5b] Append Event strictly rejects foreign recordId, stale/jumped version, and malformed responses while preserving event inputs, and accepts valid v3 receipt / v4 detail', async () => {
    const FOREIGN_RECORD_ID = '20000000-0000-4000-a000-888888888888'
    const { user, onSaveRecord } = renderDetail()

    const eventsSection = screen.getByTestId('detail-events-section')
    await user.click(within(eventsSection).getByRole('button', { name: '追加事件' }))

    const eventBodyInput = within(eventsSection).getByLabelText(
      '事件内容（必填）',
    ) as HTMLTextAreaElement
    const eventReasonInput = within(eventsSection).getByLabelText(
      '追加说明（可选）',
    ) as HTMLInputElement
    fireEvent.change(eventBodyInput, { target: { value: 'XPS 能谱表征回传：Fe 2p 峰位稳定' } })
    fireEvent.change(eventReasonInput, { target: { value: '补录表征中心回传' } })

    const badEventResults: unknown[] = [
      // Foreign recordId receipt
      {
        recordId: FOREIGN_RECORD_ID,
        version: 3,
        revisionId: '30000000-0000-4000-a000-000000000003',
      },
      // Foreign recordId full RecordDetail
      {
        ...DEFAULT_HARNESS_RECORD_E018,
        recordId: FOREIGN_RECORD_ID,
        version: 3,
      },
      // Stale v2 receipt
      {
        recordId: DEFAULT_HARNESS_RECORD_E018.recordId,
        version: 2,
        revisionId: '30000000-0000-4000-a000-000000000002',
      },
      // Jumped v5 receipt
      {
        recordId: DEFAULT_HARNESS_RECORD_E018.recordId,
        version: 5,
        revisionId: '30000000-0000-4000-a000-000000000005',
      },
      // Malformed null
      null,
    ]

    for (const bad of badEventResults) {
      onSaveRecord.mockResolvedValueOnce(bad as unknown as RecordReceipt)
      await user.click(within(eventsSection).getByRole('button', { name: '提交追加事件' }))
      await waitFor(() => {
        expect(within(eventsSection).getByRole('alert')).toBeTruthy()
      })
      // Event inputs & open composer MUST be preserved; version MUST stay v2; no success notice!
      expect(eventBodyInput.value).toBe('XPS 能谱表征回传：Fe 2p 峰位稳定')
      expect(eventReasonInput.value).toBe('补录表征中心回传')
      expect(screen.queryByTestId('event-notice')).toBeNull()
      expect(screen.getByTestId('record-detail-view').getAttribute('data-record-version')).toBe('2')
    }

    // Valid v3 RecordReceipt -> succeeds, clears & closes composer, bumps version to v3
    onSaveRecord.mockResolvedValueOnce({
      recordId: DEFAULT_HARNESS_RECORD_E018.recordId,
      version: 3,
      revisionId: '30000000-0000-4000-a000-000000000003',
    })
    await user.click(within(eventsSection).getByRole('button', { name: '提交追加事件' }))
    await waitFor(() => {
      expect(screen.getByTestId('event-notice')).toBeTruthy()
    })
    expect(screen.getByTestId('record-detail-view').getAttribute('data-record-version')).toBe('3')
    expect(within(eventsSection).queryByLabelText('事件内容（必填）')).toBeNull()
  })

  test('[REQ-G05-01 #5c] keep_local and merge_fields reject foreign recordId or wrong version (keeping conflict open & not firing onResolveVersionConflict) and resolve cleanly on valid v4', async () => {
    const FOREIGN_RECORD_ID = '20000000-0000-4000-a000-777777777777'

    // 1) keep_local negative + positive
    {
      const { user, onSaveRecord, onResolveVersionConflict } = renderDetail({
        versionConflict: DEFAULT_HARNESS_VERSION_CONFLICT, // currentVersion: 3 -> expected v4
      })

      fireEvent.change(screen.getByLabelText('自由正文'), {
        target: { value: '本机保留的 B组实验正文' },
      })
      const conflictPanel = document.querySelector(
        '[data-conflict-panel="version-conflict"]',
      ) as HTMLElement

      // Foreign recordId receipt -> rejected, conflict stays open, onResolveVersionConflict NOT called
      onSaveRecord.mockResolvedValueOnce({
        recordId: FOREIGN_RECORD_ID,
        version: 4,
        revisionId: '30000000-0000-4000-a000-000000000004',
      })
      await user.click(
        within(conflictPanel).getByRole('button', { name: '保留本机修改并基于最新版保存' }),
      )
      await waitFor(() => {
        expect(conflictPanel.textContent).toContain('记录标识与当前记录不一致')
      })
      expect(onResolveVersionConflict).not.toHaveBeenCalled()
      expect(document.querySelector('[data-conflict-panel="version-conflict"]')).not.toBeNull()
      expect(screen.queryByTestId('detail-save-notice')).toBeNull()

      // Wrong version (v3 instead of expected v4) -> rejected, conflict stays open
      onSaveRecord.mockResolvedValueOnce({
        recordId: DEFAULT_HARNESS_RECORD_E018.recordId,
        version: 3,
        revisionId: '30000000-0000-4000-a000-000000000003',
      })
      await user.click(
        within(conflictPanel).getByRole('button', { name: '保留本机修改并基于最新版保存' }),
      )
      await waitFor(() => {
        expect(conflictPanel.textContent).toContain('预期版本（v4）不一致')
      })
      expect(onResolveVersionConflict).not.toHaveBeenCalled()
      expect(document.querySelector('[data-conflict-panel="version-conflict"]')).not.toBeNull()

      // Valid v4 RecordReceipt -> resolves conflict and updates version to v4
      onSaveRecord.mockResolvedValueOnce({
        recordId: DEFAULT_HARNESS_RECORD_E018.recordId,
        version: 4,
        revisionId: '30000000-0000-4000-a000-000000000004',
      })
      await user.click(
        within(conflictPanel).getByRole('button', { name: '保留本机修改并基于最新版保存' }),
      )
      await waitFor(() => {
        expect(document.querySelector('[data-conflict-panel="version-conflict"]')).toBeNull()
      })
      expect(onResolveVersionConflict).toHaveBeenCalledTimes(1)
      expect(screen.getByTestId('record-detail-view').getAttribute('data-record-version')).toBe('4')
      expect(screen.getByTestId('detail-save-notice').textContent).toContain('v4')
      cleanup()
    }

    // 2) merge_fields negative + positive
    {
      const { user, onSaveRecord, onResolveVersionConflict } = renderDetail({
        versionConflict: DEFAULT_HARNESS_VERSION_CONFLICT, // currentVersion: 3 -> expected v4
      })

      fireEvent.change(screen.getByLabelText('自由正文'), {
        target: { value: '本机现场补充内容' },
      })
      const conflictPanel = document.querySelector(
        '[data-conflict-panel="version-conflict"]',
      ) as HTMLElement
      await user.click(within(conflictPanel).getByRole('button', { name: '逐字段合并后保存' }))

      const bodyPreview = within(conflictPanel).getByLabelText(
        '合并结果预览（自由正文，可继续手动微调）',
      ) as HTMLTextAreaElement
      fireEvent.change(bodyPreview, { target: { value: '本机现场补充 + 电脑端参比偏差校准' } })

      // Foreign recordId detail -> rejected, merge panel stays open & preview preserved!
      onSaveRecord.mockResolvedValueOnce({
        ...DEFAULT_HARNESS_RECORD_E018,
        recordId: FOREIGN_RECORD_ID,
        version: 4,
        body: '错误记录正文',
      })
      await user.click(within(conflictPanel).getByRole('button', { name: '确认合并并保存' }))
      await waitFor(() => {
        expect(conflictPanel.textContent).toContain('记录标识与当前记录不一致')
      })
      expect(onResolveVersionConflict).not.toHaveBeenCalled()
      expect(bodyPreview.value).toBe('本机现场补充 + 电脑端参比偏差校准')

      // Jumped version v6 -> rejected, merge panel stays open & preview preserved!
      onSaveRecord.mockResolvedValueOnce({
        recordId: DEFAULT_HARNESS_RECORD_E018.recordId,
        version: 6,
        revisionId: '30000000-0000-4000-a000-000000000006',
      })
      await user.click(within(conflictPanel).getByRole('button', { name: '确认合并并保存' }))
      await waitFor(() => {
        expect(conflictPanel.textContent).toContain('预期版本（v4）不一致')
      })
      expect(onResolveVersionConflict).not.toHaveBeenCalled()
      expect(bodyPreview.value).toBe('本机现场补充 + 电脑端参比偏差校准')

      // Valid v4 RecordDetail -> resolves cleanly!
      onSaveRecord.mockResolvedValueOnce({
        ...DEFAULT_HARNESS_RECORD_E018,
        version: 4,
        revisionId: '30000000-0000-4000-a000-000000000004',
        body: '本机现场补充 + 电脑端参比偏差校准',
      })
      await user.click(within(conflictPanel).getByRole('button', { name: '确认合并并保存' }))
      await waitFor(() => {
        expect(document.querySelector('[data-conflict-panel="version-conflict"]')).toBeNull()
      })
      expect(onResolveVersionConflict).toHaveBeenCalledTimes(1)
      expect(screen.getByTestId('record-detail-view').getAttribute('data-record-version')).toBe('4')
      expect((screen.getByLabelText('自由正文') as HTMLTextAreaElement).value).toBe(
        '本机现场补充 + 电脑端参比偏差校准',
      )
    }
  })

  test('[REQ-G05-01 #6a] Restore Dialog warns and requires explicit discard checkbox when dirty (while clean restore works directly) and rejects invalid restore responses', async () => {
    // 1) Dirty v2 -> warning alert + disabled confirm until explicit discard checkbox is checked
    {
      const { user, onRestoreRevision } = renderDetail()
      const bodyInput = screen.getByLabelText('自由正文') as HTMLTextAreaElement
      fireEvent.change(bodyInput, { target: { value: 'v2 上尚未保存的本机编辑内容' } })

      await user.click(screen.getByRole('button', { name: '恢复到此版本 v1' }))

      // Safe initial focus on 取消
      expect(document.activeElement).toBe(screen.getByRole('button', { name: '取消' }))

      // Explicit warning alert visible
      const unsavedWarning = screen.getByTestId('restore-unsaved-warning')
      expect(unsavedWarning.textContent).toContain('未保存')
      expect(unsavedWarning.textContent).toContain('v1')

      // Fill reason; confirm button MUST STILL be disabled until discard checkbox is checked!
      await user.type(
        screen.getByLabelText('恢复原因（必填，1 至 4096 个字符）'),
        '确认恢复至 v1 基准版本',
      )
      const confirmBtn = screen.getByRole('button', { name: '确认恢复此版本' }) as HTMLButtonElement
      expect(confirmBtn.disabled).toBe(true)

      const discardCheckbox = screen.getByRole('checkbox', {
        name: '确认放弃当前未保存修改并恢复至 v1',
      }) as HTMLInputElement
      expect(discardCheckbox.checked).toBe(false)
      await user.click(discardCheckbox)
      expect(confirmBtn.disabled).toBe(false)

      // Negative validation: foreign recordId and wrong version (v5) reject & keep dialog open + preserve edits
      const dialog = screen.getByRole('dialog')
      onRestoreRevision.mockResolvedValueOnce({
        recordId: '20000000-0000-4000-a000-666666666666',
        version: 3,
        revisionId: '30000000-0000-4000-a000-000000000003',
      })
      await user.click(confirmBtn)
      await waitFor(() => {
        expect(within(dialog).getByText(/记录标识与当前记录不一致/)).toBeTruthy()
      })
      expect(bodyInput.value).toBe('v2 上尚未保存的本机编辑内容')

      onRestoreRevision.mockResolvedValueOnce({
        recordId: DEFAULT_HARNESS_RECORD_E018.recordId,
        version: 5,
        revisionId: '30000000-0000-4000-a000-000000000005',
      })
      await user.click(confirmBtn)
      await waitFor(() => {
        expect(within(dialog).getByText(/预期版本（v3）不一致/)).toBeTruthy()
      })
      expect(bodyInput.value).toBe('v2 上尚未保存的本机编辑内容')

      // Valid full v3 RecordDetail -> closes dialog and adopts restored v1 body as v3
      onRestoreRevision.mockResolvedValueOnce({
        ...DEFAULT_HARNESS_RECORD_E018,
        version: 3,
        revisionId: '30000000-0000-4000-a000-000000000003',
        body: '已恢复的 v1 原始实验正文',
      })
      await user.click(confirmBtn)
      await waitFor(() => {
        expect(screen.queryByRole('button', { name: '确认恢复此版本' })).toBeNull()
      })
      expect(screen.getByTestId('record-detail-view').getAttribute('data-record-version')).toBe('3')
      expect(bodyInput.value).toBe('已恢复的 v1 原始实验正文')
      cleanup()
    }

    // 2) Clean v2 -> NO unsaved warning / discard checkbox; confirm enabled directly
    {
      const { user, onRestoreRevision } = renderDetail()
      onRestoreRevision.mockResolvedValueOnce({
        ...DEFAULT_HARNESS_RECORD_E018,
        version: 3,
        revisionId: '30000000-0000-4000-a000-000000000003',
        body: '干净恢复的 v1 正文',
      })

      await user.click(screen.getByRole('button', { name: '恢复到此版本 v1' }))
      expect(screen.queryByTestId('restore-unsaved-warning')).toBeNull()
      expect(
        screen.queryByRole('checkbox', { name: /确认放弃当前未保存修改/ }),
      ).toBeNull()
      expect(
        (screen.getByRole('button', { name: '确认恢复此版本' }) as HTMLButtonElement).disabled,
      ).toBe(false)

      await user.type(
        screen.getByLabelText('恢复原因（必填，1 至 4096 个字符）'),
        '干净状态回退至 v1',
      )
      await user.click(screen.getByRole('button', { name: '确认恢复此版本' }))
      await waitFor(() => {
        expect(screen.getByTestId('record-detail-view').getAttribute('data-record-version')).toBe('3')
      })
      expect((screen.getByLabelText('自由正文') as HTMLTextAreaElement).value).toBe(
        '干净恢复的 v1 正文',
      )
    }
  })

  test('[REQ-G05-01 #6b] Receipt-only restore does NOT bump v2 baseline or allow saving on v3, locks Save/Append Event/Restore with reload banner, and unlocks once full v3 RecordDetail arrives via onReloadRecord or prop', async () => {
    // 1) Unlock via onReloadRecord (also verifies stale v2 reload stays locked & zero focus stranding)
    {
      const restoredV3: RecordDetail = {
        ...DEFAULT_HARNESS_RECORD_E018,
        version: 3,
        revisionId: '30000000-0000-4000-a000-000000000003',
        body: '从服务器重新载入的 v1 恢复正文',
      }
      const { user, onRestoreRevision, onReloadRecord, onSaveRecord } = renderDetail()

      onRestoreRevision.mockResolvedValueOnce({
        recordId: DEFAULT_HARNESS_RECORD_E018.recordId,
        version: 3,
        revisionId: '30000000-0000-4000-a000-000000000003',
      })

      await user.click(screen.getByRole('button', { name: '恢复到此版本 v1' }))
      await user.type(
        screen.getByLabelText('恢复原因（必填，1 至 4096 个字符）'),
        '验证仅回执恢复锁定机制',
      )
      await user.click(screen.getByRole('button', { name: '确认恢复此版本' }))

      const pendingBanner = await screen.findByTestId('detail-pending-restore-banner')
      expect(pendingBanner.textContent).toContain(
        '已提交恢复至 v3，正等待载入恢复后的正文内容；载入前已禁止保存以防覆盖恢复结果',
      )

      // Displayed baseline stays v2 (NOT bumped to v3 while displaying stale v2 content!)
      expect(screen.getByTestId('record-detail-view').getAttribute('data-record-version')).toBe('2')
      const bodyInput = screen.getByLabelText('自由正文') as HTMLTextAreaElement
      expect(bodyInput.value).toBe(DEFAULT_HARNESS_RECORD_E018.body)
      expect(bodyInput.disabled).toBe(true)

      // Save, Append Event, and further Restore are ALL disabled/blocked!
      expect((screen.getByTestId('save-record-btn') as HTMLButtonElement).disabled).toBe(true)
      expect(
        (screen.getByRole('button', { name: '追加事件' }) as HTMLButtonElement).disabled,
      ).toBe(true)
      expect(
        (screen.getByRole('button', { name: '恢复到此版本 v1' }) as HTMLButtonElement).disabled,
      ).toBe(true)
      // Focus never stranded on document.body!
      expect(document.activeElement).not.toBe(document.body)

      // Reload returning stale v2 keeps lock active with clear warning
      onReloadRecord.mockResolvedValueOnce(DEFAULT_HARNESS_RECORD_E018)
      await user.click(within(pendingBanner).getByRole('button', { name: '重新载入最新记录' }))
      await waitFor(() => {
        expect(pendingBanner.textContent).toContain('尚未包含已恢复的 v3 正文内容')
      })
      expect(screen.getByTestId('record-detail-view').getAttribute('data-record-version')).toBe('2')
      expect(bodyInput.disabled).toBe(true)

      // Reload returning real full v3 unlocks cleanly & displays restored v1 body!
      onReloadRecord.mockResolvedValueOnce(restoredV3)
      await user.click(within(pendingBanner).getByRole('button', { name: '重新载入最新记录' }))
      await waitFor(() => {
        expect(screen.queryByTestId('detail-pending-restore-banner')).toBeNull()
      })
      expect(screen.getByTestId('record-detail-view').getAttribute('data-record-version')).toBe('3')
      expect(bodyInput.value).toBe('从服务器重新载入的 v1 恢复正文')
      expect(bodyInput.disabled).toBe(false)
      expect(
        (screen.getByRole('button', { name: '追加事件' }) as HTMLButtonElement).disabled,
      ).toBe(false)

      // User can now safely edit on v3 and save -> emits baseVersion: 3
      fireEvent.change(bodyInput, { target: { value: '基于恢复后的 v3 新增补充' } })
      onSaveRecord.mockResolvedValueOnce({
        ...restoredV3,
        version: 4,
        revisionId: '30000000-0000-4000-a000-000000000004',
        body: '基于恢复后的 v3 新增补充',
      })
      await user.click(screen.getByTestId('save-record-btn'))
      await waitFor(() => {
        expect(screen.getByTestId('record-detail-view').getAttribute('data-record-version')).toBe('4')
      })
      expect(onSaveRecord.mock.calls[0]?.[0].baseVersion).toBe(3)
      cleanup()
    }

    // 2) Unlock via prop update (even when record had dirty edits confirmed discarded prior to receipt-only restore)
    {
      const onRestoreRevision = vi.fn<NonNullable<RecordDetailViewProps['onRestoreRevision']>>(
        async () => ({
          recordId: DEFAULT_HARNESS_RECORD_E018.recordId,
          version: 3,
          revisionId: '30000000-0000-4000-a000-000000000003',
        }),
      )
      const { user, rerender, onSaveRecord } = renderDetail({
        onRestoreRevision,
        onReloadRecord: undefined,
      })

      const bodyInput = screen.getByLabelText('自由正文') as HTMLTextAreaElement
      fireEvent.change(bodyInput, { target: { value: '待放弃的 v2 脏草稿' } })

      await user.click(screen.getByRole('button', { name: '恢复到此版本 v1' }))
      await user.click(
        screen.getByRole('checkbox', { name: '确认放弃当前未保存修改并恢复至 v1' }),
      )
      await user.type(
        screen.getByLabelText('恢复原因（必填，1 至 4096 个字符）'),
        '等待外部 prop 推送恢复结果',
      )
      await user.click(screen.getByRole('button', { name: '确认恢复此版本' }))

      const pendingBanner = await screen.findByTestId('detail-pending-restore-banner')
      expect(pendingBanner.textContent).toContain('未接入重新载入服务')
      expect(screen.getByTestId('record-detail-view').getAttribute('data-record-version')).toBe('2')

      // Host pushes restored v3 full RecordDetail via prop -> unlocks and adopts restored body immediately!
      rerender(
        <StrictMode>
          <RecordDetailView
            record={{
              ...DEFAULT_HARNESS_RECORD_E018,
              version: 3,
              revisionId: '30000000-0000-4000-a000-000000000003',
              body: '通过 prop 推送的恢复后 v3 正文',
            }}
            recordKey="rec-e018"
            revisions={DEFAULT_HARNESS_REVISIONS}
            onSaveRecord={onSaveRecord}
            onRestoreRevision={onRestoreRevision}
          />
        </StrictMode>,
      )

      expect(screen.queryByTestId('detail-pending-restore-banner')).toBeNull()
      expect(screen.queryByTestId('detail-refresh-notice')).toBeNull()
      expect(screen.getByTestId('record-detail-view').getAttribute('data-record-version')).toBe('3')
      expect((screen.getByLabelText('自由正文') as HTMLTextAreaElement).value).toBe(
        '通过 prop 推送的恢复后 v3 正文',
      )
      expect((screen.getByLabelText('自由正文') as HTMLTextAreaElement).disabled).toBe(false)
    }
  })

  test('[REQ-G05-01 #7a] Value-based conflict signature preserves mergeModeOpen, mergeChoices, and custom mergePreviewTexts across structuredClone(versionConflict), and resets on a genuinely new conflict', async () => {
    // Pure value signature checks
    const clonedConflict = structuredClone(DEFAULT_HARNESS_VERSION_CONFLICT)
    const reorderedConflict: VersionConflictState = {
      actions: ['save_as_new', 'merge_fields', 'keep_local', 'adopt_server'],
      current: {
        authorLabel: DEFAULT_HARNESS_VERSION_CONFLICT.current!.authorLabel,
        modifiedAt: DEFAULT_HARNESS_VERSION_CONFLICT.current!.modifiedAt,
        filing: DEFAULT_HARNESS_VERSION_CONFLICT.current!.filing,
        occurred: {
          zone: 'Asia/Shanghai',
          localTime: '22:15',
          localDate: '2026-04-12',
          precision: 'minute',
        },
        execution: DEFAULT_HARNESS_VERSION_CONFLICT.current!.execution,
        sections: {
          observation: DEFAULT_HARNESS_VERSION_CONFLICT.current!.sections.observation!,
          result: DEFAULT_HARNESS_VERSION_CONFLICT.current!.sections.result!,
          purpose: DEFAULT_HARNESS_VERSION_CONFLICT.current!.sections.purpose!,
        },
        body: DEFAULT_HARNESS_VERSION_CONFLICT.current!.body,
      },
      base: DEFAULT_HARNESS_VERSION_CONFLICT.base,
      currentVersion: 3,
      baseVersion: 2,
      targetId: DEFAULT_HARNESS_VERSION_CONFLICT.targetId,
    }
    expect(buildVersionConflictSignature(DEFAULT_HARNESS_VERSION_CONFLICT)).toBe(
      buildVersionConflictSignature(clonedConflict),
    )
    expect(buildVersionConflictSignature(DEFAULT_HARNESS_VERSION_CONFLICT)).toBe(
      buildVersionConflictSignature(reorderedConflict),
    )
    expect(buildVersionConflictSignature(DEFAULT_HARNESS_VERSION_CONFLICT)).not.toBe(
      buildVersionConflictSignature({
        ...clonedConflict,
        currentVersion: 4,
      }),
    )

    const { user, rerender, onSaveRecord, onResolveVersionConflict } = renderDetail({
      versionConflict: DEFAULT_HARNESS_VERSION_CONFLICT,
    })

    const conflictPanel = document.querySelector(
      '[data-conflict-panel="version-conflict"]',
    ) as HTMLElement
    await user.click(within(conflictPanel).getByRole('button', { name: '逐字段合并后保存' }))

    const bodyPreview = within(conflictPanel).getByLabelText(
      '合并结果预览（自由正文，可继续手动微调）',
    ) as HTMLTextAreaElement
    fireEvent.change(bodyPreview, { target: { value: '手工精细调整后的合并正文内容' } })

    const resultCard = conflictPanel.querySelector(
      '[data-diff-field="section:result"]',
    ) as HTMLElement
    await user.click(within(resultCard).getByRole('radio', { name: '采用最新' }))

    // Re-render passing structuredClone(versionConflict) for the exact same conflict
    rerender(
      <StrictMode>
        <RecordDetailView
          record={DEFAULT_HARNESS_RECORD_E018}
          recordKey="rec-e018"
          sources={DEFAULT_HARNESS_SOURCES}
          revisions={DEFAULT_HARNESS_REVISIONS}
          disputes={DEFAULT_HARNESS_DISPUTES}
          versionConflict={structuredClone(DEFAULT_HARNESS_VERSION_CONFLICT)}
          onSaveRecord={onSaveRecord}
          onResolveVersionConflict={onResolveVersionConflict}
        />
      </StrictMode>,
    )

    // Merge mode MUST remain open, custom preview text & choices MUST be preserved!
    expect(
      (
        within(conflictPanel).getByLabelText(
          '合并结果预览（自由正文，可继续手动微调）',
        ) as HTMLTextAreaElement
      ).value,
    ).toBe('手工精细调整后的合并正文内容')
    expect(
      (within(resultCard).getByRole('radio', { name: '采用最新' }) as HTMLInputElement).checked,
    ).toBe(true)

    // Re-render passing a genuinely NEW conflict (currentVersion: 4, updated server body) -> resets cleanly!
    const genuinelyNewConflict: VersionConflictState = {
      ...structuredClone(DEFAULT_HARNESS_VERSION_CONFLICT),
      currentVersion: 4,
      current: {
        ...structuredClone(DEFAULT_HARNESS_VERSION_CONFLICT.current!),
        body: '服务器更新至 v4 的全新正文内容',
      },
    }
    rerender(
      <StrictMode>
        <RecordDetailView
          record={DEFAULT_HARNESS_RECORD_E018}
          recordKey="rec-e018"
          sources={DEFAULT_HARNESS_SOURCES}
          revisions={DEFAULT_HARNESS_REVISIONS}
          disputes={DEFAULT_HARNESS_DISPUTES}
          versionConflict={genuinelyNewConflict}
          onSaveRecord={onSaveRecord}
          onResolveVersionConflict={onResolveVersionConflict}
        />
      </StrictMode>,
    )

    expect(
      within(conflictPanel).queryByLabelText('合并结果预览（自由正文，可继续手动微调）'),
    ).toBeNull()
    expect(conflictPanel.textContent).toContain('服务器最新版 (v4)')
  })

  test('[REQ-G05-01 #7b] Opening merge mode locks main editor inputs with inline notice so live body cannot drift and get overwritten on confirm; collapsing unlocks and refreshes merge preview', async () => {
    const { user, onSaveRecord, onResolveVersionConflict } = renderDetail({
      versionConflict: DEFAULT_HARNESS_VERSION_CONFLICT,
    })

    const bodyInput = screen.getByLabelText('自由正文') as HTMLTextAreaElement
    fireEvent.change(bodyInput, { target: { value: '本机初始修改底稿' } })

    const conflictPanel = document.querySelector(
      '[data-conflict-panel="version-conflict"]',
    ) as HTMLElement
    await user.click(within(conflictPanel).getByRole('button', { name: '逐字段合并后保存' }))

    // Clear inline notice shown & main editor body + metadata + modules locked/disabled
    const lockNotice = screen.getByTestId('merge-mode-editor-lock-notice')
    expect(lockNotice.textContent).toContain('逐字段合并模式已打开')
    expect(lockNotice.textContent).toContain('收起合并面板')

    expect(bodyInput.disabled).toBe(true)
    expect(bodyInput.readOnly).toBe(true)
    expect((screen.getByLabelText('执行状态') as HTMLSelectElement).disabled).toBe(true)
    expect((screen.getByLabelText('归档状态') as HTMLSelectElement).disabled).toBe(true)
    expect((screen.getByLabelText('实验目的') as HTMLTextAreaElement).disabled).toBe(true)
    expect((screen.getByLabelText('修订说明（可选）') as HTMLInputElement).disabled).toBe(true)

    // Attempted edits on locked main body editor are blocked (cannot drift!)
    fireEvent.change(bodyInput, { target: { value: '试图绕过锁定篡改的主正文' } })
    expect(bodyInput.value).toBe('本机初始修改底稿')

    // Collapse merge panel -> main editor unlocks cleanly
    await user.click(within(conflictPanel).getByRole('button', { name: '收起逐字段合并' }))
    expect(screen.queryByTestId('merge-mode-editor-lock-notice')).toBeNull()
    expect(bodyInput.disabled).toBe(false)
    expect(bodyInput.readOnly).toBe(false)

    // Edit main body draft while unlocked, then re-open merge mode -> preview reflects latest live body!
    fireEvent.change(bodyInput, { target: { value: '收起合并面板后更新的本机底稿正文' } })
    await user.click(within(conflictPanel).getByRole('button', { name: '逐字段合并后保存' }))
    expect(bodyInput.disabled).toBe(true)

    const bodyPreview = within(conflictPanel).getByLabelText(
      '合并结果预览（自由正文，可继续手动微调）',
    ) as HTMLTextAreaElement
    expect(bodyPreview.value).toBe('收起合并面板后更新的本机底稿正文')

    // Confirm merge -> submits the up-to-date body text with valid v4 response
    onSaveRecord.mockResolvedValueOnce({
      ...DEFAULT_HARNESS_RECORD_E018,
      version: 4,
      revisionId: '30000000-0000-4000-a000-000000000004',
      body: '收起合并面板后更新的本机底稿正文',
    })
    await user.click(within(conflictPanel).getByRole('button', { name: '确认合并并保存' }))

    await waitFor(() => {
      expect(onSaveRecord).toHaveBeenCalledTimes(1)
    })
    const mergedPatch = onSaveRecord.mock.calls[0]?.[0]
    assertValidPatchRecord(mergedPatch)
    expect(mergedPatch.baseVersion).toBe(3)
    expect(mergedPatch.changes.body).toBe('收起合并面板后更新的本机底稿正文')
    expect(onResolveVersionConflict).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('record-detail-view').getAttribute('data-record-version')).toBe('4')
    expect(bodyInput.disabled).toBe(false)
  })
})
