import type { SaveState } from '../../../../contracts/core.ts'
import type { RenderTemplate, TemplateSnapshot } from '../../../../contracts/template.ts'

export type ProposedConditionValue = string | number | boolean

export type MethodSourceField = {
  readonly label: string
  readonly unit?: string | undefined
  /**
   * Explicit planned condition candidate (`role: 'planned'`).
   * Only emitted into TemplateSnapshot when the user explicitly opts in.
   * Supports falsy values `0` and `false`.
   */
  readonly plannedCandidate?: ProposedConditionValue | undefined
  /**
   * Historical actual/result value from prior execution.
   * Displayed strictly in cleared-audit inventory; MUST NEVER become a proposed default.
   */
  readonly actualHistoricalValue?: ProposedConditionValue | undefined
}

export type MethodSourceExperiment = {
  readonly title: string
  readonly version: number
}

export type MethodSourceStep = {
  readonly stepId: string
  readonly action: string
  readonly optional: boolean
  readonly dependsOnIds: readonly string[]
  readonly inputs: readonly string[]
  readonly outputs: readonly string[]
  readonly rule?: string | undefined
  readonly experiment?: MethodSourceExperiment | undefined
  readonly fields: readonly MethodSourceField[]
  readonly handwrittenNote?: string | undefined
  // Historical execution fields that MUST ALWAYS BE STRIPPED from TemplateSnapshot:
  readonly recordCodes?: readonly string[] | undefined
  readonly sampleCodes?: readonly string[] | undefined
  readonly retryOfStepId?: string | undefined
  readonly actualDate?: string | undefined
  readonly attachments?: readonly string[] | undefined
}

export type MethodHistoricalStrippedInventory = {
  readonly recordCodes: readonly string[]
  readonly sampleCodes: readonly string[]
  readonly actualDates: readonly string[]
  readonly attachmentNames: readonly string[]
  readonly personalIdentifiers: readonly string[]
  readonly privatePaths: readonly string[]
  readonly discussionComments: readonly string[]
  readonly reworkLinks: readonly string[]
}

export type MethodExtractionSource = {
  readonly sourceWorkflowCode: string
  readonly sourceWorkflowVersion: number
  readonly currentMethodVersion: number
  readonly title: string
  readonly steps: readonly MethodSourceStep[]
  readonly historicalStripped: MethodHistoricalStrippedInventory
  readonly privateDecoys: readonly string[]
}

export type MethodTemplateExportPayload = {
  readonly snapshot: TemplateSnapshot
  readonly markdown: string
  readonly clientOperationId: string
}

export type NewPlanFromMethodPayload = {
  readonly methodTitle: string
  readonly methodVersion: number
  readonly sourceWorkflowCode: string
  readonly sourceWorkflowVersion: number
  readonly execution: 'planned'
  readonly countedRuns: 0
  readonly groupCount: number
  readonly snapshot: TemplateSnapshot
  readonly clientOperationId: string
}

export type MethodDecoyHitCategory =
  | 'private-decoy'
  | 'private-path'
  | 'email-address'

export type MethodDecoyHit = {
  readonly location: 'title' | 'step' | 'markdown'
  readonly stepId?: string | undefined
  readonly stepNumber?: number | undefined
  readonly fieldName:
    | 'title'
    | 'action'
    | 'rule'
    | 'inputs'
    | 'outputs'
    | 'experiment.title'
    | 'field.label'
    | 'field.unit'
    | 'field.proposed'
    | 'markdown'
  readonly category: MethodDecoyHitCategory
  readonly editable: boolean
  readonly count: number
}

export type MethodHandwrittenWarning = {
  readonly id: string
  readonly location: 'title' | 'step'
  readonly stepId?: string | undefined
  readonly stepNumber?: number | undefined
  readonly reason: string
}

export type MethodStepDeleteImpact = {
  readonly removedStepId: string
  readonly removedStepAction: string
  readonly affectedSteps: readonly {
    readonly stepId: string
    readonly action: string
    readonly remappedDependsOn: readonly number[]
  }[]
}

export type MethodClearedAuditSummary = {
  readonly recordCount: number
  readonly sampleCount: number
  readonly actualValueCount: number
  readonly actualDateCount: number
  readonly reworkLinkCount: number
  readonly attachmentCount: number
  readonly personalIdentifierCount: number
  readonly privatePathCount: number
  readonly discussionCommentCount: number
}

export type MethodViewProps = {
  /** Context key triggering synchronous render-phase state reset when switched. */
  contextKey?: string | number | undefined
  source: MethodExtractionSource
  saveState?: SaveState | undefined
  saveStateDetail?: string | undefined
  onRetrySave?: (() => void) | undefined
  onInspectConflict?: (() => void) | undefined
  readOnly?: boolean | undefined
  offline?: boolean | undefined
  planStepLimit?: number | undefined
  /** Optional template renderer override; defaults to modules/render/template/index.ts. */
  renderTemplate?: RenderTemplate | undefined
  /** Source offsets are local selection metadata, never included in the exported payload. */
  onExportMethodTemplate?: ((payload: MethodTemplateExportPayload, offsets: readonly number[]) => Promise<void> | void) | undefined
  onCreatePlanFromMethod?: ((payload: NewPlanFromMethodPayload, offsets: readonly number[]) => Promise<void> | void) | undefined
}
