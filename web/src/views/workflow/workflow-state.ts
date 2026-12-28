import {
  isProcessSnapshot,
  type ProcessRecord,
  type ProcessSnapshot,
  type ProcessStep,
} from '../../../../contracts/process.ts'
import type { Execution, Occurred, RecordKind } from '../../../../contracts/records.ts'

export type WorkflowSnapshot = Extract<ProcessSnapshot, { scope: 'workflow' }>
export type RecordSnapshot = Extract<ProcessSnapshot, { scope: 'record' }>
export type WorkflowStepState = ProcessStep['state']
export type ProcessEvidence = ProcessRecord['evidence'][number]
export type ProcessEvent = ProcessRecord['events'][number]
export type ProcessSections = ProcessRecord['sections']
export type ProcessSectionKey = keyof ProcessSections

export type EditableWorkflowStep = {
  id: string
  action: string
  state: WorkflowStepState
  records: string[]
  input?: string | undefined
  parameters?: string | undefined
  output?: string | undefined
  decision?: string | undefined
  reason?: string | undefined
  next?: string | undefined
}

export type WorkflowStepRelation = {
  readonly stepId: string
  readonly optional?: boolean | undefined
  readonly dependsOnIds?: readonly string[] | undefined
  readonly retryOfStepId?: string | undefined
  readonly retryReason?: string | undefined
  readonly inputRoles?: readonly string[] | undefined
  readonly outputRoles?: readonly string[] | undefined
}

export type WorkflowGraphSavePayload = {
  readonly snapshot: WorkflowSnapshot
  readonly stepRelations: readonly WorkflowStepRelation[]
}

export type WorkflowExtractMethodContext = {
  readonly snapshot: WorkflowSnapshot
  readonly stepRelations: readonly WorkflowStepRelation[]
  readonly methodVersion?: number | undefined
}

export type StepDependencyCycleCheck = {
  readonly hasCycle: boolean
  readonly cycleStepIds: readonly string[]
}

export type StepDeletionImpact = {
  readonly dependentSteps: readonly {
    readonly stepId: string
    readonly stepIndex: number
    readonly action: string
  }[]
  readonly reworkSteps: readonly {
    readonly stepId: string
    readonly stepIndex: number
    readonly action: string
  }[]
  readonly unreferencedRecordCodes: readonly string[]
}

export type WorkflowGraphSummary = {
  readonly parallelBranchStepIds: readonly string[]
  readonly convergenceStepIds: readonly string[]
  readonly abortedStepIds: readonly string[]
  readonly reworkStepIds: readonly string[]
  readonly optionalStepIds: readonly string[]
}

export type ReworkStepCreation = {
  readonly step: EditableWorkflowStep
  readonly relation: WorkflowStepRelation
}

export type RemoveStepAndCleanRelationsResult = {
  readonly steps: EditableWorkflowStep[]
  readonly relations: WorkflowStepRelation[]
}

export type WorkflowDraft = {
  code: string
  version: number
  title: string
  question: string
  asOf: string
  distinctRunCount: number
  records: readonly ProcessRecord[]
  steps: EditableWorkflowStep[]
  gaps: string[]
  todos: string[]
}

export type WorkflowValidationField =
  | 'title'
  | 'question'
  | 'steps'
  | 'records'
  | 'gaps'
  | 'todos'
  | 'snapshot'
  | 'relations'

export const OPTIONAL_STEP_FIELDS = [
  'input',
  'parameters',
  'output',
  'decision',
  'reason',
  'next',
] as const

export type OptionalStepField = (typeof OPTIONAL_STEP_FIELDS)[number]

export type WorkflowValidationStepField = 'action' | 'state' | 'records' | OptionalStepField

export type WorkflowValidationIssue = {
  field: WorkflowValidationField
  code: string
  message: string
  stepId?: string | undefined
  stepIndex?: number | undefined
  stepField?: WorkflowValidationStepField | undefined
  itemIndex?: number | undefined
  recordCodes?: readonly string[] | undefined
}

export type WorkflowValidationResult =
  | {
      ok: true
      snapshot: WorkflowSnapshot
      unreferencedRecordCodes: readonly string[]
    }
  | {
      ok: false
      issues: readonly WorkflowValidationIssue[]
      unreferencedRecordCodes: readonly string[]
    }

export type SingleRecordSnapshotResult =
  | { ok: true, snapshot: RecordSnapshot }
  | { ok: false, message: string }

export const STEP_STATE_OPTIONS: readonly { value: WorkflowStepState, label: string }[] = [
  { value: 'planned', label: '待执行' },
  { value: 'running', label: '进行中' },
  { value: 'done', label: '已完成' },
  { value: 'skipped', label: '已跳过' },
  { value: 'aborted', label: '已中止' },
]

export const SECTION_KEYS: readonly ProcessSectionKey[] = [
  'purpose',
  'plan',
  'procedure',
  'observation',
  'materials',
  'result',
  'interpretation',
  'todo',
]

const VALID_STEP_STATES: ReadonlySet<string> = new Set(
  STEP_STATE_OPTIONS.map((option) => option.value),
)

const OPTIONAL_STEP_FIELD_LABELS: Record<OptionalStepField, string> = {
  input: '输入',
  parameters: '参数',
  output: '产出',
  decision: '判断',
  reason: '原因',
  next: '下一步',
}

const MINUTE_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const SECOND_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/
const GREGORIAN_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const NON_WHITESPACE_RE = /\S/
const SAFE_WORKFLOW_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/

export const DEFAULT_WORKFLOW_SAVE_ERROR_MESSAGE = '保存工作流失败，请稍后重试。'
export const MISSING_STEP_RELATIONS_IDENTITY_CODE = 'MISSING_STEP_RELATIONS_IDENTITY'

const WORKFLOW_SAVE_ERROR_MESSAGES = {
  VERSION_CONFLICT: '工作流版本已更新，请先刷新或核对差异后再保存。',
  SESSION_EXPIRED: '登录会话已过期，请重新登录后再保存工作流。',
  FORBIDDEN: '当前账号无权保存此工作流。',
  NOT_FOUND: '未找到对应的工作流或关联记录，请刷新后重试。',
  INVALID_INPUT: '工作流数据未通过服务端校验，请检查字段后重试。',
  NETWORK_INTERRUPTED: '网络连接中断，工作流尚未同步至服务器，请稍后重试。',
  TEMPORARY_FAILURE: '服务暂时不可用，请稍后重试保存。',
  RATE_LIMITED: '操作过于频繁，请稍后再试。',
  INVALID_PROCESS_SNAPSHOT: '工作流快照未通过完整性校验，无法保存。',
  OPERATION_REUSED: '该保存请求已处理，请勿重复提交；请刷新后核对最新版本。',
} as const satisfies Record<string, string>

export type SafeWorkflowErrorCode = keyof typeof WORKFLOW_SAVE_ERROR_MESSAGES

function asAllowlistedWorkflowErrorCode(value: unknown): SafeWorkflowErrorCode | null {
  if (typeof value !== 'string') return null
  if (!SAFE_WORKFLOW_ERROR_CODE_RE.test(value)) return null
  if (Object.prototype.hasOwnProperty.call(WORKFLOW_SAVE_ERROR_MESSAGES, value)) {
    return value as SafeWorkflowErrorCode
  }
  return null
}

export function extractSafeWorkflowErrorCode(error: unknown): SafeWorkflowErrorCode | null {
  if (error !== null && typeof error === 'object') {
    const obj = error as { code?: unknown, error?: unknown }
    const directCode = asAllowlistedWorkflowErrorCode(obj.code)
    if (directCode !== null) return directCode

    if (obj.error !== null && typeof obj.error === 'object') {
      const nestedCode = asAllowlistedWorkflowErrorCode((obj.error as { code?: unknown }).code)
      if (nestedCode !== null) return nestedCode
    }
  }
  if (error instanceof Error) {
    return asAllowlistedWorkflowErrorCode(error.message)
  }
  return null
}

export function mapWorkflowSaveError(error: unknown): string {
  const code = extractSafeWorkflowErrorCode(error)
  if (code === null) return DEFAULT_WORKFLOW_SAVE_ERROR_MESSAGE
  return WORKFLOW_SAVE_ERROR_MESSAGES[code]
}

// Reject NUL (U+0000) and unpaired UTF-16 surrogates, which PostgreSQL JSONB rejects.
export function findForbiddenUnicode(value: string): 'nul' | 'lone_surrogate' | null {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code === 0x0000) return 'nul'
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0
      if (next < 0xdc00 || next > 0xdfff) return 'lone_surrogate'
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return 'lone_surrogate'
    }
  }
  return null
}

