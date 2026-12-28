import { StrictMode } from 'react'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, test, vi } from 'vitest'
import { DEFAULT_HARNESS_WORKFLOW_SNAPSHOT } from '../harness.ts'
import {
  WorkflowView,
  buildSingleRecordSnapshot,
  createWorkflowDraft,
  type WorkflowSnapshot,
} from '../index.ts'
import { SECONDARY_WORKFLOW, stubRenderProcess, renderWorkflow } from './support.tsx'

describe('Codex REQ-G07-01 regression probes', () => {
  test('Probe 1: omitting onSaveWorkflow disables 保存工作流, shows honest note, and keeps dirty edits intact', async () => {
    const { user } = renderWorkflow({ onSaveWorkflow: undefined })

    const saveBtn = screen.getByRole('button', { name: '保存工作流' }) as HTMLButtonElement
    expect(saveBtn.disabled).toBe(true)
    expect(screen.getByTestId('workflow-save-unavailable-note').textContent).toContain(
      '当前未接入保存接口，修改仅留在页面草稿中，不会写入持久化存储',
    )

    const titleInput = screen.getByLabelText('工作流标题') as HTMLInputElement
    await user.clear(titleInput)
    await user.type(titleInput, '未接入保存接口的本地草稿标题')

    expect(saveBtn.disabled).toBe(true)
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain('有未保存修改')
    expect(titleInput.value).toBe('未接入保存接口的本地草稿标题')
    expect(screen.queryByTestId('workflow-save-notice')).toBeNull()

    // Even attempting a direct click on the disabled button never clears dirty state or fakes save
    fireEvent.click(saveBtn)
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain('有未保存修改')
    expect(titleInput.value).toBe('未接入保存接口的本地草稿标题')
    expect(screen.queryByTestId('workflow-save-notice')).toBeNull()
  })

  test('Probe 2: same-workflow prop refresh preserves dirty edits with non-destructive adopt/reset, while true workflowKey switch hard-resets synchronously', async () => {
    let resolveSlowSave: (() => void) | null = null
    const slowSave = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSlowSave = resolve
        }),
    )

    const { user, rerender } = renderWorkflow({
      workflowKey: 'wf-probe-2',
      snapshot: DEFAULT_HARNESS_WORKFLOW_SNAPSHOT,
      onSaveWorkflow: slowSave,
    })

    // User edits title on v1
    const titleInput = screen.getByLabelText('工作流标题') as HTMLInputElement
    await user.clear(titleInput)
    await user.type(titleInput, '用户正在编辑的未保存标题')
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain('有未保存修改')

    // Rerender with same workflowKey & same version=1 but refreshed asOf
    const refreshedSameVersion: WorkflowSnapshot = {
      ...DEFAULT_HARNESS_WORKFLOW_SNAPSHOT,
      asOf: '2026-12-30T00:00:00Z',
    }
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={refreshedSameVersion}
          workflowKey="wf-probe-2"
          renderProcess={stubRenderProcess}
          onSaveWorkflow={slowSave}
        />
      </StrictMode>,
    )

    // Unsaved edits MUST remain 100% intact and dirty indicator stays dirty
    expect(titleInput.value).toBe('用户正在编辑的未保存标题')
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain('有未保存修改')
    const refreshNotice = screen.getByTestId('workflow-refresh-notice')
    expect(refreshNotice.textContent).toContain(
      '外部快照已更新（v1 · 截至 2026-12-30T00:00:00Z），已保留当前未保存编辑',
    )

    // Clicking 采用最新快照 explicitly adopts the refreshed snapshot
    await user.click(within(refreshNotice).getByRole('button', { name: '采用最新快照' }))
    expect(screen.queryByTestId('workflow-refresh-notice')).toBeNull()
    expect(screen.getByTestId('workflow-asof-badge').textContent).toContain('2026-12-30T00:00:00Z')
    expect(titleInput.value).toBe(DEFAULT_HARNESS_WORKFLOW_SNAPSHOT.title)
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain(
      '与当前已保存版本一致',
    )

    // Edit again -> external refresh -> 还原未保存修改 resets to latest remote snapshot
    await user.type(titleInput, ' 再次编辑')
    const refreshedAgain: WorkflowSnapshot = {
      ...DEFAULT_HARNESS_WORKFLOW_SNAPSHOT,
      asOf: '2026-12-31T12:00:00Z',
    }
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={refreshedAgain}
          workflowKey="wf-probe-2"
          renderProcess={stubRenderProcess}
          onSaveWorkflow={slowSave}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('workflow-refresh-notice').textContent).toContain(
      '2026-12-31T12:00:00Z',
    )
    await user.click(screen.getByRole('button', { name: '还原未保存修改' }))
    expect(screen.queryByTestId('workflow-refresh-notice')).toBeNull()
    expect(screen.getByTestId('workflow-asof-badge').textContent).toContain('2026-12-31T12:00:00Z')
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain(
      '与当前已保存版本一致',
    )

    // True workflowKey switch STILL resets synchronously and discards in-flight saves
    await user.clear(titleInput)
    await user.type(titleInput, '即将切换工作流的未保存标题')
    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(slowSave).toHaveBeenCalledTimes(1)

    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={SECONDARY_WORKFLOW}
          workflowKey="wf-probe-2-other"
          renderProcess={stubRenderProcess}
          onSaveWorkflow={slowSave}
        />
      </StrictMode>,
    )

    expect((screen.getByLabelText('工作流标题') as HTMLInputElement).value).toBe('次级对比工作流')
    expect(screen.queryByTestId('workflow-refresh-notice')).toBeNull()
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain(
      '与当前已保存版本一致',
    )

    await act(async () => {
      resolveSlowSave?.()
    })
    expect(screen.queryByTestId('workflow-save-notice')).toBeNull()
    expect(screen.queryByTestId('workflow-save-error')).toBeNull()
  })

  test('Probe 3a: Preview Dialog disables 导出 Markdown and never claims 已导出 when onExportMarkdown is omitted', async () => {
    const { user } = renderWorkflow({ onExportMarkdown: undefined })

    await user.click(screen.getByRole('button', { name: '预览过程 Markdown' }))
    const dialog = screen.getByRole('dialog')

    const exportBtn = within(dialog).getByRole('button', {
      name: '导出 Markdown',
    }) as HTMLButtonElement
    expect(exportBtn.disabled).toBe(true)
    expect(within(dialog).getByTestId('markdown-export-unavailable-note').textContent).toContain(
      '当前未接入导出接口，可先使用「复制 Markdown」保存内容。',
    )

    fireEvent.click(exportBtn)
    expect(within(dialog).queryByTestId('markdown-export-status')).toBeNull()
    expect(dialog.textContent).not.toContain('已导出')
    expect(screen.getByTestId('workflow-live-status').textContent).not.toContain('已导出')
  })

  test('Probe 3b: Preview Dialog handles pending, cancelled (close/switch), rejected, synchronous throw, and resolved async onExportMarkdown honestly', async () => {
    // 1. Pending -> shows 正在导出… (NO 已导出) -> resolve while open shows 已导出
    let resolveExport1: (() => void) | null = null
    const asyncExport = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveExport1 = resolve
        }),
    )

    const { user, rerender } = renderWorkflow({
      workflowKey: 'wf-exp-1',
      onExportMarkdown: asyncExport,
    })

    await user.click(screen.getByRole('button', { name: '预览过程 Markdown' }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: '导出 Markdown' }))

    const exportingBtn = within(dialog).getByRole('button', {
      name: '正在导出…',
    }) as HTMLButtonElement
    expect(exportingBtn.disabled).toBe(true)
    expect(within(dialog).queryByTestId('markdown-export-status')).toBeNull()
    expect(dialog.textContent).not.toContain('已导出')
    expect(screen.getByTestId('workflow-live-status').textContent).not.toContain('已导出')

    await act(async () => {
      resolveExport1?.()
    })
    await waitFor(() => {
      expect(within(dialog).getByTestId('markdown-export-status').textContent).toContain('已导出')
    })

    // 2. Closing preview before Promise resolves discards completion (no 已导出 even after reopening)
    let resolveClosedExport: (() => void) | null = null
    asyncExport.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveClosedExport = resolve
        }),
    )
    await user.click(within(dialog).getByRole('button', { name: '导出 Markdown' }))
    expect(within(dialog).getByRole('button', { name: '正在导出…' })).toBeTruthy()
    await user.click(within(dialog).getByRole('button', { name: '关闭' }))

    // Reopen preview before late promise resolves to confirm previewSeqRef prevents cross-open leakage
    await user.click(screen.getByRole('button', { name: '预览过程 Markdown' }))
    const reopenedDialog = screen.getByRole('dialog')
    await act(async () => {
      resolveClosedExport?.()
    })
    expect(within(reopenedDialog).queryByTestId('markdown-export-status')).toBeNull()
    expect(reopenedDialog.textContent).not.toContain('已导出')

    // 3. Switching workflowKey before Promise resolves discards completion
    let resolveSwitchedExport: (() => void) | null = null
    asyncExport.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveSwitchedExport = resolve
        }),
    )
    await user.click(within(reopenedDialog).getByRole('button', { name: '导出 Markdown' }))
    expect(within(reopenedDialog).getByRole('button', { name: '正在导出…' })).toBeTruthy()

    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={SECONDARY_WORKFLOW}
          workflowKey="wf-exp-2"
          renderProcess={stubRenderProcess}
          onExportMarkdown={asyncExport}
        />
      </StrictMode>,
    )

    expect(screen.queryByRole('dialog')).toBeNull()
    await act(async () => {
      resolveSwitchedExport?.()
    })
    expect(screen.getByTestId('workflow-live-status').textContent).not.toContain('已导出')

    // 4. Async rejection shows safe role="alert" with zero raw secret echo and NEVER 已导出
    let rejectExport: ((err: Error) => void) | null = null
    asyncExport.mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          rejectExport = reject
        }),
    )
    await user.click(screen.getByRole('button', { name: '预览过程 Markdown' }))
    const wf2Dialog = screen.getByRole('dialog')
    await user.click(within(wf2Dialog).getByRole('button', { name: '导出 Markdown' }))

    await act(async () => {
      rejectExport?.(new Error('POST https://internal.secret/?token=EXPORT_SECRET_123'))
    })
    const exportErrorAlert = await within(wf2Dialog).findByTestId('markdown-export-error')
    expect(exportErrorAlert.getAttribute('role')).toBe('alert')
    expect(exportErrorAlert.textContent).toBe('导出 Markdown 失败，请稍后重试或先复制内容。')
    expect(exportErrorAlert.textContent).not.toContain('EXPORT_SECRET_123')
    expect(exportErrorAlert.textContent).not.toContain('internal.secret')
    expect(within(wf2Dialog).queryByTestId('markdown-export-status')).toBeNull()
    expect(wf2Dialog.textContent).not.toContain('已导出')

    // 5. Synchronous throw with secret message also shows safe role="alert" and NEVER 已导出
    asyncExport.mockImplementationOnce(() => {
      throw new Error('SYNC_THROW https://internal.secret/?token=SYNC_SECRET_456')
    })
    await user.click(within(wf2Dialog).getByRole('button', { name: '导出 Markdown' }))
    const syncErrorAlert = within(wf2Dialog).getByTestId('markdown-export-error')
    expect(syncErrorAlert.getAttribute('role')).toBe('alert')
    expect(syncErrorAlert.textContent).toBe('导出 Markdown 失败，请稍后重试或先复制内容。')
    expect(syncErrorAlert.textContent).not.toContain('SYNC_SECRET_456')
    expect(within(wf2Dialog).queryByTestId('markdown-export-status')).toBeNull()
    expect(wf2Dialog.textContent).not.toContain('已导出')
  })

  test('Probe 4: buildSingleRecordSnapshot rejects duplicate and missing record codes regardless of array order, and UI warns/disables duplicate export cleanly', async () => {
    const baseDraft = createWorkflowDraft(DEFAULT_HARNESS_WORKFLOW_SNAPSHOT)
    const duplicateE01 = {
      ...baseDraft.records[0]!,
      code: 'E-01',
      version: 3,
      body: '重复编号的不同版本 v3 正文内容。',
    }

    const forwardDraft = {
      ...baseDraft,
      records: [...baseDraft.records, duplicateE01],
    }
    const reversedDraft = {
      ...baseDraft,
      records: [...forwardDraft.records].reverse(),
    }

    // Duplicate requested code E-01 rejected in BOTH forward and reversed order
    const dupForward = buildSingleRecordSnapshot(forwardDraft, 'E-01')
    expect(dupForward.ok).toBe(false)
    if (!dupForward.ok) {
      expect(dupForward.message).toContain('重复记录编号')
    }
    const dupReversed = buildSingleRecordSnapshot(reversedDraft, 'E-01')
    expect(dupReversed.ok).toBe(false)
    if (!dupReversed.ok) {
      expect(dupReversed.message).toContain('重复记录编号')
    }

    // Snapshot-wide duplicate code also rejects single-record export of other records in any order
    expect(buildSingleRecordSnapshot(forwardDraft, 'E-02').ok).toBe(false)
    expect(buildSingleRecordSnapshot(reversedDraft, 'E-02').ok).toBe(false)

    // Missing code rejected in any order
    expect(buildSingleRecordSnapshot(baseDraft, 'E-404').ok).toBe(false)
    expect(
      buildSingleRecordSnapshot(
        { ...baseDraft, records: [...baseDraft.records].reverse() },
        'E-404',
      ).ok,
    ).toBe(false)

    // UI renders duplicate records without React duplicate-key error, shows warning badge & disables export button
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const duplicateSnapshot: WorkflowSnapshot = {
      ...DEFAULT_HARNESS_WORKFLOW_SNAPSHOT,
      records: [...DEFAULT_HARNESS_WORKFLOW_SNAPSHOT.records, duplicateE01],
    }
    const { user } = renderWorkflow({ snapshot: duplicateSnapshot })

    expect(consoleErrorSpy).not.toHaveBeenCalled()
    const duplicateBadges = screen.getAllByTestId('workflow-record-duplicate-E-01')
    expect(duplicateBadges).toHaveLength(2)
    for (const badge of duplicateBadges) {
      expect(badge.textContent).toContain('编号重复，禁止单条导出')
    }
    const e01ExportButtons = screen.getAllByRole('button', {
      name: '导出单条 Markdown（E-01）',
    }) as HTMLButtonElement[]
    expect(e01ExportButtons).toHaveLength(2)
    for (const btn of e01ExportButtons) {
      expect(btn.disabled).toBe(true)
    }

    // Attempting single-record export of E-02 inside duplicate-corrupted snapshot also blocks with role="alert"
    await user.click(screen.getByRole('button', { name: '导出单条 Markdown（E-02）' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByTestId('workflow-validation-alert').textContent).toContain('重复记录编号')
  })
})

