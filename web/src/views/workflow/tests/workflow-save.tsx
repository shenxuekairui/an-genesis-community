import { StrictMode, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { describe, expect, test, vi } from 'vitest'
import { isProcessSnapshot } from '../../../../../contracts/process.ts'
import { DEFAULT_HARNESS_WORKFLOW_SNAPSHOT, G14_COMPUTE_ABORT_SNAPSHOT } from '../harness.ts'
import {
  WorkflowView,
  areStepRelationsEqual,
  createReworkStep,
  createWorkflowDraft,
  normalizeStepRelations,
  removeStepAndCleanRelations,
  type WorkflowGraphSavePayload,
  type WorkflowSnapshot,
  type WorkflowStepRelation,
} from '../index.ts'
import { stubRenderProcess, renderWorkflow } from './support.tsx'

describe('Codex 6ba3e0f regression: graph relation persistence guard for legacy onSaveWorkflow', () => {
  const INITIAL_AB_RELATIONS: readonly WorkflowStepRelation[] = [
    { stepId: 'step-a', optional: false, dependsOnIds: [] },
    { stepId: 'step-b', optional: false, dependsOnIds: ['step-a'] },
  ]

  test('pure areStepRelationsEqual & sparse createWorkflowDraft accurately detect every relation mutation', () => {
    const draft = createWorkflowDraft(G14_COMPUTE_ABORT_SNAPSHOT, INITIAL_AB_RELATIONS)
    const committed = normalizeStepRelations(draft.steps, INITIAL_AB_RELATIONS)

    // Identical normalized relations are equal
    expect(areStepRelationsEqual(committed, normalizeStepRelations(draft.steps, INITIAL_AB_RELATIONS))).toBe(true)

    // Delete A -> B dependency
    const deletedDep = normalizeStepRelations(draft.steps, [
      { stepId: 'step-a', optional: false, dependsOnIds: [] },
      { stepId: 'step-b', optional: false, dependsOnIds: [] },
    ])
    expect(areStepRelationsEqual(committed, deletedDep)).toBe(false)

    // Add dependency on empty base
    expect(areStepRelationsEqual(deletedDep, committed)).toBe(false)

    // Rework step added
    const rework = createReworkStep(draft.steps[0]!, draft.steps)
    const withReworkSteps = [...draft.steps, rework.step]
    const withReworkRelations = normalizeStepRelations(withReworkSteps, [...committed, rework.relation])
    expect(areStepRelationsEqual(committed, withReworkRelations)).toBe(false)

    // Toggle optional flag
    const toggledOptional = normalizeStepRelations(draft.steps, [
      { stepId: 'step-a', optional: true, dependsOnIds: [] },
      { stepId: 'step-b', optional: false, dependsOnIds: ['step-a'] },
    ])
    expect(areStepRelationsEqual(committed, toggledOptional)).toBe(false)

    // Remove step A (cleaning B's dependency)
    const removed = removeStepAndCleanRelations('step-a', draft.steps, committed)
    expect(
      areStepRelationsEqual(committed, normalizeStepRelations(removed.steps, removed.relations)),
    ).toBe(false)

    // Add/remove inputRoles / outputRoles
    const withRoles = normalizeStepRelations(draft.steps, [
      { stepId: 'step-a', optional: false, dependsOnIds: [], inputRoles: ['初始构型'] },
      { stepId: 'step-b', optional: false, dependsOnIds: ['step-a'], outputRoles: ['收敛轨迹'] },
    ])
    expect(areStepRelationsEqual(committed, withRoles)).toBe(false)
    expect(
      areStepRelationsEqual(
        [{ stepId: 'step-a', inputRoles: ['  '] }],
        [{ stepId: 'step-a' }],
      ),
    ).toBe(true)

    // Sparse stepRelations referencing default step-2 aligns cleanly to index 1
    const sparseDraft = createWorkflowDraft(G14_COMPUTE_ABORT_SNAPSHOT, [
      { stepId: 'step-2', dependsOnIds: ['step-1'] },
    ])
    expect(sparseDraft.steps.map((s) => s.id)).toEqual(['step-1', 'step-2'])
    const sparseNormalized = normalizeStepRelations(sparseDraft.steps, [
      { stepId: 'step-2', dependsOnIds: ['step-1'] },
    ])
    expect(sparseNormalized[1]?.dependsOnIds).toEqual(['step-1'])
  })

  test('legacy sync onSaveWorkflow blocks deleting A -> B without onSaveWorkflowGraph, never reports 已保存, and remount stays consistent', async () => {
    const legacySyncSave = vi.fn<(next: WorkflowSnapshot) => void>()

    const { user, unmount } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-6ba3e0f-sync',
      stepRelations: INITIAL_AB_RELATIONS,
      onSaveWorkflow: legacySyncSave,
      onSaveWorkflowGraph: undefined,
    })

    // Initial A -> B is visible and clean
    expect(screen.getByTestId('workflow-remove-dep-step-b-step-a')).toBeTruthy()
    expect(screen.queryByTestId('workflow-graph-save-unsupported')).toBeNull()

    // Delete A -> B dependency
    await user.click(screen.getByTestId('workflow-remove-dep-step-b-step-a'))
    expect(screen.queryByTestId('workflow-remove-dep-step-b-step-a')).toBeNull()

    // Alert banner renders with role="alert", Save button is disabled, dirty stays true, NO 已保存
    const alert = screen.getByTestId('workflow-graph-save-unsupported')
    expect(alert.getAttribute('role')).toBe('alert')
    expect(alert.textContent).toContain('onSaveWorkflow')
    expect(alert.textContent).toContain('onSaveWorkflowGraph')
    expect(alert.textContent).toContain('尚未落盘')

    const saveBtn = screen.getByRole('button', { name: '保存工作流' }) as HTMLButtonElement
    expect(saveBtn.disabled).toBe(true)
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain('有未保存修改')

    fireEvent.click(saveBtn)
    expect(legacySyncSave).toHaveBeenCalledTimes(0)
    expect(screen.queryByTestId('workflow-save-notice')).toBeNull()
    expect(screen.getByTestId('workflow-graph-save-unsupported')).toBeTruthy()
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain('有未保存修改')

    // Reset restores A -> B and clears alert; removing step-a (with dependent step-b) also blocks legacy save
    await user.click(screen.getByRole('button', { name: '还原未保存修改' }))
    expect(screen.queryByTestId('workflow-graph-save-unsupported')).toBeNull()
    expect(screen.getByTestId('workflow-remove-dep-step-b-step-a')).toBeTruthy()

    await user.click(
      within(screen.getByTestId('workflow-step-step-a')).getByRole('button', {
        name: /^移除步骤 1/,
      }),
    )
    await user.click(screen.getByRole('button', { name: '确认移除' }))
    expect(screen.getByTestId('workflow-graph-save-unsupported').getAttribute('role')).toBe('alert')
    expect((screen.getByRole('button', { name: '保存工作流' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    fireEvent.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(legacySyncSave).toHaveBeenCalledTimes(0)
    expect(screen.queryByTestId('workflow-save-notice')).toBeNull()

    // Remount with original props shows A -> B consistently (zero prior false "saved" state)
    unmount()
    renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-6ba3e0f-sync',
      stepRelations: INITIAL_AB_RELATIONS,
      onSaveWorkflow: legacySyncSave,
      onSaveWorkflowGraph: undefined,
    })
    expect(screen.getByTestId('workflow-remove-dep-step-b-step-a')).toBeTruthy()
    expect(screen.queryByTestId('workflow-graph-save-unsupported')).toBeNull()
    expect(screen.queryByTestId('workflow-save-notice')).toBeNull()
  })

  test('legacy async onSaveWorkflow blocks relation deletion, combined title+relation edit, rework, optional toggle, and new dep; reset restores cleanly & adding onSaveWorkflowGraph unblocks', async () => {
    const legacyAsyncSave = vi.fn<(next: WorkflowSnapshot) => Promise<void>>(() =>
      Promise.resolve(),
    )

    const { user, rerender } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-6ba3e0f-async',
      stepRelations: INITIAL_AB_RELATIONS,
      onSaveWorkflow: legacyAsyncSave,
      onSaveWorkflowGraph: undefined,
    })

    // 1. Delete A -> B AND ALSO edit title -> atomic refusal (0 calls, NO 已保存)
    await user.click(screen.getByTestId('workflow-remove-dep-step-b-step-a'))
    const titleInput = screen.getByLabelText('工作流标题') as HTMLInputElement
    await user.type(titleInput, ' 追加标题')

    expect(screen.getByTestId('workflow-graph-save-unsupported').getAttribute('role')).toBe('alert')
    const saveBtn = screen.getByRole('button', { name: '保存工作流' }) as HTMLButtonElement
    expect(saveBtn.disabled).toBe(true)
    fireEvent.click(saveBtn)
    await act(async () => {
      await Promise.resolve()
    })
    expect(legacyAsyncSave).toHaveBeenCalledTimes(0)
    expect(screen.queryByTestId('workflow-save-notice')).toBeNull()
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain('有未保存修改')

    // Reset restores BOTH original title and A -> B dependency cleanly and clears alert
    await user.click(screen.getByRole('button', { name: '还原未保存修改' }))
    expect(screen.queryByTestId('workflow-graph-save-unsupported')).toBeNull()
    expect(screen.getByTestId('workflow-remove-dep-step-b-step-a')).toBeTruthy()
    expect(titleInput.value).toBe(G14_COMPUTE_ABORT_SNAPSHOT.title)
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain(
      '与当前已保存版本一致',
    )

    // 2. Add rework step on Step A -> blocked with alert & 0 calls
    await user.click(screen.getByTestId('workflow-step-rework-btn-step-a'))
    expect(screen.getByTestId('workflow-step-step-a-rework-1')).toBeTruthy()
    expect(screen.getByTestId('workflow-graph-save-unsupported').getAttribute('role')).toBe('alert')
    expect((screen.getByRole('button', { name: '保存工作流' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    fireEvent.click(screen.getByRole('button', { name: '保存工作流' }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(legacyAsyncSave).toHaveBeenCalledTimes(0)
    expect(screen.queryByTestId('workflow-save-notice')).toBeNull()

    // Reset clears rework step cleanly
    await user.click(screen.getByRole('button', { name: '还原未保存修改' }))
    expect(screen.queryByTestId('workflow-step-step-a-rework-1')).toBeNull()
    expect(screen.queryByTestId('workflow-graph-save-unsupported')).toBeNull()

    // 3. Toggle optional flag -> blocked -> dynamically providing onSaveWorkflowGraph clears alert & enables save
    await user.click(screen.getByTestId('workflow-step-optional-toggle-step-a'))
    expect(screen.getByTestId('workflow-graph-save-unsupported')).toBeTruthy()
    expect((screen.getByRole('button', { name: '保存工作流' }) as HTMLButtonElement).disabled).toBe(
      true,
    )

    const onSaveWorkflowGraph = vi.fn<(payload: WorkflowGraphSavePayload) => void>()
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={G14_COMPUTE_ABORT_SNAPSHOT}
          workflowKey="wf-6ba3e0f-async"
          stepRelations={INITIAL_AB_RELATIONS}
          renderProcess={stubRenderProcess}
          onSaveWorkflow={legacyAsyncSave}
          onSaveWorkflowGraph={onSaveWorkflowGraph}
        />
      </StrictMode>,
    )
    expect(screen.queryByTestId('workflow-graph-save-unsupported')).toBeNull()
    expect((screen.getByRole('button', { name: '保存工作流' }) as HTMLButtonElement).disabled).toBe(
      false,
    )

    // 4. Starting with empty stepRelations + enableGraphControls + legacy async onSaveWorkflow: adding dep is blocked
    cleanup()
    const { user: userEmpty } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-6ba3e0f-empty-rels',
      stepRelations: [],
      enableGraphControls: true,
      onSaveWorkflow: legacyAsyncSave,
      onSaveWorkflowGraph: undefined,
    })
    await userEmpty.selectOptions(
      screen.getByTestId('workflow-add-dep-select-step-2'),
      'step-1',
    )
    await userEmpty.click(screen.getByTestId('workflow-add-dep-btn-step-2'))
    expect(screen.getByTestId('workflow-graph-save-unsupported').getAttribute('role')).toBe('alert')
    expect((screen.getByRole('button', { name: '保存工作流' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    expect(legacyAsyncSave).toHaveBeenCalledTimes(0)
  })

  test('positive sync & async onSaveWorkflowGraph persists deleted A -> B and new rework step across remount', async () => {
    // 1. Sync onSaveWorkflowGraph
    let persistedSync: WorkflowGraphSavePayload | null = null
    const syncGraphSave = vi.fn((payload: WorkflowGraphSavePayload) => {
      persistedSync = payload
    })

    const { user, unmount } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-6ba3e0f-pos-sync',
      stepRelations: INITIAL_AB_RELATIONS,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph: syncGraphSave,
    })

    await user.click(screen.getByTestId('workflow-remove-dep-step-b-step-a'))
    await user.click(screen.getByTestId('workflow-step-rework-btn-step-a'))
    expect(screen.queryByTestId('workflow-graph-save-unsupported')).toBeNull()

    const syncSaveBtn = screen.getByRole('button', { name: '保存工作流' }) as HTMLButtonElement
    expect(syncSaveBtn.disabled).toBe(false)
    await user.click(syncSaveBtn)

    expect(syncGraphSave).toHaveBeenCalledTimes(1)
    expect(persistedSync).not.toBeNull()
    expect(isProcessSnapshot(persistedSync!.snapshot)).toBe(true)
    expect(persistedSync!.stepRelations.find((r) => r.stepId === 'step-b')?.dependsOnIds).toEqual(
      [],
    )
    expect(
      persistedSync!.stepRelations.find((r) => r.stepId === 'step-a-rework-1')?.retryOfStepId,
    ).toBe('step-a')
    expect(screen.getByTestId('workflow-save-notice').textContent).toContain('已保存')
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain(
      '与当前已保存版本一致',
    )

    // Remount with persisted { snapshot, stepRelations } keeps A -> B deleted & rework step intact
    unmount()
    renderWorkflow({
      snapshot: persistedSync!.snapshot,
      workflowKey: 'wf-6ba3e0f-pos-sync',
      stepRelations: persistedSync!.stepRelations,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph: syncGraphSave,
    })
    expect(screen.queryByTestId('workflow-remove-dep-step-b-step-a')).toBeNull()
    expect(screen.getByTestId('workflow-step-step-a-rework-1')).toBeTruthy()
    expect(screen.getByTestId('workflow-step-rework-badge-step-a-rework-1')).toBeTruthy()

    // 2. Async onSaveWorkflowGraph
    cleanup()
    let persistedAsync: WorkflowGraphSavePayload | null = null
    const asyncGraphSave = vi.fn((payload: WorkflowGraphSavePayload) => {
      persistedAsync = payload
      return Promise.resolve()
    })

    const { user: userAsync, unmount: unmountAsync } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-6ba3e0f-pos-async',
      stepRelations: INITIAL_AB_RELATIONS,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph: asyncGraphSave,
    })

    await userAsync.click(screen.getByTestId('workflow-remove-dep-step-b-step-a'))
    await userAsync.click(screen.getByTestId('workflow-step-rework-btn-step-a'))
    await userAsync.click(screen.getByRole('button', { name: '保存工作流' }))

    await waitFor(() => {
      expect(screen.getByTestId('workflow-save-notice').textContent).toContain('已保存')
    })
    expect(asyncGraphSave).toHaveBeenCalledTimes(1)
    expect(persistedAsync!.stepRelations.find((r) => r.stepId === 'step-b')?.dependsOnIds).toEqual(
      [],
    )
    expect(
      persistedAsync!.stepRelations.find((r) => r.stepId === 'step-a-rework-1')?.retryOfStepId,
    ).toBe('step-a')
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain(
      '与当前已保存版本一致',
    )

    unmountAsync()
    renderWorkflow({
      snapshot: persistedAsync!.snapshot,
      workflowKey: 'wf-6ba3e0f-pos-async',
      stepRelations: persistedAsync!.stepRelations,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph: asyncGraphSave,
    })
    expect(screen.queryByTestId('workflow-remove-dep-step-b-step-a')).toBeNull()
    expect(screen.getByTestId('workflow-step-step-a-rework-1')).toBeTruthy()
  })

  test('legacy non-graph G07 sync save keeps legacy behavior without a graph guard', async () => {
    // 1. Sync legacy onSaveWorkflow with zero graph props
    const syncLegacy = vi.fn<(next: WorkflowSnapshot) => void>()
    const { user } = renderWorkflow({
      workflowKey: 'wf-6ba3e0f-g07-sync',
      onSaveWorkflow: syncLegacy,
    })
    expect(screen.queryByTestId('workflow-dag-summary')).toBeNull()
    expect(screen.queryByTestId('workflow-graph-save-unsupported')).toBeNull()

    await user.type(screen.getByLabelText('工作流标题'), ' 同步修订')
    await user.click(
      within(screen.getByTestId('workflow-step-step-2')).getByRole('button', { name: /^上移步骤 2/ }),
    )
    await user.click(screen.getByRole('button', { name: '新增步骤' }))
    const newStep = screen.getByTestId('workflow-step-step-4')
    await user.type(within(newStep).getByLabelText('步骤动作（必填）'), '新增非图步骤')
    await user.click(screen.getByRole('button', { name: '保存工作流' }))

    expect(syncLegacy).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('workflow-save-notice').textContent).toContain('已保存')
    expect(screen.queryByTestId('workflow-graph-save-unsupported')).toBeNull()
  })

  test('legacy non-graph G07 async save keeps legacy behavior after step add/remove and title edit', async () => {
    const asyncLegacy = vi.fn<(next: WorkflowSnapshot) => Promise<void>>(() => Promise.resolve())
    const { user: userAsyncG07 } = renderWorkflow({
      workflowKey: 'wf-6ba3e0f-g07-async',
      onSaveWorkflow: asyncLegacy,
    })
    await userAsyncG07.click(screen.getByRole('button', { name: '新增步骤' }))
    await userAsyncG07.click(
      within(screen.getByTestId('workflow-step-step-4')).getByRole('button', {
        name: /^移除步骤 4/,
      }),
    )
    await userAsyncG07.click(screen.getByRole('button', { name: '确认移除' }))
    await userAsyncG07.type(screen.getByLabelText('工作流标题'), ' 异步修订')
    await userAsyncG07.click(screen.getByRole('button', { name: '保存工作流' }))

    await waitFor(() => {
      expect(screen.getByTestId('workflow-save-notice').textContent).toContain('已保存')
    })
    expect(asyncLegacy).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('workflow-graph-save-unsupported')).toBeNull()
  })

  test('hybrid graph mode (stepRelations + legacy onSaveWorkflow only) allows title-only edits while keeping committedRelations intact', async () => {
    const hybridSnapshots: WorkflowSnapshot[] = []
    function HybridSyncBumpHost() {
      const [snap, setSnap] = useState<WorkflowSnapshot>(G14_COMPUTE_ABORT_SNAPSHOT)
      return (
        <WorkflowView
          snapshot={snap}
          workflowKey="wf-6ba3e0f-hybrid"
          stepRelations={INITIAL_AB_RELATIONS}
          renderProcess={stubRenderProcess}
          onSaveWorkflow={(next) => {
            hybridSnapshots.push(next)
            setSnap({ ...next, version: next.version + 1 })
          }}
        />
      )
    }

    const hybridUser = userEvent.setup()
    render(
      <StrictMode>
        <HybridSyncBumpHost />
      </StrictMode>,
    )

    const hybridTitle = screen.getByLabelText('工作流标题') as HTMLInputElement
    await hybridUser.type(hybridTitle, ' 仅改标题')
    expect(screen.queryByTestId('workflow-graph-save-unsupported')).toBeNull()
    expect((screen.getByRole('button', { name: '保存工作流' }) as HTMLButtonElement).disabled).toBe(
      false,
    )

    await hybridUser.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(hybridSnapshots).toHaveLength(1)
    expect(hybridSnapshots[0]?.title).toContain('仅改标题')
    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('v2')
    expect(screen.getByTestId('workflow-save-notice').textContent).toContain('v2）已保存')
    expect(screen.getByTestId('workflow-remove-dep-step-b-step-a')).toBeTruthy()
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain(
      '与当前已保存版本一致',
    )

    // After title-only save, deleting A -> B is STILL blocked and reset restores A -> B while keeping saved title!
    await hybridUser.click(screen.getByTestId('workflow-remove-dep-step-b-step-a'))
    expect(screen.getByTestId('workflow-graph-save-unsupported').getAttribute('role')).toBe('alert')
    expect((screen.getByRole('button', { name: '保存工作流' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    expect(screen.queryByTestId('workflow-save-notice')).toBeNull()

    await hybridUser.click(screen.getByRole('button', { name: '还原未保存修改' }))
    expect(screen.queryByTestId('workflow-graph-save-unsupported')).toBeNull()
    expect(screen.getByTestId('workflow-remove-dep-step-b-step-a')).toBeTruthy()
    expect(hybridTitle.value).toContain('仅改标题')

    // Async legacy onSaveWorkflow in hybrid mode (no version bump) also saves title cleanly without touching A -> B
    cleanup()
    const hybridAsyncSave = vi.fn<(next: WorkflowSnapshot) => Promise<void>>(() => Promise.resolve())
    const { user: userHybridAsync } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-6ba3e0f-hybrid-async',
      stepRelations: INITIAL_AB_RELATIONS,
      onSaveWorkflow: hybridAsyncSave,
      onSaveWorkflowGraph: undefined,
    })
    await userHybridAsync.type(screen.getByLabelText('工作流标题'), ' 异步仅改标题')
    await userHybridAsync.click(screen.getByRole('button', { name: '保存工作流' }))
    await waitFor(() => {
      expect(screen.getByTestId('workflow-save-notice').textContent).toContain('已保存')
    })
    expect(hybridAsyncSave).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('workflow-remove-dep-step-b-step-a')).toBeTruthy()
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain(
      '与当前已保存版本一致',
    )
  })

  test('auditor P1-2: pure non-graph legacy save syncs relations cleanly when enableGraphControls is later toggled on', async () => {
    const syncLegacySave = vi.fn<(next: WorkflowSnapshot) => void>()

    const { user, rerender } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-auditor-p1-2',
      onSaveWorkflow: syncLegacySave,
      onSaveWorkflowGraph: undefined,
      stepRelations: undefined,
      enableGraphControls: false,
    })

    // Add Step 3 in pure non-graph mode and save via legacy onSaveWorkflow (without version bump)
    await user.click(screen.getByRole('button', { name: '新增步骤' }))
    const step3 = screen.getByTestId('workflow-step-step-3')
    await user.type(within(step3).getByLabelText('步骤动作（必填）'), '纯非图模式新增步骤')
    await user.click(screen.getByRole('button', { name: '保存工作流' }))

    expect(syncLegacySave).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain(
      '与当前已保存版本一致',
    )

    // Rerender enabling graph controls -> zero phantom workflow-graph-save-unsupported alert and dirty stays false
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={G14_COMPUTE_ABORT_SNAPSHOT}
          workflowKey="wf-auditor-p1-2"
          enableGraphControls
          renderProcess={stubRenderProcess}
          onSaveWorkflow={syncLegacySave}
        />
      </StrictMode>,
    )

    expect(screen.queryByTestId('workflow-graph-save-unsupported')).toBeNull()
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain(
      '与当前已保存版本一致',
    )
    expect((screen.getByRole('button', { name: '保存工作流' }) as HTMLButtonElement).disabled).toBe(
      false,
    )
  })

  test('auditor P2-2: dependsOnIds compares as order-independent set while step reorder still triggers graph save unsupported', async () => {
    // Pure helper verification: order-independent dependsOnIds vs positional stepId order
    expect(
      areStepRelationsEqual(
        [
          { stepId: 'step-a', dependsOnIds: [] },
          { stepId: 'step-b', dependsOnIds: [] },
          { stepId: 'step-c', dependsOnIds: ['step-a', 'step-b'] },
        ],
        [
          { stepId: 'step-a', dependsOnIds: [] },
          { stepId: 'step-b', dependsOnIds: [] },
          { stepId: 'step-c', dependsOnIds: ['step-b', 'step-a'] },
        ],
      ),
    ).toBe(true)
    expect(
      areStepRelationsEqual(
        [
          { stepId: 'step-a', dependsOnIds: [] },
          { stepId: 'step-b', dependsOnIds: ['step-a'] },
        ],
        [
          { stepId: 'step-b', dependsOnIds: ['step-a'] },
          { stepId: 'step-a', dependsOnIds: [] },
        ],
      ),
    ).toBe(false)

    // Component test: remove step-a from ['step-a', 'step-b'] then re-add step-a -> alert clears!
    const threeStepRelations: readonly WorkflowStepRelation[] = [
      { stepId: 'step-a', optional: false, dependsOnIds: [] },
      { stepId: 'step-b', optional: false, dependsOnIds: [] },
      { stepId: 'step-c', optional: false, dependsOnIds: ['step-a', 'step-b'] },
    ]
    const legacySave = vi.fn<(next: WorkflowSnapshot) => void>()

    const { user } = renderWorkflow({
      snapshot: DEFAULT_HARNESS_WORKFLOW_SNAPSHOT,
      workflowKey: 'wf-auditor-p2-2',
      stepRelations: threeStepRelations,
      onSaveWorkflow: legacySave,
      onSaveWorkflowGraph: undefined,
    })

    await user.click(screen.getByTestId('workflow-remove-dep-step-c-step-a'))
    expect(screen.getByTestId('workflow-graph-save-unsupported').getAttribute('role')).toBe('alert')
    expect((screen.getByRole('button', { name: '保存工作流' }) as HTMLButtonElement).disabled).toBe(
      true,
    )

    // Re-add step-a (producing ['step-b', 'step-a']) -> set matches committed -> alert clears & dirty becomes clean!
    await user.selectOptions(screen.getByTestId('workflow-add-dep-select-step-c'), 'step-a')
    await user.click(screen.getByTestId('workflow-add-dep-btn-step-c'))
    expect(screen.queryByTestId('workflow-graph-save-unsupported')).toBeNull()
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain(
      '与当前已保存版本一致',
    )

    // Reordering steps ([step-a, step-b] -> [step-b, step-a]) MUST still trigger workflow-graph-save-unsupported
    await user.click(
      within(screen.getByTestId('workflow-step-step-b')).getByRole('button', {
        name: /^上移步骤 2/,
      }),
    )
    expect(screen.getByTestId('workflow-graph-save-unsupported').getAttribute('role')).toBe('alert')
    expect((screen.getByRole('button', { name: '保存工作流' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
  })

  test('auditor P2-3 & P2-4: legacy save preserves queued remote stepRelations refresh notice, clean refresh closes delete Dialog, and NaN/Infinity/-0 workflowKeys stay distinct', async () => {
    const legacyAsyncSave = vi.fn<(next: WorkflowSnapshot) => Promise<void>>(() =>
      Promise.resolve(),
    )

    const { user, rerender } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-auditor-p2-3',
      stepRelations: INITIAL_AB_RELATIONS,
      onSaveWorkflow: legacyAsyncSave,
      onSaveWorkflowGraph: undefined,
    })

    // 1. Clean stepRelations-only refresh closes an open remove confirmation Dialog so no stale stepId survives
    await user.click(
      within(screen.getByTestId('workflow-step-step-a')).getByRole('button', {
        name: /^移除步骤 1/,
      }),
    )
    expect(screen.getByRole('dialog')).toBeTruthy()

    const renamedRelations: readonly WorkflowStepRelation[] = [
      { stepId: 'step-x', optional: false, dependsOnIds: [] },
      { stepId: 'step-y', optional: false, dependsOnIds: ['step-x'] },
    ]
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={G14_COMPUTE_ABORT_SNAPSHOT}
          workflowKey="wf-auditor-p2-3"
          stepRelations={renamedRelations}
          renderProcess={stubRenderProcess}
          onSaveWorkflow={legacyAsyncSave}
        />
      </StrictMode>,
    )
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByTestId('workflow-remove-dep-step-y-step-x')).toBeTruthy()

    // 2. User edits title -> remote stepRelations-only update arrives -> legacy async save MUST preserve refresh notice
    const titleInput = screen.getByLabelText('工作流标题') as HTMLInputElement
    await user.type(titleInput, ' 本地标题修订')

    const remoteRemovedDepRelations: readonly WorkflowStepRelation[] = [
      { stepId: 'step-x', optional: false, dependsOnIds: [] },
      { stepId: 'step-y', optional: false, dependsOnIds: [] },
    ]
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={G14_COMPUTE_ABORT_SNAPSHOT}
          workflowKey="wf-auditor-p2-3"
          stepRelations={remoteRemovedDepRelations}
          renderProcess={stubRenderProcess}
          onSaveWorkflow={legacyAsyncSave}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('workflow-refresh-notice')).toBeTruthy()

    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    await waitFor(() => {
      expect(screen.getByTestId('workflow-save-notice').textContent).toContain('已保存')
    })
    expect(legacyAsyncSave).toHaveBeenCalledTimes(1)
    // Refresh notice MUST remain visible because legacy save did not persist/adopt the remote relation update
    expect(screen.getByTestId('workflow-refresh-notice')).toBeTruthy()

    // Clicking 采用最新快照 adopts the remote relation update cleanly
    await user.click(screen.getByRole('button', { name: '采用最新快照' }))
    expect(screen.queryByTestId('workflow-refresh-notice')).toBeNull()
    expect(screen.queryByTestId('workflow-remove-dep-step-y-step-x')).toBeNull()

    // 3. P2-4: NaN, Infinity, -Infinity, 0, and -0 workflowKeys never collide and hard-reset synchronously
    const keys: readonly number[] = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -0]
    for (let i = 0; i < keys.length; i += 1) {
      rerender(
        <StrictMode>
          <WorkflowView
            snapshot={{ ...G14_COMPUTE_ABORT_SNAPSHOT, title: `键槽-${i}` }}
            workflowKey={keys[i]}
            renderProcess={stubRenderProcess}
            onSaveWorkflow={legacyAsyncSave}
          />
        </StrictMode>,
      )
      const currentTitle = screen.getByLabelText('工作流标题') as HTMLInputElement
      expect(currentTitle.value).toBe(`键槽-${i}`)
      fireEvent.change(currentTitle, { target: { value: `脏改-${i}` } })
      expect(currentTitle.value).toBe(`脏改-${i}`)
    }
  })
})