export function isValidGregorianDate(date: string): boolean {
  const match = GREGORIAN_DATE_RE.exec(date)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (year < 1 || month < 1 || month > 12 || day < 1) return false
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  const daysInMonth = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  const maxDay = daysInMonth[month - 1]
  return maxDay !== undefined && day <= maxDay
}

export function isValidOccurred(occurred: Occurred): boolean {
  if (occurred.zone !== undefined) {
    if (findForbiddenUnicode(occurred.zone) !== null) return false
    if (!NON_WHITESPACE_RE.test(occurred.zone)) return false
  }
  if (occurred.precision === 'unknown') {
    return occurred.localDate === null && occurred.localTime === undefined
  }
  if (occurred.localDate === null || !isValidGregorianDate(occurred.localDate)) {
    return false
  }
  if (occurred.precision === 'day') {
    return occurred.localTime === undefined
  }
  if (occurred.localTime === undefined) {
    return false
  }
  if (occurred.precision === 'minute') {
    return MINUTE_TIME_RE.test(occurred.localTime)
  }
  if (occurred.precision === 'second') {
    return SECOND_TIME_RE.test(occurred.localTime)
  }
  return false
}

function hasForbiddenUnicodeInEvidence(evidence: readonly ProcessEvidence[]): boolean {
  for (const item of evidence) {
    if (findForbiddenUnicode(item.code) !== null) return true
    if (item.location !== undefined && findForbiddenUnicode(item.location) !== null) return true
    if (item.excerpt !== undefined && findForbiddenUnicode(item.excerpt) !== null) return true
  }
  return false
}

function safeRecordDisplayLabel(code: string): string {
  return findForbiddenUnicode(code) === null && code.trim().length > 0 ? code.trim() : '关联记录'
}

function validateProcessRecordIntegrity(record: ProcessRecord): WorkflowValidationIssue[] {
  const issues: WorkflowValidationIssue[] = []
  const label = safeRecordDisplayLabel(record.code)
  const recordCodes = findForbiddenUnicode(record.code) === null ? [record.code] : undefined

  let hasUnicodeIssue =
    findForbiddenUnicode(record.code) !== null ||
    findForbiddenUnicode(record.body) !== null ||
    hasForbiddenUnicodeInEvidence(record.evidence)

  if (!hasUnicodeIssue) {
    for (const key of SECTION_KEYS) {
      const value = record.sections[key]
      if (value !== undefined && findForbiddenUnicode(value) !== null) {
        hasUnicodeIssue = true
        break
      }
    }
  }

  if (record.occurred.zone !== undefined && findForbiddenUnicode(record.occurred.zone) !== null) {
    hasUnicodeIssue = true
  }

  if (!isValidOccurred(record.occurred)) {
    issues.push({
      field: 'records',
      code: 'INVALID_OCCURRED',
      ...(recordCodes ? { recordCodes } : {}),
      message: `记录 ${label} 的发生时间未通过日期、精度或时区完整性校验。`,
    })
  }

  for (let i = 0; i < record.events.length; i += 1) {
    const event = record.events[i]
    if (!event) continue
    if (
      findForbiddenUnicode(event.body) !== null ||
      hasForbiddenUnicodeInEvidence(event.evidence) ||
      (event.occurred.zone !== undefined && findForbiddenUnicode(event.occurred.zone) !== null)
    ) {
      hasUnicodeIssue = true
    }
    if (!isValidOccurred(event.occurred)) {
      issues.push({
        field: 'records',
        code: 'INVALID_OCCURRED',
        ...(recordCodes ? { recordCodes } : {}),
        message: `记录 ${label} 第 ${i + 1} 条事件的发生时间未通过日期、精度或时区完整性校验。`,
      })
    }
  }

  if (hasUnicodeIssue) {
    issues.push({
      field: 'records',
      code: 'FORBIDDEN_UNICODE',
      ...(recordCodes ? { recordCodes } : {}),
      message: `记录 ${label} 包含非法字符（NUL 或孤立 UTF-16 代理项）。`,
    })
  }

  return issues
}

