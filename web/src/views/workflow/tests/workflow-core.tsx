import { StrictMode, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { describe, expect, test, vi } from 'vitest'
import { isProcessSnapshot, type RenderProcess } from '../../../../../contracts/process.ts'
import { DEFAULT_HARNESS_WORKFLOW_SNAPSHOT, mountWorkflowViewHarness } from '../harness.ts'
import {
  DEFAULT_WORKFLOW_SAVE_ERROR_MESSAGE,
  SECTION_KEYS,
  STEP_STATE_OPTIONS,
  WorkflowView,
  buildSingleRecordSnapshot,
  createWorkflowDraft,
  extractSafeWorkflowErrorCode,
  formatEventKind,
  formatEvidenceStatus,
  formatExecution,
  formatOccurred,
  formatRecordKind,
  formatSectionLabel,
  formatStepState,
  isCountedExecution,
  isValidGregorianDate,
  isValidOccurred,
  isWorkflowDraftDirty,
  mapWorkflowSaveError,
  moveStep,
  validateWorkflowDraft,
  type WorkflowSnapshot,
} from '../index.ts'
import { SECONDARY_WORKFLOW, stubRenderProcess, renderWorkflow } from './support.tsx'

describe('workflow-state pure helpers & contracts/process.ts invariants', () => {
  test('DEFAULT_HARNESS_WORKFLOW_SNAPSHOT satisfies isProcessSnapshot', () => {
    expect(isProcessSnapshot(DEFAULT_HARNESS_WORKFLOW_SNAPSHOT)).toBe(true)
  })

  test('createWorkflowDraft & moveStep preserve exact records, occurred dates, and distinctRunCount', () => {
    const draft = createWorkflowDraft(DEFAULT_HARNESS_WORKFLOW_SNAPSHOT)
    expect(isWorkflowDraftDirty(DEFAULT_HARNESS_WORKFLOW_SNAPSHOT, draft)).toBe(false)
    expect(draft.distinctRunCount).toBe(2)
    expect(draft.records.map((r) => r.occurred)).toEqual(
      DEFAULT_HARNESS_WORKFLOW_SNAPSHOT.records.map((r) => r.occurred),
    )

    const reordered = moveStep(draft.steps, 1, 'up')
    expect(reordered.map((s) => s.id)).toEqual(['step-2', 'step-1', 'step-3'])
    // Out-of-bounds move is a safe no-op
    expect(moveStep(draft.steps, 0, 'up').map((s) => s.id)).toEqual(['step-1', 'step-2', 'step-3'])
    expect(moveStep(draft.steps, 2, 'down').map((s) => s.id)).toEqual(['step-1', 'step-2', 'step-3'])

    const nextDraft = { ...draft, steps: reordered }
    expect(isWorkflowDraftDirty(DEFAULT_HARNESS_WORKFLOW_SNAPSHOT, nextDraft)).toBe(true)
    expect(nextDraft.distinctRunCount).toBe(2)
    expect(nextDraft.records.map((r) => r.occurred)).toEqual(
      DEFAULT_HARNESS_WORKFLOW_SNAPSHOT.records.map((r) => r.occurred),
    )

    const validated = validateWorkflowDraft(nextDraft)
    expect(validated.ok).toBe(true)
    if (validated.ok) {
      expect(isProcessSnapshot(validated.snapshot)).toBe(true)
      expect(validated.snapshot.distinctRunCount).toBe(2)
      expect(validated.snapshot.steps.every((step) => !('id' in step))).toBe(true)
    }
  })

  test('validateWorkflowDraft enforces non-blank fields, Unicode safety, unique/known refs, set equality, and closed optional fields', () => {
    const base = createWorkflowDraft(DEFAULT_HARNESS_WORKFLOW_SNAPSHOT)

    // Blank optional fields must be omitted cleanly on emitted ProcessStep
    const withBlankOptional = {
      ...base,
      steps: base.steps.map((step, index) =>
        index === 0 ? { ...step, input: '   ', parameters: '' } : step,
      ),
    }
    const cleanResult = validateWorkflowDraft(withBlankOptional)
    expect(cleanResult.ok).toBe(true)
    if (cleanResult.ok) {
      expect(isProcessSnapshot(cleanResult.snapshot)).toBe(true)
      expect('input' in cleanResult.snapshot.steps[0]!).toBe(false)
      expect('parameters' in cleanResult.snapshot.steps[0]!).toBe(false)
    }

    // Unreferenced record detection with exact actionable guidance
    const withoutE02 = {
      ...base,
      steps: base.steps.map((step) => ({
        ...step,
        records: step.records.filter((code) => code !== 'E-02'),
      })),
    }
    const unrefRes = validateWorkflowDraft(withoutE02)
    expect(unrefRes.ok).toBe(false)
    if (!unrefRes.ok) {
      expect(unrefRes.unreferencedRecordCodes).toEqual(['E-02'])
      expect(
        unrefRes.issues.some(
          (i) =>
            i.message === '记录 E-02 尚未被任何步骤引用，请先在至少一个步骤中关联它再保存或导出',
        ),
      ).toBe(true)
    }

    // Forbidden Unicode (NUL and lone UTF-16 surrogates)
    const withNul = {
      ...base,
      title: '坏标题\u0000',
      question: '孤立代理项\uD800',
      steps: base.steps.map((step, idx) =>
        idx === 0 ? { ...step, action: 'ok', output: '坏输出\uDC00' } : step,
      ),
      gaps: ['   '],
      todos: [''],
    }
    const badRes = validateWorkflowDraft(withNul)
    expect(badRes.ok).toBe(false)
    if (!badRes.ok) {
      const codes = badRes.issues.map((i) => `${i.field}:${i.code}`)
      expect(codes).toContain('title:FORBIDDEN_UNICODE')
      expect(codes).toContain('question:FORBIDDEN_UNICODE')
      expect(codes).toContain('steps:FORBIDDEN_UNICODE')
      expect(codes).toContain('gaps:EMPTY_GAP')
      expect(codes).toContain('todos:EMPTY_TODO')
    }

    // Duplicate & unknown step record references
    const withBadRefs = {
      ...base,
      steps: base.steps.map((step, idx) =>
        idx === 0 ? { ...step, records: ['E-01', 'E-01', 'E-99'] } : step,
      ),
    }
    const badRefRes = validateWorkflowDraft(withBadRefs)
    expect(badRefRes.ok).toBe(false)
    if (!badRefRes.ok) {
      expect(badRefRes.issues.some((i) => i.code === 'DUPLICATE_STEP_RECORD')).toBe(true)
      expect(badRefRes.issues.some((i) => i.code === 'UNKNOWN_RECORD_REF')).toBe(true)
    }
  })

  test('buildSingleRecordSnapshot sets distinctRunCount accurately and passes isProcessSnapshot', () => {
    const draft = createWorkflowDraft(DEFAULT_HARNESS_WORKFLOW_SNAPSHOT)

    const expEnded = buildSingleRecordSnapshot(draft, 'E-01')
    expect(expEnded.ok).toBe(true)
    if (expEnded.ok) {
      expect(expEnded.snapshot.scope).toBe('record')
      expect(expEnded.snapshot.distinctRunCount).toBe(1)
      expect(isProcessSnapshot(expEnded.snapshot)).toBe(true)
    }

    const expRunning = buildSingleRecordSnapshot(draft, 'E-02')
    expect(expRunning.ok).toBe(true)
    if (expRunning.ok) {
      expect(expRunning.snapshot.distinctRunCount).toBe(1)
      expect(isProcessSnapshot(expRunning.snapshot)).toBe(true)
    }

    const discussionDraft = buildSingleRecordSnapshot(draft, 'D-03')
    expect(discussionDraft.ok).toBe(true)
    if (discussionDraft.ok) {
      expect(discussionDraft.snapshot.distinctRunCount).toBe(0)
      expect(isProcessSnapshot(discussionDraft.snapshot)).toBe(true)
    }

    // Counted execution matrix check
    expect(isCountedExecution({ kind: 'experiment', execution: 'aborted' })).toBe(true)
    expect(isCountedExecution({ kind: 'plan', execution: 'running' })).toBe(true)
    expect(isCountedExecution({ kind: 'plan', execution: 'ended' })).toBe(true)
    expect(isCountedExecution({ kind: 'experiment', execution: 'planned' })).toBe(false)
    expect(isCountedExecution({ kind: 'experiment', execution: 'cancelled' })).toBe(false)
    expect(isCountedExecution({ kind: 'experiment', execution: 'draft' })).toBe(false)
    expect(isCountedExecution({ kind: 'measurement', execution: 'ended' })).toBe(false)
    expect(isCountedExecution({ kind: 'discussion', execution: 'ended' })).toBe(false)

    expect(buildSingleRecordSnapshot(draft, 'E-MISSING').ok).toBe(false)
  })

  test('honest Chinese formatters cover all enum variants without fabricating time or attachment', () => {
    // Occurred precision honesty
    expect(formatOccurred({ localDate: null, precision: 'unknown' })).toContain('日期未记录')
    const dayText = formatOccurred({ localDate: '2026-04-13', precision: 'day' })
    expect(dayText).toContain('2026-04-13')
    expect(dayText).not.toMatch(/\d{2}:\d{2}/)
    const minText = formatOccurred({
      localDate: '2026-04-12',
      localTime: '22:15',
      zone: 'Asia/Shanghai',
      precision: 'minute',
    })
    expect(minText).toBe('2026-04-12 22:15（Asia/Shanghai）')
    const secText = formatOccurred({
      localDate: '2026-04-15',
      localTime: '09:12:34',
      zone: 'Asia/Shanghai',
      precision: 'second',
    })
    expect(secText).toBe('2026-04-15 09:12:34（Asia/Shanghai）')

    // All 8 record kinds
    const kinds = [
      'experiment',
      'observation',
      'measurement',
      'discussion',
      'plan',
      'todo',
      'note',
      'reservation',
    ] as const
    expect(new Set(kinds.map(formatRecordKind)).size).toBe(8)

    // All 6 executions
    const executions = ['draft', 'planned', 'running', 'ended', 'aborted', 'cancelled'] as const
    expect(new Set(executions.map(formatExecution)).size).toBe(6)

    // All 5 step states
    expect(STEP_STATE_OPTIONS.length).toBe(5)
    expect(new Set(STEP_STATE_OPTIONS.map((o) => formatStepState(o.value))).size).toBe(5)

    // All 4 event kinds
    const eventKinds = ['observation', 'measurement', 'return', 'note'] as const
    expect(new Set(eventKinds.map(formatEventKind)).size).toBe(4)

    // All 4 evidence statuses — NEVER "已随附"
    const statuses = ['text', 'external', 'unselected', 'missing'] as const
    const formattedStatuses = statuses.map(formatEvidenceStatus)
    expect(formattedStatuses).toEqual([
      '文字摘录',
      '仅外部位置引用（未随附）',
      '未选择随附',
      '原件缺失',
    ])
    for (const label of formattedStatuses) {
      expect(label).not.toContain('已随附')
    }

    // All 8 section labels
    expect(SECTION_KEYS.length).toBe(8)
    expect(new Set(SECTION_KEYS.map(formatSectionLabel)).size).toBe(8)
  })
})

describe('WorkflowView UI, accessibility, state & contract compliance', () => {
  test('renders overview, no-method badge, special chars safely as text, unknown date, and honest evidence statuses', () => {
    const onRetrySync = vi.fn()
    renderWorkflow({
      methodLabel: null,
      offline: true,
      saveState: { state: 'failed', code: 'NETWORK_INTERRUPTED', localCopy: true },
      onRetrySync,
    })

    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('WF-2026-04 · v1')
    expect(screen.getByTestId('workflow-asof-badge').textContent).toContain('2026-04-14T08:30:00Z')
    expect(screen.getByTestId('workflow-method-badge').textContent).toContain(
      '无关联方法模板（自由过程记录）',
    )
    expect(screen.getByTestId('workflow-offline-badge').textContent).toContain(
      '关闭 AI 亦可编排并导出独立 Markdown',
    )
    expect(screen.getByTestId('workflow-run-count').textContent).toContain('2')
    expect(screen.getByTestId('workflow-run-count').textContent).toContain(
      '按原运行去重，调整步骤顺序或多次引用同一记录不增加运行数',
    )

    // Special chars rendered strictly as plain text (no injected <标签> HTML elements)
    expect(document.querySelector('标签')).toBeNull()
    const titleInput = screen.getByLabelText('工作流标题') as HTMLInputElement
    expect(titleInput.value).toBe('Ni-Fe 催化剂析氧活性筛选 | <标签> 批次')

    const e01Card = screen.getByTestId('workflow-record-E-01')
    expect(e01Card.textContent).toContain('−1.40 V')
    expect(e01Card.textContent).toContain('<标签>')
    expect(e01Card.textContent).toContain('|')
    // Cross-midnight event rendered with real next-day timestamp
    expect(e01Card.textContent).toContain('2026-04-13 00:40（Asia/Shanghai）')

    // Unknown date & day precision honesty
    expect(screen.getByTestId('workflow-record-occurred-D-03').textContent).toContain(
      '日期未记录（未知）',
    )
    const e02Occurred = screen.getByTestId('workflow-record-occurred-E-02').textContent ?? ''
    expect(e02Occurred).toContain('2026-04-13（仅精确到日）')
    expect(e02Occurred).not.toMatch(/\d{2}:\d{2}/)

    // Honest evidence statuses — NEVER "已随附"
    const viewText = screen.getByTestId('workflow-view').textContent ?? ''
    expect(viewText).toContain('文字摘录')
    expect(viewText).toContain('仅外部位置引用（未随附）')
    expect(viewText).toContain('未选择随附')
    expect(viewText).toContain('原件缺失')
    expect(viewText).not.toContain('已随附')

    // Method label renders when provided
    cleanup()
    renderWorkflow({ methodLabel: 'OER 三电极筛选模板 v2' })
    expect(screen.getByTestId('workflow-method-badge').textContent).toContain(
      '关联方法：OER 三电极筛选模板 v2',
    )
  })

  test('keyboard step reorder preserves DOM identity, real occurred dates, distinctRunCount, boundary focus, and single live announcement', async () => {
    const { user, onSaveWorkflow } = renderWorkflow()

    const stepsList = screen.getByTestId('workflow-steps-list')
    // Per dynamic-sort: NEVER put aria-live on <ol>
    expect(stepsList.getAttribute('aria-live')).toBeNull()

    const step2Before = screen.getByTestId('workflow-step-step-2')
    const e01OccurredBefore = screen.getByTestId('workflow-record-occurred-E-01').textContent
    const e02OccurredBefore = screen.getByTestId('workflow-record-occurred-E-02').textContent
    const d03OccurredBefore = screen.getByTestId('workflow-record-occurred-D-03').textContent

    // Move step 2 up to index 0 (hits top boundary -> focus shifts to step 2's 下移 button)
    const step2UpBtn = within(step2Before).getByRole('button', { name: /^上移步骤 2/ })
    await user.click(step2UpBtn)

    const itemsAfterUp = within(stepsList).getAllByRole('listitem')
    expect(itemsAfterUp.map((el) => el.getAttribute('data-step-id'))).toEqual([
      'step-2',
      'step-1',
      'step-3',
    ])
    // Exact DOM node identity preserved via stable step.id key
    expect(itemsAfterUp[0]).toBe(step2Before)

    // Boundary focus check: 上移 is now disabled, so focus moved smoothly to 下移 on the same step
    const step2DownBtn = within(step2Before).getByRole('button', { name: /^下移步骤 1/ })
    expect(document.activeElement).toBe(step2DownBtn)
    expect(document.activeElement).not.toBe(document.body)

    // Single persistent role="status" live region announced the move
    const liveStatus = screen.getByTestId('workflow-live-status')
    expect(liveStatus.getAttribute('role')).toBe('status')
    expect(liveStatus.textContent).toContain('移至第 1 步')

    // Move step 2 down twice: index 0 -> 1 (middle: stays on 下移), then 1 -> 2 (bottom boundary: shifts to 上移)
    await user.click(step2DownBtn)
    expect(
      within(stepsList)
        .getAllByRole('listitem')
        .map((el) => el.getAttribute('data-step-id')),
    ).toEqual(['step-1', 'step-2', 'step-3'])
    const step2DownMiddle = within(step2Before).getByRole('button', { name: /^下移步骤 2/ })
    expect(document.activeElement).toBe(step2DownMiddle)

    await user.click(step2DownMiddle)
    expect(
      within(stepsList)
        .getAllByRole('listitem')
        .map((el) => el.getAttribute('data-step-id')),
    ).toEqual(['step-1', 'step-3', 'step-2'])
    const step2UpBottom = within(step2Before).getByRole('button', { name: /^上移步骤 3/ })
    expect(document.activeElement).toBe(step2UpBottom)

    // Real occurred dates & distinctRunCount remain strictly untouched
    expect(screen.getByTestId('workflow-record-occurred-E-01').textContent).toBe(e01OccurredBefore)
    expect(screen.getByTestId('workflow-record-occurred-E-02').textContent).toBe(e02OccurredBefore)
    expect(screen.getByTestId('workflow-record-occurred-D-03').textContent).toBe(d03OccurredBefore)
    expect(screen.getByTestId('workflow-run-count-value').textContent).toBe('2')

    // Saving emits valid ProcessSnapshot with reordered steps and intact run count
    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(onSaveWorkflow).toHaveBeenCalledTimes(1)
    const saved = onSaveWorkflow.mock.calls[0]![0]
    expect(isProcessSnapshot(saved)).toBe(true)
    expect(saved.distinctRunCount).toBe(2)
    expect(saved.steps.map((s) => s.records)).toEqual([['E-01'], ['E-01', 'D-03'], ['E-02']])
  })

  test('multi-step reference to E-01 works without inflating distinctRunCount', async () => {
    const { user, onSaveWorkflow } = renderWorkflow()

    const step2 = screen.getByTestId('workflow-step-step-2')
    await user.click(within(step2).getByRole('button', { name: /^编辑步骤 2/ }))

    // Check E-01 inside Step 2 (already referenced by Step 1 and Step 3)
    const e01Checkbox = within(step2).getByRole('checkbox', {
      name: /E-01 v2/,
    }) as HTMLInputElement
    expect(e01Checkbox.checked).toBe(false)
    await user.click(e01Checkbox)
    expect(e01Checkbox.checked).toBe(true)

    // E-01 now referenced by all 3 steps, while distinctRunCount remains 2
    expect(screen.getByTestId('workflow-record-E-01').textContent).toContain('已被 3 个步骤引用')
    expect(screen.getByTestId('workflow-run-count-value').textContent).toBe('2')

    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(onSaveWorkflow).toHaveBeenCalledTimes(1)
    const saved = onSaveWorkflow.mock.calls[0]![0]
    expect(isProcessSnapshot(saved)).toBe(true)
    expect(saved.distinctRunCount).toBe(2)
    expect(saved.steps[1]?.records).toEqual(['E-02', 'E-01'])
  })

  test('add step focuses action input and edit saves closed optional fields', async () => {
    const { user, onSaveWorkflow } = renderWorkflow()

    // Add step -> opens editor and focuses action input immediately
    await user.click(screen.getByRole('button', { name: '新增步骤' }))
    const newStep = screen.getByTestId('workflow-step-step-4')
    const actionInput = within(newStep).getByLabelText('步骤动作（必填）')
    expect(document.activeElement).toBe(actionInput)

    await user.type(actionInput, '汇总 550 ℃ 复测结果')
    await user.selectOptions(within(newStep).getByLabelText('步骤状态'), 'skipped')
    await user.type(within(newStep).getByLabelText('原因'), '等待 BET 排期')
    // Blank optional field must be omitted cleanly on emitted snapshot
    await user.type(within(newStep).getByLabelText('输入'), '   ')

    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(onSaveWorkflow).toHaveBeenCalledTimes(1)
    const saved = onSaveWorkflow.mock.calls[0]![0]
    expect(isProcessSnapshot(saved)).toBe(true)
    expect(saved.steps[3]).toEqual({
      action: '汇总 550 ℃ 复测结果',
      state: 'skipped',
      records: [],
      reason: '等待 BET 排期',
    })
    expect('input' in saved.steps[3]!).toBe(false)
  })

  test('remove step Dialog warns on unreferenced record, Escape restores focus, and confirm moves focus to neighbor', async () => {
    const { user } = renderWorkflow()

    await user.click(screen.getByRole('button', { name: '新增步骤' }))
    const newStep = screen.getByTestId('workflow-step-step-4')

    // Remove step 2 (sole reference to E-02): Dialog warns, Escape restores focus to trigger
    const step2 = screen.getByTestId('workflow-step-step-2')
    const removeStep2Btn = within(step2).getByRole('button', { name: /^移除步骤 2/ })
    await user.click(removeStep2Btn)

    expect(screen.getByTestId('remove-step-unreferenced-warning').textContent).toContain('E-02')
    await user.keyboard('{Escape}')
    await waitFor(() => {
      expect(document.activeElement).toBe(removeStep2Btn)
    })
    expect(screen.queryByTestId('workflow-step-step-2')).not.toBeNull()

    // Re-open remove dialog on step 4 and confirm removal -> focus moves to neighbor step edit button
    const removeStep4Btn = within(newStep).getByRole('button', { name: /^移除步骤 4/ })
    await user.click(removeStep4Btn)
    await user.click(screen.getByRole('button', { name: '确认移除' }))

    expect(screen.queryByTestId('workflow-step-step-4')).toBeNull()
    const step3EditBtn = within(screen.getByTestId('workflow-step-step-3')).getByRole('button', {
      name: /^编辑步骤 3/,
    })
    await waitFor(() => {
      expect(document.activeElement).toBe(step3EditBtn)
    })
  })

  test('blocks save and export with actionable role="alert" when a record is unreferenced or title is blank', async () => {
    const { user, onSaveWorkflow } = renderWorkflow()

    // Uncheck E-02 in Step 2 so E-02 is unreferenced
    const step2 = screen.getByTestId('workflow-step-step-2')
    await user.click(within(step2).getByRole('button', { name: /^编辑步骤 2/ }))
    await user.click(within(step2).getByRole('checkbox', { name: /E-02 v1/ }))

    const expectedGuidance =
      '记录 E-02 尚未被任何步骤引用，请先在至少一个步骤中关联它再保存或导出'
    expect(screen.getByTestId('workflow-unreferenced-hint').textContent).toContain(expectedGuidance)

    // Both Save and Preview Markdown must block with role="alert"
    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(onSaveWorkflow).not.toHaveBeenCalled()
    expect(screen.getByTestId('workflow-validation-alert').textContent).toContain(expectedGuidance)

    await user.click(screen.getByRole('button', { name: '预览过程 Markdown' }))
    expect(screen.queryByTestId('markdown-preview-pre')).toBeNull()
    expect(screen.getByTestId('workflow-validation-alert').textContent).toContain(expectedGuidance)

    // Blank title sets aria-invalid and conditional aria-describedby
    const titleInput = screen.getByLabelText('工作流标题')
    expect(titleInput.getAttribute('aria-describedby')).toBeNull()
    await user.clear(titleInput)
    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(titleInput.getAttribute('aria-invalid')).toBe('true')
    expect(titleInput.getAttribute('aria-describedby')).toBeTruthy()
    expect(onSaveWorkflow).not.toHaveBeenCalled()
  })

  test('gaps & todos add/remove manage keyboard focus cleanly and never fall to body', async () => {
    const { user, onSaveWorkflow } = renderWorkflow()

    // Add a new gap
    const newGapInput = screen.getByLabelText('新增缺口或未决事项')
    await user.type(newGapInput, '尚未完成 XPS 表面态分析')
    await user.click(screen.getByRole('button', { name: '添加缺口' }))
    expect(within(screen.getByTestId('workflow-gaps-list')).getAllByRole('listitem')).toHaveLength(
      3,
    )

    // Add a new todo via Enter key (IME-safe)
    const newTodoInput = screen.getByLabelText('新增待办或下一步')
    await user.type(newTodoInput, '预约下周二 XPS 机时{Enter}')
    expect(within(screen.getByTestId('workflow-todos-list')).getAllByRole('listitem')).toHaveLength(
      3,
    )

    // Remove all gaps one by one and verify focus handoff
    const removeGap1 = screen.getByRole('button', { name: '移除第 1 条缺口与未决事项' })
    await user.click(removeGap1)
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: '移除第 1 条缺口与未决事项' }),
    )
    await user.click(screen.getByRole('button', { name: '移除第 1 条缺口与未决事项' }))
    await user.click(screen.getByRole('button', { name: '移除第 1 条缺口与未决事项' }))
    expect(document.activeElement).toBe(newGapInput)
    expect(document.activeElement).not.toBe(document.body)

    // Save verifies updated gaps & todos
    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(onSaveWorkflow).toHaveBeenCalledTimes(1)
    const saved = onSaveWorkflow.mock.calls[0]![0]
    expect(isProcessSnapshot(saved)).toBe(true)
    expect(saved.gaps).toEqual([])
    expect(saved.todos).toContain('预约下周二 XPS 机时')
  })

  test('offline workflow & single-record Markdown preview, copy guard, export, and fallback renderer work cleanly', async () => {
    const { user, onExportMarkdown, onOpenRecord } = renderWorkflow()

    let resolveClipboard: (() => void) | null = null
    const writeText = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveClipboard = resolve
        }),
    )
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    // Open record callback passes code and button trigger
    const step1 = screen.getByTestId('workflow-step-step-1')
    const openE01Btn = within(step1).getByRole('button', { name: '查看记录 E-01' })
    await user.click(openE01Btn)
    expect(onOpenRecord).toHaveBeenCalledWith('E-01', openE01Btn)

    // Workflow Markdown preview & export
    await user.click(screen.getByRole('button', { name: '预览过程 Markdown' }))
    const pre = screen.getByTestId('markdown-preview-pre')
    expect(pre.textContent).toContain('# [WORKFLOW] Ni-Fe 催化剂析氧活性筛选 | <标签> 批次')

    await user.click(screen.getByRole('button', { name: '导出 Markdown' }))
    expect(onExportMarkdown).toHaveBeenCalledTimes(1)
    const wfExport = onExportMarkdown.mock.calls[0]![0]
    expect(wfExport.scope).toBe('workflow')
    expect(isProcessSnapshot(wfExport.snapshot)).toBe(true)
    expect(wfExport.markdown).toContain('# [WORKFLOW]')

    // Start async copy, close dialog before promise resolves -> stale copy must be ignored!
    await user.click(screen.getByRole('button', { name: '复制 Markdown' }))
    expect(writeText).toHaveBeenCalledTimes(1)
    await user.click(screen.getByRole('button', { name: '关闭' }))

    await act(async () => {
      resolveClipboard?.()
    })
    expect(screen.queryByTestId('markdown-copy-status')).toBeNull()

    // Immediate copy success inside an open dialog
    const instantWriteText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: instantWriteText },
    })

    // Single-record Markdown export for counted experiment E-01 (distinctRunCount = 1)
    await user.click(screen.getByRole('button', { name: '导出单条 Markdown（E-01）' }))
    expect(screen.getByTestId('markdown-preview-pre').textContent).toContain('runs: 1')
    await user.click(screen.getByRole('button', { name: '复制 Markdown' }))
    await waitFor(() => {
      expect(screen.getByTestId('markdown-copy-status').textContent).toContain('已复制到剪贴板')
    })
    await user.click(screen.getByRole('button', { name: '导出 Markdown' }))
    const e01Export = onExportMarkdown.mock.calls[1]![0]
    expect(e01Export.scope).toBe('record')
    expect(e01Export.snapshot.distinctRunCount).toBe(1)
    expect(isProcessSnapshot(e01Export.snapshot)).toBe(true)
    await user.click(screen.getByRole('button', { name: '关闭' }))

    // Single-record Markdown export for uncounted discussion D-03 (distinctRunCount = 0)
    await user.click(screen.getByRole('button', { name: '导出单条 Markdown（D-03）' }))
    expect(screen.getByTestId('markdown-preview-pre').textContent).toContain('runs: 0')
    await user.click(screen.getByRole('button', { name: '导出 Markdown' }))
    const d03Export = onExportMarkdown.mock.calls[2]![0]
    expect(d03Export.scope).toBe('record')
    expect(d03Export.snapshot.distinctRunCount).toBe(0)
    expect(isProcessSnapshot(d03Export.snapshot)).toBe(true)

    // Default real renderProcess from modules/render/markdown when renderProcess prop is omitted
    cleanup()
    const { user: user2 } = renderWorkflow({ renderProcess: undefined })
    await user2.click(screen.getByRole('button', { name: '预览过程 Markdown' }))
    const defaultMarkdown = screen.getByTestId('markdown-preview-pre').textContent ?? ''
    expect(defaultMarkdown).toContain('去重独立运行数')
    expect(defaultMarkdown).toContain('仅外部位置引用（未随附原件字节，需在原设备核对）')
    expect(defaultMarkdown).toContain('&lt;标签&gt;')
    expect(defaultMarkdown).not.toContain('<标签>')
  })

  test('supports readOnly mode, draft reset, and SaveStatus callbacks', async () => {
    const onRetrySync = vi.fn()
    const onInspectConflict = vi.fn()
    const { user, rerender } = renderWorkflow({
      saveState: { state: 'failed', code: 'NETWORK_INTERRUPTED', localCopy: true },
      onRetrySync,
      onInspectConflict,
    })

    await user.click(screen.getByRole('button', { name: '重试' }))
    expect(onRetrySync).toHaveBeenCalledTimes(1)

    // Edit title and reorder step, then reset draft
    const titleInput = screen.getByLabelText('工作流标题') as HTMLInputElement
    await user.type(titleInput, ' 临时修改')
    await user.click(
      within(screen.getByTestId('workflow-step-step-2')).getByRole('button', { name: /^上移步骤 2/ }),
    )
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain('有未保存修改')

    await user.click(screen.getByRole('button', { name: '还原未保存修改' }))
    expect(titleInput.value).toBe('Ni-Fe 催化剂析氧活性筛选 | <标签> 批次')
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain(
      '与当前已保存版本一致',
    )
    expect(
      within(screen.getByTestId('workflow-steps-list'))
        .getAllByRole('listitem')
        .map((el) => el.getAttribute('data-step-id')),
    ).toEqual(['step-1', 'step-2', 'step-3'])

    // Conflict callback and readOnly mode still allows offline Markdown preview
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={DEFAULT_HARNESS_WORKFLOW_SNAPSHOT}
          workflowKey="wf-1"
          readOnly
          saveState={{ state: 'conflict', baseVersion: 1, currentVersion: 2 }}
          renderProcess={stubRenderProcess}
          onInspectConflict={onInspectConflict}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: '查看差异' }))
    expect(onInspectConflict).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: '保存工作流' })).toBeNull()
    expect(screen.queryByRole('button', { name: '新增步骤' })).toBeNull()
    expect((screen.getByLabelText('工作流标题') as HTMLInputElement).readOnly).toBe(true)

    await user.click(screen.getByRole('button', { name: '预览过程 Markdown' }))
    expect(screen.getByTestId('markdown-preview-pre').textContent).toContain('# [WORKFLOW]')
  })

  test('synchronously resets state on workflowKey switch and discards stale async save completions under StrictMode', async () => {
    let resolveSlowSave: (() => void) | null = null
    const slowSave = vi.fn(
      (_next: WorkflowSnapshot) =>
        new Promise<void>((resolve) => {
          resolveSlowSave = resolve
        }),
    )

    const { user, rerender } = renderWorkflow({
      workflowKey: 'wf-a',
      onSaveWorkflow: slowSave,
    })

    // Dirty Workflow A and start an in-flight async save
    const titleInput = screen.getByLabelText('工作流标题') as HTMLInputElement
    await user.clear(titleInput)
    await user.type(titleInput, 'A 的临时未保存标题')
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain('有未保存修改')

    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(slowSave).toHaveBeenCalledTimes(1)
    expect((screen.getByRole('button', { name: '保存中…' }) as HTMLButtonElement).disabled).toBe(
      true,
    )

    // Switch workflowKey to Workflow B while Workflow A's save is still pending
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={SECONDARY_WORKFLOW}
          workflowKey="wf-b"
          renderProcess={stubRenderProcess}
          onSaveWorkflow={slowSave}
        />
      </StrictMode>,
    )

    // Zero 1-frame cross-workflow leak: Workflow B renders clean immediately
    const bTitleInput = screen.getByLabelText('工作流标题') as HTMLInputElement
    expect(bTitleInput.value).toBe('次级对比工作流')
    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('WF-2026-09 · v3')
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain(
      '与当前已保存版本一致',
    )
    expect((screen.getByRole('button', { name: '保存工作流' }) as HTMLButtonElement).disabled).toBe(
      false,
    )

    // Edit Workflow B so we verify stale A resolution does NOT overwrite B's dirty/committed state
    await user.type(bTitleInput, '（编辑中）')
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain('有未保存修改')

    // Resolve stale Workflow A save promise -> MUST be ignored!
    await act(async () => {
      resolveSlowSave?.()
    })

    expect(screen.queryByTestId('workflow-save-notice')).toBeNull()
    expect(screen.queryByTestId('workflow-save-error')).toBeNull()
    expect(bTitleInput.value).toBe('次级对比工作流（编辑中）')
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain('有未保存修改')
  })

  test('discards stale async save rejection after snapshot.version changes under StrictMode', async () => {
    let rejectSlowSave: ((err: Error) => void) | null = null
    const failingSave = vi.fn(
      () =>
        new Promise<void>((_, reject) => {
          rejectSlowSave = reject
        }),
    )

    const { user, rerender } = renderWorkflow({
      workflowKey: 'wf-same',
      onSaveWorkflow: failingSave,
    })

    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(failingSave).toHaveBeenCalledTimes(1)

    const bumped: WorkflowSnapshot = {
      ...DEFAULT_HARNESS_WORKFLOW_SNAPSHOT,
      version: 2,
      title: '服务端已更新 v2',
    }
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={bumped}
          workflowKey="wf-same"
          renderProcess={stubRenderProcess}
          onSaveWorkflow={failingSave}
        />
      </StrictMode>,
    )

    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('WF-2026-04 · v2')

    await act(async () => {
      rejectSlowSave?.(new Error('来自旧版本 v1 的网络超时'))
    })

    expect(screen.queryByTestId('workflow-save-error')).toBeNull()
    expect((screen.getByLabelText('工作流标题') as HTMLInputElement).value).toBe('服务端已更新 v2')
  })

  test('mountWorkflowViewHarness mounts cleanly, logs interactions, and supports setState without network calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const host = document.createElement('div')
    document.body.appendChild(host)

    const harness = mountWorkflowViewHarness(host, {
      renderProcess: stubRenderProcess,
    })

    await waitFor(() => {
      expect(within(host).getByTestId('workflow-code-badge').textContent).toContain(
        'WF-2026-04 · v1',
      )
    })

    fireEvent.click(within(host).getByRole('button', { name: '预览过程 Markdown' }))
    fireEvent.click(within(host).getByRole('button', { name: '导出 Markdown' }))
    expect(harness.log.exports).toHaveLength(1)
    expect(isProcessSnapshot(harness.log.exports[0]!.snapshot)).toBe(true)

    act(() => {
      harness.setState({
        snapshot: SECONDARY_WORKFLOW,
        workflowKey: 'wf-2',
        methodLabel: '电化学方法 B',
      })
    })

    await waitFor(() => {
      expect(within(host).getByTestId('workflow-code-badge').textContent).toContain(
        'WF-2026-09 · v3',
      )
      expect(within(host).getByTestId('workflow-method-badge').textContent).toContain(
        '关联方法：电化学方法 B',
      )
    })

    expect(fetchSpy).not.toHaveBeenCalled()
    act(() => {
      harness.unmount()
    })
    host.remove()
  })
})

