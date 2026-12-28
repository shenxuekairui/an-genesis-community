import { StrictMode } from 'react'
import { cleanup, render } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, vi } from 'vitest'
import { type RenderProcess } from '../../../../../contracts/process.ts'
import { DEFAULT_HARNESS_WORKFLOW_SNAPSHOT } from '../harness.ts'
import { WorkflowView, type WorkflowSnapshot, type WorkflowViewProps } from '../index.ts'

export const stubRenderProcess: RenderProcess = (snapshot) => {
  if (snapshot.scope === 'record') {
    return [
      `# [RECORD] ${snapshot.title}`,
      `asOf: ${snapshot.asOf}`,
      `runs: ${snapshot.distinctRunCount}`,
      `code: ${snapshot.record.code} v${snapshot.record.version}`,
      `body: ${snapshot.record.body}`,
    ].join('\n')
  }
  return [
    `# [WORKFLOW] ${snapshot.title}`,
    `code: ${snapshot.code} v${snapshot.version}`,
    `asOf: ${snapshot.asOf}`,
    `runs: ${snapshot.distinctRunCount}`,
    ...snapshot.steps.map(
      (step, idx) => `${idx + 1}. (${step.state}) ${step.action} [${step.records.join(', ')}]`,
    ),
  ].join('\n')
}

export const SECONDARY_WORKFLOW: WorkflowSnapshot = {
  scope: 'workflow',
  code: 'WF-2026-09',
  version: 3,
  title: '次级对比工作流',
  question: '电解液浓度是否影响析氢过电位？',
  asOf: '2026-04-15T10:00:00Z',
  distinctRunCount: 1,
  records: [
    {
      code: 'E-09',
      version: 1,
      kind: 'experiment',
      occurred: {
        localDate: '2026-04-15',
        localTime: '09:12:34',
        zone: 'Asia/Shanghai',
        precision: 'second',
      },
      execution: 'ended',
      body: '1.0 M KOH 条件下测试完成。',
      sections: {},
      evidence: [],
      events: [],
    },
  ],
  steps: [
    {
      action: '配制 1.0 M KOH 并执行极化扫描',
      state: 'done',
      records: ['E-09'],
    },
  ],
  gaps: [],
  todos: ['整理阻抗谱'],
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

export function renderWorkflow(overrides: Partial<WorkflowViewProps> = {}) {
  const user = userEvent.setup()
  const onSaveWorkflow = vi.fn<NonNullable<WorkflowViewProps['onSaveWorkflow']>>()
  const onExportMarkdown = vi.fn<NonNullable<WorkflowViewProps['onExportMarkdown']>>()
  const onOpenRecord = vi.fn<NonNullable<WorkflowViewProps['onOpenRecord']>>()

  const props: WorkflowViewProps = {
    snapshot: DEFAULT_HARNESS_WORKFLOW_SNAPSHOT,
    workflowKey: 'wf-1',
    methodLabel: null,
    renderProcess: stubRenderProcess,
    onSaveWorkflow,
    onExportMarkdown,
    onOpenRecord,
    ...overrides,
  }

  const utils = render(
    <StrictMode>
      <WorkflowView {...props} />
    </StrictMode>,
  )

  return {
    ...utils,
    user,
    props,
    onSaveWorkflow,
    onExportMarkdown,
    onOpenRecord,
  }
}