function normalizeOptionalText(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function cloneOccurred(occurred: Occurred): Occurred {
  return {
    localDate: occurred.localDate,
    precision: occurred.precision,
    ...(occurred.localTime !== undefined ? { localTime: occurred.localTime } : {}),
    ...(occurred.zone !== undefined ? { zone: occurred.zone } : {}),
  }
}

function cloneEvidence(item: ProcessEvidence): ProcessEvidence {
  return {
    code: item.code,
    version: item.version,
    status: item.status,
    ...(item.location !== undefined ? { location: item.location } : {}),
    ...(item.excerpt !== undefined ? { excerpt: item.excerpt } : {}),
  }
}

function cloneSections(sections: ProcessSections): ProcessSections {
  return {
    ...(sections.purpose !== undefined ? { purpose: sections.purpose } : {}),
    ...(sections.plan !== undefined ? { plan: sections.plan } : {}),
    ...(sections.procedure !== undefined ? { procedure: sections.procedure } : {}),
    ...(sections.observation !== undefined ? { observation: sections.observation } : {}),
    ...(sections.materials !== undefined ? { materials: sections.materials } : {}),
    ...(sections.result !== undefined ? { result: sections.result } : {}),
    ...(sections.interpretation !== undefined ? { interpretation: sections.interpretation } : {}),
    ...(sections.todo !== undefined ? { todo: sections.todo } : {}),
  }
}

function cloneProcessRecord(record: ProcessRecord): ProcessRecord {
  return {
    code: record.code,
    version: record.version,
    kind: record.kind,
    occurred: cloneOccurred(record.occurred),
    execution: record.execution,
    body: record.body,
    sections: cloneSections(record.sections),
    evidence: record.evidence.map(cloneEvidence),
    events: record.events.map((event) => ({
      kind: event.kind,
      occurred: cloneOccurred(event.occurred),
      body: event.body,
      evidence: event.evidence.map(cloneEvidence),
    })),
  }
}

export function isCountedExecution(record: Pick<ProcessRecord, 'kind' | 'execution'>): boolean {
  return (
    (record.kind === 'experiment' || record.kind === 'plan') &&
    (record.execution === 'running' ||
      record.execution === 'ended' ||
      record.execution === 'aborted')
  )
}

export function formatOccurred(occurred: Occurred): string {
  const zoneSuffix = occurred.zone && occurred.zone.trim().length > 0 ? occurred.zone.trim() : null

  if (occurred.precision === 'unknown' || occurred.localDate === null) {
    return zoneSuffix ? `日期未记录（未知，时区 ${zoneSuffix}）` : '日期未记录（未知）'
  }

  const datePart = occurred.localDate.trim()
  if (datePart.length === 0) {
    return zoneSuffix ? `日期未记录（未知，时区 ${zoneSuffix}）` : '日期未记录（未知）'
  }

  if (occurred.precision === 'day') {
    return zoneSuffix ? `${datePart}（仅精确到日，${zoneSuffix}）` : `${datePart}（仅精确到日）`
  }

  const rawTime = occurred.localTime?.trim() ?? ''
  if (rawTime.length === 0) {
    return zoneSuffix
      ? `${datePart}（时间未记录，${zoneSuffix}）`
      : `${datePart}（时间未记录）`
  }

  if (occurred.precision === 'minute') {
    const minuteTime = rawTime.length >= 5 ? rawTime.slice(0, 5) : rawTime
    return zoneSuffix ? `${datePart} ${minuteTime}（${zoneSuffix}）` : `${datePart} ${minuteTime}`
  }

  return zoneSuffix ? `${datePart} ${rawTime}（${zoneSuffix}）` : `${datePart} ${rawTime}`
}

export function formatRecordKind(kind: RecordKind): string {
  switch (kind) {
    case 'experiment':
      return '实验'
    case 'observation':
      return '观察'
    case 'measurement':
      return '测定'
    case 'discussion':
      return '讨论'
    case 'plan':
      return '计划'
    case 'todo':
      return '待办'
    case 'note':
      return '笔记'
    case 'reservation':
      return '预约'
  }
}

export function formatExecution(execution: Execution): string {
  switch (execution) {
    case 'draft':
      return '草稿'
    case 'planned':
      return '计划中'
    case 'running':
      return '进行中'
    case 'ended':
      return '已结束'
    case 'aborted':
      return '已中止'
    case 'cancelled':
      return '已取消'
  }
}

export function formatEventKind(kind: ProcessEvent['kind']): string {
  switch (kind) {
    case 'observation':
      return '补充观察'
    case 'measurement':
      return '补充测定'
    case 'return':
      return '结果回填'
    case 'note':
      return '补充说明'
  }
}

export function formatStepState(state: WorkflowStepState): string {
  switch (state) {
    case 'planned':
      return '待执行'
    case 'running':
      return '进行中'
    case 'done':
      return '已完成'
    case 'skipped':
      return '已跳过'
    case 'aborted':
      return '已中止'
  }
}

export function formatEvidenceStatus(status: ProcessEvidence['status']): string {
  switch (status) {
    case 'text':
      return '文字摘录'
    case 'external':
      return '仅外部位置引用（未随附）'
    case 'unselected':
      return '未选择随附'
    case 'missing':
      return '原件缺失'
  }
}

export function formatSectionLabel(key: ProcessSectionKey): string {
  switch (key) {
    case 'purpose':
      return '目的'
    case 'plan':
      return '计划'
    case 'procedure':
      return '操作过程'
    case 'observation':
      return '现象观察'
    case 'materials':
      return '材料与试剂'
    case 'result':
      return '结果'
    case 'interpretation':
      return '分析与解读'
    case 'todo':
      return '后续待办'
  }
}

export function createWorkflowDraft(
  snapshot: WorkflowSnapshot,
  stepRelations?: readonly WorkflowStepRelation[] | undefined,
): WorkflowDraft {
  const usedIds = new Set<string>()
  const alignedIds: string[] = []

  if (Array.isArray(stepRelations)) {
    for (let index = 0; index < snapshot.steps.length; index += 1) {
      alignedIds.push('')
    }
    if (stepRelations.length < snapshot.steps.length) {
      const remaining: string[] = []
      for (const rel of stepRelations) {
        if (rel === null || typeof rel !== 'object') {
          continue
        }
        const candidate = rel.stepId
        if (
          typeof candidate !== 'string' ||
          candidate.trim().length === 0 ||
          findForbiddenUnicode(candidate) !== null ||
          usedIds.has(candidate)
        ) {
          continue
        }
        const match = /^step-([1-9]\d*)$/.exec(candidate)
        const targetIndex = match ? Number(match[1]) - 1 : -1
        if (
          targetIndex >= 0 &&
          targetIndex < snapshot.steps.length &&
          alignedIds[targetIndex] === ''
        ) {
          alignedIds[targetIndex] = candidate
          usedIds.add(candidate)
        } else {
          remaining.push(candidate)
        }
      }
      let cursor = 0
      for (const candidate of remaining) {
        while (cursor < alignedIds.length && alignedIds[cursor] !== '') {
          cursor += 1
        }
        if (cursor >= alignedIds.length) break
        alignedIds[cursor] = candidate
        usedIds.add(candidate)
        cursor += 1
      }
    } else {
      for (let index = 0; index < snapshot.steps.length; index += 1) {
        const rel = stepRelations[index]
        const candidate = rel !== null && typeof rel === 'object' ? rel.stepId : undefined
        if (
          typeof candidate === 'string' &&
          candidate.trim().length > 0 &&
          findForbiddenUnicode(candidate) === null &&
          !usedIds.has(candidate)
        ) {
          usedIds.add(candidate)
          alignedIds[index] = candidate
        }
      }
    }
  }

  let fallbackSeq = 1
  const resolveStepId = (index: number): string => {
    const aligned = alignedIds[index]
    if (aligned !== undefined && aligned.length > 0) {
      return aligned
    }
    let candidate = `step-${index + 1}`
    while (usedIds.has(candidate)) {
      candidate = `step-${fallbackSeq}`
      fallbackSeq += 1
    }
    usedIds.add(candidate)
    return candidate
  }

  return {
    code: snapshot.code,
    version: snapshot.version,
    title: snapshot.title,
    question: snapshot.question,
    asOf: snapshot.asOf,
    distinctRunCount: snapshot.distinctRunCount,
    records: snapshot.records.map(cloneProcessRecord),
    steps: snapshot.steps.map((step, index) => ({
      id: resolveStepId(index),
      action: step.action,
      state: step.state,
      records: [...step.records],
      ...(step.input !== undefined ? { input: step.input } : {}),
      ...(step.parameters !== undefined ? { parameters: step.parameters } : {}),
      ...(step.output !== undefined ? { output: step.output } : {}),
      ...(step.decision !== undefined ? { decision: step.decision } : {}),
      ...(step.reason !== undefined ? { reason: step.reason } : {}),
      ...(step.next !== undefined ? { next: step.next } : {}),
    })),
    gaps: [...snapshot.gaps],
    todos: [...snapshot.todos],
  }
}

export function createEmptyWorkflowStep(
  id: string,
  records: readonly string[] = [],
): EditableWorkflowStep {
  return {
    id,
    action: '',
    state: 'planned',
    records: [...records],
  }
}

export function moveStep(
  steps: readonly EditableWorkflowStep[],
  index: number,
  direction: 'up' | 'down',
): EditableWorkflowStep[] {
  const targetIndex = direction === 'up' ? index - 1 : index + 1
  if (
    !Number.isInteger(index) ||
    index < 0 ||
    index >= steps.length ||
    targetIndex < 0 ||
    targetIndex >= steps.length
  ) {
    return [...steps]
  }
  const next = [...steps]
  const current = next[index]
  const neighbor = next[targetIndex]
  if (!current || !neighbor) return next
  next[index] = neighbor
  next[targetIndex] = current
  return next
}

export function computeUnreferencedRecordCodes(
  records: readonly ProcessRecord[],
  steps: readonly Pick<EditableWorkflowStep, 'records'>[],
): string[] {
  const referenced = new Set<string>()
  for (const step of steps) {
    for (const code of step.records) {
      referenced.add(code)
    }
  }
  const unreferenced: string[] = []
  for (const record of records) {
    if (!referenced.has(record.code)) {
      unreferenced.push(record.code)
    }
  }
  return unreferenced
}

export function computeUnreferencedAfterStepRemoval(
  records: readonly ProcessRecord[],
  steps: readonly EditableWorkflowStep[],
  stepId: string,
): string[] {
  const remaining = steps.filter((step) => step.id !== stepId)
  return computeUnreferencedRecordCodes(records, remaining)
}

export function countRecordReferences(
  steps: readonly Pick<EditableWorkflowStep, 'records'>[],
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>()
  for (const step of steps) {
    const uniqueInStep = new Set(step.records)
    for (const code of uniqueInStep) {
      counts.set(code, (counts.get(code) ?? 0) + 1)
    }
  }
  return counts
}

function areStringArraysEqual(a: readonly string[], b: readonly string[], trimItems: boolean): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]
    const right = b[i]
    if (left === undefined || right === undefined) return false
    if (trimItems) {
      if (left.trim() !== right.trim()) return false
    } else if (left !== right) {
      return false
    }
  }
  return true
}

export function isWorkflowDraftDirty(committed: WorkflowSnapshot, draft: WorkflowDraft): boolean {
  if (committed.title.trim() !== draft.title.trim()) return true
  if (committed.question.trim() !== draft.question.trim()) return true
  if (committed.steps.length !== draft.steps.length) return true

  for (let i = 0; i < committed.steps.length; i += 1) {
    const baseStep = committed.steps[i]
    const draftStep = draft.steps[i]
    if (!baseStep || !draftStep) return true
    if (baseStep.action.trim() !== draftStep.action.trim()) return true
    if (baseStep.state !== draftStep.state) return true
    if (!areStringArraysEqual(baseStep.records, draftStep.records, false)) return true

    for (const key of OPTIONAL_STEP_FIELDS) {
      if (normalizeOptionalText(baseStep[key]) !== normalizeOptionalText(draftStep[key])) {
        return true
      }
    }
  }

  if (!areStringArraysEqual(committed.gaps, draft.gaps, true)) return true
  if (!areStringArraysEqual(committed.todos, draft.todos, true)) return true

  return false
}

