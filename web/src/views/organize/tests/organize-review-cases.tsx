import { formUser } from './organize-test-support.tsx'
import { StrictMode } from 'react'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { recordCommand, undo, type RecordCommand } from '../../../../../contracts/records.ts'
import {
  DEFAULT_HARNESS_REVISIONS,
  DEFAULT_HARNESS_SOURCE,
  DEFAULT_HARNESS_TARGETS,
  DEFAULT_HARNESS_UNDO_IMPACTS,
  HARNESS_PREVIEW_DIGEST_BLOCKED,
  HARNESS_RECORD_B_ID,
  HARNESS_RECORD_C_ID,
  HARNESS_REV_COMPENSATION_ID,
  HARNESS_SOURCE_ID,
} from '../harness.ts'
import {
  OrganizeView,
  buildActiveUndoStateSignature,
  buildReferenceCommand,
  buildSplitCommand,
  createSplitPartDraft,
  inferRecordKindFromSegment,
  isSafePreviewImageUrl,
  type OrganizeSourceInput,
  type UndoImpactPreview,
} from '../index.ts'
import { ajv, renderOrganize } from './organize-test-support.tsx'

export function organizeReviewCases() {
  test('Item 1A: disappearing split target B preserves draft text, alerts user, blocks submit (never falls back to A), and allows valid re-selection', async () => {
    const { user, rerender, onExecuteCommand, props } = renderOrganize()

    // Select split parent target B and enter body text in split part #1
    const parentSelect = screen.getByLabelText('来源母记录（拆分目标）') as HTMLSelectElement
    fireEvent.change(parentSelect, { target: { value: HARNESS_RECORD_B_ID } })
    expect(parentSelect.value).toBe(HARNESS_RECORD_B_ID)

    const bodyInput = screen.getByLabelText('正文内容（条目 #1，必填）') as HTMLTextAreaElement
    fireEvent.change(bodyInput, { target: { value: '针对目标 B 的实验拆分正文，不可丢失。' } })

    // Parent refreshes targetRecords so only A and C remain (target B disappeared)
    rerender(
      <StrictMode>
        <OrganizeView
          {...props}
          targetRecords={[DEFAULT_HARNESS_TARGETS[0]!, DEFAULT_HARNESS_TARGETS[2]!]}
        />
      </StrictMode>,
    )

    // Must NOT silently fall back to A (records[0]); draft text must stay intact; alert must appear
    expect((screen.getByLabelText('来源母记录（拆分目标）') as HTMLSelectElement).value).toBe('')
    expect((screen.getByLabelText('正文内容（条目 #1，必填）') as HTMLTextAreaElement).value).toBe(
      '针对目标 B 的实验拆分正文，不可丢失。',
    )
    const staleAlert = screen.getByTestId('split-stale-target-alert')
    expect(staleAlert.getAttribute('role')).toBe('alert')
    expect(staleAlert.textContent).toContain('重新选择')

    // Attempting submit while target B is missing MUST block and never submit to A
    await user.click(screen.getByRole('button', { name: '执行拆分' }))
    expect(onExecuteCommand).not.toHaveBeenCalled()
    expect(screen.getByTestId('organize-validation-alert').textContent).toContain('重新选择')

    // Re-selecting valid target C clears alert, keeps typed text, and submits cleanly to C
    fireEvent.change(screen.getByLabelText('来源母记录（拆分目标）'), {
      target: { value: HARNESS_RECORD_C_ID },
    })
    expect(screen.queryByTestId('split-stale-target-alert')).toBeNull()
    expect((screen.getByLabelText('正文内容（条目 #1，必填）') as HTMLTextAreaElement).value).toBe(
      '针对目标 B 的实验拆分正文，不可丢失。',
    )

    await user.click(screen.getByRole('button', { name: '执行拆分' }))
    await waitFor(() => expect(onExecuteCommand).toHaveBeenCalledTimes(1))
    const emitted: RecordCommand = onExecuteCommand.mock.calls[0]![0]
    expect(ajv.validate(recordCommand, emitted)).toBe(true)
    expect(emitted.targets).toEqual([{ id: HARNESS_RECORD_C_ID, baseVersion: 1 }])
  })

  test('Item 1B: disappearing segment seg-exp-a blocks BOTH split and multi-reference without downgrading to whole-source ref', async () => {
    const remainingSegments = DEFAULT_HARNESS_SOURCE.segments!.filter(
      (seg) => seg.id !== 'seg-exp-a',
    )

    // Pure builder guards: missing segment MUST fail with STALE_SEGMENT (never emit whole-source)
    const staleSplitRes = buildSplitCommand({
      sourceDetail: DEFAULT_HARNESS_SOURCE.sourceDetail,
      parentTarget: DEFAULT_HARNESS_TARGETS[0],
      reason: '',
      segments: remainingSegments,
      parts: [
        createSplitPartDraft('p1', {
          body: '关联已删除片段的拆分正文',
          segmentIds: ['seg-exp-a'],
        }),
      ],
    })
    expect(staleSplitRes.ok).toBe(false)
    if (!staleSplitRes.ok) {
      expect(staleSplitRes.issues.some((issue) => issue.code === 'STALE_SEGMENT')).toBe(true)
    }

    const staleRefRes = buildReferenceCommand({
      sourceDetail: DEFAULT_HARNESS_SOURCE.sourceDetail,
      selectedTargets: [DEFAULT_HARNESS_TARGETS[1]!],
      selectedSegmentIds: ['seg-exp-a'],
      segments: remainingSegments,
      reason: '',
    })
    expect(staleRefRes.ok).toBe(false)
    if (!staleRefRes.ok) {
      expect(staleRefRes.issues.some((issue) => issue.code === 'STALE_SEGMENT')).toBe(true)
    }

    // UI flow 1: Split mode with seg-exp-a selected -> seg-exp-a disappears on refresh
    const { user, rerender, onExecuteCommand, props } = renderOrganize()
    fireEvent.change(screen.getByLabelText('正文内容（条目 #1，必填）'), {
      target: { value: '保留的原件片段 1 拆分草稿正文。' },
    })

    const sourceWithoutSegA: OrganizeSourceInput = {
      ...DEFAULT_HARNESS_SOURCE,
      segments: remainingSegments,
    }
    rerender(
      <StrictMode>
        <OrganizeView {...props} source={sourceWithoutSegA} />
      </StrictMode>,
    )

    expect((screen.getByLabelText('正文内容（条目 #1，必填）') as HTMLTextAreaElement).value).toBe(
      '保留的原件片段 1 拆分草稿正文。',
    )
    expect(screen.getByTestId('split-part-0-stale-segment-alert').textContent).toContain(
      '不会自动降级为整份原件引用',
    )

    await user.click(screen.getByRole('button', { name: '执行拆分' }))
    expect(onExecuteCommand).not.toHaveBeenCalled()
    expect(screen.getByTestId('organize-validation-alert').textContent).toContain('已不存在')

    // Clear stale segment, verify focus never strands on document.body, pick seg-exp-b, and submit
    await user.click(screen.getByRole('button', { name: '清除失效片段（条目 #1）' }))
    expect(document.activeElement).not.toBe(document.body)
    expect(screen.queryByTestId('split-part-0-stale-segment-alert')).toBeNull()
    await user.click(within(screen.getByTestId('split-part-0')).getByLabelText(/片段 2 · 主题 B 实验/))
    await user.click(screen.getByRole('button', { name: '执行拆分' }))
    await waitFor(() => expect(onExecuteCommand).toHaveBeenCalledTimes(1))
    const emittedSplit = onExecuteCommand.mock.calls[0]![0]
    expect(ajv.validate(recordCommand, emittedSplit)).toBe(true)
    expect(emittedSplit.parts?.[0]?.sourceRefs).toEqual([
      {
        sourceId: HARNESS_SOURCE_ID,
        version: 1,
        locator: DEFAULT_HARNESS_SOURCE.segments![1]!.locator,
      },
    ])

    // UI flow 2: Multi-reference mode with seg-exp-a selected -> seg-exp-a disappears on refresh
    rerender(
      <StrictMode>
        <OrganizeView {...props} organizeKey="ref-stale-seg" source={DEFAULT_HARNESS_SOURCE} />
      </StrictMode>,
    )
    const modeTablist = screen.getByTestId('organize-mode-tablist')
    await user.click(within(modeTablist).getByRole('tab', { name: '多项引用' }))
    const refPanel = screen.getByRole('tabpanel', { name: '多项引用' })
    await user.click(within(refPanel).getByLabelText(/E-2026-0412-01/))
    await user.click(within(refPanel).getByLabelText(/E-2026-0413-02/))
    await user.click(within(refPanel).getByLabelText(/片段 1 · 主题 A 实验/))

    rerender(
      <StrictMode>
        <OrganizeView {...props} organizeKey="ref-stale-seg" source={sourceWithoutSegA} />
      </StrictMode>,
    )

    expect(screen.getByTestId('ref-stale-segment-alert').textContent).toContain(
      '不会自动降级为整份原件引用',
    )
    await user.click(within(refPanel).getByRole('button', { name: '建立多项引用' }))
    expect(onExecuteCommand).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('organize-validation-alert').textContent).toContain('已不存在')

    // Clear stale reference segment, select seg-exp-b, and submit valid locator ref
    await user.click(screen.getByRole('button', { name: '清除多项引用中的失效片段' }))
    expect(document.activeElement).not.toBe(document.body)
    await user.click(within(refPanel).getByLabelText(/片段 2 · 主题 B 实验/))
    await user.click(within(refPanel).getByRole('button', { name: '建立多项引用' }))
    await waitFor(() => expect(onExecuteCommand).toHaveBeenCalledTimes(2))
    const emittedRef = onExecuteCommand.mock.calls[1]![0]
    expect(ajv.validate(recordCommand, emittedRef)).toBe(true)
    expect(emittedRef.action).toBe('reference')
    expect(emittedRef.sourceRefs).toEqual([
      {
        sourceId: HARNESS_SOURCE_ID,
        version: 1,
        locator: DEFAULT_HARNESS_SOURCE.segments![1]!.locator,
      },
    ])
  })

  test('Item 2: undo preview/later change, canUndo=false, removed revision, and fresh blocked impact over stale prop invalidate confirmation while valid undo still succeeds', async () => {
    const compV1 = DEFAULT_HARNESS_UNDO_IMPACTS[HARNESS_REV_COMPENSATION_ID]!
    const compV2: UndoImpactPreview = {
      ...compV1,
      preview: 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
      later: [HARNESS_RECORD_B_ID, HARNESS_RECORD_C_ID],
    }

    // Pure signature determinism check
    expect(
      buildActiveUndoStateSignature(
        HARNESS_REV_COMPENSATION_ID,
        DEFAULT_HARNESS_REVISIONS[0]!,
        compV1,
      ),
    ).not.toBe(
      buildActiveUndoStateSignature(
        HARNESS_REV_COMPENSATION_ID,
        DEFAULT_HARNESS_REVISIONS[0]!,
        compV2,
      ),
    )

    // (a) Same revision's preview summary & later impacts change after compensation check + reason
    const { user, rerender, onConfirmUndo, props } = renderOrganize({
      undoImpact: compV1,
      onRequestUndoImpact: undefined,
    }, formUser())

    const getRevisionsRegion = (): HTMLElement => {
      const section = screen.getByText('修订历史与撤销', { selector: 'section h2' }).closest('section')
      if (!section) throw new Error('Expected revisions section')
      return section
    }
    const getUndoDialog = (): HTMLElement => {
      const dialog = screen.getByText('撤销影响预览与确认', { selector: 'dialog h2' }).closest('dialog')
      if (!dialog) throw new Error('Expected undo dialog')
      return dialog
    }

    await user.click(
      within(getRevisionsRegion()).getByRole('button', { name: /查看撤销影响：合并 IN-2026-0414-01/ }),
    )
    const compCheckbox = within(getUndoDialog()).getByLabelText(
      '我已核对后续影响，确认执行补偿撤销',
    ) as HTMLInputElement
    await user.click(compCheckbox)
    fireEvent.change(within(getUndoDialog()).getByLabelText('撤销原因（必填）'), {
      target: { value: '核对影响后执行补偿撤销' },
    })
    const confirmBtn = within(getUndoDialog()).getByRole('button', {
      name: '确认撤销',
    }) as HTMLButtonElement
    expect(confirmBtn.disabled).toBe(false)

    // Parent updates same revision's preview & later impacts -> MUST invalidate confirmation
    rerender(
      <StrictMode>
        <OrganizeView {...props} undoImpact={compV2} onRequestUndoImpact={undefined} />
      </StrictMode>,
    )

    expect(
      (
        within(getUndoDialog()).getByLabelText(
          '我已核对后续影响，确认执行补偿撤销',
        ) as HTMLInputElement
      ).checked,
    ).toBe(false)
    expect(within(getUndoDialog()).getByTestId('undo-invalidation-alert').textContent).toContain(
      '原确认状态已失效',
    )
    expect(
      (within(getUndoDialog()).getByRole('button', { name: '确认撤销' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    await user.click(within(getUndoDialog()).getByRole('button', { name: '确认撤销' }))
    expect(onConfirmUndo).not.toHaveBeenCalled()

    // Positive recovery: re-checking compensation after reviewing updated impact submits compV2.preview
    await user.click(within(getUndoDialog()).getByLabelText('我已核对后续影响，确认执行补偿撤销'))
    expect(
      (within(getUndoDialog()).getByRole('button', { name: '确认撤销' }) as HTMLButtonElement)
        .disabled,
    ).toBe(false)
    await user.click(within(getUndoDialog()).getByRole('button', { name: '确认撤销' }))
    await waitFor(() => expect(onConfirmUndo).toHaveBeenCalledTimes(1))
    expect(onConfirmUndo.mock.calls[0]![1]).toEqual({
      baseVersion: 2,
      reason: '核对影响后执行补偿撤销',
      preview: compV2.preview,
      confirmCompensation: true,
    })
    expect(ajv.validate(undo, onConfirmUndo.mock.calls[0]![1])).toBe(true)

    // (b) canUndo changes to false while dialog is open -> invalidates confirmation and blocks confirm
    await user.click(
      within(getRevisionsRegion()).getByRole('button', { name: /查看撤销影响：合并 IN-2026-0414-01/ }),
    )
    await user.click(within(getUndoDialog()).getByLabelText('我已核对后续影响，确认执行补偿撤销'))
    fireEvent.change(within(getUndoDialog()).getByLabelText('撤销原因（必填）'), {
      target: { value: '权限变更前填写的原因' },
    })
    expect(
      (within(getUndoDialog()).getByRole('button', { name: '确认撤销' }) as HTMLButtonElement)
        .disabled,
    ).toBe(false)

    rerender(
      <StrictMode>
        <OrganizeView
          {...props}
          undoImpact={compV2}
          onRequestUndoImpact={undefined}
          revisions={[
            { ...DEFAULT_HARNESS_REVISIONS[0]!, canUndo: false },
            DEFAULT_HARNESS_REVISIONS[1]!,
          ]}
        />
      </StrictMode>,
    )

    expect(within(getUndoDialog()).getByTestId('undo-invalidation-alert').textContent).toContain(
      '撤销权限已失效',
    )
    expect(
      (
        within(getUndoDialog()).getByLabelText(
          '我已核对后续影响，确认执行补偿撤销',
        ) as HTMLInputElement
      ).checked,
    ).toBe(false)
    expect(
      (within(getUndoDialog()).getByRole('button', { name: '确认撤销' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    await user.click(within(getUndoDialog()).getByRole('button', { name: '确认撤销' }))
    expect(onConfirmUndo).toHaveBeenCalledTimes(1)
    await user.click(within(getUndoDialog()).getByRole('button', { name: '取消' }))

    // (c) Revision removed from revisions while dialog is open -> invalidates confirmation & blocks confirm
    rerender(
      <StrictMode>
        <OrganizeView {...props} undoImpact={compV1} onRequestUndoImpact={undefined} />
      </StrictMode>,
    )
    await user.click(
      within(getRevisionsRegion()).getByRole('button', { name: /查看撤销影响：合并 IN-2026-0414-01/ }),
    )
    await user.click(within(getUndoDialog()).getByLabelText('我已核对后续影响，确认执行补偿撤销'))
    fireEvent.change(within(getUndoDialog()).getByLabelText('撤销原因（必填）'), {
      target: { value: '修订移除前填写的原因' },
    })
    rerender(
      <StrictMode>
        <OrganizeView
          {...props}
          undoImpact={compV1}
          onRequestUndoImpact={undefined}
          revisions={[DEFAULT_HARNESS_REVISIONS[1]!]}
        />
      </StrictMode>,
    )

    expect(within(getUndoDialog()).getByTestId('undo-invalidation-alert').textContent).toContain(
      '修订已不存在',
    )
    expect(
      (within(getUndoDialog()).getByRole('button', { name: '确认撤销' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    await user.click(within(getUndoDialog()).getByRole('button', { name: '确认撤销' }))
    expect(onConfirmUndo).toHaveBeenCalledTimes(1)
    await user.click(within(getUndoDialog()).getByRole('button', { name: '取消' }))

    // (d) Stale unblocked undoImpact prop remains while onRequestUndoImpact returns fresh blocked impact
    const staleUnblockedProp: UndoImpactPreview = {
      ...compV1,
      blocked: [],
      compensationRequired: false,
    }
    const freshBlockedImpact: UndoImpactPreview = {
      ...compV1,
      preview: HARNESS_PREVIEW_DIGEST_BLOCKED,
      blocked: ['EXECUTION_RECORDED'],
      compensationRequired: false,
    }
    const onRequestFreshBlocked = vi.fn(async () => freshBlockedImpact)

    rerender(
      <StrictMode>
        <OrganizeView
          {...props}
          organizeKey="stale-prop-fresh-blocked"
          undoImpact={staleUnblockedProp}
          onRequestUndoImpact={onRequestFreshBlocked}
        />
      </StrictMode>,
    )
    await user.click(
      within(getRevisionsRegion()).getByRole('button', { name: /查看撤销影响：合并 IN-2026-0414-01/ }),
    )
    await waitFor(() => {
      expect(within(getUndoDialog()).getByTestId('undo-blocked-alert')).not.toBeNull()
    })
    expect(
      (within(getUndoDialog()).getByRole('button', { name: '确认撤销' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    await user.click(within(getUndoDialog()).getByRole('button', { name: '确认撤销' }))
    expect(onConfirmUndo).toHaveBeenCalledTimes(1)
    await user.click(within(getUndoDialog()).getByRole('button', { name: '取消' }))

    // (e) Positive control: normal single-click non-compensation undo still succeeds cleanly
    const simpleUndoImpact: UndoImpactPreview = {
      ...compV1,
      preview: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
      later: [],
      blocked: [],
      compensationRequired: false,
    }
    rerender(
      <StrictMode>
        <OrganizeView
          {...props}
          organizeKey="normal-single-click-undo"
          onRequestUndoImpact={() => simpleUndoImpact}
          undoImpact={undefined}
        />
      </StrictMode>,
    )
    await user.click(
      within(getRevisionsRegion()).getByRole('button', { name: /查看撤销影响：合并 IN-2026-0414-01/ }),
    )
    await waitFor(() => {
      expect(within(getUndoDialog()).getByLabelText('撤销原因（必填）')).not.toBeNull()
    })
    expect(screen.queryByTestId('undo-invalidation-alert')).toBeNull()
    fireEvent.change(within(getUndoDialog()).getByLabelText('撤销原因（必填）'), {
      target: { value: '正常单次确认撤销正例' },
    })
    await user.click(within(getUndoDialog()).getByRole('button', { name: '确认撤销' }))
    await waitFor(() => expect(onConfirmUndo).toHaveBeenCalledTimes(2))
    expect(onConfirmUndo.mock.calls[1]![1]).toEqual({
      baseVersion: 2,
      reason: '正常单次确认撤销正例',
      preview: simpleUndoImpact.preview,
    })
    expect(ajv.validate(undo, onConfirmUndo.mock.calls[1]![1])).toBe(true)
  })

  test('Item 3: touched-then-cleared experiment placeholder is never reused for reservation segment, and kind/segment switches reset execution & confirmExecution', async () => {
    // Pure segment inference checks
    expect(inferRecordKindFromSegment(DEFAULT_HARNESS_SOURCE.segments![0]!)).toBe('experiment')
    expect(inferRecordKindFromSegment(DEFAULT_HARNESS_SOURCE.segments![2]!)).toBe('reservation')
    expect(inferRecordKindFromSegment(DEFAULT_HARNESS_SOURCE.segments![3]!)).toBe('discussion')

    const { user, onExecuteCommand } = renderOrganize()

    // Exact Codex repro: type body, set ended, check confirmExecution, clear body back to ""
    const part0 = screen.getByTestId('split-part-0')
    const body0 = within(part0).getByLabelText('正文内容（条目 #1，必填）') as HTMLTextAreaElement
    fireEvent.change(body0, { target: { value: '临时实验正文内容' } })
    fireEvent.change(within(part0).getByLabelText('执行状态（条目 #1）'), {
      target: { value: 'ended' },
    })
    await user.click(within(part0).getByLabelText(/确认条目 #1 已实际执行/))
    expect(
      (within(part0).getByLabelText(/确认条目 #1 已实际执行/) as HTMLInputElement).checked,
    ).toBe(true)
    fireEvent.change(body0, { target: { value: '' } })
    expect(body0.value).toBe('')

    // Click to add "片段 3 · 仪器预约" -> MUST NOT reuse touched part 0; MUST append fresh reservation part 1!
    await user.click(screen.getByRole('button', { name: /加入拆分：片段 3 · 仪器预约/ }))

    expect(screen.getByTestId('split-total-count').textContent).toBe('2')
    const part1 = screen.getByTestId('split-part-1')
    expect((within(part1).getByLabelText('记录类型（条目 #2）') as HTMLSelectElement).value).toBe(
      'reservation',
    )
    const exec1 = within(part1).getByLabelText('执行状态（条目 #2）') as HTMLSelectElement
    expect(exec1.value).toBe('draft')
    expect(exec1.disabled).toBe(true)
    expect(within(part1).queryByLabelText(/确认条目 #2 已实际执行/)).toBeNull()
    expect(
      (within(part1).getByLabelText('正文内容（条目 #2，必填）') as HTMLTextAreaElement).value,
    ).toContain('XRD 2 号机')

    // Verify kind switch resets execution & confirmExecution permanently on part 0
    fireEvent.change(within(part0).getByLabelText('记录类型（条目 #1）'), {
      target: { value: 'reservation' },
    })
    expect((within(part0).getByLabelText('执行状态（条目 #1）') as HTMLSelectElement).value).toBe(
      'draft',
    )
    expect(within(part0).queryByLabelText(/确认条目 #1 已实际执行/)).toBeNull()

    // Switching back to experiment MUST stay draft + unconfirmed (never restore old ended/true)
    fireEvent.change(within(part0).getByLabelText('记录类型（条目 #1）'), {
      target: { value: 'experiment' },
    })
    expect((within(part0).getByLabelText('执行状态（条目 #1）') as HTMLSelectElement).value).toBe(
      'draft',
    )
    expect(within(part0).queryByLabelText(/确认条目 #1 已实际执行/)).toBeNull()

    // Switching between runnable kinds (experiment -> plan) also resets execution & confirmExecution
    fireEvent.change(within(part0).getByLabelText('执行状态（条目 #1）'), {
      target: { value: 'ended' },
    })
    await user.click(within(part0).getByLabelText(/确认条目 #1 已实际执行/))
    fireEvent.change(within(part0).getByLabelText('记录类型（条目 #1）'), {
      target: { value: 'plan' },
    })
    expect((within(part0).getByLabelText('执行状态（条目 #1）') as HTMLSelectElement).value).toBe(
      'draft',
    )
    expect(within(part0).queryByLabelText(/确认条目 #1 已实际执行/)).toBeNull()

    // Changing linked segments on an executed row resets execution & confirmExecution
    fireEvent.change(within(part0).getByLabelText('执行状态（条目 #1）'), {
      target: { value: 'running' },
    })
    await user.click(within(part0).getByLabelText(/确认条目 #1 已实际执行/))
    await user.click(within(part0).getByLabelText(/片段 2 · 主题 B 实验/))
    expect((within(part0).getByLabelText('执行状态（条目 #1）') as HTMLSelectElement).value).toBe(
      'draft',
    )
    expect(within(part0).queryByLabelText(/确认条目 #1 已实际执行/)).toBeNull()

    // Remove blank part 0 and submit the appended reservation part -> emits Ajv-valid draft reservation
    await user.click(screen.getByRole('button', { name: '移除拆分条目 #1' }))
    await user.click(screen.getByRole('button', { name: '执行拆分' }))
    await waitFor(() => expect(onExecuteCommand).toHaveBeenCalledTimes(1))

    const emitted: RecordCommand = onExecuteCommand.mock.calls[0]![0]
    expect(ajv.validate(recordCommand, emitted)).toBe(true)
    expect(emitted.parts).toHaveLength(1)
    expect(emitted.parts?.[0]?.kind).toBe('reservation')
    expect(emitted.parts?.[0]?.execution).toBe('draft')
    expect(emitted.parts?.[0]?.confirmExecution).toBeUndefined()
  })

  test('Item 4: strict same-origin managed preview URL rejects external/protocol-relative/backslash/SVG/control URLs and allows same-origin relative, raster data, and same-origin blob URLs', () => {
    const currentOrigin =
      window.location?.origin && window.location.origin !== 'null'
        ? window.location.origin
        : null
    const validBlobUrl = currentOrigin
      ? `blob:${currentOrigin}/550e8400-e29b-41d4-a716-446655440000`
      : 'blob:null/550e8400-e29b-41d4-a716-446655440000'

    // Negative URL cases (must ALL be rejected)
    const rejectedUrls = [
      'https://example.invalid/measure.png',
      'http://example.invalid/measure.png',
      '//example.invalid/a.png',
      '/\\example.invalid/a.png',
      '\\\\example.invalid\\a.png',
      'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
      'data:image/svg+xml,<svg onload=alert(1)>',
      'javascript:alert(1)',
      'vbscript:msgbox(1)',
      ' /preview/a.png',
      '/preview/a.png ',
      '/preview/a\n.png',
      '/preview/a\t.png',
      '/preview/a\u0007.png',
      'blob:https://example.invalid/550e8400-e29b-41d4-a716-446655440000',
    ]
    for (const badUrl of rejectedUrls) {
      expect(isSafePreviewImageUrl(badUrl)).toBe(false)
    }

    // Positive URL cases (must ALL be allowed)
    expect(isSafePreviewImageUrl('/preview/a.png')).toBe(true)
    expect(isSafePreviewImageUrl('data:image/png;base64,iVBORw0KGgo=')).toBe(true)
    expect(isSafePreviewImageUrl('data:image/webp;base64,UklGRh4=')).toBe(true)
    expect(isSafePreviewImageUrl(validBlobUrl)).toBe(true)
    if (currentOrigin) {
      expect(isSafePreviewImageUrl(`${currentOrigin}/preview/a.png`)).toBe(true)
      // Cross-scheme and userinfo variants on same host MUST be rejected
      const crossScheme = currentOrigin.startsWith('https://')
        ? currentOrigin.replace(/^https:\/\//, 'http://')
        : currentOrigin.replace(/^http:\/\//, 'https://')
      expect(isSafePreviewImageUrl(`${crossScheme}/preview/a.png`)).toBe(false)
      const withUserInfo = currentOrigin.replace(/^(https?:\/\/)/, '$1user:pass@')
      expect(isSafePreviewImageUrl(`${withUserInfo}/preview/a.png`)).toBe(false)
    }

    // Rendered UI: external URL mounts NO <img> and shows safe fallback without echoing host
    const { rerender, props } = renderOrganize({
      source: {
        ...DEFAULT_HARNESS_SOURCE,
        previewImageUrl: 'https://example.invalid/measure.png',
      },
    })
    expect(screen.queryByRole('img')).toBeNull()
    const unavailable = screen.getByTestId('organize-preview-unavailable')
    expect(unavailable.textContent).toContain('托管原件预览暂不可用')
    expect(unavailable.textContent).not.toContain('example.invalid')

    // Rendered UI: SVG data URL also mounts NO <img> and shows fallback
    rerender(
      <StrictMode>
        <OrganizeView
          {...props}
          source={{
            ...DEFAULT_HARNESS_SOURCE,
            previewImageUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
          }}
        />
      </StrictMode>,
    )
    expect(screen.queryByRole('img')).toBeNull()
    expect(screen.getByTestId('organize-preview-unavailable')).not.toBeNull()

    // Rendered UI: valid same-origin relative path mounts <img> and hides fallback
    rerender(
      <StrictMode>
        <OrganizeView
          {...props}
          source={{
            ...DEFAULT_HARNESS_SOURCE,
            previewImageUrl: '/preview/a.png',
          }}
        />
      </StrictMode>,
    )
    const relativeImg = screen.getByRole('img') as HTMLImageElement
    expect(relativeImg.getAttribute('src')).toBe('/preview/a.png')
    expect(screen.queryByTestId('organize-preview-unavailable')).toBeNull()

    // Rendered UI: valid same-origin blob: URL mounts <img>
    rerender(
      <StrictMode>
        <OrganizeView
          {...props}
          source={{
            ...DEFAULT_HARNESS_SOURCE,
            previewImageUrl: validBlobUrl,
          }}
        />
      </StrictMode>,
    )
    const blobImg = screen.getByRole('img') as HTMLImageElement
    expect(blobImg.getAttribute('src')).toBe(validBlobUrl)
    expect(screen.queryByTestId('organize-preview-unavailable')).toBeNull()
  })
}
