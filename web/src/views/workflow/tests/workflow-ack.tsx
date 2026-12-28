import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, test, vi } from 'vitest'
import { G14_COMPUTE_ABORT_SNAPSHOT } from '../harness.ts'
import {
  WorkflowView,
  validateExplicitStepRelations,
  type WorkflowExtractMethodContext,
  type WorkflowGraphSavePayload,
  type WorkflowSnapshot,
  type WorkflowStepRelation,
} from '../index.ts'
import { stubRenderProcess, renderWorkflow } from './support.tsx'

describe('Codex f1bfe2e regression: W1-W4 graph save ack, capability switch, and invalid stepRelations guards', () => {
  const AB_RELATIONS: readonly WorkflowStepRelation[] = [
    { stepId: 'A', optional: false, dependsOnIds: [] },
    { stepId: 'B', optional: false, dependsOnIds: ['A'] },
  ]
  const AB_EMPTY_RELATIONS: readonly WorkflowStepRelation[] = [
    { stepId: 'A', optional: false, dependsOnIds: [] },
    { stepId: 'B', optional: false, dependsOnIds: [] },
  ]

  test('pure validateExplicitStepRelations accepts undefined/valid/sparse/prototype IDs and rejects duplicates, dangling refs, self-loops, excess entries, and forbidden Unicode', () => {
    // Legal legacy graph-less mode (undefined) and valid graphs
    expect(validateExplicitStepRelations(2, undefined)).toEqual([])
    expect(validateExplicitStepRelations(2, [])).toEqual([])
    expect(validateExplicitStepRelations(2, AB_RELATIONS)).toEqual([])
    expect(
      validateExplicitStepRelations(2, [{ stepId: 'step-2', dependsOnIds: ['step-1'] }]),
    ).toEqual([])
    expect(
      validateExplicitStepRelations(2, [
        { stepId: 'toString', dependsOnIds: [] },
        { stepId: 'constructor', dependsOnIds: ['toString'] },
      ]),
    ).toEqual([])

    // W3: duplicate stepId 'A'
    const dupIssues = validateExplicitStepRelations(2, [
      { stepId: 'A' },
      { stepId: 'A', optional: true },
    ])
    expect(dupIssues.some((i) => i.code === 'DUPLICATE_STEP_RELATION_ID' && i.message.includes('A'))).toBe(
      true,
    )

    // W4: dangling dependsOnIds 'C' and dangling retryOfStepId 'Z'
    const danglingDepIssues = validateExplicitStepRelations(2, [
      { stepId: 'A' },
      { stepId: 'B', dependsOnIds: ['C'] },
    ])
    expect(
      danglingDepIssues.some(
        (i) => i.code === 'DANGLING_DEPENDENCY' && i.message.includes('B') && i.message.includes('C'),
      ),
    ).toBe(true)

    const danglingRetryIssues = validateExplicitStepRelations(2, [
      { stepId: 'A' },
      { stepId: 'B', retryOfStepId: 'Z' },
    ])
    expect(
      danglingRetryIssues.some(
        (i) => i.code === 'DANGLING_RETRY_OF' && i.message.includes('B') && i.message.includes('Z'),
      ),
    ).toBe(true)

    // Self-loop, self-retry, excess entries, out-of-bounds sparse step-N, blank IDs, forbidden Unicode
    expect(
      validateExplicitStepRelations(2, [
        { stepId: 'A', dependsOnIds: ['A'] },
        { stepId: 'B', retryOfStepId: 'B' },
      ]).map((i) => i.code),
    ).toEqual(expect.arrayContaining(['SELF_DEPENDENCY', 'SELF_RETRY']))

    expect(
      validateExplicitStepRelations(2, [{ stepId: 'A' }, { stepId: 'B' }, { stepId: 'C' }]).some(
        (i) => i.code === 'EXCESS_STEP_RELATIONS',
      ),
    ).toBe(true)

    expect(
      validateExplicitStepRelations(2, [{ stepId: 'step-3', optional: true }]).some(
        (i) => i.code === 'OUT_OF_BOUNDS_STEP_RELATION_ID',
      ),
    ).toBe(true)

    expect(
      validateExplicitStepRelations(2, [
        { stepId: '   ', retryReason: 'bad\u0000' },
        { stepId: 'B', inputRoles: ['ok\uD800'], outputRoles: ['bad\uDC00'] },
      ]).map((i) => i.code),
    ).toEqual(expect.arrayContaining(['INVALID_STEP_RELATION_ID', 'FORBIDDEN_UNICODE']))
  })

  test('W1: missing stepRelations on v2 rerender while graph save is in-flight preserves dirty draft and surfaces VERSION_CONFLICT without claiming v2 已保存', async () => {
    let rejectGraphSave: ((error: unknown) => void) | null = null
    const pendingGraphSave = vi.fn(
      (_payload: WorkflowGraphSavePayload) =>
        new Promise<void>((_, reject) => {
          rejectGraphSave = reject
        }),
    )

    const { user, rerender } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-w1-missing-rels',
      stepRelations: AB_RELATIONS,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph: pendingGraphSave,
    })

    // Delete B -> A and click Save (onSaveWorkflowGraph stays pending)
    expect(screen.getByTestId('workflow-remove-dep-B-A')).toBeTruthy()
    await user.click(screen.getByTestId('workflow-remove-dep-B-A'))
    expect(screen.queryByTestId('workflow-remove-dep-B-A')).toBeNull()
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain('有未保存修改')

    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(pendingGraphSave).toHaveBeenCalledTimes(1)
    expect(pendingGraphSave.mock.calls[0]![0].stepRelations.find((r) => r.stepId === 'B')?.dependsOnIds).toEqual(
      [],
    )

    // Before promise settles, parent rerenders SAME workflow at v2 with SAME snapshot text WITHOUT stepRelations
    const v2SameContent: WorkflowSnapshot = {
      ...G14_COMPUTE_ABORT_SNAPSHOT,
      version: 2,
    }
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={v2SameContent}
          workflowKey="wf-w1-missing-rels"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={pendingGraphSave}
        />
      </StrictMode>,
    )

    // BEFORE rejection: dirty draft MUST be preserved, B -> A stays deleted, MUST NOT claim "v2 已保存"
    expect(screen.queryByTestId('workflow-remove-dep-B-A')).toBeNull()
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain('有未保存修改')
    expect(screen.queryByTestId('workflow-save-notice')).toBeNull()
    expect(screen.getByTestId('workflow-view').textContent).not.toContain('v2）已保存')
    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('v1')
    expect(screen.getByTestId('workflow-refresh-notice').textContent).toContain('v2')

    // Reject in-flight graph save with VERSION_CONFLICT
    await act(async () => {
      rejectGraphSave?.({ code: 'VERSION_CONFLICT' })
    })

    // AFTER rejection: dirty draft STILL preserved, conflict error surfaced, MUST NOT claim "v2 已保存"
    const saveError = await screen.findByTestId('workflow-save-error')
    expect(saveError.getAttribute('role')).toBe('alert')
    expect(saveError.textContent).toContain('版本已更新')
    expect(screen.queryByTestId('workflow-save-notice')).toBeNull()
    expect(screen.queryByTestId('workflow-remove-dep-B-A')).toBeNull()
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain('有未保存修改')
    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('v1')
  })

  test('W1 control & positive: mismatched original stepRelations on v2 preserves dirty draft & conflict, while verifiable matching empty stepRelations claims v2 已保存 cleanly', async () => {
    // 1. Control case: v2 arrives with original stepRelations (B -> A still present), then rejects VERSION_CONFLICT
    let rejectControl: ((error: unknown) => void) | null = null
    const controlSave = vi.fn(
      (_payload: WorkflowGraphSavePayload) =>
        new Promise<void>((_, reject) => {
          rejectControl = reject
        }),
    )

    const { user, rerender } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-w1-control',
      stepRelations: AB_RELATIONS,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph: controlSave,
    })

    await user.click(screen.getByTestId('workflow-remove-dep-B-A'))
    await user.click(screen.getByRole('button', { name: '保存工作流' }))

    const v2Snapshot: WorkflowSnapshot = {
      ...G14_COMPUTE_ABORT_SNAPSHOT,
      version: 2,
    }
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={v2Snapshot}
          workflowKey="wf-w1-control"
          stepRelations={AB_RELATIONS}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={controlSave}
        />
      </StrictMode>,
    )

    expect(screen.queryByTestId('workflow-remove-dep-B-A')).toBeNull()
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain('有未保存修改')
    expect(screen.queryByTestId('workflow-save-notice')).toBeNull()

    await act(async () => {
      rejectControl?.({ code: 'VERSION_CONFLICT' })
    })
    const conflictAlert = await screen.findByTestId('workflow-save-error')
    expect(conflictAlert.textContent).toContain('版本已更新')
    expect(screen.queryByTestId('workflow-save-notice')).toBeNull()
    expect(screen.queryByTestId('workflow-remove-dep-B-A')).toBeNull()
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain('有未保存修改')

    // 2. Positive case: v2 arrives WITH matching verifiable empty stepRelations -> claims self-save cleanly
    cleanup()
    let resolvePositive: (() => void) | null = null
    const positiveSave = vi.fn(
      (_payload: WorkflowGraphSavePayload) =>
        new Promise<void>((resolve) => {
          resolvePositive = resolve
        }),
    )

    const { user: userPos, rerender: rerenderPos } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-w1-positive',
      stepRelations: AB_RELATIONS,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph: positiveSave,
    })

    await userPos.click(screen.getByTestId('workflow-remove-dep-B-A'))
    await userPos.click(screen.getByRole('button', { name: '保存工作流' }))

    rerenderPos(
      <StrictMode>
        <WorkflowView
          snapshot={v2Snapshot}
          workflowKey="wf-w1-positive"
          stepRelations={AB_EMPTY_RELATIONS}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={positiveSave}
        />
      </StrictMode>,
    )

    await act(async () => {
      resolvePositive?.()
    })

    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('v2')
    expect(screen.getByTestId('workflow-save-notice').textContent).toContain('v2）已保存')
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain(
      '与当前已保存版本一致',
    )
    expect(screen.queryByTestId('workflow-remove-dep-B-A')).toBeNull()
    expect(screen.queryByTestId('workflow-refresh-notice')).toBeNull()
  })

  test('W2: transient capability switch to onSaveWorkflow-only (both with stepRelations omitted and retained) preserves dirty graph deletion and blocks legacy save until restored', async () => {
    const legacySave = vi.fn<(next: WorkflowSnapshot) => void>()
    const graphSave = vi.fn<(payload: WorkflowGraphSavePayload) => void>()

    const { user, rerender } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-w2-switch',
      stepRelations: AB_RELATIONS,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph: graphSave,
    })

    // Delete B -> A without submitting
    expect(screen.getByTestId('workflow-remove-dep-B-A')).toBeTruthy()
    await user.click(screen.getByTestId('workflow-remove-dep-B-A'))
    expect(screen.queryByTestId('workflow-remove-dep-B-A')).toBeNull()
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain('有未保存修改')

    // Case A: middle render drops BOTH onSaveWorkflowGraph AND stepRelations (legacy onSaveWorkflow only)
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={G14_COMPUTE_ABORT_SNAPSHOT}
          workflowKey="wf-w2-switch"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflow={legacySave}
          onSaveWorkflowGraph={undefined}
        />
      </StrictMode>,
    )

    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain('有未保存修改')
    const unsupportedAlertA = screen.getByTestId('workflow-graph-save-unsupported')
    expect(unsupportedAlertA.getAttribute('role')).toBe('alert')
    const saveBtnA = screen.getByRole('button', { name: '保存工作流' }) as HTMLButtonElement
    expect(saveBtnA.disabled).toBe(true)
    fireEvent.click(saveBtnA)
    expect(legacySave).toHaveBeenCalledTimes(0)
    expect(screen.queryByTestId('workflow-save-notice')).toBeNull()
    expect(screen.queryByTestId('workflow-refresh-notice')).toBeNull()

    // Restore original props -> B -> A MUST stay deleted, dirty MUST stay true, NO stale refresh banner
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={G14_COMPUTE_ABORT_SNAPSHOT}
          workflowKey="wf-w2-switch"
          stepRelations={AB_RELATIONS}
          renderProcess={stubRenderProcess}
          onSaveWorkflow={undefined}
          onSaveWorkflowGraph={graphSave}
        />
      </StrictMode>,
    )

    expect(screen.queryByTestId('workflow-remove-dep-B-A')).toBeNull()
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain('有未保存修改')
    expect(screen.queryByTestId('workflow-graph-save-unsupported')).toBeNull()
    expect(screen.queryByTestId('workflow-refresh-notice')).toBeNull()

    // Case B: middle render drops onSaveWorkflowGraph while RETAINING stepRelations
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={G14_COMPUTE_ABORT_SNAPSHOT}
          workflowKey="wf-w2-switch"
          stepRelations={AB_RELATIONS}
          renderProcess={stubRenderProcess}
          onSaveWorkflow={legacySave}
          onSaveWorkflowGraph={undefined}
        />
      </StrictMode>,
    )

    expect(screen.queryByTestId('workflow-remove-dep-B-A')).toBeNull()
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain('有未保存修改')
    expect(screen.getByTestId('workflow-graph-save-unsupported').getAttribute('role')).toBe('alert')
    expect((screen.getByRole('button', { name: '保存工作流' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    fireEvent.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(legacySave).toHaveBeenCalledTimes(0)

    // Restore original props and save via onSaveWorkflowGraph -> persists dependsOnIds: []
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={G14_COMPUTE_ABORT_SNAPSHOT}
          workflowKey="wf-w2-switch"
          stepRelations={AB_RELATIONS}
          renderProcess={stubRenderProcess}
          onSaveWorkflow={undefined}
          onSaveWorkflowGraph={graphSave}
        />
      </StrictMode>,
    )

    expect(screen.queryByTestId('workflow-remove-dep-B-A')).toBeNull()
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain('有未保存修改')
    expect(screen.queryByTestId('workflow-refresh-notice')).toBeNull()

    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(graphSave).toHaveBeenCalledTimes(1)
    expect(legacySave).toHaveBeenCalledTimes(0)
    expect(graphSave.mock.calls[0]![0].stepRelations.find((r) => r.stepId === 'B')?.dependsOnIds).toEqual(
      [],
    )
    expect(screen.getByTestId('workflow-save-notice').textContent).toContain('已保存')
  })

  test('W3: duplicate stepId in stepRelations blocks save and extract with explicit role="alert", 0 callback calls, and zero step-2 emission', async () => {
    const graphSave = vi.fn<(payload: WorkflowGraphSavePayload) => void>()
    const legacySave = vi.fn<(next: WorkflowSnapshot) => void>()
    const extractMethod = vi.fn<(context: WorkflowExtractMethodContext) => void>()

    const { user, rerender } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-w3-duplicate-id',
      stepRelations: [{ stepId: 'A' }, { stepId: 'A', optional: true }],
      onSaveWorkflow: legacySave,
      onSaveWorkflowGraph: graphSave,
      onExtractMethod: extractMethod,
    })

    // Immediate visible invalid graph alert naming duplicate 'A'
    const invalidAlert = screen.getByTestId('workflow-invalid-graph-error')
    expect(invalidAlert.getAttribute('role')).toBe('alert')
    expect(invalidAlert.textContent).toContain('重复步骤关系标识「A」')

    // Clicking Save blocks immediately: 0 calls to both handlers, NO 已保存, NO step-2 emitted
    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(graphSave).toHaveBeenCalledTimes(0)
    expect(legacySave).toHaveBeenCalledTimes(0)
    expect(screen.queryByTestId('workflow-save-notice')).toBeNull()

    const saveErr = screen.getByTestId('workflow-save-error')
    expect(saveErr.getAttribute('role')).toBe('alert')
    expect(saveErr.textContent).toContain('A')
    expect(saveErr.textContent).not.toContain('step-2')
    expect(screen.getByTestId('workflow-live-status').textContent).toContain('A')

    // Extract method is also blocked with 0 calls
    await user.click(screen.getByTestId('workflow-extract-method-btn'))
    expect(extractMethod).toHaveBeenCalledTimes(0)

    // Providing valid stepRelations clears the invalid graph alert and unblocks saving cleanly
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={G14_COMPUTE_ABORT_SNAPSHOT}
          workflowKey="wf-w3-duplicate-id"
          stepRelations={AB_RELATIONS}
          renderProcess={stubRenderProcess}
          onSaveWorkflow={legacySave}
          onSaveWorkflowGraph={graphSave}
          onExtractMethod={extractMethod}
        />
      </StrictMode>,
    )
    expect(screen.queryByTestId('workflow-invalid-graph-error')).toBeNull()
    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(graphSave).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('workflow-save-notice').textContent).toContain('已保存')
  })

  test('W4: dangling dependsOnIds and retryOfStepId block save with explicit alert while legal legacy stepRelations=undefined saves cleanly', async () => {
    const graphSave = vi.fn<(payload: WorkflowGraphSavePayload) => void>()
    const legacySave = vi.fn<(next: WorkflowSnapshot) => void>()

    // 1. Dangling dependsOnIds: B -> C (non-existent)
    const { user, rerender } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-w4-dangling-dep',
      stepRelations: [
        { stepId: 'A' },
        { stepId: 'B', dependsOnIds: ['C'] },
      ],
      onSaveWorkflow: legacySave,
      onSaveWorkflowGraph: graphSave,
    })

    const depAlert = screen.getByTestId('workflow-invalid-graph-error')
    expect(depAlert.getAttribute('role')).toBe('alert')
    expect(depAlert.textContent).toContain('B')
    expect(depAlert.textContent).toContain('C')

    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(graphSave).toHaveBeenCalledTimes(0)
    expect(legacySave).toHaveBeenCalledTimes(0)
    expect(screen.queryByTestId('workflow-save-notice')).toBeNull()
    expect(screen.getByTestId('workflow-save-error').textContent).toContain('C')

    // 2. Dangling retryOfStepId: B -> Z (non-existent)
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={G14_COMPUTE_ABORT_SNAPSHOT}
          workflowKey="wf-w4-dangling-retry"
          stepRelations={[
            { stepId: 'A' },
            { stepId: 'B', retryOfStepId: 'Z' },
          ]}
          renderProcess={stubRenderProcess}
          onSaveWorkflow={legacySave}
          onSaveWorkflowGraph={graphSave}
        />
      </StrictMode>,
    )

    const retryAlert = screen.getByTestId('workflow-invalid-graph-error')
    expect(retryAlert.getAttribute('role')).toBe('alert')
    expect(retryAlert.textContent).toContain('Z')

    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(graphSave).toHaveBeenCalledTimes(0)
    expect(legacySave).toHaveBeenCalledTimes(0)
    expect(screen.queryByTestId('workflow-save-notice')).toBeNull()
    expect(screen.getByTestId('workflow-save-error').textContent).toContain('Z')

    // 3. Legal legacy graph-less workflow (stepRelations: undefined + onSaveWorkflow only) saves cleanly
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={G14_COMPUTE_ABORT_SNAPSHOT}
          workflowKey="wf-w4-legacy-valid"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflow={legacySave}
          onSaveWorkflowGraph={undefined}
        />
      </StrictMode>,
    )

    expect(screen.queryByTestId('workflow-invalid-graph-error')).toBeNull()
    await user.type(screen.getByLabelText('工作流标题'), ' 合法旧版保存')
    await user.click(screen.getByRole('button', { name: '保存工作流' }))

    expect(legacySave).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('workflow-save-notice').textContent).toContain('已保存')
    expect(screen.queryByTestId('workflow-save-error')).toBeNull()
  })

  test('audit P1-1: deferred v2 stepRelations after v1 save resolves never grafts onto v1 and adopts 3-step v2 atomically on confirm', async () => {
    let resolveV1Save: (() => void) | null = null
    const graphSave = vi.fn(
      (_payload: WorkflowGraphSavePayload) =>
        new Promise<void>((resolve) => {
          resolveV1Save = resolve
        }),
    )

    const { user, rerender } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-audit-p1-1',
      stepRelations: AB_RELATIONS,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph: graphSave,
    })

    // Delete B -> A on 2-step v1 and start pending graph save
    await user.click(screen.getByTestId('workflow-remove-dep-B-A'))
    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(graphSave).toHaveBeenCalledTimes(1)

    // 3-step v2 arrives without stepRelations while v1 save is pending
    const threeStepV2: WorkflowSnapshot = {
      ...G14_COMPUTE_ABORT_SNAPSHOT,
      version: 2,
      title: '三步骤远端 v2 流程',
      steps: [
        ...G14_COMPUTE_ABORT_SNAPSHOT.steps,
        {
          action: '汇总弛豫收敛轨迹并校验能量残差',
          state: 'planned',
          records: ['C-02'],
        },
      ],
    }
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={threeStepV2}
          workflowKey="wf-audit-p1-1"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={graphSave}
        />
      </StrictMode>,
    )

    // Resolve v1 save -> v1 becomes clean while v2 remains queued in pendingRemoteSnapshot
    await act(async () => {
      resolveV1Save?.()
    })
    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('v1')
    expect(screen.getByTestId('workflow-refresh-notice').textContent).toContain('v2')

    // Now v2's 3-step stepRelations arrives on the SAME threeStepV2 ref
    const threeStepV2Relations: readonly WorkflowStepRelation[] = [
      { stepId: 'X', optional: false, dependsOnIds: [] },
      { stepId: 'Y', optional: false, dependsOnIds: [] },
      { stepId: 'Z', optional: false, dependsOnIds: ['Y'] },
    ]
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={threeStepV2}
          workflowKey="wf-audit-p1-1"
          stepRelations={threeStepV2Relations}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={graphSave}
        />
      </StrictMode>,
    )

    // v1 MUST stay intact (2 steps A, B, no grafting, no false invalid-graph error on v1!)
    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('v1')
    expect(
      within(screen.getByTestId('workflow-steps-list'))
        .getAllByRole('listitem')
        .map((el) => el.getAttribute('data-step-id')),
    ).toEqual(['A', 'B'])
    expect(screen.queryByTestId('workflow-invalid-graph-error')).toBeNull()
    expect(screen.getByTestId('workflow-refresh-notice').textContent).toContain('v2')

    // Clicking 采用最新快照 atomically adopts 3-step v2 with Z -> Y intact
    await user.click(screen.getByRole('button', { name: '采用最新快照' }))
    expect(screen.queryByTestId('workflow-refresh-notice')).toBeNull()
    expect(screen.queryByTestId('workflow-invalid-graph-error')).toBeNull()
    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('v2')
    expect(
      within(screen.getByTestId('workflow-steps-list'))
        .getAllByRole('listitem')
        .map((el) => el.getAttribute('data-step-id')),
    ).toEqual(['X', 'Y', 'Z'])
    expect(screen.getByTestId('workflow-remove-dep-Z-Y')).toBeTruthy()
  })

  test('audit P1-2: legacy title save preserves queued invalid remote stepRelations and adopting it blocks subsequent save', async () => {
    const legacySave = vi.fn<(next: WorkflowSnapshot) => void>()

    const { user, rerender } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-audit-p1-2',
      stepRelations: AB_EMPTY_RELATIONS,
      onSaveWorkflow: legacySave,
      onSaveWorkflowGraph: undefined,
    })

    // Dirty title edit on v1 with valid empty relations
    await user.type(screen.getByLabelText('工作流标题'), ' 标题修订')
    expect(screen.queryByTestId('workflow-refresh-notice')).toBeNull()

    // Parent rerenders v1 with invalid stepRelations (B -> C dangling) -> queued in pendingRemoteSnapshot
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={G14_COMPUTE_ABORT_SNAPSHOT}
          workflowKey="wf-audit-p1-2"
          stepRelations={[
            { stepId: 'A' },
            { stepId: 'B', dependsOnIds: ['C'] },
          ]}
          renderProcess={stubRenderProcess}
          onSaveWorkflow={legacySave}
          onSaveWorkflowGraph={undefined}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('workflow-refresh-notice')).toBeTruthy()

    // Saving title via legacy onSaveWorkflow MUST preserve the queued invalid remote graph notice
    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(legacySave).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('workflow-refresh-notice')).toBeTruthy()

    // Adopting the queued invalid remote snapshot surfaces workflow-invalid-graph-error & blocks Save
    await user.click(screen.getByRole('button', { name: '采用最新快照' }))
    expect(screen.queryByTestId('workflow-refresh-notice')).toBeNull()
    const invalidAlert = screen.getByTestId('workflow-invalid-graph-error')
    expect(invalidAlert.getAttribute('role')).toBe('alert')
    expect(invalidAlert.textContent).toContain('C')

    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(legacySave).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('workflow-save-error').textContent).toContain('C')
  })

  test('audit P2-1: cloned same-version snapshot with stepRelations=undefined preserves queued remote stepRelations notice', async () => {
    const graphSave = vi.fn<(payload: WorkflowGraphSavePayload) => void>()

    const { user, rerender } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-audit-p2-1',
      stepRelations: AB_RELATIONS,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph: graphSave,
    })

    // Edit title on v1 (dirty draft)
    await user.type(screen.getByLabelText('工作流标题'), ' 标题编辑')

    // Remote stepRelations update (B -> A removed) queues pendingRemoteSnapshot
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={G14_COMPUTE_ABORT_SNAPSHOT}
          workflowKey="wf-audit-p2-1"
          stepRelations={AB_EMPTY_RELATIONS}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={graphSave}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('workflow-refresh-notice')).toBeTruthy()

    // Cloned same-version snapshot with stepRelations omitted MUST NOT wipe queued remote relations
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={{ ...G14_COMPUTE_ABORT_SNAPSHOT }}
          workflowKey="wf-audit-p2-1"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={graphSave}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('workflow-refresh-notice')).toBeTruthy()
  })

  test('audit P2-2: runtime malformed stepRelations (null entries, non-string roles, non-array object) render alert without throwing and block Save', async () => {
    const graphSave = vi.fn<(payload: WorkflowGraphSavePayload) => void>()
    const legacySave = vi.fn<(next: WorkflowSnapshot) => void>()

    const malformedCases: readonly { key: string, value: unknown }[] = [
      { key: 'wf-audit-p2-2-null', value: [null, { stepId: 'B' }] },
      { key: 'wf-audit-p2-2-roles', value: [{ stepId: 'A', inputRoles: [123] }, { stepId: 'B' }] },
      { key: 'wf-audit-p2-2-obj', value: {} },
      {
        key: 'wf-audit-p2-2-deps-reason',
        value: [{ stepId: 'A', dependsOnIds: 'not-array', retryReason: 42 }, { stepId: 'B' }],
      },
    ]

    for (const testCase of malformedCases) {
      cleanup()
      const { user } = renderWorkflow({
        snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
        workflowKey: testCase.key,
        stepRelations: testCase.value as unknown as readonly WorkflowStepRelation[],
        onSaveWorkflow: legacySave,
        onSaveWorkflowGraph: graphSave,
      })

      const alert = screen.getByTestId('workflow-invalid-graph-error')
      expect(alert.getAttribute('role')).toBe('alert')

      await user.click(screen.getByRole('button', { name: '保存工作流' }))
      expect(graphSave).toHaveBeenCalledTimes(0)
      expect(legacySave).toHaveBeenCalledTimes(0)
      expect(screen.queryByTestId('workflow-save-notice')).toBeNull()
    }
  })

  test('Rehearsal G14-P2: duplicate dependsOnIds within a single step is explicitly rejected by validateExplicitStepRelations and blocks WorkflowView save', async () => {
    const dupDeps: readonly WorkflowStepRelation[] = [
      { stepId: 'A', dependsOnIds: [] },
      { stepId: 'B', dependsOnIds: ['A', 'A'] },
    ]
    const issues = validateExplicitStepRelations(2, dupDeps)
    expect(issues.some((i) => i.code === 'DUPLICATE_DEPENDENCY')).toBe(true)

    const graphSave = vi.fn()
    const { user } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-rehearsal-dup-dep',
      stepRelations: dupDeps,
      onSaveWorkflowGraph: graphSave,
    })
    expect(screen.getByTestId('workflow-invalid-graph-error').getAttribute('role')).toBe('alert')
    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(graphSave).toHaveBeenCalledTimes(0)
  })

  test('G14-D4: duplicate dependsOnIds [A, A] blocks both Save and Extract Method (0 calls) in WorkflowView', async () => {
    const dupDeps: readonly WorkflowStepRelation[] = [
      { stepId: 'A', dependsOnIds: [] },
      { stepId: 'B', dependsOnIds: ['A', 'A'] },
    ]
    const graphSave = vi.fn<(payload: WorkflowGraphSavePayload) => void>()
    const legacySave = vi.fn<(next: WorkflowSnapshot) => void>()
    const extractMethod = vi.fn<(context: WorkflowExtractMethodContext) => void>()

    const { user } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-g14-d4-dup-block',
      stepRelations: dupDeps,
      onSaveWorkflow: legacySave,
      onSaveWorkflowGraph: graphSave,
      onExtractMethod: extractMethod,
    })

    const invalidAlert = screen.getByTestId('workflow-invalid-graph-error')
    expect(invalidAlert.getAttribute('role')).toBe('alert')
    expect(invalidAlert.textContent).toContain('A')

    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(graphSave).toHaveBeenCalledTimes(0)
    expect(legacySave).toHaveBeenCalledTimes(0)
    expect(screen.queryByTestId('workflow-save-notice')).toBeNull()
    expect(screen.getByTestId('workflow-save-error').getAttribute('role')).toBe('alert')

    await user.click(screen.getByTestId('workflow-extract-method-btn'))
    expect(extractMethod).toHaveBeenCalledTimes(0)
    expect(document.activeElement).toBe(invalidAlert)
  })

  test('G14-D4: clean v1 with duplicate edge [A, A] upgraded to clean legacy graph-less v2 clears stale explicitGraphIssues and saves at v2, while same-version omission keeps block active', async () => {
    const dupDeps: readonly WorkflowStepRelation[] = [
      { stepId: 'A', dependsOnIds: [] },
      { stepId: 'B', dependsOnIds: ['A', 'A'] },
    ]
    const legacySave = vi.fn<(next: WorkflowSnapshot) => void>()

    const { user, rerender } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-g14-d4-clean-upgrade',
      stepRelations: dupDeps,
      onSaveWorkflow: legacySave,
      onSaveWorkflowGraph: undefined,
    })

    expect(screen.getByTestId('workflow-invalid-graph-error').getAttribute('role')).toBe('alert')

    // Transiently omitting stepRelations on the SAME invalid v1 (same ref) MUST keep block active
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={G14_COMPUTE_ABORT_SNAPSHOT}
          workflowKey="wf-g14-d4-clean-upgrade"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflow={legacySave}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('workflow-invalid-graph-error').getAttribute('role')).toBe('alert')
    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(legacySave).toHaveBeenCalledTimes(0)

    // Same-version v1 snapshot refresh with stepRelations omitted MUST ALSO keep block active
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={{ ...G14_COMPUTE_ABORT_SNAPSHOT, asOf: '2026-04-21T12:00:00Z' }}
          workflowKey="wf-g14-d4-clean-upgrade"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflow={legacySave}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('workflow-invalid-graph-error').getAttribute('role')).toBe('alert')
    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(legacySave).toHaveBeenCalledTimes(0)

    // Upgrading to a NEWER clean legacy graph-less v2 clears stale v1 explicitGraphIssues & relations
    const cleanLegacyV2: WorkflowSnapshot = {
      ...G14_COMPUTE_ABORT_SNAPSHOT,
      version: 2,
      title: '干净旧版 v2 工作流',
      asOf: '2026-04-22T09:00:00Z',
    }
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={cleanLegacyV2}
          workflowKey="wf-g14-d4-clean-upgrade"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflow={legacySave}
        />
      </StrictMode>,
    )

    expect(screen.queryByTestId('workflow-invalid-graph-error')).toBeNull()
    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('v2')
    expect(
      within(screen.getByTestId('workflow-steps-list'))
        .getAllByRole('listitem')
        .map((el) => el.getAttribute('data-step-id')),
    ).toEqual(['step-1', 'step-2'])

    fireEvent.change(screen.getByLabelText('工作流标题'), {
      target: { value: '干净旧版 v2 已修订' },
    })
    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(legacySave).toHaveBeenCalledTimes(1)
    expect(legacySave.mock.calls[0]![0].version).toBe(2)
    expect(legacySave.mock.calls[0]![0].title).toBe('干净旧版 v2 已修订')
    expect(screen.getByTestId('workflow-save-notice').textContent).toContain('v2）已保存')
    expect(screen.queryByTestId('workflow-save-error')).toBeNull()

    // Clean v1 (invalid dupDeps) -> clean v2 (stepRelations=undefined) with graphSave emits clean empty relations
    cleanup()
    const graphSave = vi.fn<(payload: WorkflowGraphSavePayload) => void>()
    const { user: userGraph, rerender: rerenderGraph } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-g14-d4-clean-upgrade-graph',
      stepRelations: dupDeps,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph: graphSave,
    })
    expect(screen.getByTestId('workflow-invalid-graph-error')).toBeTruthy()

    rerenderGraph(
      <StrictMode>
        <WorkflowView
          snapshot={cleanLegacyV2}
          workflowKey="wf-g14-d4-clean-upgrade-graph"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={graphSave}
        />
      </StrictMode>,
    )
    expect(screen.queryByTestId('workflow-invalid-graph-error')).toBeNull()
    await userGraph.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(graphSave).toHaveBeenCalledTimes(1)
    expect(graphSave.mock.calls[0]![0].snapshot.version).toBe(2)
    expect(graphSave.mock.calls[0]![0].stepRelations).toEqual([
      { stepId: 'step-1', optional: false, dependsOnIds: [] },
      { stepId: 'step-2', optional: false, dependsOnIds: [] },
    ])
  })

  test('G14-D4: dirty v1 with duplicate edge [A, A] adopting or resetting to queued clean legacy v2 clears stale explicitGraphIssues and saves at v2', async () => {
    const dupDeps: readonly WorkflowStepRelation[] = [
      { stepId: 'A', dependsOnIds: [] },
      { stepId: 'B', dependsOnIds: ['A', 'A'] },
    ]
    const cleanLegacyV2: WorkflowSnapshot = {
      ...G14_COMPUTE_ABORT_SNAPSHOT,
      version: 2,
      title: '远端干净旧版 v2',
      asOf: '2026-04-22T10:00:00Z',
    }

    // 1. Adopt queued clean legacy v2 via 采用最新快照
    const legacySave = vi.fn<(next: WorkflowSnapshot) => void>()
    const { user, rerender } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-g14-d4-dirty-adopt',
      stepRelations: dupDeps,
      onSaveWorkflow: legacySave,
      onSaveWorkflowGraph: undefined,
    })

    fireEvent.change(screen.getByLabelText('工作流标题'), {
      target: { value: 'v1 本地未保存标题' },
    })

    // Queued same-version v1 refresh with stepRelations=undefined must NOT clear invalid v1 block on adopt
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={{ ...G14_COMPUTE_ABORT_SNAPSHOT, asOf: '2026-04-21T12:30:00Z' }}
          workflowKey="wf-g14-d4-dirty-adopt"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflow={legacySave}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('workflow-refresh-notice').textContent).toContain('v1')
    await user.click(screen.getByRole('button', { name: '采用最新快照' }))
    expect(screen.getByTestId('workflow-invalid-graph-error').getAttribute('role')).toBe('alert')
    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(legacySave).toHaveBeenCalledTimes(0)

    // Make v1 dirty again and queue clean legacy v2 (stepRelations: undefined)
    fireEvent.change(screen.getByLabelText('工作流标题'), {
      target: { value: 'v1 再次本地编辑' },
    })
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={cleanLegacyV2}
          workflowKey="wf-g14-d4-dirty-adopt"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflow={legacySave}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('workflow-refresh-notice').textContent).toContain('v2')
    expect(screen.getByTestId('workflow-invalid-graph-error')).toBeTruthy()

    await user.click(screen.getByRole('button', { name: '采用最新快照' }))
    expect(screen.queryByTestId('workflow-refresh-notice')).toBeNull()
    expect(screen.queryByTestId('workflow-invalid-graph-error')).toBeNull()
    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('v2')
    expect(
      within(screen.getByTestId('workflow-steps-list'))
        .getAllByRole('listitem')
        .map((el) => el.getAttribute('data-step-id')),
    ).toEqual(['step-1', 'step-2'])

    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(legacySave).toHaveBeenCalledTimes(1)
    expect(legacySave.mock.calls[0]![0].version).toBe(2)
    expect(screen.getByTestId('workflow-save-notice').textContent).toContain('v2）已保存')

    // 2. Adopt queued clean legacy v2 via 还原未保存修改 (handleResetDraft)
    cleanup()
    const graphSave = vi.fn<(payload: WorkflowGraphSavePayload) => void>()
    const { user: userReset, rerender: rerenderReset } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-g14-d4-dirty-reset',
      stepRelations: dupDeps,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph: graphSave,
    })

    fireEvent.change(screen.getByLabelText('工作流标题'), {
      target: { value: 'v1 待还原脏标题' },
    })
    rerenderReset(
      <StrictMode>
        <WorkflowView
          snapshot={cleanLegacyV2}
          workflowKey="wf-g14-d4-dirty-reset"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={graphSave}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('workflow-refresh-notice').textContent).toContain('v2')

    await userReset.click(screen.getByRole('button', { name: '还原未保存修改' }))
    expect(screen.queryByTestId('workflow-refresh-notice')).toBeNull()
    expect(screen.queryByTestId('workflow-invalid-graph-error')).toBeNull()
    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('v2')

    await userReset.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(graphSave).toHaveBeenCalledTimes(1)
    expect(graphSave.mock.calls[0]![0].snapshot.version).toBe(2)
    expect(graphSave.mock.calls[0]![0].stepRelations).toEqual([
      { stepId: 'step-1', optional: false, dependsOnIds: [] },
      { stepId: 'step-2', optional: false, dependsOnIds: [] },
    ])
  })

  test('G14-D4: late old v1 with duplicate edge after clean v2 and late v2 with duplicate edge after queued v3 while dirty never downgrade or inject explicitGraphIssues', async () => {
    const dupDeps: readonly WorkflowStepRelation[] = [
      { stepId: 'A', dependsOnIds: [] },
      { stepId: 'B', dependsOnIds: ['A', 'A'] },
    ]
    const cleanV2: WorkflowSnapshot = {
      ...G14_COMPUTE_ABORT_SNAPSHOT,
      version: 2,
      title: '服务端干净 v2 标题',
      asOf: '2026-04-22T10:00:00Z',
    }
    const cleanV3: WorkflowSnapshot = {
      ...G14_COMPUTE_ABORT_SNAPSHOT,
      version: 3,
      title: '服务端最新 v3 标题',
      asOf: '2026-04-23T10:00:00Z',
    }

    // 1. Clean v2 -> late v1 with duplicate edge [A, A] -> ignored, v2 stays clean & saves at v2
    const legacySave = vi.fn<(next: WorkflowSnapshot) => void>()
    const { user, rerender } = renderWorkflow({
      snapshot: cleanV2,
      workflowKey: 'wf-g14-d4-late-v1',
      stepRelations: undefined,
      onSaveWorkflow: legacySave,
      onSaveWorkflowGraph: undefined,
    })

    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={G14_COMPUTE_ABORT_SNAPSHOT}
          workflowKey="wf-g14-d4-late-v1"
          stepRelations={dupDeps}
          renderProcess={stubRenderProcess}
          onSaveWorkflow={legacySave}
        />
      </StrictMode>,
    )

    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('v2')
    expect((screen.getByLabelText('工作流标题') as HTMLInputElement).value).toBe('服务端干净 v2 标题')
    expect(screen.queryByTestId('workflow-invalid-graph-error')).toBeNull()
    expect(screen.queryByTestId('workflow-refresh-notice')).toBeNull()

    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(legacySave).toHaveBeenCalledTimes(1)
    expect(legacySave.mock.calls[0]![0].version).toBe(2)
    expect(screen.getByTestId('workflow-save-notice').textContent).toContain('v2）已保存')

    // 2. Dirty v1 -> queued v3 arrives -> late v2 with duplicate edge [A, A] arrives -> ignored, adopting adopts v3 cleanly
    cleanup()
    const graphSave = vi.fn<(payload: WorkflowGraphSavePayload) => void>()
    const { user: userDirty, rerender: rerenderDirty } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-g14-d4-late-v2-dirty',
      stepRelations: AB_RELATIONS,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph: graphSave,
    })

    fireEvent.change(screen.getByLabelText('工作流标题'), {
      target: { value: 'v1 本地编辑中' },
    })

    rerenderDirty(
      <StrictMode>
        <WorkflowView
          snapshot={cleanV3}
          workflowKey="wf-g14-d4-late-v2-dirty"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={graphSave}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('workflow-refresh-notice').textContent).toContain('v3')

    // Late v2 with duplicate edge [A, A] arrives -> MUST be ignored completely
    rerenderDirty(
      <StrictMode>
        <WorkflowView
          snapshot={cleanV2}
          workflowKey="wf-g14-d4-late-v2-dirty"
          stepRelations={dupDeps}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={graphSave}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('workflow-refresh-notice').textContent).toContain('v3')
    expect(screen.queryByTestId('workflow-invalid-graph-error')).toBeNull()

    await userDirty.click(screen.getByRole('button', { name: '采用最新快照' }))
    expect(screen.queryByTestId('workflow-refresh-notice')).toBeNull()
    expect(screen.queryByTestId('workflow-invalid-graph-error')).toBeNull()
    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('v3')
    expect((screen.getByLabelText('工作流标题') as HTMLInputElement).value).toBe('服务端最新 v3 标题')
    expect(screen.getByTestId('workflow-remove-dep-B-A')).toBeTruthy()

    await userDirty.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(graphSave).toHaveBeenCalledTimes(1)
    expect(graphSave.mock.calls[0]![0].snapshot.version).toBe(3)
    expect(graphSave.mock.calls[0]![0].stepRelations).toEqual([
      { stepId: 'A', optional: false, dependsOnIds: [] },
      { stepId: 'B', optional: false, dependsOnIds: ['A'] },
    ])
  })

  test('G14-D4 control: valid v1 AB_RELATIONS upgraded to graph-less v2 (direct refresh & post-v1-save-resolve) preserves AB_RELATIONS and hasGraphContext', async () => {
    const remoteV2: WorkflowSnapshot = {
      ...G14_COMPUTE_ABORT_SNAPSHOT,
      version: 2,
      title: '远端合法 v2 标题',
      asOf: '2026-04-22T11:00:00Z',
    }

    // 1. Direct clean refresh from valid v1 (AB_RELATIONS) to graph-less v2 preserves AB_RELATIONS & hasGraphContext
    const legacySave = vi.fn<(next: WorkflowSnapshot) => void>()
    const graphSave = vi.fn<(payload: WorkflowGraphSavePayload) => void>()
    const { user, rerender } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-g14-d4-valid-v1-v2-direct',
      stepRelations: AB_RELATIONS,
      onSaveWorkflow: legacySave,
      onSaveWorkflowGraph: undefined,
    })

    expect(screen.getByTestId('workflow-remove-dep-B-A')).toBeTruthy()

    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={remoteV2}
          workflowKey="wf-g14-d4-valid-v1-v2-direct"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflow={legacySave}
          onSaveWorkflowGraph={undefined}
        />
      </StrictMode>,
    )

    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('v2')
    expect(screen.queryByTestId('workflow-invalid-graph-error')).toBeNull()
    expect(
      within(screen.getByTestId('workflow-steps-list'))
        .getAllByRole('listitem')
        .map((el) => el.getAttribute('data-step-id')),
    ).toEqual(['A', 'B'])

    // Reordering steps on legacy-only v2 still triggers graph-save-unsupported (proving hasGraphContext stayed true)
    await user.click(
      within(screen.getByTestId('workflow-step-B')).getByRole('button', { name: /^上移步骤 2/ }),
    )
    expect(screen.getByTestId('workflow-graph-save-unsupported').getAttribute('role')).toBe('alert')
    expect((screen.getByRole('button', { name: '保存工作流' }) as HTMLButtonElement).disabled).toBe(
      true,
    )

    // Resetting & attaching onSaveWorkflowGraph verifies AB_RELATIONS (A, B -> A) remained intact on v2
    await user.click(screen.getByRole('button', { name: '还原未保存修改' }))
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={remoteV2}
          workflowKey="wf-g14-d4-valid-v1-v2-direct"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflow={undefined}
          onSaveWorkflowGraph={graphSave}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('workflow-remove-dep-B-A')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(graphSave).toHaveBeenCalledTimes(1)
    expect(graphSave.mock.calls[0]![0].snapshot.version).toBe(2)
    expect(graphSave.mock.calls[0]![0].stepRelations).toEqual([
      { stepId: 'A', optional: false, dependsOnIds: [] },
      { stepId: 'B', optional: false, dependsOnIds: ['A'] },
    ])

    // 2. Post-v1-save-resolve adopting queued graph-less v2 preserves valid AB_RELATIONS
    cleanup()
    let resolveV1Save: (() => void) | null = null
    let saveCalls = 0
    const postSaveGraphSave = vi.fn((_payload: WorkflowGraphSavePayload) => {
      saveCalls += 1
      if (saveCalls === 1) {
        return new Promise<void>((resolve) => {
          resolveV1Save = resolve
        })
      }
      return undefined
    })

    const { user: userPost, rerender: rerenderPost } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-g14-d4-valid-v1-v2-post-save',
      stepRelations: AB_RELATIONS,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph: postSaveGraphSave,
    })

    fireEvent.change(screen.getByLabelText('工作流标题'), {
      target: { value: 'v1 本地修订标题' },
    })
    await userPost.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(postSaveGraphSave).toHaveBeenCalledTimes(1)

    // Remote v2 arrives with stepRelations=undefined while v1 save is pending
    rerenderPost(
      <StrictMode>
        <WorkflowView
          snapshot={remoteV2}
          workflowKey="wf-g14-d4-valid-v1-v2-post-save"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={postSaveGraphSave}
        />
      </StrictMode>,
    )

    // Resolve v1 save -> v1 becomes clean while v2 remains queued
    await act(async () => {
      resolveV1Save?.()
    })
    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('v1')
    expect(screen.getByTestId('workflow-refresh-notice').textContent).toContain('v2')

    // Adopting queued graph-less v2 preserves valid AB_RELATIONS
    await userPost.click(screen.getByRole('button', { name: '采用最新快照' }))
    expect(screen.queryByTestId('workflow-refresh-notice')).toBeNull()
    expect(screen.queryByTestId('workflow-invalid-graph-error')).toBeNull()
    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('v2')
    expect(screen.getByTestId('workflow-remove-dep-B-A')).toBeTruthy()

    await userPost.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(postSaveGraphSave).toHaveBeenCalledTimes(2)
    expect(postSaveGraphSave.mock.calls[1]![0].snapshot.version).toBe(2)
    expect(postSaveGraphSave.mock.calls[1]![0].stepRelations).toEqual([
      { stepId: 'A', optional: false, dependsOnIds: [] },
      { stepId: 'B', optional: false, dependsOnIds: ['A'] },
    ])
  })
})