function buildClosedStep(step: EditableWorkflowStep): ProcessStep {
  const input = normalizeOptionalText(step.input)
  const parameters = normalizeOptionalText(step.parameters)
  const output = normalizeOptionalText(step.output)
  const decision = normalizeOptionalText(step.decision)
  const reason = normalizeOptionalText(step.reason)
  const next = normalizeOptionalText(step.next)

  return {
    action: step.action.trim(),
    state: step.state,
    records: [...step.records],
    ...(input !== undefined ? { input } : {}),
    ...(parameters !== undefined ? { parameters } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(decision !== undefined ? { decision } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(next !== undefined ? { next } : {}),
  }
}

export function validateWorkflowDraft(draft: WorkflowDraft): WorkflowValidationResult {
  const issues: WorkflowValidationIssue[] = []

  if (findForbiddenUnicode(draft.code) !== null) {
    issues.push({
      field: 'snapshot',
      code: 'FORBIDDEN_UNICODE',
      message: '工作流编号包含非法字符（NUL 或孤立 UTF-16 代理项）。',
    })
  }

  if (findForbiddenUnicode(draft.asOf) !== null) {
    issues.push({
      field: 'snapshot',
      code: 'FORBIDDEN_UNICODE',
      message: '工作流快照截止时间包含非法字符（NUL 或孤立 UTF-16 代理项）。',
    })
  }

  if (findForbiddenUnicode(draft.title) !== null) {
    issues.push({
      field: 'title',
      code: 'FORBIDDEN_UNICODE',
      message: '工作流标题包含非法字符（NUL 或孤立 UTF-16 代理项）。',
    })
  } else if (draft.title.trim().length === 0) {
    issues.push({
      field: 'title',
      code: 'TITLE_REQUIRED',
      message: '请填写工作流标题后再保存或导出。',
    })
  }

  if (findForbiddenUnicode(draft.question) !== null) {
    issues.push({
      field: 'question',
      code: 'FORBIDDEN_UNICODE',
      message: '研究问题包含非法字符（NUL 或孤立 UTF-16 代理项）。',
    })
  } else if (draft.question.trim().length === 0) {
    issues.push({
      field: 'question',
      code: 'QUESTION_REQUIRED',
      message: '请填写研究问题后再保存或导出。',
    })
  }

  const knownRecordCodes = new Set<string>()
  const duplicateRecordCodes: string[] = []
  for (const record of draft.records) {
    if (knownRecordCodes.has(record.code)) {
      duplicateRecordCodes.push(record.code)
    } else {
      knownRecordCodes.add(record.code)
    }
    issues.push(...validateProcessRecordIntegrity(record))
  }
  if (duplicateRecordCodes.length > 0) {
    issues.push({
      field: 'records',
      code: 'DUPLICATE_RECORDS',
      recordCodes: duplicateRecordCodes,
      message: `关联记录列表存在重复编号：${duplicateRecordCodes.join('、')}。`,
    })
  }

  for (let i = 0; i < draft.steps.length; i += 1) {
    const step = draft.steps[i]
    if (!step) continue

    if (findForbiddenUnicode(step.action) !== null) {
      issues.push({
        field: 'steps',
        code: 'FORBIDDEN_UNICODE',
        stepId: step.id,
        stepIndex: i,
        stepField: 'action',
        message: `第 ${i + 1} 步的操作说明包含非法字符（NUL 或孤立 UTF-16 代理项）。`,
      })
    } else if (step.action.trim().length === 0) {
      issues.push({
        field: 'steps',
        code: 'STEP_ACTION_REQUIRED',
        stepId: step.id,
        stepIndex: i,
        stepField: 'action',
        message: `第 ${i + 1} 步的操作说明不能为空，请填写后再保存或导出。`,
      })
    }

    if (!VALID_STEP_STATES.has(step.state)) {
      issues.push({
        field: 'steps',
        code: 'INVALID_STEP_STATE',
        stepId: step.id,
        stepIndex: i,
        stepField: 'state',
        message: `第 ${i + 1} 步的状态无效，请重新选择。`,
      })
    }

    for (const fieldKey of OPTIONAL_STEP_FIELDS) {
      const value = step[fieldKey]
      if (value !== undefined && findForbiddenUnicode(value) !== null) {
        issues.push({
          field: 'steps',
          code: 'FORBIDDEN_UNICODE',
          stepId: step.id,
          stepIndex: i,
          stepField: fieldKey,
          message: `第 ${i + 1} 步的「${OPTIONAL_STEP_FIELD_LABELS[fieldKey]}」包含非法字符（NUL 或孤立 UTF-16 代理项）。`,
        })
      }
    }

    const seenInStep = new Set<string>()
    for (const code of step.records) {
      if (findForbiddenUnicode(code) !== null) {
        issues.push({
          field: 'steps',
          code: 'FORBIDDEN_UNICODE',
          stepId: step.id,
          stepIndex: i,
          stepField: 'records',
          message: `第 ${i + 1} 步引用的记录编号包含非法字符（NUL 或孤立 UTF-16 代理项）。`,
        })
        continue
      }
      if (seenInStep.has(code)) {
        issues.push({
          field: 'steps',
          code: 'DUPLICATE_STEP_RECORD',
          stepId: step.id,
          stepIndex: i,
          stepField: 'records',
          recordCodes: [code],
          message: `第 ${i + 1} 步重复引用了记录 ${code}，请去重后再保存或导出。`,
        })
        continue
      }
      seenInStep.add(code)
      if (!knownRecordCodes.has(code)) {
        issues.push({
          field: 'steps',
          code: 'UNKNOWN_RECORD_REF',
          stepId: step.id,
          stepIndex: i,
          stepField: 'records',
          recordCodes: [code],
          message: `第 ${i + 1} 步引用了不在当前关联列表中的记录 ${code}。`,
        })
      }
    }
  }

  const unreferencedRecordCodes = computeUnreferencedRecordCodes(draft.records, draft.steps)
  if (unreferencedRecordCodes.length > 0) {
    const message =
      unreferencedRecordCodes.length === 1
        ? `记录 ${unreferencedRecordCodes[0]} 尚未被任何步骤引用，请先在至少一个步骤中关联它再保存或导出`
        : `记录 ${unreferencedRecordCodes.join('、')} 尚未被任何步骤引用，请先在至少一个步骤中关联它们再保存或导出`
    issues.push({
      field: 'records',
      code: 'UNREFERENCED_RECORDS',
      recordCodes: unreferencedRecordCodes,
      message,
    })
  }

  for (let i = 0; i < draft.gaps.length; i += 1) {
    const gap = draft.gaps[i]
    if (gap === undefined) continue
    if (findForbiddenUnicode(gap) !== null) {
      issues.push({
        field: 'gaps',
        code: 'FORBIDDEN_UNICODE',
        itemIndex: i,
        message: `第 ${i + 1} 条缺口与未决事项包含非法字符（NUL 或孤立 UTF-16 代理项）。`,
      })
    } else if (gap.trim().length === 0) {
      issues.push({
        field: 'gaps',
        code: 'EMPTY_GAP',
        itemIndex: i,
        message: `第 ${i + 1} 条缺口与未决事项不能为空，请补充内容或移除该项。`,
      })
    }
  }

  for (let i = 0; i < draft.todos.length; i += 1) {
    const todo = draft.todos[i]
    if (todo === undefined) continue
    if (findForbiddenUnicode(todo) !== null) {
      issues.push({
        field: 'todos',
        code: 'FORBIDDEN_UNICODE',
        itemIndex: i,
        message: `第 ${i + 1} 条待办与下一步包含非法字符（NUL 或孤立 UTF-16 代理项）。`,
      })
    } else if (todo.trim().length === 0) {
      issues.push({
        field: 'todos',
        code: 'EMPTY_TODO',
        itemIndex: i,
        message: `第 ${i + 1} 条待办与下一步不能为空，请补充内容或移除该项。`,
      })
    }
  }

  if (issues.length > 0) {
    return {
      ok: false,
      issues,
      unreferencedRecordCodes,
    }
  }

  const next: WorkflowSnapshot = {
    scope: 'workflow',
    code: draft.code,
    version: draft.version,
    title: draft.title.trim(),
    question: draft.question.trim(),
    asOf: draft.asOf,
    distinctRunCount: draft.distinctRunCount,
    records: draft.records.map(cloneProcessRecord),
    steps: draft.steps.map(buildClosedStep),
    gaps: draft.gaps.map((item) => item.trim()),
    todos: draft.todos.map((item) => item.trim()),
  }

  if (!isProcessSnapshot(next)) {
    return {
      ok: false,
      issues: [
        {
          field: 'snapshot',
          code: 'INVALID_PROCESS_SNAPSHOT',
          message: '工作流快照未通过契约校验，请检查截止时间、版本及关联记录字段。',
        },
      ],
      unreferencedRecordCodes,
    }
  }

  return {
    ok: true,
    snapshot: next,
    unreferencedRecordCodes: [],
  }
}

export function buildSingleRecordSnapshot(
  draft: Pick<WorkflowDraft, 'asOf' | 'records'>,
  recordCode: string,
): SingleRecordSnapshotResult {
  if (findForbiddenUnicode(draft.asOf) !== null) {
    return {
      ok: false,
      message: '快照截止时间包含非法字符（NUL 或孤立 UTF-16 代理项），无法导出。',
    }
  }

  const matches = draft.records.filter((item) => item.code === recordCode)
  if (matches.length === 0) {
    return {
      ok: false,
      message: `未在当前工作流中找到记录 ${safeRecordDisplayLabel(recordCode)}。`,
    }
  }
  if (matches.length > 1) {
    return {
      ok: false,
      message: '当前工作流中存在重复记录编号，版本存在歧义，已拒绝单条导出。',
    }
  }

  const seenRecordCodes = new Set<string>()
  for (const item of draft.records) {
    if (seenRecordCodes.has(item.code)) {
      return {
        ok: false,
        message: '当前工作流中存在重复记录编号，版本存在歧义，已拒绝单条导出。',
      }
    }
    seenRecordCodes.add(item.code)
  }

  const record = matches[0]!

  const recordIssues = validateProcessRecordIntegrity(record)
  if (recordIssues.length > 0) {
    return {
      ok: false,
      message: recordIssues[0]!.message,
    }
  }

  const gaps: string[] = []
  const seenGaps = new Set<string>()
  const addGap = (gap: string) => {
    if (!seenGaps.has(gap)) {
      seenGaps.add(gap)
      gaps.push(gap)
    }
  }

  const seenMissingEvidence = new Set<string>()
  const collectMissingEvidence = (evidence: readonly ProcessEvidence[]) => {
    for (const ev of evidence) {
      if (ev.status !== 'missing') continue
      const key = `${ev.code}::${ev.version}`
      if (seenMissingEvidence.has(key)) continue
      seenMissingEvidence.add(key)
      addGap(`${ev.code} v${ev.version} 有原件未核实`)
    }
  }

  if (record.occurred.precision === 'unknown') {
    addGap(`${record.code} 发生日期未知`)
  }
  collectMissingEvidence(record.evidence)

  for (let i = 0; i < record.events.length; i += 1) {
    const event = record.events[i]
    if (!event) continue
    if (event.occurred.precision === 'unknown') {
      addGap(`${record.code} 第 ${i + 1} 条事件日期未知`)
    }
    collectMissingEvidence(event.evidence)
  }

  const todos: string[] = []
  const trimmedTodo = record.sections.todo?.trim()
  if (trimmedTodo && trimmedTodo.length > 0) {
    todos.push(`${record.code} ${trimmedTodo}`)
  }

  const distinctRunCount = isCountedExecution(record) ? 1 : 0
  const next: RecordSnapshot = {
    scope: 'record',
    title: `${record.code} v${record.version}（${formatRecordKind(record.kind)}）`,
    asOf: draft.asOf,
    distinctRunCount,
    gaps,
    todos,
    record: cloneProcessRecord(record),
  }

  if (!isProcessSnapshot(next)) {
    return {
      ok: false,
      message: `记录 ${record.code} 的快照未通过契约校验，无法导出。`,
    }
  }

  return {
    ok: true,
    snapshot: next,
  }
}

function normalizeRoleList(roles: readonly string[] | undefined): readonly string[] | undefined {
  if (!Array.isArray(roles)) return undefined
  const out: string[] = []
  for (const role of roles) {
    if (typeof role !== 'string') continue
    const trimmed = role.trim()
    if (trimmed.length > 0) {
      out.push(trimmed)
    }
  }
  return out.length > 0 ? out : undefined
}

export function validateExplicitStepRelations(
  stepCount: number,
  rawStepRelations: readonly WorkflowStepRelation[] | undefined,
): WorkflowValidationIssue[] {
  if (rawStepRelations === undefined) {
    return []
  }

  const issues: WorkflowValidationIssue[] = []
  if (!Array.isArray(rawStepRelations)) {
    issues.push({
      field: 'relations',
      code: 'INVALID_STEP_RELATIONS',
      message: '步骤关系数据格式无效，已阻止保存。',
    })
    return issues
  }

  const normalizedStepCount = Number.isInteger(stepCount) && stepCount >= 0 ? stepCount : 0
  if (rawStepRelations.length > normalizedStepCount) {
    issues.push({
      field: 'relations',
      code: 'EXCESS_STEP_RELATIONS',
      message: `步骤关系条目数（${rawStepRelations.length}）超过当前步骤数（${normalizedStepCount}），存在多余孤立关系，已阻止保存。`,
    })
  }

  const seenStepIds = new Set<string>()
  const reportedDuplicateIds = new Set<string>()
  const alignedIds: string[] = Array.from({ length: normalizedStepCount }, () => '')
  const usedAlignedIds = new Set<string>()
  const isSparse = rawStepRelations.length < normalizedStepCount
  const remaining: string[] = []

  for (let i = 0; i < rawStepRelations.length; i += 1) {
    const rel = rawStepRelations[i]
    if (!rel || typeof rel !== 'object') {
      issues.push({
        field: 'relations',
        code: 'INVALID_STEP_RELATION_ENTRY',
        itemIndex: i,
        message: `第 ${i + 1} 条步骤关系条目格式无效，已阻止保存。`,
      })
      continue
    }

    const rawId = rel.stepId
    if (typeof rawId !== 'string' || rawId.trim().length === 0) {
      issues.push({
        field: 'relations',
        code: 'INVALID_STEP_RELATION_ID',
        itemIndex: i,
        message: `第 ${i + 1} 条步骤关系缺少有效的步骤标识，已阻止保存。`,
      })
      continue
    }

    if (findForbiddenUnicode(rawId) !== null) {
      issues.push({
        field: 'relations',
        code: 'FORBIDDEN_UNICODE',
        itemIndex: i,
        message: `第 ${i + 1} 条步骤关系的步骤标识包含非法字符（NUL 或孤立 UTF-16 代理项），已阻止保存。`,
      })
      continue
    }

    if (seenStepIds.has(rawId)) {
      if (!reportedDuplicateIds.has(rawId)) {
        reportedDuplicateIds.add(rawId)
        issues.push({
          field: 'relations',
          code: 'DUPLICATE_STEP_RELATION_ID',
          stepId: rawId,
          itemIndex: i,
          message: `检测到重复步骤关系标识「${rawId}」，已阻止保存。`,
        })
      }
      continue
    }
    seenStepIds.add(rawId)

    if (isSparse) {
      const match = /^step-([1-9]\d*)$/.exec(rawId)
      if (match) {
        const targetIndex = Number(match[1]) - 1
        if (targetIndex < 0 || targetIndex >= normalizedStepCount) {
          issues.push({
            field: 'relations',
            code: 'OUT_OF_BOUNDS_STEP_RELATION_ID',
            stepId: rawId,
            itemIndex: i,
            message: `步骤关系标识「${rawId}」超出当前步骤数量（共 ${normalizedStepCount} 步），已阻止保存。`,
          })
          continue
        }
        if (alignedIds[targetIndex] === '') {
          alignedIds[targetIndex] = rawId
          usedAlignedIds.add(rawId)
        } else {
          remaining.push(rawId)
        }
      } else {
        remaining.push(rawId)
      }
    } else if (i < normalizedStepCount) {
      alignedIds[i] = rawId
      usedAlignedIds.add(rawId)
    }
  }

  let cursor = 0
  for (const candidate of remaining) {
    while (cursor < alignedIds.length && alignedIds[cursor] !== '') {
      cursor += 1
    }
    if (cursor >= alignedIds.length) break
    alignedIds[cursor] = candidate
    usedAlignedIds.add(candidate)
    cursor += 1
  }

  let fallbackSeq = 1
  for (let index = 0; index < alignedIds.length; index += 1) {
    if (alignedIds[index] !== '') continue
    let candidate = `step-${index + 1}`
    while (usedAlignedIds.has(candidate)) {
      candidate = `step-${fallbackSeq}`
      fallbackSeq += 1
    }
    alignedIds[index] = candidate
    usedAlignedIds.add(candidate)
  }

  const validStepIdSet = new Set<string>()
  for (const id of alignedIds) {
    if (id.length > 0) {
      validStepIdSet.add(id)
    }
  }

  const validateRoleListField = (
    roles: unknown,
    label: string,
    stepLabel: string,
    stepId: string | undefined,
    itemIndex: number,
  ) => {
    if (roles === undefined) return
    if (!Array.isArray(roles)) {
      issues.push({
        field: 'relations',
        code: 'INVALID_ROLE_LIST',
        ...(stepId !== undefined ? { stepId } : {}),
        itemIndex,
        message: `${stepLabel}的${label}列表格式无效，已阻止保存。`,
      })
      return
    }
    for (let j = 0; j < roles.length; j += 1) {
      const role = roles[j]
      if (typeof role !== 'string') {
        issues.push({
          field: 'relations',
          code: 'INVALID_ROLE_VALUE',
          ...(stepId !== undefined ? { stepId } : {}),
          itemIndex,
          message: `${stepLabel}的${label}包含非文本项，已阻止保存。`,
        })
        break
      }
      if (findForbiddenUnicode(role) !== null) {
        issues.push({
          field: 'relations',
          code: 'FORBIDDEN_UNICODE',
          ...(stepId !== undefined ? { stepId } : {}),
          itemIndex,
          message: `${stepLabel}的${label}包含非法字符（NUL 或孤立 UTF-16 代理项），已阻止保存。`,
        })
        break
      }
    }
  }

  for (let i = 0; i < rawStepRelations.length; i += 1) {
    const rel = rawStepRelations[i]
    if (!rel || typeof rel !== 'object') continue

    const hasValidSelfId =
      typeof rel.stepId === 'string' &&
      rel.stepId.trim().length > 0 &&
      findForbiddenUnicode(rel.stepId) === null
    const safeStepId = hasValidSelfId ? rel.stepId : undefined
    const stepLabel = safeStepId !== undefined ? `步骤「${safeStepId}」` : `第 ${i + 1} 条步骤关系`

    if (rel.dependsOnIds !== undefined) {
      if (!Array.isArray(rel.dependsOnIds)) {
        issues.push({
          field: 'relations',
          code: 'INVALID_DEPENDENCY_LIST',
          ...(safeStepId !== undefined ? { stepId: safeStepId } : {}),
          itemIndex: i,
          message: `${stepLabel}的前置依赖列表格式无效，已阻止保存。`,
        })
      } else {
        const seenDepsForStep = new Set<string>()
        const reportedDuplicateDeps = new Set<string>()
        for (let j = 0; j < rel.dependsOnIds.length; j += 1) {
          const depId = rel.dependsOnIds[j]
          if (typeof depId !== 'string' || depId.trim().length === 0) {
            issues.push({
              field: 'relations',
              code: 'INVALID_DEPENDENCY_ID',
              ...(safeStepId !== undefined ? { stepId: safeStepId } : {}),
              itemIndex: i,
              message: `${stepLabel}包含空白或无效的前置依赖标识，已阻止保存。`,
            })
          } else if (findForbiddenUnicode(depId) !== null) {
            issues.push({
              field: 'relations',
              code: 'FORBIDDEN_UNICODE',
              ...(safeStepId !== undefined ? { stepId: safeStepId } : {}),
              itemIndex: i,
              message: `${stepLabel}的前置依赖标识包含非法字符（NUL 或孤立 UTF-16 代理项），已阻止保存。`,
            })
          } else if (safeStepId !== undefined && depId === safeStepId) {
            issues.push({
              field: 'relations',
              code: 'SELF_DEPENDENCY',
              stepId: safeStepId,
              itemIndex: i,
              message: `${stepLabel}不能依赖自身（循环依赖），已阻止保存。`,
            })
          } else if (!validStepIdSet.has(depId)) {
            issues.push({
              field: 'relations',
              code: 'DANGLING_DEPENDENCY',
              ...(safeStepId !== undefined ? { stepId: safeStepId } : {}),
              itemIndex: i,
              message: `${stepLabel}依赖了不存在的步骤标识「${depId}」，已阻止保存。`,
            })
          } else if (seenDepsForStep.has(depId)) {
            if (!reportedDuplicateDeps.has(depId)) {
              reportedDuplicateDeps.add(depId)
              issues.push({
                field: 'relations',
                code: 'DUPLICATE_DEPENDENCY',
                ...(safeStepId !== undefined ? { stepId: safeStepId } : {}),
                itemIndex: i,
                message: `${stepLabel}包含重复的前置依赖标识「${depId}」，已阻止保存。`,
              })
            }
          } else {
            seenDepsForStep.add(depId)
          }
        }
      }
    }

    if (rel.retryOfStepId !== undefined) {
      if (typeof rel.retryOfStepId !== 'string' || rel.retryOfStepId.trim().length === 0) {
        issues.push({
          field: 'relations',
          code: 'INVALID_RETRY_OF_ID',
          ...(safeStepId !== undefined ? { stepId: safeStepId } : {}),
          itemIndex: i,
          message: `${stepLabel}的返工来源步骤标识为空或格式无效，已阻止保存。`,
        })
      } else if (findForbiddenUnicode(rel.retryOfStepId) !== null) {
        issues.push({
          field: 'relations',
          code: 'FORBIDDEN_UNICODE',
          ...(safeStepId !== undefined ? { stepId: safeStepId } : {}),
          itemIndex: i,
          message: `${stepLabel}的返工来源步骤标识包含非法字符（NUL 或孤立 UTF-16 代理项），已阻止保存。`,
        })
      } else if (safeStepId !== undefined && rel.retryOfStepId === safeStepId) {
        issues.push({
          field: 'relations',
          code: 'SELF_RETRY',
          stepId: safeStepId,
          itemIndex: i,
          message: `${stepLabel}的返工来源不能指向自身，已阻止保存。`,
        })
      } else if (!validStepIdSet.has(rel.retryOfStepId)) {
        issues.push({
          field: 'relations',
          code: 'DANGLING_RETRY_OF',
          ...(safeStepId !== undefined ? { stepId: safeStepId } : {}),
          itemIndex: i,
          message: `${stepLabel}引用了不存在的返工来源步骤标识「${rel.retryOfStepId}」，已阻止保存。`,
        })
      }
    }

    if (rel.retryReason !== undefined) {
      if (typeof rel.retryReason !== 'string') {
        issues.push({
          field: 'relations',
          code: 'INVALID_RETRY_REASON',
          ...(safeStepId !== undefined ? { stepId: safeStepId } : {}),
          itemIndex: i,
          message: `${stepLabel}的返工原因格式无效，已阻止保存。`,
        })
      } else if (findForbiddenUnicode(rel.retryReason) !== null) {
        issues.push({
          field: 'relations',
          code: 'FORBIDDEN_UNICODE',
          ...(safeStepId !== undefined ? { stepId: safeStepId } : {}),
          itemIndex: i,
          message: `${stepLabel}的返工原因包含非法字符（NUL 或孤立 UTF-16 代理项），已阻止保存。`,
        })
      }
    }

    validateRoleListField(rel.inputRoles, '输入角色', stepLabel, safeStepId, i)
    validateRoleListField(rel.outputRoles, '产出角色', stepLabel, safeStepId, i)
  }

  return issues
}

export function hasAuthoritativeStepRelationSemantics(
  relations: readonly WorkflowStepRelation[],
): boolean {
  for (let i = 0; i < relations.length; i += 1) {
    const rel = relations[i]
    if (!rel) continue
    if (rel.stepId !== `step-${i + 1}`) return true
    if (rel.optional === true) return true
    if (Array.isArray(rel.dependsOnIds) && rel.dependsOnIds.length > 0) return true
    if (rel.retryOfStepId !== undefined) return true
    if (rel.retryReason !== undefined) return true
    if (Array.isArray(rel.inputRoles) && rel.inputRoles.length > 0) return true
    if (Array.isArray(rel.outputRoles) && rel.outputRoles.length > 0) return true
  }
  return false
}

export function canCarryOverStepRelations(
  prevSteps: readonly Pick<ProcessStep, 'action' | 'records' | OptionalStepField>[],
  nextSteps: readonly Pick<ProcessStep, 'action' | 'records' | OptionalStepField>[],
): boolean {
  if (prevSteps.length !== nextSteps.length) return false

  const actionCounts = new Map<string, number>()
  for (let i = 0; i < prevSteps.length; i += 1) {
    const prevStep = prevSteps[i]
    if (!prevStep) return false
    const trimmed = prevStep.action.trim()
    actionCounts.set(trimmed, (actionCounts.get(trimmed) ?? 0) + 1)
  }

  for (let i = 0; i < prevSteps.length; i += 1) {
    const prevStep = prevSteps[i]
    const nextStep = nextSteps[i]
    if (!prevStep || !nextStep) return false
    const prevAction = prevStep.action.trim()
    const nextAction = nextStep.action.trim()
    if (prevAction !== nextAction) return false
    if ((actionCounts.get(prevAction) ?? 0) > 1) {
      if (!areStringArraysEqual(prevStep.records, nextStep.records, false)) {
        return false
      }
      for (const key of OPTIONAL_STEP_FIELDS) {
        if (normalizeOptionalText(prevStep[key]) !== normalizeOptionalText(nextStep[key])) {
          return false
        }
      }
    }
  }

  return true
}

export function buildMissingStepRelationsIdentityIssue(
  version: number,
): WorkflowValidationIssue {
  return {
    field: 'relations',
    code: MISSING_STEP_RELATIONS_IDENTITY_CODE,
    message: `工作流已更新至 v${version} 但缺少步骤关系（stepRelations），且步骤顺序、数量或动作已变化，无法可靠沿用旧版步骤依赖；已阻止保存与方法提取，请等待包含显式步骤关系的快照后再操作。`,
  }
}

export function normalizeStepRelations(
  steps: readonly Pick<EditableWorkflowStep, 'id'>[],
  relations?: readonly WorkflowStepRelation[] | undefined,
): WorkflowStepRelation[] {
  const stepIdSet = new Set<string>()
  for (const step of steps) {
    stepIdSet.add(step.id)
  }

  const byStepId = new Map<string, WorkflowStepRelation>()
  if (Array.isArray(relations)) {
    for (const rel of relations) {
      if (!rel || typeof rel !== 'object') continue
      if (typeof rel.stepId !== 'string' || !stepIdSet.has(rel.stepId)) continue
      const existing = byStepId.get(rel.stepId)
      if (!existing) {
        byStepId.set(rel.stepId, rel)
      } else {
        const existingDeps = Array.isArray(existing.dependsOnIds) ? existing.dependsOnIds : []
        const nextDeps = Array.isArray(rel.dependsOnIds) ? rel.dependsOnIds : []
        byStepId.set(rel.stepId, {
          ...existing,
          ...rel,
          dependsOnIds: [...existingDeps, ...nextDeps],
        })
      }
    }
  }

  return steps.map((step) => {
    const rel = byStepId.get(step.id)
    const uniqueDeps: string[] = []
    if (Array.isArray(rel?.dependsOnIds)) {
      const seen = new Set<string>()
      for (const depId of rel.dependsOnIds) {
        if (typeof depId !== 'string' || !stepIdSet.has(depId) || seen.has(depId)) continue
        seen.add(depId)
        uniqueDeps.push(depId)
      }
    }

    const validRetryOf =
      typeof rel?.retryOfStepId === 'string' &&
      rel.retryOfStepId !== step.id &&
      stepIdSet.has(rel.retryOfStepId)
        ? rel.retryOfStepId
        : undefined
    const validRetryReason =
      validRetryOf !== undefined && typeof rel?.retryReason === 'string'
        ? normalizeOptionalText(rel.retryReason)
        : undefined
    const inputRoles = normalizeRoleList(rel?.inputRoles)
    const outputRoles = normalizeRoleList(rel?.outputRoles)

    return {
      stepId: step.id,
      optional: Boolean(rel?.optional),
      dependsOnIds: uniqueDeps,
      ...(validRetryOf !== undefined ? { retryOfStepId: validRetryOf } : {}),
      ...(validRetryReason !== undefined ? { retryReason: validRetryReason } : {}),
      ...(inputRoles !== undefined ? { inputRoles } : {}),
      ...(outputRoles !== undefined ? { outputRoles } : {}),
    }
  })
}

function areStringSetsEqual(a: readonly string[], b: readonly string[]): boolean {
  const setA = new Set(a)
  const setB = new Set(b)
  if (setA.size !== setB.size) return false
  for (const item of setA) {
    if (!setB.has(item)) return false
  }
  return true
}

export function areStepRelationsEqual(
  a: readonly WorkflowStepRelation[],
  b: readonly WorkflowStepRelation[],
): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]
    const right = b[i]
    if (!left || !right) return false
    if (left.stepId !== right.stepId) return false
    if (Boolean(left.optional) !== Boolean(right.optional)) return false
    if (
      !areStringSetsEqual(
        Array.isArray(left.dependsOnIds) ? left.dependsOnIds : [],
        Array.isArray(right.dependsOnIds) ? right.dependsOnIds : [],
      )
    ) {
      return false
    }
    if ((left.retryOfStepId ?? '') !== (right.retryOfStepId ?? '')) return false
    if (normalizeOptionalText(left.retryReason) !== normalizeOptionalText(right.retryReason)) {
      return false
    }
    if (
      !areStringArraysEqual(
        normalizeRoleList(left.inputRoles) ?? [],
        normalizeRoleList(right.inputRoles) ?? [],
        true,
      )
    ) {
      return false
    }
    if (
      !areStringArraysEqual(
        normalizeRoleList(left.outputRoles) ?? [],
        normalizeRoleList(right.outputRoles) ?? [],
        true,
      )
    ) {
      return false
    }
  }
  return true
}

