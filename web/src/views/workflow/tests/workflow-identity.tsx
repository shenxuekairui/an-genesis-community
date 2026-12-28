import { StrictMode } from 'react'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import { describe, expect, test, vi } from 'vitest'
import { G14_COMPUTE_ABORT_SNAPSHOT } from '../harness.ts'
import {
  MISSING_STEP_RELATIONS_IDENTITY_CODE,
  WorkflowView,
  buildMissingStepRelationsIdentityIssue,
  canCarryOverStepRelations,
  hasAuthoritativeStepRelationSemantics,
  type WorkflowExtractMethodContext,
  type WorkflowGraphSavePayload,
  type WorkflowSnapshot,
  type WorkflowStepRelation,
} from '../index.ts'
import { SECONDARY_WORKFLOW, stubRenderProcess, renderWorkflow } from './support.tsx'

describe('Codex 511abe8 regression: graph-less stepRelations identity carry-over & fail-closed guard', () => {
  const AB_RELATIONS: readonly WorkflowStepRelation[] = [
    { stepId: 'A', optional: false, dependsOnIds: [] },
    { stepId: 'B', optional: false, dependsOnIds: ['A'] },
  ]
  const BA_RELATIONS: readonly WorkflowStepRelation[] = [
    { stepId: 'B', optional: false, dependsOnIds: [] },
    { stepId: 'A', optional: false, dependsOnIds: ['B'] },
  ]
  const NEUTRAL_2_RELATIONS: readonly WorkflowStepRelation[] = [
    { stepId: 'step-1', optional: false, dependsOnIds: [] },
    { stepId: 'step-2', optional: false, dependsOnIds: [] },
  ]

  const [stepA, stepB] = G14_COMPUTE_ABORT_SNAPSHOT.steps as [
    WorkflowSnapshot['steps'][number],
    WorkflowSnapshot['steps'][number],
  ]

  const v2Reordered: WorkflowSnapshot = {
    ...G14_COMPUTE_ABORT_SNAPSHOT,
    version: 2,
    asOf: '2026-04-22T09:00:00Z',
    steps: [stepB, stepA],
  }

  const v2Replaced: WorkflowSnapshot = {
    ...G14_COMPUTE_ABORT_SNAPSHOT,
    version: 2,
    asOf: '2026-04-22T09:15:00Z',
    steps: [
      { ...stepA, action: '全新步骤 C：执行静态自洽收敛验证' },
      { ...stepB, action: '全新步骤 D：整理自由能校正曲线' },
    ],
  }

  const v2AddedStep: WorkflowSnapshot = {
    ...G14_COMPUTE_ABORT_SNAPSHOT,
    version: 2,
    asOf: '2026-04-22T09:30:00Z',
    steps: [
      stepA,
      stepB,
      { action: '新增步骤 E：核查收敛残差', state: 'planned', records: ['C-02'] },
    ],
  }

  const v2TitleOnly: WorkflowSnapshot = {
    ...G14_COMPUTE_ABORT_SNAPSHOT,
    version: 2,
    title: '仅修订标题的 v2 计算流程',
    asOf: '2026-04-22T09:45:00Z',
  }

  test('pure helpers: hasAuthoritativeStepRelationSemantics, canCarryOverStepRelations, and buildMissingStepRelationsIdentityIssue', () => {
    expect(MISSING_STEP_RELATIONS_IDENTITY_CODE).toBe('MISSING_STEP_RELATIONS_IDENTITY')
    expect(buildMissingStepRelationsIdentityIssue(2)).toEqual({
      field: 'relations',
      code: 'MISSING_STEP_RELATIONS_IDENTITY',
      message:
        '工作流已更新至 v2 但缺少步骤关系（stepRelations），且步骤顺序、数量或动作已变化，无法可靠沿用旧版步骤依赖；已阻止保存与方法提取，请等待包含显式步骤关系的快照后再操作。',
    })

    // Non-authoritative neutral relations
    expect(hasAuthoritativeStepRelationSemantics([])).toBe(false)
    expect(hasAuthoritativeStepRelationSemantics(NEUTRAL_2_RELATIONS)).toBe(false)
    expect(
      hasAuthoritativeStepRelationSemantics([
        { stepId: 'step-1', optional: false, dependsOnIds: [], inputRoles: [], outputRoles: [] },
      ]),
    ).toBe(false)

    // All 7 authoritative semantic triggers
    expect(
      hasAuthoritativeStepRelationSemantics([
        { stepId: 'step-1', dependsOnIds: [] },
        { stepId: 'step-2', dependsOnIds: ['step-1'] },
      ]),
    ).toBe(true)
    expect(hasAuthoritativeStepRelationSemantics([{ stepId: 'step-1', optional: true }])).toBe(true)
    expect(
      hasAuthoritativeStepRelationSemantics([{ stepId: 'step-1', retryOfStepId: 'step-0' }]),
    ).toBe(true)
    expect(
      hasAuthoritativeStepRelationSemantics([{ stepId: 'step-1', retryReason: '不收敛' }]),
    ).toBe(true)
    expect(
      hasAuthoritativeStepRelationSemantics([{ stepId: 'step-1', inputRoles: ['初始结构'] }]),
    ).toBe(true)
    expect(
      hasAuthoritativeStepRelationSemantics([{ stepId: 'step-1', outputRoles: ['收敛构型'] }]),
    ).toBe(true)
    expect(hasAuthoritativeStepRelationSemantics([{ stepId: 'A', dependsOnIds: [] }])).toBe(true)
    expect(
      hasAuthoritativeStepRelationSemantics([
        { stepId: 'step-2', dependsOnIds: [] },
        { stepId: 'step-1', dependsOnIds: [] },
      ]),
    ).toBe(true)

    // canCarryOverStepRelations: unique actions, length mismatch, reorder, replacement
    expect(canCarryOverStepRelations([stepA, stepB], [stepA, stepB])).toBe(true)
    expect(
      canCarryOverStepRelations(
        [stepA, stepB],
        [
          { ...stepA, action: `  ${stepA.action}  ` },
          { ...stepB, action: `${stepB.action} ` },
        ],
      ),
    ).toBe(true)
    expect(canCarryOverStepRelations([stepA, stepB], [stepB, stepA])).toBe(false)
    expect(canCarryOverStepRelations([stepA, stepB], v2Replaced.steps)).toBe(false)
    expect(
      canCarryOverStepRelations([stepA, stepB], [stepA, { ...stepB, action: '局部替换动作' }]),
    ).toBe(false)
    expect(canCarryOverStepRelations([stepA, stepB], v2AddedStep.steps)).toBe(false)
    expect(canCarryOverStepRelations([stepA, stepB], [stepA])).toBe(false)

    // Duplicate step actions: identical passes, swapped records or optional field fails
    const dupStep1 = { action: '执行退火扫描', records: ['C-01'], parameters: '400 K' }
    const dupStep2 = { action: '执行退火扫描', records: ['C-02'], parameters: '600 K' }
    expect(canCarryOverStepRelations([dupStep1, dupStep2], [dupStep1, dupStep2])).toBe(true)
    expect(canCarryOverStepRelations([dupStep1, dupStep2], [dupStep2, dupStep1])).toBe(false)

    const dupSameRec1 = { action: '执行退火扫描', records: ['C-01'], parameters: '400 K' }
    const dupSameRec2 = { action: '执行退火扫描', records: ['C-01'], parameters: '600 K' }
    expect(canCarryOverStepRelations([dupSameRec1, dupSameRec2], [dupSameRec2, dupSameRec1])).toBe(
      false,
    )
  })

  test('Case 1 (direct upgrade): graph-less v2 with reordered [b, a], replaced [c, d], or added step never grafts A/B->A and blocks Save (graph & legacy) + Extract Method', async () => {
    const graphSave = vi.fn<(payload: WorkflowGraphSavePayload) => void>()
    const legacySave = vi.fn<(next: WorkflowSnapshot) => void>()
    const extractMethod = vi.fn<(context: WorkflowExtractMethodContext) => void>()

    // 1a. Reordered [b, a] with graphSave + extractMethod
    const { user, rerender } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-511abe8-direct-reorder',
      stepRelations: AB_RELATIONS,
      onSaveWorkflow: legacySave,
      onSaveWorkflowGraph: graphSave,
      onExtractMethod: extractMethod,
    })

    expect(screen.getByTestId('workflow-remove-dep-B-A')).toBeTruthy()

    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={v2Reordered}
          workflowKey="wf-511abe8-direct-reorder"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflow={legacySave}
          onSaveWorkflowGraph={graphSave}
          onExtractMethod={extractMethod}
        />
      </StrictMode>,
    )

    // Neutral step IDs only — ZERO grafted A / B / B -> A
    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('v2')
    expect(
      within(screen.getByTestId('workflow-steps-list'))
        .getAllByRole('listitem')
        .map((el) => el.getAttribute('data-step-id')),
    ).toEqual(['step-1', 'step-2'])
    expect(screen.queryByTestId('workflow-remove-dep-B-A')).toBeNull()

    const alert = screen.getByTestId('workflow-invalid-graph-error')
    expect(alert.getAttribute('role')).toBe('alert')
    expect(alert.textContent).toContain('步骤关系缺失或无法与新版本步骤对应，已阻止保存与方法提取：')
    expect(alert.textContent).toContain('v2')

    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(graphSave).toHaveBeenCalledTimes(0)
    expect(legacySave).toHaveBeenCalledTimes(0)
    expect(screen.queryByTestId('workflow-save-notice')).toBeNull()
    expect(screen.getByTestId('workflow-save-error').getAttribute('role')).toBe('alert')

    await user.click(screen.getByTestId('workflow-extract-method-btn'))
    expect(extractMethod).toHaveBeenCalledTimes(0)
    expect(document.activeElement).toBe(alert)

    // 1b. Replaced [c, d] with legacy onSaveWorkflow ONLY + onExtractMethod (also verifies hasGraphContext kept true)
    cleanup()
    const { user: userRep, rerender: rerenderRep } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-511abe8-direct-replace',
      stepRelations: AB_RELATIONS,
      onSaveWorkflow: legacySave,
      onSaveWorkflowGraph: undefined,
      onExtractMethod: extractMethod,
    })

    rerenderRep(
      <StrictMode>
        <WorkflowView
          snapshot={v2Replaced}
          workflowKey="wf-511abe8-direct-replace"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflow={legacySave}
          onSaveWorkflowGraph={undefined}
          onExtractMethod={extractMethod}
        />
      </StrictMode>,
    )

    expect(
      within(screen.getByTestId('workflow-steps-list'))
        .getAllByRole('listitem')
        .map((el) => el.getAttribute('data-step-id')),
    ).toEqual(['step-1', 'step-2'])
    expect(screen.getByTestId('workflow-invalid-graph-error').getAttribute('role')).toBe('alert')

    await userRep.click(screen.getByRole('button', { name: '保存工作流' }))
    await userRep.click(screen.getByTestId('workflow-extract-method-btn'))
    expect(legacySave).toHaveBeenCalledTimes(0)
    expect(extractMethod).toHaveBeenCalledTimes(0)

    // Moving a step on legacy-only blocked v2 proves hasGraphContext stayed true
    await userRep.click(
      within(screen.getByTestId('workflow-step-step-2')).getByRole('button', {
        name: /^上移步骤 2/,
      }),
    )
    expect(screen.getByTestId('workflow-graph-save-unsupported').getAttribute('role')).toBe('alert')

    // 1c. Step count change [a, b] -> [a, b, c] also fails closed without grafting A/B
    cleanup()
    const { user: userAdd, rerender: rerenderAdd } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-511abe8-direct-count',
      stepRelations: AB_RELATIONS,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph: graphSave,
      onExtractMethod: extractMethod,
    })

    rerenderAdd(
      <StrictMode>
        <WorkflowView
          snapshot={v2AddedStep}
          workflowKey="wf-511abe8-direct-count"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={graphSave}
          onExtractMethod={extractMethod}
        />
      </StrictMode>,
    )

    expect(
      within(screen.getByTestId('workflow-steps-list'))
        .getAllByRole('listitem')
        .map((el) => el.getAttribute('data-step-id')),
    ).toEqual(['step-1', 'step-2', 'step-3'])
    expect(screen.getByTestId('workflow-invalid-graph-error').getAttribute('role')).toBe('alert')
    await userAdd.click(screen.getByRole('button', { name: '保存工作流' }))
    await userAdd.click(screen.getByTestId('workflow-extract-method-btn'))
    expect(graphSave).toHaveBeenCalledTimes(0)
    expect(extractMethod).toHaveBeenCalledTimes(0)
  })

  test('Cases 2 & 3 (queued remote -> Adopt & Reset): dirty v1 adopting or resetting to graph-less reordered/replaced v2 fails closed without grafting A/B->A', async () => {
    const graphSave = vi.fn<(payload: WorkflowGraphSavePayload) => void>()
    const extractMethod = vi.fn<(context: WorkflowExtractMethodContext) => void>()

    // 2. Queued -> Adopt (reordered [b, a])
    const { user, rerender } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-511abe8-queued-adopt',
      stepRelations: AB_RELATIONS,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph: graphSave,
      onExtractMethod: extractMethod,
    })

    fireEvent.change(screen.getByLabelText('工作流标题'), { target: { value: 'v1 本地编辑' } })
    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={v2Reordered}
          workflowKey="wf-511abe8-queued-adopt"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={graphSave}
          onExtractMethod={extractMethod}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('workflow-refresh-notice').textContent).toContain('v2')

    await user.click(screen.getByRole('button', { name: '采用最新快照' }))
    expect(screen.queryByTestId('workflow-refresh-notice')).toBeNull()
    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('v2')
    expect(
      within(screen.getByTestId('workflow-steps-list'))
        .getAllByRole('listitem')
        .map((el) => el.getAttribute('data-step-id')),
    ).toEqual(['step-1', 'step-2'])
    expect(screen.queryByTestId('workflow-remove-dep-B-A')).toBeNull()
    expect(screen.getByTestId('workflow-invalid-graph-error').textContent).toContain(
      '步骤关系缺失或无法与新版本步骤对应',
    )

    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    await user.click(screen.getByTestId('workflow-extract-method-btn'))
    expect(graphSave).toHaveBeenCalledTimes(0)
    expect(extractMethod).toHaveBeenCalledTimes(0)

    // 3. Queued -> Reset (replaced [c, d])
    cleanup()
    const { user: userReset, rerender: rerenderReset } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-511abe8-queued-reset',
      stepRelations: AB_RELATIONS,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph: graphSave,
      onExtractMethod: extractMethod,
    })

    fireEvent.change(screen.getByLabelText('工作流标题'), { target: { value: 'v1 待还原编辑' } })
    rerenderReset(
      <StrictMode>
        <WorkflowView
          snapshot={v2Replaced}
          workflowKey="wf-511abe8-queued-reset"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={graphSave}
          onExtractMethod={extractMethod}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('workflow-refresh-notice').textContent).toContain('v2')

    await userReset.click(screen.getByRole('button', { name: '还原未保存修改' }))
    expect(screen.queryByTestId('workflow-refresh-notice')).toBeNull()
    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('v2')
    expect(
      within(screen.getByTestId('workflow-steps-list'))
        .getAllByRole('listitem')
        .map((el) => el.getAttribute('data-step-id')),
    ).toEqual(['step-1', 'step-2'])
    expect(screen.queryByTestId('workflow-remove-dep-B-A')).toBeNull()
    expect(screen.getByTestId('workflow-invalid-graph-error').getAttribute('role')).toBe('alert')

    await userReset.click(screen.getByRole('button', { name: '保存工作流' }))
    await userReset.click(screen.getByTestId('workflow-extract-method-btn'))
    expect(graphSave).toHaveBeenCalledTimes(0)
    expect(extractMethod).toHaveBeenCalledTimes(0)
  })

  // Each transition has its own mount and uses the shared afterEach cleanup.
  // A late user-event continuation must never operate on the next test's DOM.
  function renderTransition(props: Parameters<typeof renderWorkflow>[0]) {
    const { user, rerender, container } = renderWorkflow(props)
    return { user, rerender, screen: within(container) }
  }

  test('Case 4a (clean blocked v2): late valid relations clear errors and enable save and extraction', async () => {
    const graphSave = vi.fn<(payload: WorkflowGraphSavePayload) => void>()
    const extractMethod = vi.fn<(context: WorkflowExtractMethodContext) => void>()

    const { user, rerender, screen } = renderTransition({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-511abe8-late-clean',
      stepRelations: AB_RELATIONS,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph: graphSave,
      onExtractMethod: extractMethod,
    })

    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={v2Reordered}
          workflowKey="wf-511abe8-late-clean"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={graphSave}
          onExtractMethod={extractMethod}
        />
      </StrictMode>,
    )
    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(screen.getByTestId('workflow-save-error')).toBeTruthy()
    expect(graphSave).toHaveBeenCalledTimes(0)

    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={v2Reordered}
          workflowKey="wf-511abe8-late-clean"
          stepRelations={BA_RELATIONS}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={graphSave}
          onExtractMethod={extractMethod}
        />
      </StrictMode>,
    )

    expect(screen.queryByTestId('workflow-invalid-graph-error')).toBeNull()
    expect(screen.queryByTestId('workflow-save-error')).toBeNull()
    expect(
      within(screen.getByTestId('workflow-steps-list'))
        .getAllByRole('listitem')
        .map((el) => el.getAttribute('data-step-id')),
    ).toEqual(['B', 'A'])
    expect(screen.getByTestId('workflow-remove-dep-A-B')).toBeTruthy()

    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    await user.click(screen.getByTestId('workflow-extract-method-btn'))
    expect(graphSave).toHaveBeenCalledTimes(1)
    expect(graphSave.mock.calls[0]![0].stepRelations).toEqual(BA_RELATIONS)
    expect(extractMethod).toHaveBeenCalledTimes(1)
    expect(extractMethod.mock.calls[0]![0].stepRelations).toEqual(BA_RELATIONS)
  })

  test('Case 4a (clean blocked v2): late invalid relations show the structural error and stay blocked', async () => {
    const invalidSave = vi.fn<(payload: WorkflowGraphSavePayload) => void>()
    const invalidExtract = vi.fn<(context: WorkflowExtractMethodContext) => void>()
    const { user: userInv, rerender: rerenderInv, screen } = renderTransition({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-511abe8-late-invalid',
      stepRelations: AB_RELATIONS,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph: invalidSave,
      onExtractMethod: invalidExtract,
    })
    rerenderInv(
      <StrictMode>
        <WorkflowView
          snapshot={v2Reordered}
          workflowKey="wf-511abe8-late-invalid"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={invalidSave}
          onExtractMethod={invalidExtract}
        />
      </StrictMode>,
    )
    rerenderInv(
      <StrictMode>
        <WorkflowView
          snapshot={v2Reordered}
          workflowKey="wf-511abe8-late-invalid"
          stepRelations={[
            { stepId: 'B', dependsOnIds: [] },
            { stepId: 'A', dependsOnIds: ['MISSING_Z'] },
          ]}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={invalidSave}
          onExtractMethod={invalidExtract}
        />
      </StrictMode>,
    )
    const invAlert = screen.getByTestId('workflow-invalid-graph-error')
    expect(invAlert.textContent).toContain('步骤关系数据存在结构错误，已阻止保存与方法提取：')
    expect(invAlert.textContent).toContain('MISSING_Z')
    await userInv.click(screen.getByRole('button', { name: '保存工作流' }))
    await userInv.click(screen.getByTestId('workflow-extract-method-btn'))
    expect(invalidSave).toHaveBeenCalledTimes(0)
    expect(invalidExtract).toHaveBeenCalledTimes(0)
  })

  test('Case 4a (dirty blocked v2): matching neutral relations clear errors and preserve draft edits', async () => {
    const dirtyMatchSave = vi.fn<(payload: WorkflowGraphSavePayload) => void>()
    const { user: userDM, rerender: rerenderDM, screen } = renderTransition({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-511abe8-dirty-v2-match',
      stepRelations: AB_RELATIONS,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph: dirtyMatchSave,
    })
    rerenderDM(
      <StrictMode>
        <WorkflowView
          snapshot={v2Reordered}
          workflowKey="wf-511abe8-dirty-v2-match"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={dirtyMatchSave}
        />
      </StrictMode>,
    )
    fireEvent.change(screen.getByLabelText('工作流标题'), { target: { value: 'v2 脏标题保留' } })
    await userDM.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(screen.getByTestId('workflow-save-error')).toBeTruthy()
    expect(dirtyMatchSave).toHaveBeenCalledTimes(0)

    rerenderDM(
      <StrictMode>
        <WorkflowView
          snapshot={v2Reordered}
          workflowKey="wf-511abe8-dirty-v2-match"
          stepRelations={NEUTRAL_2_RELATIONS}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={dirtyMatchSave}
        />
      </StrictMode>,
    )
    expect(screen.queryByTestId('workflow-invalid-graph-error')).toBeNull()
    expect(screen.queryByTestId('workflow-save-error')).toBeNull()
    expect((screen.getByLabelText('工作流标题') as HTMLInputElement).value).toBe('v2 脏标题保留')
    await userDM.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(dirtyMatchSave).toHaveBeenCalledTimes(1)
    expect(dirtyMatchSave.mock.calls[0]![0].snapshot.title).toBe('v2 脏标题保留')
  })

  test('Case 4b (dirty blocked v2): queue and adopt non-matching late relations', async () => {
    const dirtyQueueSave = vi.fn<(payload: WorkflowGraphSavePayload) => void>()
    const { user: userDQ, rerender: rerenderDQ, screen } = renderTransition({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-511abe8-dirty-v2-queue',
      stepRelations: AB_RELATIONS,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph: dirtyQueueSave,
    })
    rerenderDQ(
      <StrictMode>
        <WorkflowView
          snapshot={v2Reordered}
          workflowKey="wf-511abe8-dirty-v2-queue"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={dirtyQueueSave}
        />
      </StrictMode>,
    )
    fireEvent.change(screen.getByLabelText('工作流标题'), { target: { value: 'v2 本地草稿' } })
    rerenderDQ(
      <StrictMode>
        <WorkflowView
          snapshot={v2Reordered}
          workflowKey="wf-511abe8-dirty-v2-queue"
          stepRelations={BA_RELATIONS}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={dirtyQueueSave}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('workflow-refresh-notice')).toBeTruthy()
    await userDQ.click(screen.getByRole('button', { name: '采用最新快照' }))
    expect(screen.queryByTestId('workflow-invalid-graph-error')).toBeNull()
    expect(screen.getByTestId('workflow-remove-dep-A-B')).toBeTruthy()
    await userDQ.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(dirtyQueueSave).toHaveBeenCalledTimes(1)
    expect(dirtyQueueSave.mock.calls[0]![0].stepRelations).toEqual(BA_RELATIONS)
  })

  test('Case 4b (dirty v1): relations arriving on queued v2 before reset enable save and extraction', async () => {
    const preAdoptSave = vi.fn<(payload: WorkflowGraphSavePayload) => void>()
    const preAdoptExtract = vi.fn<(context: WorkflowExtractMethodContext) => void>()
    const { user: userPre, rerender: rerenderPre, screen } = renderTransition({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-511abe8-pre-adopt',
      stepRelations: AB_RELATIONS,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph: preAdoptSave,
      onExtractMethod: preAdoptExtract,
    })
    fireEvent.change(screen.getByLabelText('工作流标题'), { target: { value: 'v1 编辑中' } })
    rerenderPre(
      <StrictMode>
        <WorkflowView
          snapshot={v2Reordered}
          workflowKey="wf-511abe8-pre-adopt"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={preAdoptSave}
          onExtractMethod={preAdoptExtract}
        />
      </StrictMode>,
    )
    rerenderPre(
      <StrictMode>
        <WorkflowView
          snapshot={v2Reordered}
          workflowKey="wf-511abe8-pre-adopt"
          stepRelations={BA_RELATIONS}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={preAdoptSave}
          onExtractMethod={preAdoptExtract}
        />
      </StrictMode>,
    )
    await userPre.click(screen.getByRole('button', { name: '还原未保存修改' }))
    expect(screen.queryByTestId('workflow-invalid-graph-error')).toBeNull()
    expect(screen.getByTestId('workflow-remove-dep-A-B')).toBeTruthy()
    await userPre.click(screen.getByRole('button', { name: '保存工作流' }))
    await userPre.click(screen.getByTestId('workflow-extract-method-btn'))
    expect(preAdoptSave).toHaveBeenCalledTimes(1)
    expect(preAdoptSave.mock.calls[0]![0].stepRelations).toEqual(BA_RELATIONS)
    expect(preAdoptExtract).toHaveBeenCalledTimes(1)
  })

  test('Case 4b (version ordering): graph-less v3 stays blocked, late v1 is ignored, workflowKey switch resets', async () => {
    const v3Save = vi.fn<(payload: WorkflowGraphSavePayload) => void>()
    const v3Extract = vi.fn<(context: WorkflowExtractMethodContext) => void>()
    const { user: userV3, rerender: rerenderV3, screen } = renderTransition({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-511abe8-v3-block',
      stepRelations: AB_RELATIONS,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph: v3Save,
      onExtractMethod: v3Extract,
    })
    rerenderV3(
      <StrictMode>
        <WorkflowView
          snapshot={v2Reordered}
          workflowKey="wf-511abe8-v3-block"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={v3Save}
          onExtractMethod={v3Extract}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('workflow-invalid-graph-error').textContent).toContain('v2')

    const v3Graphless: WorkflowSnapshot = {
      ...v2Reordered,
      version: 3,
      title: '后续无关系 v3',
      asOf: '2026-04-23T09:00:00Z',
    }
    rerenderV3(
      <StrictMode>
        <WorkflowView
          snapshot={v3Graphless}
          workflowKey="wf-511abe8-v3-block"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={v3Save}
          onExtractMethod={v3Extract}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('v3')
    expect(screen.getByTestId('workflow-invalid-graph-error').textContent).toContain('v3')

    // Late older v1 with explicit AB_RELATIONS MUST be ignored (version < maxSeenVersion)
    rerenderV3(
      <StrictMode>
        <WorkflowView
          snapshot={G14_COMPUTE_ABORT_SNAPSHOT}
          workflowKey="wf-511abe8-v3-block"
          stepRelations={AB_RELATIONS}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={v3Save}
          onExtractMethod={v3Extract}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('v3')
    expect(screen.getByTestId('workflow-invalid-graph-error').textContent).toContain('v3')
    await userV3.click(screen.getByRole('button', { name: '保存工作流' }))
    await userV3.click(screen.getByTestId('workflow-extract-method-btn'))
    expect(v3Save).toHaveBeenCalledTimes(0)
    expect(v3Extract).toHaveBeenCalledTimes(0)

    // Switching workflowKey clears the identity block cleanly
    rerenderV3(
      <StrictMode>
        <WorkflowView
          snapshot={SECONDARY_WORKFLOW}
          workflowKey="wf-511abe8-other"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={v3Save}
          onExtractMethod={v3Extract}
        />
      </StrictMode>,
    )
    expect(screen.queryByTestId('workflow-invalid-graph-error')).toBeNull()
    expect(screen.getByTestId('workflow-code-badge').textContent).toContain('WF-2026-09')
  })

  test('Case 5a (title-only direct upgrade): carries over AB_RELATIONS with zero alert', async () => {
    const graphSave = vi.fn<(payload: WorkflowGraphSavePayload) => void>()
    const extractMethod = vi.fn<(context: WorkflowExtractMethodContext) => void>()

    const { user, rerender, screen } = renderTransition({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-511abe8-pos-direct',
      stepRelations: AB_RELATIONS,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph: graphSave,
      onExtractMethod: extractMethod,
    })

    rerender(
      <StrictMode>
        <WorkflowView
          snapshot={v2TitleOnly}
          workflowKey="wf-511abe8-pos-direct"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={graphSave}
          onExtractMethod={extractMethod}
        />
      </StrictMode>,
    )
    expect(screen.queryByTestId('workflow-invalid-graph-error')).toBeNull()
    expect(screen.getByTestId('workflow-remove-dep-B-A')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '保存工作流' }))
    await user.click(screen.getByTestId('workflow-extract-method-btn'))
    expect(graphSave).toHaveBeenCalledTimes(1)
    expect(graphSave.mock.calls[0]![0].stepRelations).toEqual(AB_RELATIONS)
    expect(extractMethod).toHaveBeenCalledTimes(1)
    expect(extractMethod.mock.calls[0]![0].stepRelations).toEqual(AB_RELATIONS)
  })

  test.each(['adopt', 'reset'] as const)(
    'Case 5a (title-only queued %s): carries over AB_RELATIONS with zero alert',
    async mode => {
      const modeSave = vi.fn<(payload: WorkflowGraphSavePayload) => void>()
      const modeExtract = vi.fn<(context: WorkflowExtractMethodContext) => void>()
      const { user: modeUser, rerender: modeRerender, screen } = renderTransition({
        snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
        workflowKey: `wf-511abe8-pos-${mode}`,
        stepRelations: AB_RELATIONS,
        onSaveWorkflow: undefined,
        onSaveWorkflowGraph: modeSave,
        onExtractMethod: modeExtract,
      })

      fireEvent.change(screen.getByLabelText('工作流标题'), { target: { value: '本地草稿' } })
      modeRerender(
        <StrictMode>
          <WorkflowView
            snapshot={v2TitleOnly}
            workflowKey={`wf-511abe8-pos-${mode}`}
            stepRelations={undefined}
            renderProcess={stubRenderProcess}
            onSaveWorkflowGraph={modeSave}
            onExtractMethod={modeExtract}
          />
        </StrictMode>,
      )
      await modeUser.click(
        screen.getByRole('button', { name: mode === 'adopt' ? '采用最新快照' : '还原未保存修改' }),
      )
      expect(screen.queryByTestId('workflow-invalid-graph-error')).toBeNull()
      expect(screen.getByTestId('workflow-remove-dep-B-A')).toBeTruthy()
      await modeUser.click(screen.getByRole('button', { name: '保存工作流' }))
      await modeUser.click(screen.getByTestId('workflow-extract-method-btn'))
      expect(modeSave).toHaveBeenCalledTimes(1)
      expect(modeSave.mock.calls[0]![0].stepRelations).toEqual(AB_RELATIONS)
      expect(modeExtract).toHaveBeenCalledTimes(1)
      expect(modeExtract.mock.calls[0]![0].stepRelations).toEqual(AB_RELATIONS)
    },
  )

  test('Case 5b (duplicate-action swap & non-graph legacy control): duplicate-action title-only carries over while swap blocks, and plain legacy non-graph upgrades cleanly', async () => {
    const dupActionV1: WorkflowSnapshot = {
      ...G14_COMPUTE_ABORT_SNAPSHOT,
      steps: [
        { ...stepA, action: '执行退火扫描', parameters: '400 K' },
        { ...stepB, action: '执行退火扫描', parameters: '600 K' },
      ],
    }
    const dupActionV2TitleOnly: WorkflowSnapshot = {
      ...dupActionV1,
      version: 2,
      title: '重复动作仅改标题 v2',
    }
    const dupActionV3Swapped: WorkflowSnapshot = {
      ...dupActionV1,
      version: 3,
      steps: [dupActionV1.steps[1]!, dupActionV1.steps[0]!],
    }
    const dupSave = vi.fn<(payload: WorkflowGraphSavePayload) => void>()
    const dupExtract = vi.fn<(context: WorkflowExtractMethodContext) => void>()
    const { user: dupUser, rerender: dupRerender } = renderWorkflow({
      snapshot: dupActionV1,
      workflowKey: 'wf-511abe8-dup-action',
      stepRelations: AB_RELATIONS,
      onSaveWorkflow: undefined,
      onSaveWorkflowGraph: dupSave,
      onExtractMethod: dupExtract,
    })

    // Title-only on duplicate-action workflow carries over cleanly
    dupRerender(
      <StrictMode>
        <WorkflowView
          snapshot={dupActionV2TitleOnly}
          workflowKey="wf-511abe8-dup-action"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={dupSave}
          onExtractMethod={dupExtract}
        />
      </StrictMode>,
    )
    expect(screen.queryByTestId('workflow-invalid-graph-error')).toBeNull()
    expect(screen.getByTestId('workflow-remove-dep-B-A')).toBeTruthy()
    await dupUser.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(dupSave).toHaveBeenCalledTimes(1)

    // Swapping those two duplicate-action steps MUST fail closed!
    dupRerender(
      <StrictMode>
        <WorkflowView
          snapshot={dupActionV3Swapped}
          workflowKey="wf-511abe8-dup-action"
          stepRelations={undefined}
          renderProcess={stubRenderProcess}
          onSaveWorkflowGraph={dupSave}
          onExtractMethod={dupExtract}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('workflow-invalid-graph-error').textContent).toContain('v3')
    expect(screen.queryByTestId('workflow-remove-dep-B-A')).toBeNull()
    await dupUser.click(screen.getByRole('button', { name: '保存工作流' }))
    await dupUser.click(screen.getByTestId('workflow-extract-method-btn'))
    expect(dupSave).toHaveBeenCalledTimes(1)
    expect(dupExtract).toHaveBeenCalledTimes(0)

    // Plain non-graph legacy workflow upgrades with reordered/replaced/added/removed steps cleanly (zero spurious error)
    cleanup()
    const legacySave = vi.fn<(next: WorkflowSnapshot) => void>()
    const { user: legUser, rerender: legRerender } = renderWorkflow({
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      workflowKey: 'wf-511abe8-legacy-nongraph',
      stepRelations: undefined,
      onSaveWorkflow: legacySave,
      onSaveWorkflowGraph: undefined,
    })

    const legacyV5Removed: WorkflowSnapshot = {
      ...G14_COMPUTE_ABORT_SNAPSHOT,
      version: 5,
      steps: [{ ...stepA, records: ['C-01', 'C-02'] }],
    }
    const upgrades: readonly WorkflowSnapshot[] = [
      v2Reordered,
      { ...v2Replaced, version: 3 },
      { ...v2AddedStep, version: 4 },
      legacyV5Removed,
    ]
    for (const nextSnap of upgrades) {
      legRerender(
        <StrictMode>
          <WorkflowView
            snapshot={nextSnap}
            workflowKey="wf-511abe8-legacy-nongraph"
            stepRelations={undefined}
            renderProcess={stubRenderProcess}
            onSaveWorkflow={legacySave}
            onSaveWorkflowGraph={undefined}
          />
        </StrictMode>,
      )
      expect(screen.queryByTestId('workflow-invalid-graph-error')).toBeNull()
      expect(screen.getByTestId('workflow-code-badge').textContent).toContain(`v${nextSnap.version}`)
    }
    await legUser.click(screen.getByRole('button', { name: '保存工作流' }))
    expect(legacySave).toHaveBeenCalledTimes(1)
    expect(legacySave.mock.calls[0]![0].version).toBe(5)
    expect(screen.getByTestId('workflow-save-notice').textContent).toContain('v5）已保存')
  })
})
