import { StrictMode } from 'react'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, test, vi } from 'vitest'
import { isProcessSnapshot } from '../../../../../contracts/process.ts'
import {
  G14_BRANCH_REWORK_RELATIONS,
  G14_BRANCH_REWORK_SNAPSHOT,
  G14_COMPUTE_ABORT_RELATIONS,
  G14_COMPUTE_ABORT_SNAPSHOT,
  mountWorkflowViewHarness,
} from '../harness.ts'
import {
  WorkflowView,
  computeStepDeletionImpact,
  createReworkStep,
  createWorkflowDraft,
  detectStepDependencyCycle,
  removeStepAndCleanRelations,
  summarizeWorkflowGraph,
  wouldCreateDependencyCycle,
  type WorkflowExtractMethodContext,
  type WorkflowGraphSavePayload,
  type WorkflowSnapshot,
  type WorkflowStepRelation,
} from '../index.ts'
import { stubRenderProcess, renderWorkflow } from './support.tsx'

describe('G14 Stage B DAG branches, convergence, cycle rejection, rework & deletion impact', () => {
  test('pure DAG helpers detect self-loop, 2-cycle, 3-cycle, disconnected cycle, keep retryOf separate, and handle 12,000+ steps iteratively', () => {
    expect(isProcessSnapshot(G14_BRANCH_REWORK_SNAPSHOT)).toBe(true)
    expect(isProcessSnapshot(G14_COMPUTE_ABORT_SNAPSHOT)).toBe(true)

    const branchDraft = createWorkflowDraft(G14_BRANCH_REWORK_SNAPSHOT, G14_BRANCH_REWORK_RELATIONS)
    expect(branchDraft.steps.map((step) => step.id)).toEqual([
      'step-branch-a',
      'step-branch-b',
      'step-optional-qc',
      'step-converge',
      'step-aborted',
    ])

    const summary = summarizeWorkflowGraph(branchDraft.steps, G14_BRANCH_REWORK_RELATIONS)
    expect(summary.parallelBranchStepIds).toEqual(['step-branch-a', 'step-branch-b'])
    expect(summary.convergenceStepIds).toEqual(['step-converge'])
    expect(summary.abortedStepIds).toEqual(['step-aborted'])
    expect(summary.optionalStepIds).toEqual(['step-optional-qc'])
    expect(summary.reworkStepIds).toEqual([])

    const branchStepIds = branchDraft.steps.map((step) => step.id)
    expect(detectStepDependencyCycle(branchStepIds, G14_BRANCH_REWORK_RELATIONS)).toEqual({
      hasCycle: false,
      cycleStepIds: [],
    })

    // Self-loop: A -> A
    const selfLoop = detectStepDependencyCycle(
      ['A', 'B'],
      [{ stepId: 'A', dependsOnIds: ['A'] }],
    )
    expect(selfLoop.hasCycle).toBe(true)
    expect(selfLoop.cycleStepIds).toEqual(['A'])
    expect(wouldCreateDependencyCycle(['A', 'B'], [], 'A', 'A')).toBe(true)

    // Direct 2-cycle: A -> B -> A
    const twoCycle = detectStepDependencyCycle(
      ['A', 'B', 'C'],
      [
        { stepId: 'A', dependsOnIds: ['B'] },
        { stepId: 'B', dependsOnIds: ['A'] },
        { stepId: 'C', dependsOnIds: ['B'] },
      ],
    )
    expect(twoCycle.hasCycle).toBe(true)
    expect(twoCycle.cycleStepIds).toEqual(['A', 'B'])

    // Longer 3-cycle: A -> B -> C -> A
    const threeCycle = detectStepDependencyCycle(
      ['A', 'B', 'C'],
      [
        { stepId: 'B', dependsOnIds: ['A'] },
        { stepId: 'C', dependsOnIds: ['B'] },
        { stepId: 'A', dependsOnIds: ['C'] },
      ],
    )
    expect(threeCycle.hasCycle).toBe(true)
    expect(threeCycle.cycleStepIds).toEqual(['A', 'B', 'C'])

    // Disconnected cycle alongside valid DAG component
    const disconnectedCycle = detectStepDependencyCycle(
      ['S1', 'S2', 'C1', 'C2', 'C3'],
      [
        { stepId: 'S2', dependsOnIds: ['S1'] },
        { stepId: 'C2', dependsOnIds: ['C1'] },
        { stepId: 'C3', dependsOnIds: ['C2'] },
        { stepId: 'C1', dependsOnIds: ['C3'] },
      ],
    )
    expect(disconnectedCycle.hasCycle).toBe(true)
    expect(disconnectedCycle.cycleStepIds).toEqual(['C1', 'C2', 'C3'])

    // retryOfStepId is strictly separate from dependsOnIds (never triggers false cycle)
    const reworkOnly = detectStepDependencyCycle(
      ['orig', 'retry'],
      [
        { stepId: 'orig', dependsOnIds: ['retry'] },
        { stepId: 'retry', dependsOnIds: [], retryOfStepId: 'orig' },
      ],
    )
    expect(reworkOnly).toEqual({ hasCycle: false, cycleStepIds: [] })

    // 12,500-step chain executes iteratively without stack overflow
    const largeCount = 12_500
    const largeStepIds: string[] = []
    const largeRelations: WorkflowStepRelation[] = []
    for (let i = 0; i < largeCount; i += 1) {
      const id = `n-${i}`
      largeStepIds.push(id)
      largeRelations.push({
        stepId: id,
        dependsOnIds: i === 0 ? [] : [`n-${i - 1}`],
      })
    }
    expect(detectStepDependencyCycle(largeStepIds, largeRelations)).toEqual({
      hasCycle: false,
      cycleStepIds: [],
    })
    expect(wouldCreateDependencyCycle(largeStepIds, largeRelations, 'n-0', `n-${largeCount - 1}`)).toBe(
      true,
    )
  })

  test('pure rework & deletion impact helpers preserve original aborted step and strip dangling links cleanly', () => {
    const draft = createWorkflowDraft(G14_BRANCH_REWORK_SNAPSHOT, G14_BRANCH_REWORK_RELATIONS)
    const abortedOriginal = draft.steps.find((step) => step.id === 'step-aborted')!
    const snapshotBefore = structuredClone(abortedOriginal)

    const created = createReworkStep(abortedOriginal, draft.steps)
    // Original step MUST remain completely untouched
    expect(abortedOriginal).toEqual(snapshotBefore)
    expect(created.step.id).toBe('step-aborted-rework-1')
    expect(created.step.action).toBe('高电位耐久测试（返工重试）')
    expect(created.step.state).toBe('planned')
    expect(created.step.records).toEqual([])
    expect(created.step.input).toBe('汇合优选批次电极')
    expect(created.step.parameters).toBe('1.80 V vs RHE · 恒电位 4 h')
    expect(created.step.reason).toBeUndefined()
    expect(created.relation).toEqual({
      stepId: 'step-aborted-rework-1',
      optional: false,
      dependsOnIds: [],
      retryOfStepId: 'step-aborted',
    })

    const stepsWithRework = [...draft.steps, created.step]
    const relationsWithRework = [...G14_BRANCH_REWORK_RELATIONS, created.relation]

    // Impact of removing step-aborted lists rework child AND unreferenced record E-14C
    const abortImpact = computeStepDeletionImpact(
      'step-aborted',
      stepsWithRework,
      relationsWithRework,
      draft.records,
    )
    expect(abortImpact.dependentSteps).toEqual([])
    expect(abortImpact.reworkSteps).toEqual([
      { stepId: 'step-aborted-rework-1', stepIndex: 5, action: '高电位耐久测试（返工重试）' },
    ])
    expect(abortImpact.unreferencedRecordCodes).toEqual(['E-14C'])

    // Removing step-aborted cleans retryOfStepId on rework child without leaving dangling IDs
    const afterRemoveAbort = removeStepAndCleanRelations(
      'step-aborted',
      stepsWithRework,
      relationsWithRework,
    )
    expect(afterRemoveAbort.steps.some((s) => s.id === 'step-aborted')).toBe(false)
    const cleanedReworkRel = afterRemoveAbort.relations.find(
      (rel) => rel.stepId === 'step-aborted-rework-1',
    )
    expect(cleanedReworkRel).toBeDefined()
    expect(cleanedReworkRel?.retryOfStepId).toBeUndefined()

    // Impact of removing optional step lists downstream convergence step
    const optImpact = computeStepDeletionImpact(
      'step-optional-qc',
      draft.steps,
      G14_BRANCH_REWORK_RELATIONS,
      draft.records,
    )
    expect(optImpact.dependentSteps).toEqual([
      { stepId: 'step-converge', stepIndex: 3, action: '汇合对照评估' },
    ])
    expect(optImpact.reworkSteps).toEqual([])
    expect(optImpact.unreferencedRecordCodes).toEqual([])

    const afterRemoveOpt = removeStepAndCleanRelations(
      'step-optional-qc',
      draft.steps,
      G14_BRANCH_REWORK_RELATIONS,
    )
    const cleanedConverge = afterRemoveOpt.relations.find((r) => r.stepId === 'step-converge')
    expect(cleanedConverge?.dependsOnIds).toEqual(['step-branch-a', 'step-branch-b'])
  })

  test('renders DAG summary, parallel branches, convergence, cycle rejection alert, rework provenance, and pinned methodVersion', async () => {
    const onSaveWorkflowGraph = vi.fn<(payload: WorkflowGraphSavePayload) => void>()
    const onExtractMethod = vi.fn<(context: WorkflowExtractMethodContext) => void>()

    const { user, rerender } = renderWorkflow({
      snapshot: G14_BRANCH_REWORK_SNAPSHOT,
      workflowKey: 'wf-g14-branch',
      methodLabel: '催化剂筛选方法模板 v1',
      methodVersion: 1,
      stepRelations: G14_BRANCH_REWORK_RELATIONS,
      enableGraphControls: true,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph,
      onExtractMethod,
    })

    // DAG summary shows parallel branches, convergence nodes, aborted, rework, optional & pinned v1
    const dagSummary = screen.getByTestId('workflow-dag-summary')
    expect(dagSummary.textContent).toContain('并行分支：2 步')
    expect(dagSummary.textContent).toContain('汇合步骤：1 步')
    expect(dagSummary.textContent).toContain('已中止步骤：1 步')
    expect(dagSummary.textContent).toContain('返工重试：0 步')
    expect(dagSummary.textContent).toContain('可选步骤：1 步')
    expect(screen.getByTestId('workflow-method-version-badge').textContent).toBe('固定方法版本：v1')

    // Reject self-loop immediately and keep valid DAG intact
    await user.selectOptions(
      screen.getByTestId('workflow-add-dep-select-step-branch-a'),
      'step-branch-a',
    )
    await user.click(screen.getByTestId('workflow-add-dep-btn-step-branch-a'))
    const selfCycleAlert = screen.getByTestId('workflow-cycle-error')
    expect(selfCycleAlert.getAttribute('role')).toBe('alert')
    expect(selfCycleAlert.textContent).toContain('不能依赖自身')

    // Reject multi-step cycle: step-branch-a -> step-aborted (since step-aborted depends on step-converge -> step-branch-a)
    await user.selectOptions(
      screen.getByTestId('workflow-add-dep-select-step-branch-a'),
      'step-aborted',
    )
    await user.click(screen.getByTestId('workflow-add-dep-btn-step-branch-a'))
    expect(screen.getByTestId('workflow-cycle-error').textContent).toContain('形成闭环')
    expect(screen.queryByTestId('workflow-remove-dep-step-branch-a-step-aborted')).toBeNull()

    // Click 基于此步返工 on step-aborted -> appends planned rework step without mutating original aborted step
    await user.click(screen.getByTestId('workflow-step-rework-btn-step-aborted'))

    const origAbortedCard = screen.getByTestId('workflow-step-step-aborted')
    expect(origAbortedCard.textContent).toContain('已中止')
    expect(origAbortedCard.textContent).toContain('电位漂移超阈值，中止本次尝试')
    expect(origAbortedCard.textContent).toContain('E-14C v1')

    const reworkCard = screen.getByTestId('workflow-step-step-aborted-rework-1')
    expect(reworkCard.textContent).toContain('待执行')
    expect(reworkCard.textContent).toContain('高电位耐久测试（返工重试）')
    expect(reworkCard.textContent).toContain('本步骤暂未关联记录')
    expect(screen.getByTestId('workflow-step-rework-badge-step-aborted-rework-1').textContent).toContain(
      '返工来源：第 5 步',
    )
    expect(within(reworkCard).getByText('无前置依赖')).toBeTruthy()
    expect(screen.getByTestId('workflow-dag-summary').textContent).toContain('返工重试：1 步')

    // Toggle optional checkbox on step-optional-qc
    const optionalCheckbox = screen.getByTestId(
      'workflow-step-optional-toggle-step-optional-qc',
    ) as HTMLInputElement
    expect(optionalCheckbox.checked).toBe(true)
    await user.click(optionalCheckbox)
    expect(optionalCheckbox.checked).toBe(false)
    expect(screen.getByTestId('workflow-dag-summary').textContent).toContain('可选步骤：0 步')
    await user.click(optionalCheckbox)
    expect(optionalCheckbox.checked).toBe(true)

    // Save graph payload emits valid snapshot + normalized stepRelations
    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(onSaveWorkflowGraph).toHaveBeenCalledTimes(1)
    const graphPayload = onSaveWorkflowGraph.mock.calls[0]![0]
    expect(isProcessSnapshot(graphPayload.snapshot)).toBe(true)
    expect(graphPayload.stepRelations).toHaveLength(6)
    expect(
      graphPayload.stepRelations.find((r) => r.stepId === 'step-aborted-rework-1')?.retryOfStepId,
    ).toBe('step-aborted')

    // Extract method button passes snapshot, stepRelations & pinned methodVersion
    await user.click(screen.getByTestId('workflow-extract-method-btn'))
    expect(onExtractMethod).toHaveBeenCalledTimes(1)
    expect(onExtractMethod.mock.calls[0]![0].methodVersion).toBe(1)
    expect(onExtractMethod.mock.calls[0]![0].stepRelations).toHaveLength(6)

    // Evolving methodLabel still preserves pinned methodVersion: v1
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={G14_BRANCH_REWORK_SNAPSHOT}
          workflowKey="wf-g14-branch"
          methodLabel="催化剂筛选方法模板 v2（模板已演化）"
          methodVersion={1}
          stepRelations={G14_BRANCH_REWORK_RELATIONS}
          enableGraphControls
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={onSaveWorkflowGraph}
          onExtractMethod={onExtractMethod}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('workflow-method-badge').textContent).toContain('模板已演化')
    expect(screen.getByTestId('workflow-method-version-badge').textContent).toBe('固定方法版本：v1')
  })

  test('delete confirmation Dialog lists dependent & rework impact steps and cleans dangling references on confirm', async () => {
    const onSaveWorkflowGraph = vi.fn<(payload: WorkflowGraphSavePayload) => void>()
    const { user } = renderWorkflow({
      snapshot: G14_BRANCH_REWORK_SNAPSHOT,
      workflowKey: 'wf-g14-delete',
      stepRelations: G14_BRANCH_REWORK_RELATIONS,
      enableGraphControls: true,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph,
    })

    // First create a rework child of step-aborted so we can test both dependency and rework impact
    await user.click(screen.getByTestId('workflow-step-rework-btn-step-aborted'))

    // Attempt to remove optional step step-optional-qc -> Dialog lists downstream dependent step-converge
    const optCard = screen.getByTestId('workflow-step-step-optional-qc')
    await user.click(within(optCard).getByRole('button', { name: /^移除步骤 3/ }))

    const impactList = screen.getByTestId('workflow-delete-impact-list')
    expect(impactList.textContent).toContain('下游依赖步骤')
    expect(impactList.textContent).toContain('汇合对照评估')

    await user.click(screen.getByRole('button', { name: '确认移除' }))
    expect(screen.queryByTestId('workflow-step-step-optional-qc')).toBeNull()
    expect(screen.queryByTestId('workflow-remove-dep-step-converge-step-optional-qc')).toBeNull()
    expect(screen.getByTestId('workflow-remove-dep-step-converge-step-branch-a')).toBeTruthy()
    expect(screen.getByTestId('workflow-remove-dep-step-converge-step-branch-b')).toBeTruthy()

    // Now open remove dialog on step-aborted -> Dialog lists rework step impact AND unreferenced E-14C
    const abortCard = screen.getByTestId('workflow-step-step-aborted')
    await user.click(within(abortCard).getByRole('button', { name: /^移除步骤 4/ }))

    const reworkImpactList = screen.getByTestId('workflow-delete-impact-list')
    expect(reworkImpactList.textContent).toContain('返工关联步骤')
    expect(reworkImpactList.textContent).toContain('高电位耐久测试（返工重试）')
    expect(screen.getByTestId('remove-step-unreferenced-warning').textContent).toContain('E-14C')

    await user.click(screen.getByRole('button', { name: '确认移除' }))
    expect(screen.queryByTestId('workflow-step-step-aborted')).toBeNull()
    expect(screen.queryByTestId('workflow-step-rework-badge-step-aborted-rework-1')).toBeNull()
  })

  test('AC19 zero-sample computational workflow supports abort + rework, offline/readOnly guards, pre-existing cycle save blocking, and workflowKey reset', async () => {
    const onSaveWorkflowGraph = vi.fn<(payload: WorkflowGraphSavePayload) => void>()

    // AC19 computational workflow with zero physical samples
    const { user, rerender } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-g14-compute',
      methodLabel: null,
      stepRelations: G14_COMPUTE_ABORT_RELATIONS,
      enableGraphControls: true,
      offline: true,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph,
    })

    expect(screen.getByTestId('workflow-step-step-compute-prep').textContent).toContain('初始构型文件')
    expect(screen.getByTestId('workflow-step-step-compute-run').textContent).toContain('自洽迭代未收敛，需调整步长返工')

    // Offline guard locks 保存工作流 even after creating a rework step
    await user.click(screen.getByTestId('workflow-step-rework-btn-step-compute-run'))
    expect(screen.getByTestId('workflow-step-step-compute-run-rework-1').textContent).toContain(
      '执行第一性原理弛豫计算（返工重试）',
    )
    const saveBtnOffline = screen.getByRole('button', { name: '保存工作流' }) as HTMLButtonElement
    expect(saveBtnOffline.disabled).toBe(true)
    fireEvent.click(saveBtnOffline)
    expect(onSaveWorkflowGraph).not.toHaveBeenCalled()

    // Trigger a cycle error on compute workflow, then switch workflowKey -> resets relations & cycleError synchronously
    await user.selectOptions(
      screen.getByTestId('workflow-add-dep-select-step-compute-prep'),
      'step-compute-run',
    )
    await user.click(screen.getByTestId('workflow-add-dep-btn-step-compute-prep'))
    expect(screen.getByTestId('workflow-cycle-error')).toBeTruthy()

    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={G14_BRANCH_REWORK_SNAPSHOT}
          workflowKey="wf-g14-switched"
          stepRelations={G14_BRANCH_REWORK_RELATIONS}
          enableGraphControls
          readOnly
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={onSaveWorkflowGraph}
        />
      </StrictMode>,
    )

    // Synchronous reset cleared cycle error & switched to readOnly mode (no mutation controls)
    expect(screen.queryByTestId('workflow-cycle-error')).toBeNull()
    expect(screen.queryByTestId('workflow-step-rework-btn-step-aborted')).toBeNull()
    expect(screen.queryByTestId('workflow-add-dep-btn-step-branch-a')).toBeNull()
    expect(screen.queryByTestId('workflow-step-optional-toggle-step-optional-qc')).toBeNull()
    expect(screen.getByTestId('workflow-dag-summary').textContent).toContain('汇合步骤：1 步')

    // Pre-existing cyclic stepRelations passed on mount must block save with workflow-cycle-error
    const cyclicRelations: readonly WorkflowStepRelation[] = [
      { stepId: 'step-compute-prep', dependsOnIds: ['step-compute-run'] },
      { stepId: 'step-compute-run', dependsOnIds: ['step-compute-prep'] },
    ]
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={G14_COMPUTE_ABORT_SNAPSHOT}
          workflowKey="wf-g14-pre-cyclic"
          stepRelations={cyclicRelations}
          enableGraphControls
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={onSaveWorkflowGraph}
        />
      </StrictMode>,
    )
    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(onSaveWorkflowGraph).not.toHaveBeenCalled()
    expect(screen.getByTestId('workflow-cycle-error').textContent).toContain('循环依赖')
  })

  test('mountWorkflowViewHarness supports g14-branch-rework and g14-compute-abort presets while keeping g07-default untouched', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const host = document.createElement('div')
    document.body.appendChild(host)

    // 1. Default G07 preset renders ZERO G14 graph controls
    const g07Harness = mountWorkflowViewHarness(host, {
      renderProcess: stubRenderProcess,
    })
    await waitFor(() => {
      expect(within(host).getByTestId('workflow-code-badge').textContent).toContain('WF-2026-04 · v1')
    })
    expect(within(host).queryByTestId('workflow-dag-summary')).toBeNull()
    expect(within(host).queryByTestId('workflow-extract-method-btn')).toBeNull()
    act(() => {
      g07Harness.unmount()
    })

    // 2. g14-branch-rework preset logs graphSaves & methodExtractions and preserves pinned v1
    const branchHarness = mountWorkflowViewHarness(host, {
      preset: 'g14-branch-rework',
      renderProcess: stubRenderProcess,
    })
    await waitFor(() => {
      expect(within(host).getByTestId('workflow-dag-summary')).toBeTruthy()
    })
    expect(within(host).getByTestId('workflow-method-version-badge').textContent).toBe(
      '固定方法版本：v1',
    )

    fireEvent.click(within(host).getByTestId('workflow-step-rework-btn-step-aborted'))
    fireEvent.click(within(host).getByRole('button', { name: '保存工作流' }))
    await waitFor(() => {
      expect(branchHarness.log.graphSaves).toHaveLength(1)
    })
    expect(isProcessSnapshot(branchHarness.log.graphSaves[0]!.snapshot)).toBe(true)
    expect(branchHarness.log.graphSaves[0]!.stepRelations).toHaveLength(6)
    expect(within(host).getByTestId('workflow-code-badge').textContent).toContain('WF-2026-14A · v2')

    fireEvent.click(within(host).getByTestId('workflow-extract-method-btn'))
    expect(branchHarness.log.methodExtractions).toHaveLength(1)
    expect(branchHarness.log.methodExtractions[0]!.methodVersion).toBe(1)

    // 3. Switch preset dynamically to g14-compute-abort
    act(() => {
      branchHarness.setState({
        preset: 'g14-compute-abort',
        workflowKey: 'wf-compute-preset',
      })
    })
    await waitFor(() => {
      expect(within(host).getByTestId('workflow-code-badge').textContent).toContain(
        'WF-2026-DFT-01 · v1',
      )
    })
    expect(within(host).getByTestId('workflow-step-step-compute-run').textContent).toContain(
      '执行第一性原理弛豫计算',
    )

    expect(fetchSpy).not.toHaveBeenCalled()
    act(() => {
      branchHarness.unmount()
    })
    host.remove()
  })

  test('P1-1 & P2-3 hardening: prototype-named stepIds (toString/constructor) stay safe and pendingRemoteSnapshot adopts paired stepRelations atomically', async () => {
    const protoRelations: readonly WorkflowStepRelation[] = [
      { stepId: 'toString', optional: false, dependsOnIds: [] },
      { stepId: 'constructor', optional: false, dependsOnIds: [] },
    ]
    const onSaveWorkflowGraph = vi.fn<(payload: WorkflowGraphSavePayload) => void>()

    const { user, rerender } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-g14-proto',
      stepRelations: protoRelations,
      enableGraphControls: true,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph,
    })

    // Before selecting any dependency, add buttons for prototype-named stepIds MUST remain disabled
    const toStringSelect = screen.getByTestId(
      'workflow-add-dep-select-toString',
    ) as HTMLSelectElement
    const toStringAddBtn = screen.getByTestId(
      'workflow-add-dep-btn-toString',
    ) as HTMLButtonElement
    const constructorSelect = screen.getByTestId(
      'workflow-add-dep-select-constructor',
    ) as HTMLSelectElement
    const constructorAddBtn = screen.getByTestId(
      'workflow-add-dep-btn-constructor',
    ) as HTMLButtonElement

    expect(toStringSelect.value).toBe('')
    expect(constructorSelect.value).toBe('')
    expect(toStringAddBtn.disabled).toBe(true)
    expect(constructorAddBtn.disabled).toBe(true)

    // Add valid dependency: constructor -> toString
    await user.selectOptions(constructorSelect, 'toString')
    expect(constructorAddBtn.disabled).toBe(false)
    await user.click(constructorAddBtn)

    expect(screen.getByTestId('workflow-remove-dep-constructor-toString')).toBeTruthy()
    expect(constructorSelect.value).toBe('')
    expect(constructorAddBtn.disabled).toBe(true)

    // Cycle attempt (toString -> constructor) is cleanly rejected
    await user.selectOptions(toStringSelect, 'constructor')
    expect(toStringAddBtn.disabled).toBe(false)
    await user.click(toStringAddBtn)
    expect(screen.getByTestId('workflow-cycle-error').textContent).toContain('形成闭环')

    // Remove dependency cleanly without prototype lookup errors
    await user.click(screen.getByTestId('workflow-remove-dep-constructor-toString'))
    expect(screen.queryByTestId('workflow-remove-dep-constructor-toString')).toBeNull()

    // P2-3: dirty v1 -> remote v2 with paired v2Relations -> late stale v1 with v1Relations -> adopt MUST keep v2 + v2Relations
    const titleInput = screen.getByLabelText('工作流标题') as HTMLInputElement
    await user.type(titleInput, ' 本地未保存编辑')
    expect(screen.getByTestId('workflow-dirty-indicator').textContent).toContain('有未保存修改')

    const remoteV2Snapshot: WorkflowSnapshot = {
      ...G14_COMPUTE_ABORT_SNAPSHOT,
      version: 2,
      title: '远端 v2 标题',
      asOf: '2026-04-22T12:00:00Z',
    }
    const remoteV2Relations: readonly WorkflowStepRelation[] = [
      { stepId: 'toString', optional: true, dependsOnIds: [] },
      { stepId: 'constructor', optional: false, dependsOnIds: ['toString'] },
    ]
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={remoteV2Snapshot}
          workflowKey="wf-g14-proto"
          stepRelations={remoteV2Relations}
          enableGraphControls
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={onSaveWorkflowGraph}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('workflow-refresh-notice').textContent).toContain('v2')

    // Late lower-version v1 prop arrives with stale protoRelations (must be ignored; paired v2 stays intact)
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={{ ...G14_COMPUTE_ABORT_SNAPSHOT, version: 1, asOf: '2026-04-21T11:31:00Z' }}
          workflowKey="wf-g14-proto"
          stepRelations={protoRelations}
          enableGraphControls
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={onSaveWorkflowGraph}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('workflow-refresh-notice').textContent).toContain('v2')

    // Clicking 采用最新快照 adopts BOTH remoteV2Snapshot AND remoteV2Relations atomically
    await user.click(screen.getByRole('button', { name: '采用最新快照' }))
    expect(screen.queryByTestId('workflow-refresh-notice')).toBeNull()
    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('v2')
    expect((screen.getByLabelText('工作流标题') as HTMLInputElement).value).toBe('远端 v2 标题')
    expect(screen.getByTestId('workflow-remove-dep-constructor-toString')).toBeTruthy()
    expect(
      (screen.getByTestId('workflow-step-optional-toggle-toString') as HTMLInputElement).checked,
    ).toBe(true)
  })
})