// Iterative Kahn topological sort (O(V + E), zero recursion -> safe for 12,000+ steps).
// Strictly ignores retryOfStepId so rework provenance is never conflated with execution dependency.
export function detectStepDependencyCycle(
  stepIds: readonly string[],
  relations: readonly WorkflowStepRelation[],
): StepDependencyCycleCheck {
  const uniqueStepIds: string[] = []
  const nodeSet = new Set<string>()
  const inDegree = new Map<string, number>()
  const dependents = new Map<string, string[]>()
  const dependencies = new Map<string, string[]>()

  for (let i = 0; i < stepIds.length; i += 1) {
    const id = stepIds[i]
    if (id === undefined || nodeSet.has(id)) continue
    nodeSet.add(id)
    uniqueStepIds.push(id)
    inDegree.set(id, 0)
    dependents.set(id, [])
    dependencies.set(id, [])
  }

  const seenDepsByStep = new Map<string, Set<string>>()
  for (let i = 0; i < relations.length; i += 1) {
    const rel = relations[i]
    if (!rel || !nodeSet.has(rel.stepId) || !rel.dependsOnIds) continue
    let seenDeps = seenDepsByStep.get(rel.stepId)
    if (!seenDeps) {
      seenDeps = new Set<string>()
      seenDepsByStep.set(rel.stepId, seenDeps)
    }
    const depList = dependencies.get(rel.stepId)!
    for (let j = 0; j < rel.dependsOnIds.length; j += 1) {
      const depId = rel.dependsOnIds[j]
      if (depId === undefined || !nodeSet.has(depId) || seenDeps.has(depId)) continue
      seenDeps.add(depId)
      dependents.get(depId)!.push(rel.stepId)
      depList.push(depId)
      inDegree.set(rel.stepId, (inDegree.get(rel.stepId) ?? 0) + 1)
    }
  }

  const queue: string[] = []
  for (let i = 0; i < uniqueStepIds.length; i += 1) {
    const id = uniqueStepIds[i]!
    if ((inDegree.get(id) ?? 0) === 0) {
      queue.push(id)
    }
  }

  let head = 0
  let visitedCount = 0
  while (head < queue.length) {
    const current = queue[head]!
    head += 1
    visitedCount += 1
    const children = dependents.get(current)
    if (!children) continue
    for (let i = 0; i < children.length; i += 1) {
      const childId = children[i]!
      const nextDeg = (inDegree.get(childId) ?? 0) - 1
      inDegree.set(childId, nextDeg)
      if (nextDeg === 0) {
        queue.push(childId)
      }
    }
  }

  if (visitedCount === uniqueStepIds.length) {
    return {
      hasCycle: false,
      cycleStepIds: [],
    }
  }

  // Reverse Kahn peel removes non-cycle downstream tails so cycleStepIds reports cycle core nodes.
  const remainingSet = new Set<string>()
  for (let i = 0; i < uniqueStepIds.length; i += 1) {
    const id = uniqueStepIds[i]!
    if ((inDegree.get(id) ?? 0) > 0) {
      remainingSet.add(id)
    }
  }

  const outDegree = new Map<string, number>()
  const reverseQueue: string[] = []
  for (const id of remainingSet) {
    const children = dependents.get(id) ?? []
    let count = 0
    for (let i = 0; i < children.length; i += 1) {
      if (remainingSet.has(children[i]!)) {
        count += 1
      }
    }
    outDegree.set(id, count)
    if (count === 0) {
      reverseQueue.push(id)
    }
  }

  let revHead = 0
  while (revHead < reverseQueue.length) {
    const current = reverseQueue[revHead]!
    revHead += 1
    remainingSet.delete(current)
    const parents = dependencies.get(current)
    if (!parents) continue
    for (let i = 0; i < parents.length; i += 1) {
      const parentId = parents[i]!
      if (!remainingSet.has(parentId)) continue
      const nextOut = (outDegree.get(parentId) ?? 0) - 1
      outDegree.set(parentId, nextOut)
      if (nextOut === 0) {
        reverseQueue.push(parentId)
      }
    }
  }

  const cycleStepIds: string[] = []
  for (let i = 0; i < uniqueStepIds.length; i += 1) {
    const id = uniqueStepIds[i]!
    if (remainingSet.has(id)) {
      cycleStepIds.push(id)
    }
  }

  return {
    hasCycle: true,
    cycleStepIds,
  }
}