describe('Codex REQ-G07-02 regression probes', () => {
  test('Probe 1: pending async save claims matching host v2 prop before Promise resolves and subsequent save submits version 2', async () => {
    let resolveFirstSave: (() => void) | null = null
    let capturedFirstSave: WorkflowSnapshot | null = null
    const asyncSave = vi.fn((next: WorkflowSnapshot) => {
      if (capturedFirstSave === null) {
        capturedFirstSave = next
        return new Promise<void>((resolve) => {
          resolveFirstSave = resolve
        })
      }
      return Promise.resolve()
    })

    const { user, rerender } = renderWorkflow({
      workflowKey: 'wf-req-g07-02-p1',
      snapshot: DEFAULT_HARNESS_WORKFLOW_SNAPSHOT,
      onSaveWorkflow: asyncSave,
    })

    const titleInput = screen.getByLabelText('工作流标题') as HTMLInputElement
    await user.clear(titleInput)
    await user.type(titleInput, '异步保存提前回传 v2 标题')
    await user.click(screen.getByRole('button', { name: '保存工作流' }))

    expect(asyncSave).toHaveBeenCalledTimes(1)
    expect(capturedFirstSave).not.toBeNull()
    expect(capturedFirstSave!.version).toBe(1)
    expect((screen.getByRole('button', { name: '保存中…' }) as HTMLButtonElement).disabled).toBe(
      true,
    )

    // While the save Promise is STILL pending, host bumps savedV1 -> v2 and passes it via snapshot prop
    const bumpedV2: WorkflowSnapshot = {
      ...capturedFirstSave!,
      version: 2,
      asOf: '2026-12-30T00:00:00Z',
    }
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={bumpedV2}
          workflowKey="wf-req-g07-02-p1"
          renderProcess={stubRenderProcess}
          onSaveWorkflow={asyncSave}
        />
      </StrictMode>,
    )

    // Resolve the pending save Promise AFTER v2 has arrived
    await act(async () => {
      resolveFirstSave?.()
    })

    // UI must display v2 cleanly, never stuck at v1 or flagged as foreign pendingRemoteSnapshot
    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('WF-2026-04 · v2')
    expect(screen.getByTestId('workflow-asof-badge').textContent).toContain('2026-12-30T00:00:00Z')
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain(
      '与当前已保存版本一致',
    )
    expect(screen.queryByTestId('workflow-refresh-notice')).toBeNull()
    expect(screen.getByTestId('workflow-save-notice').textContent).toContain(
      '工作流 WF-2026-04（v2）已保存。',
    )
    expect(screen.getByTestId('workflow-live-status').textContent).toContain(
      '工作流 WF-2026-04 已保存。',
    )
    expect((screen.getByRole('button', { name: '保存工作流' }) as HTMLButtonElement).disabled).toBe(
      false,
    )

    // Subsequent edit + save MUST submit version: 2 (NOT 1)
    await user.type(titleInput, ' 第二次编辑')
    await user.click(screen.getByRole('button', { name: '保存工作流' }))

    expect(asyncSave).toHaveBeenCalledTimes(2)
    const secondSaved = asyncSave.mock.calls[1]![0]
    expect(secondSaved.version).toBe(2)
    expect(secondSaved.title).toBe('异步保存提前回传 v2 标题 第二次编辑')
  })

  test('Probe 2: monotonic version floor prevents clean v3 downgrade on late v2 while true workflowKey switch still hard-resets to v1', async () => {
    const v3Snapshot: WorkflowSnapshot = {
      ...DEFAULT_HARNESS_WORKFLOW_SNAPSHOT,
      version: 3,
      title: '服务端最新 v3 标题',
      asOf: '2026-05-03T10:00:00Z',
    }
    const lateV2Snapshot: WorkflowSnapshot = {
      ...DEFAULT_HARNESS_WORKFLOW_SNAPSHOT,
      version: 2,
      title: '迟到旧版 v2 标题',
      asOf: '2026-05-02T10:00:00Z',
    }

    const { user, rerender } = renderWorkflow({
      workflowKey: 'wf-req-g07-02-p2',
      snapshot: v3Snapshot,
    })

    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('WF-2026-04 · v3')
    expect((screen.getByLabelText('工作流标题') as HTMLInputElement).value).toBe(
      '服务端最新 v3 标题',
    )

    // Late v2 prop arrives on same workflowKey + snapshot.code -> MUST be ignored (zero downgrade)
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={lateV2Snapshot}
          workflowKey="wf-req-g07-02-p2"
          renderProcess={stubRenderProcess}
        />
      </StrictMode>,
    )

    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('WF-2026-04 · v3')
    expect((screen.getByLabelText('工作流标题') as HTMLInputElement).value).toBe(
      '服务端最新 v3 标题',
    )
    expect(screen.getByTestId('workflow-asof-badge').textContent).toContain('2026-05-03T10:00:00Z')
    expect(screen.queryByTestId('workflow-refresh-notice')).toBeNull()

    // Dirty v3 with pendingRemoteSnapshot v4 also drops late v3 without clearing v4 notice
    const titleInput = screen.getByLabelText('工作流标题') as HTMLInputElement
    await user.type(titleInput, ' 本地未保存修改')
    const v4Snapshot: WorkflowSnapshot = {
      ...v3Snapshot,
      version: 4,
      title: '远端 v4 标题',
      asOf: '2026-05-04T10:00:00Z',
    }
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={v4Snapshot}
          workflowKey="wf-req-g07-02-p2"
          renderProcess={stubRenderProcess}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('workflow-refresh-notice').textContent).toContain('v4')

    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={{ ...v3Snapshot, asOf: '2026-05-03T11:00:00Z' }}
          workflowKey="wf-req-g07-02-p2"
          renderProcess={stubRenderProcess}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('workflow-refresh-notice').textContent).toContain('v4')
    expect(titleInput.value).toBe('服务端最新 v3 标题 本地未保存修改')

    // True workflowKey switch to a v1 workflow STILL hard-resets to v1 cleanly
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={DEFAULT_HARNESS_WORKFLOW_SNAPSHOT}
          workflowKey="wf-req-g07-02-p2-other"
          renderProcess={stubRenderProcess}
        />
      </StrictMode>,
    )

    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('WF-2026-04 · v1')
    expect((screen.getByLabelText('工作流标题') as HTMLInputElement).value).toBe(
      DEFAULT_HARNESS_WORKFLOW_SNAPSHOT.title,
    )
    expect(screen.queryByTestId('workflow-refresh-notice')).toBeNull()
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain(
      '与当前已保存版本一致',
    )
  })

  test('Probe 3: preserves unsubmitted newGapText and newTodoText across same-workflow asOf refresh', async () => {
    const { user, rerender } = renderWorkflow({
      workflowKey: 'wf-req-g07-02-p3',
      snapshot: DEFAULT_HARNESS_WORKFLOW_SNAPSHOT,
    })

    const newGapInput = screen.getByLabelText('新增缺口或未决事项') as HTMLInputElement
    const newTodoInput = screen.getByLabelText('新增待办或下一步') as HTMLInputElement

    await user.type(newGapInput, '尚未点击添加的缺口内容')
    await user.type(newTodoInput, '尚未点击添加的待办内容')

    // Parent refreshes asOf on same workflowKey (clean draft)
    const refreshedAsOf: WorkflowSnapshot = {
      ...DEFAULT_HARNESS_WORKFLOW_SNAPSHOT,
      asOf: '2026-12-30T00:00:00Z',
    }
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={refreshedAsOf}
          workflowKey="wf-req-g07-02-p3"
          renderProcess={stubRenderProcess}
        />
      </StrictMode>,
    )

    expect(screen.getByTestId('workflow-asof-badge').textContent).toContain('2026-12-30T00:00:00Z')
    expect(newGapInput.value).toBe('尚未点击添加的缺口内容')
    expect(newTodoInput.value).toBe('尚未点击添加的待办内容')

    // Dirty draft + another asOf refresh ALSO preserves draft edits AND both unsubmitted inputs
    const titleInput = screen.getByLabelText('工作流标题') as HTMLInputElement
    await user.type(titleInput, ' 草稿修改')
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={{ ...refreshedAsOf, asOf: '2026-12-31T00:00:00Z' }}
          workflowKey="wf-req-g07-02-p3"
          renderProcess={stubRenderProcess}
        />
      </StrictMode>,
    )

    expect(screen.getByTestId('workflow-refresh-notice').textContent).toContain(
      '2026-12-31T00:00:00Z',
    )
    expect(titleInput.value).toContain('草稿修改')
    expect(newGapInput.value).toBe('尚未点击添加的缺口内容')
    expect(newTodoInput.value).toBe('尚未点击添加的待办内容')
  })

  test('Probe 4: pending async onExportMarkdown closes stale preview cleanly on same-key v2 without sticking on 正在导出… or falsely reporting 已导出', async () => {
    let resolveFirstExport: (() => void) | null = null
    let exportCallCount = 0
    const asyncExport = vi.fn(() => {
      exportCallCount += 1
      if (exportCallCount === 1) {
        return new Promise<void>((resolve) => {
          resolveFirstExport = resolve
        })
      }
      return Promise.resolve()
    })

    const { user, rerender } = renderWorkflow({
      workflowKey: 'wf-req-g07-02-p4',
      snapshot: DEFAULT_HARNESS_WORKFLOW_SNAPSHOT,
      onExportMarkdown: asyncExport,
    })

    // User edits title -> opens Preview Dialog -> clicks 导出 Markdown (pending Promise)
    const titleInput = screen.getByLabelText('工作流标题') as HTMLInputElement
    await user.clear(titleInput)
    await user.type(titleInput, '导出前本地编辑标题')

    await user.click(screen.getByRole('button', { name: '预览过程 Markdown' }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: '导出 Markdown' }))

    expect(asyncExport).toHaveBeenCalledTimes(1)
    expect(
      (within(dialog).getByRole('button', { name: '正在导出…' }) as HTMLButtonElement).disabled,
    ).toBe(true)

    // Same workflowKey receives v2 prop update while export Promise is still pending
    const remoteV2: WorkflowSnapshot = {
      ...DEFAULT_HARNESS_WORKFLOW_SNAPSHOT,
      version: 2,
      title: '服务端已更新 v2 标题',
      asOf: '2026-12-30T00:00:00Z',
    }
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={remoteV2}
          workflowKey="wf-req-g07-02-p4"
          renderProcess={stubRenderProcess}
          onExportMarkdown={asyncExport}
        />
      </StrictMode>,
    )

    // Stale preview MUST be closed synchronously (never stuck on 正在导出…)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('button', { name: '正在导出…' })).toBeNull()
    expect(screen.getByTestId('workflow-refresh-notice').textContent).toContain('v2')
    expect(titleInput.value).toBe('导出前本地编辑标题')
    expect(screen.getByTestId('workflow-live-status').textContent).toContain(
      '工作流快照版本已更新，已关闭旧版预览并取消原导出等待，请重新打开预览。',
    )

    // Resolving the old pending export Promise MUST be discarded silently (zero false 已导出)
    await act(async () => {
      resolveFirstExport?.()
    })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByTestId('workflow-live-status').textContent).not.toContain('已导出')

    // Re-opening Preview Dialog + clicking 导出 Markdown works cleanly
    await user.click(screen.getByRole('button', { name: '预览过程 Markdown' }))
    const freshDialog = screen.getByRole('dialog')
    const freshExportBtn = within(freshDialog).getByRole('button', {
      name: '导出 Markdown',
    }) as HTMLButtonElement
    expect(freshExportBtn.disabled).toBe(false)
    expect(within(freshDialog).queryByTestId('markdown-export-status')).toBeNull()

    await user.click(freshExportBtn)
    expect(asyncExport).toHaveBeenCalledTimes(2)
    await waitFor(() => {
      expect(within(freshDialog).getByTestId('markdown-export-status').textContent).toContain(
        '已导出工作流',
      )
    })
  })

  test('REQ-G07-03: unambiguous workflowIdentity prevents delimiter collision between (session, group::FLOW-1) and (session::group, FLOW-1)', async () => {
    const savedPayloads: WorkflowSnapshot[] = []
    const onSaveWorkflow = vi.fn((next: WorkflowSnapshot) => {
      savedPayloads.push(next)
    })

    const workflowJia: WorkflowSnapshot = {
      ...DEFAULT_HARNESS_WORKFLOW_SNAPSHOT,
      code: 'group::FLOW-1',
      title: '账号甲原始工作流标题',
      version: 1,
    }
    const workflowYi: WorkflowSnapshot = {
      ...DEFAULT_HARNESS_WORKFLOW_SNAPSHOT,
      code: 'FLOW-1',
      title: '账号乙独立工作流标题',
      version: 1,
    }

    const { user, rerender } = renderWorkflow({
      workflowKey: 'session',
      snapshot: workflowJia,
      onSaveWorkflow,
    })

    const titleInput = screen.getByLabelText('工作流标题') as HTMLInputElement
    expect(titleInput.value).toBe('账号甲原始工作流标题')
    await user.clear(titleInput)
    await user.type(titleInput, '账号甲未保存脏标题')
    expect(titleInput.value).toBe('账号甲未保存脏标题')

    // Switch on the exact same mount point to delimiter-colliding tuple ('session::group', 'FLOW-1')
    rerender(
      <StrictMode>
        <WorkflowView
          workflowKey="session::group"
          snapshot={workflowYi}
          renderProcess={stubRenderProcess}
          onSaveWorkflow={onSaveWorkflow}
        />
      </StrictMode>,
    )

    // Must hard-reset synchronously: Yi MUST NOT display Jia's dirty title
    expect((screen.getByLabelText('工作流标题') as HTMLInputElement).value).toBe(
      '账号乙独立工作流标题',
    )
    expect(screen.getByTestId('workflow-view').textContent).not.toContain('账号甲未保存脏标题')

    // Editing and saving on Yi submits strictly Yi's code ('FLOW-1') and Yi's title
    await user.clear(screen.getByLabelText('工作流标题'))
    await user.type(screen.getByLabelText('工作流标题'), '账号乙新标题')
    await user.click(screen.getByRole('button', { name: '保存工作流' }))

    expect(onSaveWorkflow).toHaveBeenCalledTimes(1)
    expect(savedPayloads[0]?.code).toBe('FLOW-1')
    expect(savedPayloads[0]?.title).toBe('账号乙新标题')

    // Type-distinct workflowKeys (number 1 vs string '1', undefined vs 'undefined') also reset cleanly
    rerender(
      <StrictMode>
        <WorkflowView
          workflowKey={1}
          snapshot={{ ...workflowYi, title: '数值键工作流' }}
          renderProcess={stubRenderProcess}
          onSaveWorkflow={onSaveWorkflow}
        />
      </StrictMode>,
    )
    await user.type(screen.getByLabelText('工作流标题'), ' 脏改')
    rerender(
      <StrictMode>
        <WorkflowView
          workflowKey="1"
          snapshot={{ ...workflowYi, title: '字符串键工作流' }}
          renderProcess={stubRenderProcess}
          onSaveWorkflow={onSaveWorkflow}
        />
      </StrictMode>,
    )
    expect((screen.getByLabelText('工作流标题') as HTMLInputElement).value).toBe('字符串键工作流')
  })
})