describe('WorkflowView adversarial review regression tests', () => {
  test('P0-1: rejects invalid Gregorian dates, malformed occurred, and forbidden Unicode in draft.code/records, and catches throwing renderProcess safely', async () => {
    // Pure helper checks for real Gregorian calendar & occurred integrity
    expect(isValidGregorianDate('2023-02-29')).toBe(false)
    expect(isValidGregorianDate('2024-02-29')).toBe(true)
    expect(isValidOccurred({ localDate: '2023-02-29', precision: 'day' })).toBe(false)
    expect(isValidOccurred({ localDate: '2026-04-12', localTime: '22:15', precision: 'day' })).toBe(
      false,
    )
    expect(
      isValidOccurred({ localDate: '2026-04-12', localTime: '25:00', precision: 'minute' }),
    ).toBe(false)
    expect(
      isValidOccurred({
        localDate: '2026-04-12',
        localTime: '12:00',
        zone: '   ',
        precision: 'minute',
      }),
    ).toBe(false)
    expect(isValidOccurred({ localDate: '2026-04-12', precision: 'unknown' })).toBe(false)

    // Invalid Gregorian date 2023-02-29 inside record blocks both workflow validation and single-record build
    const invalidDateSnapshot: WorkflowSnapshot = {
      ...DEFAULT_HARNESS_WORKFLOW_SNAPSHOT,
      records: DEFAULT_HARNESS_WORKFLOW_SNAPSHOT.records.map((rec) =>
        rec.code === 'E-02'
          ? { ...rec, occurred: { localDate: '2023-02-29', precision: 'day' as const } }
          : rec,
      ),
    }
    const invalidDateDraft = createWorkflowDraft(invalidDateSnapshot)
    const wfDateRes = validateWorkflowDraft(invalidDateDraft)
    expect(wfDateRes.ok).toBe(false)
    if (!wfDateRes.ok) {
      expect(wfDateRes.issues.some((i) => i.code === 'INVALID_OCCURRED')).toBe(true)
    }
    const singleDateRes = buildSingleRecordSnapshot(invalidDateDraft, 'E-02')
    expect(singleDateRes.ok).toBe(false)

    // Forbidden Unicode in draft.code and nested record fields (body, sections, evidence, events)
    const badCodeDraft = {
      ...createWorkflowDraft(DEFAULT_HARNESS_WORKFLOW_SNAPSHOT),
      code: 'WF-BAD\u0000',
    }
    const badCodeRes = validateWorkflowDraft(badCodeDraft)
    expect(badCodeRes.ok).toBe(false)
    if (!badCodeRes.ok) {
      expect(badCodeRes.issues.some((i) => i.field === 'snapshot' && i.code === 'FORBIDDEN_UNICODE')).toBe(
        true,
      )
    }

    const badRecordSnapshot: WorkflowSnapshot = {
      ...DEFAULT_HARNESS_WORKFLOW_SNAPSHOT,
      records: DEFAULT_HARNESS_WORKFLOW_SNAPSHOT.records.map((rec) =>
        rec.code === 'E-01'
          ? {
              ...rec,
              evidence: [
                ...rec.evidence,
                { code: 'S-99', version: 1, status: 'text' as const, excerpt: 'bad\uD800' },
              ],
            }
          : rec,
      ),
    }
    const badRecDraft = createWorkflowDraft(badRecordSnapshot)
    expect(validateWorkflowDraft(badRecDraft).ok).toBe(false)
    expect(buildSingleRecordSnapshot(badRecDraft, 'E-01').ok).toBe(false)

    // UI: invalid 2023-02-29 date produces role="alert" on workflow & record preview without crashing
    const { user } = renderWorkflow({
      snapshot: invalidDateSnapshot,
      renderProcess: undefined,
    })
    await user.click(screen.getByRole('button', { name: '预览过程 Markdown' }))
    expect(screen.queryByTestId('markdown-preview-pre')).toBeNull()
    const dateAlert = screen.getByTestId('workflow-validation-alert')
    expect(dateAlert.getAttribute('role')).toBe('alert')
    expect(dateAlert.textContent).toContain('E-02')
    expect(document.activeElement).toBe(dateAlert)

    await user.click(screen.getByRole('button', { name: '导出单条 Markdown（E-02）' }))
    expect(screen.queryByTestId('markdown-preview-pre')).toBeNull()
    expect(screen.getByTestId('workflow-validation-alert').textContent).toContain('E-02')

    // UI: throwing custom renderProcess NEVER crashes React and NEVER echoes raw error.message
    cleanup()
    const throwingRenderer: RenderProcess = () => {
      throw new Error('RAW_SECRET_INTERNAL_STACK https://internal.local/?token=SECRET_XYZ')
    }
    const { user: userThrow } = renderWorkflow({
      renderProcess: throwingRenderer,
    })

    await userThrow.click(screen.getByRole('button', { name: '预览过程 Markdown' }))
    expect(screen.queryByTestId('markdown-preview-pre')).toBeNull()
    const wfThrowAlert = screen.getByTestId('workflow-validation-alert')
    expect(wfThrowAlert.getAttribute('role')).toBe('alert')
    expect(wfThrowAlert.textContent).toContain(
      '无法生成离线过程 Markdown：当前快照数据未通过安全或日期完整性校验。',
    )
    expect(wfThrowAlert.textContent).not.toContain('RAW_SECRET_INTERNAL_STACK')
    expect(wfThrowAlert.textContent).not.toContain('SECRET_XYZ')
    expect(document.activeElement).toBe(wfThrowAlert)

    await userThrow.click(screen.getByRole('button', { name: '导出单条 Markdown（E-01）' }))
    expect(screen.queryByTestId('markdown-preview-pre')).toBeNull()
    const recThrowAlert = screen.getByTestId('workflow-validation-alert')
    expect(recThrowAlert.textContent).toContain(
      '无法生成离线过程 Markdown：当前快照数据未通过安全或日期完整性校验。',
    )
    expect(recThrowAlert.textContent).not.toContain('RAW_SECRET_INTERNAL_STACK')
    expect(document.activeElement).toBe(recThrowAlert)

    // P1-6 null guard: passing null at runtime still uses defaultRenderProcess safely
    cleanup()
    const { user: userNull } = renderWorkflow({
      renderProcess: null as unknown as RenderProcess,
    })
    await userNull.click(screen.getByRole('button', { name: '预览过程 Markdown' }))
    expect(screen.getByTestId('markdown-preview-pre').textContent).toContain('去重独立运行数')
  })

  test('P1-1: never reflects untrusted raw Error messages/URLs/secrets and maps allowlisted structured codes to Chinese', async () => {
    // Pure helper verification
    expect(extractSafeWorkflowErrorCode(new Error('POST https://internal?token=SECRET'))).toBeNull()
    expect(mapWorkflowSaveError(new Error('POST https://internal?token=SECRET'))).toBe(
      DEFAULT_WORKFLOW_SAVE_ERROR_MESSAGE,
    )
    expect(extractSafeWorkflowErrorCode({ error: { code: 'VERSION_CONFLICT' } })).toBe(
      'VERSION_CONFLICT',
    )
    expect(extractSafeWorkflowErrorCode({ code: 'RATE_LIMITED' })).toBe('RATE_LIMITED')
    expect(extractSafeWorkflowErrorCode(new Error('SESSION_EXPIRED'))).toBe('SESSION_EXPIRED')
    expect(extractSafeWorkflowErrorCode(new Error('UNLISTED_INTERNAL_CODE'))).toBeNull()
    expect(mapWorkflowSaveError({ error: { code: 'VERSION_CONFLICT' } })).toContain('版本已更新')

    // UI: untrusted raw Error rejection does NOT leak URL or secret and focuses save-error alert
    const rawErrorSave = vi.fn(async () => {
      throw new Error('POST https://internal?token=SECRET <script>alert(1)</script>')
    })
    const { user } = renderWorkflow({ onSaveWorkflow: rawErrorSave })
    await user.click(screen.getByRole('button', { name: '保存工作流' }))

    const errBanner = await screen.findByTestId('workflow-save-error')
    expect(errBanner.getAttribute('role')).toBe('alert')
    expect(errBanner.textContent).toContain('保存工作流失败，请稍后重试。')
    expect(errBanner.textContent).not.toContain('https://internal')
    expect(errBanner.textContent).not.toContain('SECRET')
    expect(errBanner.textContent).not.toContain('<script>')
    expect(document.activeElement).toBe(errBanner)

    // UI: structured { error: { code: 'VERSION_CONFLICT' } } maps to Chinese guidance
    cleanup()
    const conflictSave = vi.fn(async () => {
      throw { error: { code: 'VERSION_CONFLICT' } }
    })
    const { user: userConflict } = renderWorkflow({ onSaveWorkflow: conflictSave })
    await userConflict.click(screen.getByRole('button', { name: '保存工作流' }))

    const conflictBanner = await screen.findByTestId('workflow-save-error')
    expect(conflictBanner.textContent).toContain('版本已更新')
    expect(conflictBanner.textContent).not.toContain('VERSION_CONFLICT')
    expect(document.activeElement).toBe(conflictBanner)
  })

  test('P1-3: buildSingleRecordSnapshot derives record-intrinsic gaps (unknown dates, deduplicated missing evidence) and todos', () => {
    const draft = createWorkflowDraft(DEFAULT_HARNESS_WORKFLOW_SNAPSHOT)

    const d03 = buildSingleRecordSnapshot(draft, 'D-03')
    expect(d03.ok).toBe(true)
    if (d03.ok) {
      expect(d03.snapshot.gaps).toEqual([
        'D-03 发生日期未知',
        'D-03 第 1 条事件日期未知',
      ])
      expect(d03.snapshot.todos).toEqual(['D-03 预约 BET 测试并补充 550 ℃ 样品。'])
      expect(isProcessSnapshot(d03.snapshot)).toBe(true)
    }

    const e01 = buildSingleRecordSnapshot(draft, 'E-01')
    expect(e01.ok).toBe(true)
    if (e01.ok) {
      expect(e01.snapshot.gaps).toEqual(['S-04 v1 有原件未核实'])
      expect(e01.snapshot.todos).toEqual([])
      expect(isProcessSnapshot(e01.snapshot)).toBe(true)
    }

    const e02 = buildSingleRecordSnapshot(draft, 'E-02')
    expect(e02.ok).toBe(true)
    if (e02.ok) {
      expect(e02.snapshot.gaps).toEqual(['S-06 v1 有原件未核实'])
      expect(e02.snapshot.todos).toEqual([])
      expect(isProcessSnapshot(e02.snapshot)).toBe(true)
    }

    // Deduplicate identical missing evidence across record.evidence and events[*].evidence
    const duplicateMissingDraft = createWorkflowDraft({
      ...DEFAULT_HARNESS_WORKFLOW_SNAPSHOT,
      records: DEFAULT_HARNESS_WORKFLOW_SNAPSHOT.records.map((rec) =>
        rec.code === 'E-01'
          ? {
              ...rec,
              evidence: [
                ...rec.evidence,
                { code: 'S-04', version: 1, status: 'missing' as const },
              ],
            }
          : rec,
      ),
    })
    const deduped = buildSingleRecordSnapshot(duplicateMissingDraft, 'E-01')
    expect(deduped.ok).toBe(true)
    if (deduped.ok) {
      expect(deduped.snapshot.gaps).toEqual(['S-04 v1 有原件未核实'])
    }
  })

  test('P1-4: focus handoff continues working cleanly after switching workflowKey (no focus seq collision)', async () => {
    const workflowBWithTwoSteps: WorkflowSnapshot = {
      ...SECONDARY_WORKFLOW,
      steps: [
        ...SECONDARY_WORKFLOW.steps,
        {
          action: '整理阻抗谱并复核极化斜率',
          state: 'planned',
          records: ['E-09'],
        },
      ],
      gaps: ['待补充参比电极校准记录'],
    }

    const { user, rerender } = renderWorkflow({
      workflowKey: 'wf-a',
      snapshot: DEFAULT_HARNESS_WORKFLOW_SNAPSHOT,
    })

    // Trigger focus handoff on wf-a (sets lastHandledFocusSeqRef = 1)
    const wfAStep2 = screen.getByTestId('workflow-step-step-2')
    await user.click(within(wfAStep2).getByRole('button', { name: /^上移步骤 2/ }))
    expect(document.activeElement).toBe(
      within(wfAStep2).getByRole('button', { name: /^下移步骤 1/ }),
    )

    // Switch workflowKey to wf-b
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={workflowBWithTwoSteps}
          workflowKey="wf-b"
          renderProcess={stubRenderProcess}
        />
      </StrictMode>,
    )

    // Boundary reorder on wf-b MUST move focus to 下移 on step-2, NEVER document.body
    const wfBStep2 = screen.getByTestId('workflow-step-step-2')
    await user.click(within(wfBStep2).getByRole('button', { name: /^上移步骤 2/ }))
    expect(document.activeElement).toBe(
      within(wfBStep2).getByRole('button', { name: /^下移步骤 1/ }),
    )
    expect(document.activeElement).not.toBe(document.body)

    // Add step on wf-b MUST focus the new step action input
    await user.click(screen.getByRole('button', { name: '新增步骤' }))
    const wfBNewStep = screen.getByTestId('workflow-step-step-3')
    expect(document.activeElement).toBe(within(wfBNewStep).getByLabelText('步骤动作（必填）'))
    expect(document.activeElement).not.toBe(document.body)

    // Remove last gap on wf-b MUST focus the new gap input
    await user.click(screen.getByRole('button', { name: '移除第 1 条缺口与未决事项' }))
    expect(document.activeElement).toBe(screen.getByLabelText('新增缺口或未决事项'))
    expect(document.activeElement).not.toBe(document.body)
  })

  test('P1-5: refreshes view on same-version snapshot update and preserves saveNotice & announcement on synchronous save version bump', async () => {
    const { user, rerender } = renderWorkflow({
      workflowKey: 'wf-same-ver',
      snapshot: DEFAULT_HARNESS_WORKFLOW_SNAPSHOT,
    })

    // Same (workflowKey, code, version=1) prop update with refreshed asOf & records
    const sameVersionUpdated: WorkflowSnapshot = {
      ...DEFAULT_HARNESS_WORKFLOW_SNAPSHOT,
      asOf: '2026-04-16T12:00:00Z',
      distinctRunCount: 3,
      records: DEFAULT_HARNESS_WORKFLOW_SNAPSHOT.records.map((rec) =>
        rec.code === 'E-02' ? { ...rec, body: '已于同版本回传最新 XRD 谱图摘要。' } : rec,
      ),
    }

    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={sameVersionUpdated}
          workflowKey="wf-same-ver"
          renderProcess={stubRenderProcess}
        />
      </StrictMode>,
    )

    expect(screen.getByTestId('workflow-asof-badge').textContent).toContain('2026-04-16T12:00:00Z')
    expect(screen.getByTestId('workflow-run-count-value').textContent).toBe('3')
    expect(screen.getByTestId('workflow-record-E-02').textContent).toContain(
      '已于同版本回传最新 XRD 谱图摘要。',
    )

    // Synchronous version bump on save (mirroring harness.ts) preserves saveNotice & live announcement
    cleanup()
    function ParentWithSyncBump() {
      const [snap, setSnap] = useState<WorkflowSnapshot>(DEFAULT_HARNESS_WORKFLOW_SNAPSHOT)
      return (
        <WorkflowView
          snapshot={snap}
          workflowKey="wf-bump"
          renderProcess={stubRenderProcess}
          onSaveWorkflow={(next) => {
            setSnap({ ...next, version: next.version + 1 })
          }}
        />
      )
    }

    const bumpUser = userEvent.setup()
    render(
      <StrictMode>
        <ParentWithSyncBump />
      </StrictMode>,
    )

    const titleInput = screen.getByLabelText('工作流标题')
    await bumpUser.type(titleInput, ' 已修订')
    await bumpUser.click(screen.getByRole('button', { name: '保存工作流' }))

    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('WF-2026-04 · v2')
    expect(screen.getByTestId('workflow-save-notice').textContent).toContain(
      '工作流 WF-2026-04（v2）已保存。',
    )
    expect(screen.getByTestId('workflow-live-status').textContent).toContain(
      '工作流 WF-2026-04 已保存。',
    )
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain(
      '与当前已保存版本一致',
    )
  })

  test('P2-1 / P2-2 / P2-3: reset focuses title input, step.output lone surrogate flags output (not action), and export renders visible status inside Preview Dialog', async () => {
    const { user, onExportMarkdown } = renderWorkflow()

    // P2-1: clicking 还原未保存修改 moves focus to title input (never document.body)
    const titleInput = screen.getByLabelText('工作流标题')
    await user.type(titleInput, ' 待还原')
    await user.click(screen.getByRole('button', { name: '还原未保存修改' }))
    expect(document.activeElement).toBe(titleInput)
    expect(document.activeElement).not.toBe(document.body)

    // P2-2: lone surrogate in step.output flags ONLY output input, NOT action input
    const step1 = screen.getByTestId('workflow-step-step-1')
    await user.click(within(step1).getByRole('button', { name: /^编辑步骤 1/ }))
    const actionInput = within(step1).getByLabelText('步骤动作（必填）')
    const outputInput = within(step1).getByLabelText('产出')

    fireEvent.change(outputInput, { target: { value: '异常产出\uD800' } })
    await user.click(screen.getByRole('button', { name: '保存工作流' }))

    expect(actionInput.getAttribute('aria-invalid')).toBeNull()
    expect(actionInput.getAttribute('aria-describedby')).toBeNull()
    expect(outputInput.getAttribute('aria-invalid')).toBe('true')
    const outputDescId = outputInput.getAttribute('aria-describedby')
    expect(outputDescId).toBeTruthy()
    expect(document.getElementById(outputDescId!)?.textContent).toContain('产出')
    expect(document.activeElement).toBe(outputInput)

    // Fix output so preview can open cleanly
    fireEvent.change(outputInput, { target: { value: '正常产出' } })

    // P2-3: clicking 导出 Markdown renders visible role="status" INSIDE the open Preview Dialog
    await user.click(screen.getByRole('button', { name: '预览过程 Markdown' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).queryByTestId('markdown-export-status')).toBeNull()

    await user.click(within(dialog).getByRole('button', { name: '导出 Markdown' }))
    expect(onExportMarkdown).toHaveBeenCalledTimes(1)
    const exportStatus = within(dialog).getByTestId('markdown-export-status')
    expect(exportStatus.getAttribute('role')).toBe('status')
    expect(exportStatus.textContent).toContain('已导出工作流')

    // Closing and reopening Preview Dialog resets exportStatus cleanly
    await user.click(within(dialog).getByRole('button', { name: '关闭' }))
    await user.click(screen.getByRole('button', { name: '预览过程 Markdown' }))
    expect(within(screen.getByRole('dialog')).queryByTestId('markdown-export-status')).toBeNull()
  })
})