export function wouldCreateDependencyCycle(
  stepIds: readonly string[],
  relations: readonly WorkflowStepRelation[],
  targetStepId: string,
  candidateDepId: string,
): boolean {
  if (targetStepId === candidateDepId) {
    return true
  }

  let foundTarget = false
  const nextRelations: WorkflowStepRelation[] = relations.map((rel) => {
    if (rel.stepId !== targetStepId) return rel
    foundTarget = true
    const currentDeps = rel.dependsOnIds ?? []
    if (currentDeps.includes(candidateDepId)) return rel
    return {
      ...rel,
      dependsOnIds: [...currentDeps, candidateDepId],
    }
  })

  if (!foundTarget) {
    nextRelations.push({
      stepId: targetStepId,
      dependsOnIds: [candidateDepId],
    })
  }

  return detectStepDependencyCycle(stepIds, nextRelations).hasCycle
}

export function computeStepDeletionImpact(
  stepId: string,
  steps: readonly EditableWorkflowStep[],
  relations: readonly WorkflowStepRelation[],
  records: readonly ProcessRecord[],
): StepDeletionImpact {
  const depsByStep = new Map<string, Set<string>>()
  const retryByStep = new Map<string, string>()

  for (const rel of relations) {
    if (rel.dependsOnIds !== undefined) {
      let set = depsByStep.get(rel.stepId)
      if (!set) {
        set = new Set<string>()
        depsByStep.set(rel.stepId, set)
      }
      for (const depId of rel.dependsOnIds) {
        set.add(depId)
      }
    }
    if (rel.retryOfStepId !== undefined) {
      retryByStep.set(rel.stepId, rel.retryOfStepId)
    }
  }

  const dependentSteps: { readonly stepId: string, readonly stepIndex: number, readonly action: string }[] = []
  const reworkSteps: { readonly stepId: string, readonly stepIndex: number, readonly action: string }[] = []

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]
    if (!step || step.id === stepId) continue
    if (depsByStep.get(step.id)?.has(stepId)) {
      dependentSteps.push({
        stepId: step.id,
        stepIndex: i,
        action: step.action,
      })
    }
    if (retryByStep.get(step.id) === stepId) {
      reworkSteps.push({
        stepId: step.id,
        stepIndex: i,
        action: step.action,
      })
    }
  }

  const unreferencedRecordCodes = computeUnreferencedAfterStepRemoval(records, steps, stepId)

  return {
    dependentSteps,
    reworkSteps,
    unreferencedRecordCodes,
  }
}

export function createReworkStep(
  originalStep: EditableWorkflowStep,
  existingSteps: readonly Pick<EditableWorkflowStep, 'id'>[],
): ReworkStepCreation {
  const existingIds = new Set<string>([originalStep.id])
  for (const step of existingSteps) {
    existingIds.add(step.id)
  }

  let suffix = 1
  let newId = `${originalStep.id}-rework-${suffix}`
  while (existingIds.has(newId)) {
    suffix += 1
    newId = `${originalStep.id}-rework-${suffix}`
  }

  const inputHint = normalizeOptionalText(originalStep.input)
  const parametersHint = normalizeOptionalText(originalStep.parameters)
  const baseAction = originalStep.action.trim().length > 0 ? originalStep.action.trim() : originalStep.action

  const step: EditableWorkflowStep = {
    id: newId,
    action: `${baseAction}（返工重试）`,
    state: 'planned',
    records: [],
    ...(inputHint !== undefined ? { input: inputHint } : {}),
    ...(parametersHint !== undefined ? { parameters: parametersHint } : {}),
  }

  const relation: WorkflowStepRelation = {
    stepId: step.id,
    optional: false,
    dependsOnIds: [],
    retryOfStepId: originalStep.id,
  }

  return { step, relation }
}

export function removeStepAndCleanRelations(
  stepId: string,
  steps: readonly EditableWorkflowStep[],
  relations: readonly WorkflowStepRelation[],
): RemoveStepAndCleanRelationsResult {
  const nextSteps = steps.filter((step) => step.id !== stepId)
  const remainingIds = new Set<string>(nextSteps.map((step) => step.id))

  const cleanedRaw: WorkflowStepRelation[] = []
  for (const rel of relations) {
    if (rel.stepId === stepId || !remainingIds.has(rel.stepId)) continue
    const cleanedDeps =
      rel.dependsOnIds !== undefined
        ? rel.dependsOnIds.filter((depId) => depId !== stepId && remainingIds.has(depId))
        : undefined
    const keptRetryOf =
      rel.retryOfStepId !== undefined &&
      rel.retryOfStepId !== stepId &&
      remainingIds.has(rel.retryOfStepId)
        ? rel.retryOfStepId
        : undefined
    const keptRetryReason =
      keptRetryOf !== undefined && rel.retryReason !== undefined ? rel.retryReason : undefined

    cleanedRaw.push({
      stepId: rel.stepId,
      ...(rel.optional !== undefined ? { optional: rel.optional } : {}),
      ...(cleanedDeps !== undefined ? { dependsOnIds: cleanedDeps } : {}),
      ...(keptRetryOf !== undefined ? { retryOfStepId: keptRetryOf } : {}),
      ...(keptRetryReason !== undefined ? { retryReason: keptRetryReason } : {}),
      ...(rel.inputRoles !== undefined ? { inputRoles: [...rel.inputRoles] } : {}),
      ...(rel.outputRoles !== undefined ? { outputRoles: [...rel.outputRoles] } : {}),
    })
  }

  return {
    steps: nextSteps,
    relations: cleanedRaw,
  }
}

export function summarizeWorkflowGraph(
  steps: readonly Pick<EditableWorkflowStep, 'id' | 'state'>[],
  relations: readonly WorkflowStepRelation[],
): WorkflowGraphSummary {
  const normalized = normalizeStepRelations(steps, relations)
  const relByStep = new Map<string, WorkflowStepRelation>()
  const depsSetByStep = new Map<string, Set<string>>()
  const childrenByParent = new Map<string, string[]>()

  for (const rel of normalized) {
    relByStep.set(rel.stepId, rel)
    const depSet = new Set(rel.dependsOnIds ?? [])
    depsSetByStep.set(rel.stepId, depSet)
    for (const depId of depSet) {
      let children = childrenByParent.get(depId)
      if (!children) {
        children = []
        childrenByParent.set(depId, children)
      }
      children.push(rel.stepId)
    }
  }

  const convergenceStepIds: string[] = []
  const abortedStepIds: string[] = []
  const reworkStepIds: string[] = []
  const optionalStepIds: string[] = []
  const nonReworkRoots: string[] = []

  for (const step of steps) {
    const rel = relByStep.get(step.id)
    const deps = rel?.dependsOnIds ?? []
    const isRework = rel?.retryOfStepId !== undefined

    if (deps.length >= 2) {
      convergenceStepIds.push(step.id)
    }
    if (step.state === 'aborted') {
      abortedStepIds.push(step.id)
    }
    if (isRework) {
      reworkStepIds.push(step.id)
    }
    if (rel?.optional === true) {
      optionalStepIds.push(step.id)
    }
    if (deps.length === 0 && !isRework) {
      nonReworkRoots.push(step.id)
    }
  }

  const parallelSet = new Set<string>()
  if (nonReworkRoots.length >= 2) {
    for (const rootId of nonReworkRoots) {
      parallelSet.add(rootId)
    }
  }

  for (const children of childrenByParent.values()) {
    const nonReworkChildren = children.filter(
      (childId) => relByStep.get(childId)?.retryOfStepId === undefined,
    )
    if (nonReworkChildren.length < 2) continue
    for (let i = 0; i < nonReworkChildren.length; i += 1) {
      const firstId = nonReworkChildren[i]!
      const firstDeps = depsSetByStep.get(firstId)
      for (let j = i + 1; j < nonReworkChildren.length; j += 1) {
        const secondId = nonReworkChildren[j]!
        const secondDeps = depsSetByStep.get(secondId)
        const interdependent =
          Boolean(firstDeps?.has(secondId)) || Boolean(secondDeps?.has(firstId))
        if (!interdependent) {
          parallelSet.add(firstId)
          parallelSet.add(secondId)
        }
      }
    }
  }

  const parallelBranchStepIds: string[] = []
  for (const step of steps) {
    if (parallelSet.has(step.id)) {
      parallelBranchStepIds.push(step.id)
    }
  }

  return {
    parallelBranchStepIds,
    convergenceStepIds,
    abortedStepIds,
    reworkStepIds,
    optionalStepIds,
  }
}
