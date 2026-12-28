import type { Execution, RecordKind } from '../../../../contracts/records.ts'
import {
  EXECUTION_LABELS,
  FILING_LABELS,
  FOLDER_KIND_LABELS,
  RECORD_KIND_LABELS,
  deduplicateRecordsById,
  findForbiddenUnicode,
  getRecordActiveFolders,
} from './library-state.ts'
import type { FilingState, FolderKind, LibraryFolderItem, LibraryRecordItem } from './types.ts'

export type SmartViewConditionKind =
  | 'folder'
  | 'project'
  | 'series'
  | 'tag'
  | 'record_kind'
  | 'execution'
  | 'filing'
  | 'field_range'
  | 'field_equals'
  | 'unit'
  | 'sample'
  | 'detection_state'
  | 'text_query'
  | 'date_range'

export type SmartViewConditionRole = 'attribution' | 'result_threshold' | 'scope'

export type SmartViewConditionNumericRange = {
  min?: number | undefined
  max?: number | undefined
  minExclusive?: boolean | undefined
  maxExclusive?: boolean | undefined
  unit?: string | undefined
}

export type SmartViewCondition = {
  id: string
  kind: SmartViewConditionKind
  fieldKey?: string | undefined
  label: string
  value: string
  explanation?: string | undefined
  role: SmartViewConditionRole
  targetId?: string | undefined
  removable?: boolean | undefined
  numericRange?: SmartViewConditionNumericRange | undefined
  expectedValues?: readonly string[] | undefined
}

export type SmartViewPresentation = 'table' | 'cards'

export type SmartViewItem = {
  id: string
  label: string
  version: number
  query?: string | undefined
  mode?: 'smart' | 'literal' | undefined
  conditions: readonly SmartViewCondition[]
  pinned?: boolean | undefined
  visibleColumnKeys?: readonly string[] | undefined
  showCommonColumns?: boolean | undefined
  defaultPresentation?: SmartViewPresentation | undefined
  removed?: boolean | undefined
}

export type LibraryFieldValueStatus =
  | 'confirmed'
  | 'planned'
  | 'disputed'
  | 'pending'
  | 'missing'
  | 'not_detected'
  | 'below_loq'

export type LibraryRecordFieldCell = {
  key: string
  label: string
  value: string | null
  unit?: string | undefined
  status?: LibraryFieldValueStatus | undefined
  rawExpression?: string | undefined
  note?: string | undefined
}

export type ExperimentTableColumnDef = {
  key: string
  label: string
  unit?: string | undefined
  alwaysVisible?: boolean | undefined
}

export type SmartViewDepartureNotice = {
  recordId: string
  recordCode?: string | undefined
  recordTitle: string
  viewId: string
  viewLabel: string
  unmetConditionLabels: readonly string[]
  reason: string
  seq?: number | undefined
}

// Structurally forbids carrying any field value, numeric threshold, unit, or detection state.
export type CreateRecordFromSmartViewCommand = {
  viewId: string
  viewVersion: number
  folderIds: readonly string[]
  recordKind?: RecordKind | undefined
}

export type SmartViewMutationCommand =
  | {
      action: 'pin'
      id: string
      baseVersion: number
      pinned: boolean
    }
  | {
      action: 'remove_condition'
      id: string
      baseVersion: number
      conditionId: string
    }
  | {
      action: 'update_columns'
      id: string
      baseVersion: number
      visibleColumnKeys: readonly string[]
      showCommonColumns: boolean
    }

export type SuggestedAttributionItem =
  | {
      kind: 'folder'
      conditionId: string
      conditionKind: FolderKind
      folderId: string
      folderKind: FolderKind
      label: string
      defaultSelected: true
    }
  | {
      kind: 'record_kind'
      conditionId: string
      recordKind: RecordKind
      label: string
      defaultSelected: true
    }

export type AmbiguousAttributionSkipped = {
  conditionIds: readonly string[]
  kind: FolderKind | 'record_kind'
  labels: readonly string[]
  reason: string
}

export type NewRecordAttributionPreview = {
  viewId: string
  viewLabel: string
  viewVersion: number
  suggestedAttributions: readonly SuggestedAttributionItem[]
  ambiguousSkipped: readonly AmbiguousAttributionSkipped[]
  excludedResultThresholds: readonly SmartViewCondition[]
  nonAttributionScopeConditions: readonly SmartViewCondition[]
}

export type FieldBadgeTone = 'neutral' | 'confirmed' | 'warning' | 'info' | 'danger' | 'muted'

export type FormattedFieldCellDisplay = {
  text: string
  rawText: string
  status: LibraryFieldValueStatus
  statusLabel: string
  showStatusBadge: boolean
  badgeTone: FieldBadgeTone
  isExplicitZero: boolean
  isMissing: boolean
  canonicalSignature: string
}

export type ResolvedTableCellDisplay = FormattedFieldCellDisplay & {
  isDuplicateKeyAmbiguous: boolean
  duplicateCount: number
  note?: string | undefined
}

export type ClassifiedExperimentColumn = ExperimentTableColumnDef & {
  role: 'difference' | 'common'
  distinctSignatureCount: number
  commonValueSummary?: string | undefined
  hasDisputed: boolean
  hasPlanned: boolean
  hasMissing: boolean
  hasPending?: boolean | undefined
  hasDuplicateKeyAmbiguity?: boolean | undefined
}

export type ClassifiedExperimentColumnsResult = {
  allColumns: readonly ClassifiedExperimentColumn[]
  differenceColumns: readonly ClassifiedExperimentColumn[]
  commonColumns: readonly ClassifiedExperimentColumn[]
}

export type SmartViewConditionCheckResult = {
  condition: SmartViewCondition
  matched: boolean
  reason?: string | undefined
}

export type SmartViewRecordEvaluation = {
  matches: boolean
  unmetConditions: readonly SmartViewCondition[]
  unmetConditionLabels: readonly string[]
  reasons: readonly string[]
  checks: readonly SmartViewConditionCheckResult[]
}

export type SmartViewDepartureExplanation = {
  unmetConditionLabels: readonly string[]
  reason: string
}

export type SmartViewMutationReceiptBaseline = {
  label?: string | undefined
  conditionIds?: readonly string[] | undefined
  conditions?: readonly SmartViewCondition[] | undefined
  pinned?: boolean | undefined
  visibleColumnKeys?: readonly string[] | undefined
  showCommonColumns?: boolean | undefined
}

export type SmartViewMutationReceiptValidationResult =
  | { ok: true; smartView: SmartViewItem | null }
  | { ok: false; code: 'INVALID_RECEIPT'; message: string }

export const ALLOWED_SMART_VIEW_ERROR_CODES = [
  'VERSION_CONFLICT',
  'STALE_PREVIEW',
  'INVALID_RECEIPT',
  'NOT_FOUND',
  'FORBIDDEN',
  'SESSION_EXPIRED',
  'INVALID_INPUT',
  'RATE_LIMITED',
  'NETWORK_INTERRUPTED',
  'TEMPORARY_FAILURE',
  'UNKNOWN_FAILURE',
] as const

export type SmartViewErrorCode = (typeof ALLOWED_SMART_VIEW_ERROR_CODES)[number]

export const SMART_VIEW_INVALID_RECEIPT_MESSAGE =
  '智能视图操作返回结果与预期目标、版本或状态不一致，未确认生效，请刷新后核对。'

export const SMART_VIEW_ERROR_MESSAGES: Readonly<Record<SmartViewErrorCode, string>> = {
  VERSION_CONFLICT: '智能视图版本已在其他位置更新，请刷新智能视图后重新确认操作。',
  STALE_PREVIEW: '智能视图条件或关联归属已发生变化，请刷新后重新确认操作。',
  INVALID_RECEIPT: SMART_VIEW_INVALID_RECEIPT_MESSAGE,
  NOT_FOUND: '未找到对应的智能视图或条件，可能已被移除，请刷新后查看。',
  FORBIDDEN: '当前账号无权修改该智能视图，请确认已登录正确空间。',
  SESSION_EXPIRED: '当前登录会话已失效，请重新登录后再执行智能视图操作。',
  INVALID_INPUT: '智能视图参数或版本基线不符合要求，请刷新后重试。',
  RATE_LIMITED: '智能视图操作过于频繁，请稍候片刻后再试。',
  NETWORK_INTERRUPTED: '网络连接中断，智能视图变更尚未提交，恢复连接后可重试。',
  TEMPORARY_FAILURE: '智能视图服务暂时不可用，请稍后重试。',
  UNKNOWN_FAILURE: '智能视图操作未完成，请稍后重试；现有实验记录不会受到影响。',
}

export const SMART_VIEW_CONDITION_ROLE_LABELS: Readonly<Record<SmartViewConditionRole, string>> = {
  attribution: '归属条件',
  result_threshold: '结果阈值（新建不继承）',
  scope: '范围条件',
}

export const FIELD_STATUS_LABELS: Readonly<Record<LibraryFieldValueStatus, string>> = {
  confirmed: '已确认',
  planned: '计划',
  disputed: '争议',
  pending: '待核对',
  missing: '未记录',
  not_detected: '未检出',
  below_loq: '低于定量限',
}

const VALID_CONDITION_KINDS: ReadonlySet<string> = new Set<SmartViewConditionKind>([
  'folder',
  'project',
  'series',
  'tag',
  'record_kind',
  'execution',
  'filing',
  'field_range',
  'field_equals',
  'unit',
  'sample',
  'detection_state',
  'text_query',
  'date_range',
])

const VALID_CONDITION_ROLES: ReadonlySet<string> = new Set<SmartViewConditionRole>([
  'attribution',
  'result_threshold',
  'scope',
])

export const RESULT_THRESHOLD_CONDITION_KINDS: ReadonlySet<SmartViewConditionKind> = new Set([
  'field_range',
  'field_equals',
  'unit',
  'detection_state',
])

const FOLDER_CONDITION_KINDS: ReadonlySet<SmartViewConditionKind> = new Set([
  'folder',
  'project',
  'series',
  'tag',
])

const NON_ATTRIBUTION_SCOPE_CONDITION_KINDS: ReadonlySet<SmartViewConditionKind> = new Set([
  'text_query',
  'date_range',
  'execution',
  'filing',
  'sample',
])

const VALID_RECORD_KINDS: readonly RecordKind[] = [
  'experiment',
  'observation',
  'measurement',
  'discussion',
  'plan',
  'todo',
  'note',
  'reservation',
]

const VALID_EXECUTIONS: readonly Execution[] = [
  'draft',
  'planned',
  'running',
  'ended',
  'aborted',
  'cancelled',
]

const VALID_FILINGS: readonly FilingState[] = ['unfiled', 'partial', 'archived']

const VALID_FIELD_STATUSES: readonly LibraryFieldValueStatus[] = [
  'confirmed',
  'planned',
  'disputed',
  'pending',
  'missing',
  'not_detected',
  'below_loq',
]

const EXPLICIT_ZERO_RE = /^[+-]?0+(?:\.0+)?(?:[eE][+-]?\d+)?$/
const EXACT_DECIMAL_RE = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/
const MAX_DECIMAL_SIG_DIGITS = 200
const MAX_DECIMAL_EXPONENT_ABS = 10_000
const NUM_CAPTURE = '([+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?)'
const RANGE_BETWEEN_RE = new RegExp(`^${NUM_CAPTURE}\\s*(?:~|\\.\\.|至|到)\\s*${NUM_CAPTURE}$`)
const RANGE_GTE_RE = new RegExp(`^(?:>=|≥)\\s*${NUM_CAPTURE}$`)
const RANGE_GT_RE = new RegExp(`^>\\s*${NUM_CAPTURE}$`)
const RANGE_LTE_RE = new RegExp(`^(?:<=|≤)\\s*${NUM_CAPTURE}$`)
const RANGE_LT_RE = new RegExp(`^<\\s*${NUM_CAPTURE}$`)
const LOOKS_LIKE_NUMERIC_RANGE_RE = /[<>≤≥~]|(?:\.\.)|\d/
const SAMPLE_ID_DELIMITERS_RE = /[,，;；、\r\n]+/

const NON_MEASURED_RECORD_KINDS: ReadonlySet<RecordKind> = new Set([
  'plan',
  'discussion',
  'reservation',
  'todo',
])

const NON_MEASURED_RECORD_EXECUTIONS: ReadonlySet<Execution> = new Set([
  'planned',
  'draft',
  'cancelled',
])

type ExactDecimal = {
  readonly sign: -1 | 0 | 1
  readonly mantissa: bigint
  readonly digitLength: number
  readonly scale: number
}

function normalizeText(value: string): string {
  return value.replace(/\u2212/g, '-').trim().toLowerCase()
}

// Case-sensitive unit normalization: mV !== MV, mM !== MM, m !== M, pA !== Pa, ms !== mS.
export function normalizeUnit(unit: string): string {
  return unit.replace(/\u2212/g, '-').trim().replace(/[ \t]+/g, ' ')
}

// Exact arbitrary-precision decimal parser (never routes through IEEE-754 Number() rounding/underflow).
// Keeps 2.5 === 2.50, while strictly distinguishing 1e-400 !== 0 and 9007199254740993 !== 9007199254740992.
function parseExactDecimal(raw: string): ExactDecimal | null {
  const normalized = raw.replace(/\u2212/g, '-').trim()
  const match = EXACT_DECIMAL_RE.exec(normalized)
  if (!match) return null

  const signToken = match[1] ?? ''
  const intPart = match[2] ?? ''
  const fracPart = match[3] ?? match[4] ?? ''
  const expPart = match[5]

  const allDigits = intPart + fracPart
  let firstNonZero = 0
  while (firstNonZero < allDigits.length && allDigits.charCodeAt(firstNonZero) === 0x30) {
    firstNonZero += 1
  }
  if (firstNonZero === allDigits.length) {
    return { sign: 0, mantissa: 0n, digitLength: 1, scale: 0 }
  }

  let lastNonZero = allDigits.length - 1
  while (lastNonZero > firstNonZero && allDigits.charCodeAt(lastNonZero) === 0x30) {
    lastNonZero -= 1
  }

  const sigDigits = allDigits.slice(firstNonZero, lastNonZero + 1)
  if (sigDigits.length > MAX_DECIMAL_SIG_DIGITS) {
    return null
  }
  const trailingZeros = allDigits.length - 1 - lastNonZero

  let exp = 0
  if (expPart !== undefined) {
    let expSign = 1
    let expBody = expPart
    if (expBody.charCodeAt(0) === 0x2d) {
      expSign = -1
      expBody = expBody.slice(1)
    } else if (expBody.charCodeAt(0) === 0x2b) {
      expBody = expBody.slice(1)
    }
    let expFirstNonZero = 0
    while (expFirstNonZero < expBody.length && expBody.charCodeAt(expFirstNonZero) === 0x30) {
      expFirstNonZero += 1
    }
    const expDigits = expBody.slice(expFirstNonZero)
    if (expDigits.length > 6) {
      return null
    }
    if (expDigits.length > 0) {
      const expMag = Number(expDigits)
      if (!Number.isSafeInteger(expMag) || expMag > MAX_DECIMAL_EXPONENT_ABS) {
        return null
      }
      exp = expSign * expMag
    }
  }

  const scale = exp - fracPart.length + trailingZeros
  if (Math.abs(scale) > MAX_DECIMAL_EXPONENT_ABS + MAX_DECIMAL_SIG_DIGITS) {
    return null
  }

  return {
    sign: signToken === '-' ? -1 : 1,
    mantissa: BigInt(sigDigits),
    digitLength: sigDigits.length,
    scale,
  }
}

function parseExactDecimalBound(bound: number): ExactDecimal | null {
  if (typeof bound !== 'number' || !Number.isFinite(bound)) return null
  // Reject JS numbers above MAX_SAFE_INTEGER whose integer precision is already lost in IEEE-754.
  if (Math.abs(bound) > Number.MAX_SAFE_INTEGER) return null
  return parseExactDecimal(String(bound))
}

function compareExactDecimals(a: ExactDecimal, b: ExactDecimal): -1 | 0 | 1 {
  if (a.sign !== b.sign) {
    return a.sign < b.sign ? -1 : 1
  }
  if (a.sign === 0) return 0

  // Compare order of magnitude first in O(1) without constructing large powers of 10.
  const magA = a.digitLength + a.scale
  const magB = b.digitLength + b.scale
  if (magA !== magB) {
    const absCmp = magA < magB ? -1 : 1
    return a.sign > 0 ? absCmp : (absCmp === -1 ? 1 : -1)
  }

  // Same order of magnitude -> |a.scale - b.scale| <= max(digitLength) <= MAX_DECIMAL_SIG_DIGITS.
  let left = a.mantissa
  let right = b.mantissa
  if (a.scale > b.scale) {
    left *= 10n ** BigInt(a.scale - b.scale)
  } else if (b.scale > a.scale) {
    right *= 10n ** BigInt(b.scale - a.scale)
  }

  if (left === right) return 0
  const absCmp = left < right ? -1 : 1
  return a.sign > 0 ? absCmp : (absCmp === -1 ? 1 : -1)
}

function isNonMeasuredRecord(record: LibraryRecordItem): boolean {
  return (
    NON_MEASURED_RECORD_KINDS.has(record.kind) ||
    NON_MEASURED_RECORD_EXECUTIONS.has(record.execution) ||
    record.filing === 'unfiled'
  )
}

function resolveRecordKindToken(raw: string): RecordKind | null {
  const norm = normalizeText(raw)
  for (const kind of VALID_RECORD_KINDS) {
    if (norm === kind || norm === normalizeText(RECORD_KIND_LABELS[kind])) {
      return kind
    }
  }
  return null
}

function resolveExecutionToken(raw: string): Execution | null {
  const norm = normalizeText(raw)
  for (const exec of VALID_EXECUTIONS) {
    if (norm === exec || norm === normalizeText(EXECUTION_LABELS[exec])) {
      return exec
    }
  }
  return null
}

function resolveFilingToken(raw: string): FilingState | null {
  const norm = normalizeText(raw)
  for (const filing of VALID_FILINGS) {
    if (norm === filing || norm === normalizeText(FILING_LABELS[filing])) {
      return filing
    }
  }
  return null
}

function resolveFieldStatusToken(raw: string): LibraryFieldValueStatus | null {
  const norm = normalizeText(raw)
  for (const status of VALID_FIELD_STATUSES) {
    if (norm === status || norm === normalizeText(FIELD_STATUS_LABELS[status])) {
      return status
    }
  }
  if (norm === 'nd' || norm === 'n.d.') return 'not_detected'
  if (norm === '<loq' || norm === 'blq' || norm === '< loq') return 'below_loq'
  return null
}

function isAllowlistedSmartViewErrorCode(candidate: unknown): candidate is SmartViewErrorCode {
  return (
    typeof candidate === 'string' &&
    Object.prototype.hasOwnProperty.call(SMART_VIEW_ERROR_MESSAGES, candidate)
  )
}

export function extractSafeSmartViewErrorCode(error: unknown): SmartViewErrorCode | null {
  if (!error) return null
  try {
    if (typeof error === 'object') {
      const direct = (error as { code?: unknown }).code
      if (isAllowlistedSmartViewErrorCode(direct)) return direct

      const nested = (error as { error?: unknown }).error
      if (nested && typeof nested === 'object') {
        const nestedCode = (nested as { code?: unknown }).code
        if (isAllowlistedSmartViewErrorCode(nestedCode)) return nestedCode
      }
    }
    if (error instanceof Error && isAllowlistedSmartViewErrorCode(error.message)) {
      return error.message
    }
    return null
  } catch {
    return 'UNKNOWN_FAILURE'
  }
}

export function mapSmartViewError(error: unknown): { code: SmartViewErrorCode; message: string } {
  const code = extractSafeSmartViewErrorCode(error)
  if (code) {
    return { code, message: SMART_VIEW_ERROR_MESSAGES[code] }
  }
  return { code: 'UNKNOWN_FAILURE', message: SMART_VIEW_ERROR_MESSAGES.UNKNOWN_FAILURE }
}

export function cloneSmartView(view: SmartViewItem): SmartViewItem {
  return {
    id: view.id,
    label: view.label,
    version: view.version,
    ...(view.query !== undefined ? { query: view.query } : {}),
    ...(view.mode !== undefined ? { mode: view.mode } : {}),
    conditions: view.conditions.map((cond) => ({
      id: cond.id,
      kind: cond.kind,
      label: cond.label,
      value: cond.value,
      role: cond.role,
      ...(cond.fieldKey !== undefined ? { fieldKey: cond.fieldKey } : {}),
      ...(cond.explanation !== undefined ? { explanation: cond.explanation } : {}),
      ...(cond.targetId !== undefined ? { targetId: cond.targetId } : {}),
      ...(cond.removable !== undefined ? { removable: cond.removable } : {}),
      ...(cond.numericRange !== undefined
        ? {
            numericRange: {
              ...(cond.numericRange.min !== undefined ? { min: cond.numericRange.min } : {}),
              ...(cond.numericRange.max !== undefined ? { max: cond.numericRange.max } : {}),
              ...(cond.numericRange.minExclusive !== undefined
                ? { minExclusive: cond.numericRange.minExclusive }
                : {}),
              ...(cond.numericRange.maxExclusive !== undefined
                ? { maxExclusive: cond.numericRange.maxExclusive }
                : {}),
              ...(cond.numericRange.unit !== undefined ? { unit: cond.numericRange.unit } : {}),
            },
          }
        : {}),
      ...(cond.expectedValues !== undefined ? { expectedValues: [...cond.expectedValues] } : {}),
    })),
    ...(view.pinned !== undefined ? { pinned: view.pinned } : {}),
    ...(view.visibleColumnKeys !== undefined
      ? { visibleColumnKeys: [...view.visibleColumnKeys] }
      : {}),
    ...(view.showCommonColumns !== undefined ? { showCommonColumns: view.showCommonColumns } : {}),
    ...(view.defaultPresentation !== undefined
      ? { defaultPresentation: view.defaultPresentation }
      : {}),
    ...(view.removed !== undefined ? { removed: view.removed } : {}),
  }
}

export function getEffectiveConditionRole(condition: SmartViewCondition): SmartViewConditionRole {
  // Defense-in-depth: result thresholds NEVER degrade into attribution even if mislabeled.
  if (
    condition.role === 'result_threshold' ||
    RESULT_THRESHOLD_CONDITION_KINDS.has(condition.kind)
  ) {
    return 'result_threshold'
  }
  if (NON_ATTRIBUTION_SCOPE_CONDITION_KINDS.has(condition.kind)) {
    return 'scope'
  }
  if (condition.role === 'scope') {
    return 'scope'
  }
  return 'attribution'
}

export function buildNewRecordAttributionPreview(
  view: SmartViewItem,
  activeFolders: readonly LibraryFolderItem[],
): NewRecordAttributionPreview {
  const liveFolders = activeFolders.filter((entry) => !entry.removed)
  const excludedResultThresholds: SmartViewCondition[] = []
  const nonAttributionScopeConditions: SmartViewCondition[] = []
  const ambiguousSkipped: AmbiguousAttributionSkipped[] = []

  type ResolvedFolderCandidate = {
    condition: SmartViewCondition
    conditionKind: FolderKind
    folder: LibraryFolderItem
  }

  type ResolvedRecordKindCandidate = {
    condition: SmartViewCondition
    recordKind: RecordKind
  }

  const folderCandidates: ResolvedFolderCandidate[] = []
  const recordKindCandidates: ResolvedRecordKindCandidate[] = []
  const allProjectConditions: SmartViewCondition[] = []
  const unresolvedProjectConditionIds = new Set<string>()
  const allRecordKindConditions: SmartViewCondition[] = []
  const unresolvedRecordKindConditionIds = new Set<string>()

  for (const condition of view.conditions) {
    // Defense-in-depth #1: ALWAYS exclude result thresholds regardless of declared role.
    if (
      condition.role === 'result_threshold' ||
      RESULT_THRESHOLD_CONDITION_KINDS.has(condition.kind)
    ) {
      excludedResultThresholds.push(condition)
      continue
    }

    // Defense-in-depth #2: Scope-only conditions are NEVER inherited into new records.
    if (
      NON_ATTRIBUTION_SCOPE_CONDITION_KINDS.has(condition.kind) ||
      condition.role === 'scope'
    ) {
      nonAttributionScopeConditions.push(condition)
      continue
    }

    if (FOLDER_CONDITION_KINDS.has(condition.kind)) {
      const folderKind = condition.kind as FolderKind
      if (folderKind === 'project') {
        allProjectConditions.push(condition)
      }
      if (condition.expectedValues && condition.expectedValues.length > 1) {
        if (folderKind === 'project') {
          unresolvedProjectConditionIds.add(condition.id)
        } else {
          ambiguousSkipped.push({
            conditionIds: [condition.id],
            kind: folderKind,
            labels: [condition.label],
            reason: `条件「${condition.label}」包含多个候选${FOLDER_KIND_LABELS[folderKind]}，新建记录不自动带入。`,
          })
        }
        continue
      }

      let matchedFolders: LibraryFolderItem[] = []
      if (typeof condition.targetId === 'string' && condition.targetId.trim().length > 0) {
        const targetId = condition.targetId.trim()
        matchedFolders = liveFolders.filter(
          (entry) =>
            entry.id === targetId && (folderKind === 'folder' || entry.kind === folderKind),
        )
      } else {
        const targetValue = normalizeText(
          condition.expectedValues && condition.expectedValues.length === 1
            ? condition.expectedValues[0]!
            : condition.value,
        )
        if (targetValue.length > 0) {
          // Strict same-kind resolution: never cross-match e.g. project label onto a tag.
          matchedFolders = liveFolders.filter(
            (entry) => entry.kind === folderKind && normalizeText(entry.label) === targetValue,
          )
        }
      }

      if (matchedFolders.length === 1) {
        const matched = matchedFolders[0]!
        if (matched.kind === 'project' && folderKind !== 'project') {
          allProjectConditions.push(condition)
        }
        folderCandidates.push({
          condition,
          conditionKind: folderKind,
          folder: matched,
        })
      } else if (matchedFolders.length > 1) {
        if (folderKind === 'project') {
          unresolvedProjectConditionIds.add(condition.id)
        } else {
          ambiguousSkipped.push({
            conditionIds: [condition.id],
            kind: folderKind,
            labels: [condition.label],
            reason: `条件「${condition.label}」匹配到多个同名${FOLDER_KIND_LABELS[folderKind]}，新建记录不自动带入。`,
          })
        }
      } else {
        if (folderKind === 'project') {
          unresolvedProjectConditionIds.add(condition.id)
        } else {
          ambiguousSkipped.push({
            conditionIds: [condition.id],
            kind: folderKind,
            labels: [condition.label],
            reason: `条件「${condition.label}」未匹配到当前有效的${FOLDER_KIND_LABELS[folderKind]}，新建记录不自动带入。`,
          })
        }
      }
      continue
    }

    if (condition.kind === 'record_kind') {
      allRecordKindConditions.push(condition)
      const tokens =
        condition.expectedValues && condition.expectedValues.length > 0
          ? condition.expectedValues
          : [condition.value]
      const resolvedKinds = new Set<RecordKind>()
      let hasUnresolved = false
      for (const token of tokens) {
        const parsed = resolveRecordKindToken(token)
        if (parsed) {
          resolvedKinds.add(parsed)
        } else {
          hasUnresolved = true
        }
      }
      if (resolvedKinds.size === 1 && !hasUnresolved) {
        const [onlyKind] = resolvedKinds
        recordKindCandidates.push({
          condition,
          recordKind: onlyKind!,
        })
      } else {
        unresolvedRecordKindConditionIds.add(condition.id)
      }
      continue
    }

    nonAttributionScopeConditions.push(condition)
  }

  // Detect project conflicts or ambiguity:
  // If 2+ project conditions exist and either 1+ is unresolved OR 2+ distinct projects exist -> skip ALL!
  const projectCandidates = folderCandidates.filter(
    (entry) => entry.conditionKind === 'project' || entry.folder.kind === 'project',
  )
  const distinctProjectIds = new Set(projectCandidates.map((entry) => entry.folder.id))
  const blockedProjectConditionIds = new Set<string>()
  const hasMultipleProjectConflict =
    allProjectConditions.length >= 2 &&
    (unresolvedProjectConditionIds.size > 0 || distinctProjectIds.size > 1)

  if (hasMultipleProjectConflict) {
    for (const cond of allProjectConditions) {
      blockedProjectConditionIds.add(cond.id)
    }
    ambiguousSkipped.push({
      conditionIds: allProjectConditions.map((cond) => cond.id),
      kind: 'project',
      labels: allProjectConditions.map((cond) => cond.label),
      reason:
        '视图包含多个冲突或未唯一解析的课题条件，新建记录不自动带入课题归属，请手动选择。',
    })
  } else if (unresolvedProjectConditionIds.size > 0) {
    for (const cond of allProjectConditions) {
      if (!unresolvedProjectConditionIds.has(cond.id)) continue
      ambiguousSkipped.push({
        conditionIds: [cond.id],
        kind: 'project',
        labels: [cond.label],
        reason: `条件「${cond.label}」未唯一匹配到当前有效的课题，新建记录不自动带入。`,
      })
    }
  }

  const suggestedAttributions: SuggestedAttributionItem[] = []
  const seenFolderIds = new Set<string>()
  for (const candidate of folderCandidates) {
    if (blockedProjectConditionIds.has(candidate.condition.id)) continue
    if (seenFolderIds.has(candidate.folder.id)) continue
    seenFolderIds.add(candidate.folder.id)
    suggestedAttributions.push({
      kind: 'folder',
      conditionId: candidate.condition.id,
      conditionKind: candidate.conditionKind,
      folderId: candidate.folder.id,
      folderKind: candidate.folder.kind,
      label: candidate.folder.label,
      defaultSelected: true,
    })
  }

  // Detect record_kind conflicts or ambiguity:
  // If 2+ record_kind conditions exist and either 1+ is unresolved OR 2+ distinct kinds exist -> skip ALL!
  const distinctRecordKinds = new Set(recordKindCandidates.map((entry) => entry.recordKind))
  const hasMultipleRecordKindConflict =
    allRecordKindConditions.length >= 2 &&
    (unresolvedRecordKindConditionIds.size > 0 || distinctRecordKinds.size > 1)

  if (hasMultipleRecordKindConflict) {
    ambiguousSkipped.push({
      conditionIds: allRecordKindConditions.map((cond) => cond.id),
      kind: 'record_kind',
      labels: allRecordKindConditions.map((cond) => cond.label),
      reason: '视图包含多个互斥或无法唯一解析的记录类型条件，新建记录不自动指定记录类型。',
    })
  } else if (unresolvedRecordKindConditionIds.size > 0) {
    for (const cond of allRecordKindConditions) {
      if (!unresolvedRecordKindConditionIds.has(cond.id)) continue
      ambiguousSkipped.push({
        conditionIds: [cond.id],
        kind: 'record_kind',
        labels: [cond.label],
        reason: `记录类型条件「${cond.label}」不唯一或无法识别，新建记录不自动预设类型。`,
      })
    }
  } else if (distinctRecordKinds.size === 1) {
    const first = recordKindCandidates[0]!
    suggestedAttributions.push({
      kind: 'record_kind',
      conditionId: first.condition.id,
      recordKind: first.recordKind,
      label: RECORD_KIND_LABELS[first.recordKind],
      defaultSelected: true,
    })
  }

  return {
    viewId: view.id,
    viewLabel: view.label,
    viewVersion: view.version,
    suggestedAttributions,
    ambiguousSkipped,
    excludedResultThresholds,
    nonAttributionScopeConditions,
  }
}

export function buildCreateRecordFromSmartViewCommand(
  view: Pick<SmartViewItem, 'id' | 'version'>,
  selectedFolderIds: readonly string[],
  activeFolders: readonly LibraryFolderItem[],
  recordKind?: RecordKind | undefined,
): CreateRecordFromSmartViewCommand {
  const activeFolderIdSet = new Set(
    activeFolders.filter((entry) => !entry.removed).map((entry) => entry.id),
  )
  const uniqueFolderIds: string[] = []
  const seen = new Set<string>()
  for (const folderId of selectedFolderIds) {
    if (!activeFolderIdSet.has(folderId) || seen.has(folderId)) continue
    seen.add(folderId)
    uniqueFolderIds.push(folderId)
  }

  return recordKind
    ? {
        viewId: view.id,
        viewVersion: view.version,
        folderIds: uniqueFolderIds,
        recordKind,
      }
    : {
        viewId: view.id,
        viewVersion: view.version,
        folderIds: uniqueFolderIds,
      }
}

export function formatFieldCellDisplay(
  cell: LibraryRecordFieldCell | null | undefined,
): FormattedFieldCellDisplay {
  if (!cell) {
    return {
      text: FIELD_STATUS_LABELS.missing,
      rawText: '',
      status: 'missing',
      statusLabel: FIELD_STATUS_LABELS.missing,
      showStatusBadge: true,
      badgeTone: 'muted',
      isExplicitZero: false,
      isMissing: true,
      canonicalSignature: JSON.stringify(['missing', '', '']),
    }
  }

  const trimmedValue = typeof cell.value === 'string' ? cell.value.trim() : ''
  // Never fabricate a unit onto a unitless cell; preserve exact case-sensitive unit fidelity.
  const rawUnit = (cell.unit ?? '').trim()
  const normalizedUnit = normalizeUnit(rawUnit)
  const declaredStatus = cell.status
  let effectiveStatus: LibraryFieldValueStatus
  if (declaredStatus) {
    effectiveStatus = declaredStatus
  } else if (trimmedValue.length === 0) {
    effectiveStatus = 'missing'
  } else {
    // Never silently upgrade an unverified cell without status into 'confirmed'.
    effectiveStatus = 'pending'
  }

  if (effectiveStatus === 'not_detected') {
    const hasCustomText = trimmedValue.length > 0 && trimmedValue !== FIELD_STATUS_LABELS.not_detected
    const text = hasCustomText
      ? rawUnit && !trimmedValue.endsWith(rawUnit)
        ? `${trimmedValue} ${rawUnit}`
        : trimmedValue
      : FIELD_STATUS_LABELS.not_detected
    return {
      text,
      rawText: trimmedValue,
      status: 'not_detected',
      statusLabel: FIELD_STATUS_LABELS.not_detected,
      showStatusBadge: true,
      badgeTone: 'info',
      isExplicitZero: false,
      isMissing: false,
      canonicalSignature: JSON.stringify(['not_detected', trimmedValue, normalizedUnit]),
    }
  }

  if (effectiveStatus === 'below_loq') {
    const hasCustomText = trimmedValue.length > 0 && trimmedValue !== FIELD_STATUS_LABELS.below_loq
    const text = hasCustomText
      ? rawUnit && !trimmedValue.endsWith(rawUnit)
        ? `${trimmedValue} ${rawUnit}`
        : trimmedValue
      : FIELD_STATUS_LABELS.below_loq
    return {
      text,
      rawText: trimmedValue,
      status: 'below_loq',
      statusLabel: FIELD_STATUS_LABELS.below_loq,
      showStatusBadge: true,
      badgeTone: 'warning',
      isExplicitZero: false,
      isMissing: false,
      canonicalSignature: JSON.stringify(['below_loq', trimmedValue, normalizedUnit]),
    }
  }

  if (effectiveStatus === 'missing' || trimmedValue.length === 0) {
    return {
      text: FIELD_STATUS_LABELS.missing,
      rawText: '',
      status: 'missing',
      statusLabel: FIELD_STATUS_LABELS.missing,
      showStatusBadge: true,
      badgeTone: 'muted',
      isExplicitZero: false,
      isMissing: true,
      canonicalSignature: JSON.stringify(['missing', '', normalizedUnit]),
    }
  }

  const normalizedForZero = trimmedValue.replace(/\u2212/g, '-')
  const isExplicitZero = EXPLICIT_ZERO_RE.test(normalizedForZero)
  const text =
    rawUnit.length > 0 && !trimmedValue.endsWith(rawUnit)
      ? `${trimmedValue} ${rawUnit}`
      : trimmedValue

  let badgeTone: FieldBadgeTone = 'confirmed'
  let showStatusBadge = false
  if (effectiveStatus === 'disputed') {
    badgeTone = 'danger'
    showStatusBadge = true
  } else if (effectiveStatus === 'planned') {
    badgeTone = 'info'
    showStatusBadge = true
  } else if (effectiveStatus === 'pending') {
    badgeTone = 'warning'
    showStatusBadge = true
  }

  return {
    text,
    rawText: trimmedValue,
    status: effectiveStatus,
    statusLabel: FIELD_STATUS_LABELS[effectiveStatus],
    showStatusBadge,
    badgeTone,
    isExplicitZero,
    isMissing: false,
    canonicalSignature: JSON.stringify([effectiveStatus, trimmedValue, normalizedUnit]),
  }
}

export function resolveRecordCellDisplayForColumn(
  record: LibraryRecordItem,
  columnKey: string,
): ResolvedTableCellDisplay {
  const matches = record.fields?.filter((entry) => entry.key === columnKey) ?? []
  if (matches.length === 0) {
    return {
      ...formatFieldCellDisplay(null),
      isDuplicateKeyAmbiguous: false,
      duplicateCount: 0,
    }
  }
  if (matches.length === 1) {
    const cell = matches[0]!
    return {
      ...formatFieldCellDisplay(cell),
      isDuplicateKeyAmbiguous: false,
      duplicateCount: 1,
      ...(cell.note ? { note: cell.note } : {}),
    }
  }

  // Multiple cells share the exact same key on one record: sort deterministically by canonicalSignature
  // so classification and table/card rendering are 100% order-independent and explicitly flagged.
  const sortedFormatted = matches
    .map((cell) => formatFieldCellDisplay(cell))
    .sort((a, b) =>
      a.canonicalSignature < b.canonicalSignature
        ? -1
        : a.canonicalSignature > b.canonicalSignature
          ? 1
          : a.text < b.text
            ? -1
            : a.text > b.text
              ? 1
              : 0,
    )
  const valueSummary = sortedFormatted
    .map((item) =>
      item.showStatusBadge && item.text !== item.statusLabel
        ? `${item.text}（${item.statusLabel}）`
        : item.text,
    )
    .join(' / ')

  return {
    text: valueSummary,
    rawText: valueSummary,
    status: 'disputed',
    statusLabel: '同键歧义',
    showStatusBadge: true,
    badgeTone: 'danger',
    isExplicitZero: false,
    isMissing: false,
    canonicalSignature: JSON.stringify([
      'duplicate_key_ambiguous',
      sortedFormatted.map((item) => item.canonicalSignature),
    ]),
    isDuplicateKeyAmbiguous: true,
    duplicateCount: matches.length,
    note: `存在 ${matches.length} 条重复字段键「${columnKey}」，已按歧义展示且不折为共同列`,
  }
}

export function classifyExperimentColumns(
  records: readonly LibraryRecordItem[],
  columnDefs?: readonly ExperimentTableColumnDef[] | undefined,
): ClassifiedExperimentColumnsResult {
  const uniqueRecords = deduplicateRecordsById(records)
  const resolvedDefs: ExperimentTableColumnDef[] = []
  const seenKeys = new Set<string>()

  if (columnDefs && columnDefs.length > 0) {
    for (const def of columnDefs) {
      if (seenKeys.has(def.key)) continue
      seenKeys.add(def.key)
      resolvedDefs.push(def)
    }
  } else {
    const inferredOrder: { key: string; label: string }[] = []
    for (const record of uniqueRecords) {
      if (!record.fields) continue
      for (const cell of record.fields) {
        if (seenKeys.has(cell.key)) continue
        seenKeys.add(cell.key)
        inferredOrder.push({ key: cell.key, label: cell.label })
      }
    }

    for (const entry of inferredOrder) {
      // Attach inferred column unit ONLY when ALL non-missing cells are unambiguous and share the exact same non-empty unit.
      const nonMissingUnits = new Set<string>()
      let rawSharedUnit: string | undefined
      let hasNonMissing = false
      let hasUnitlessNonMissing = false
      let hasDuplicateKeyInAnyRecord = false
      for (const record of uniqueRecords) {
        const matches = record.fields?.filter((c) => c.key === entry.key) ?? []
        if (matches.length > 1) {
          hasDuplicateKeyInAnyRecord = true
          break
        }
        const cell = matches[0] ?? null
        const formatted = formatFieldCellDisplay(cell)
        if (formatted.isMissing) continue
        hasNonMissing = true
        const u = (cell?.unit ?? '').trim()
        const normU = normalizeUnit(u)
        if (normU.length === 0) {
          hasUnitlessNonMissing = true
        } else {
          nonMissingUnits.add(normU)
          if (rawSharedUnit === undefined) rawSharedUnit = u
        }
      }
      const unanimousUnit =
        !hasDuplicateKeyInAnyRecord &&
        hasNonMissing &&
        !hasUnitlessNonMissing &&
        nonMissingUnits.size === 1
          ? rawSharedUnit
          : undefined
      resolvedDefs.push({
        key: entry.key,
        label: entry.label,
        ...(unanimousUnit !== undefined ? { unit: unanimousUnit } : {}),
      })
    }
  }

  const differenceColumns: ClassifiedExperimentColumn[] = []
  const commonColumns: ClassifiedExperimentColumn[] = []

  for (const def of resolvedDefs) {
    const signatures = new Set<string>()
    let firstFormatted: ResolvedTableCellDisplay | null = null
    let hasDisputed = false
    let hasPlanned = false
    let hasMissing = false
    let hasPending = false
    let hasDuplicateKeyAmbiguity = false
    let missingCount = 0
    let disputedCount = 0
    let pendingCount = 0

    for (const record of uniqueRecords) {
      const formatted = resolveRecordCellDisplayForColumn(record, def.key)
      if (!firstFormatted) firstFormatted = formatted
      signatures.add(formatted.canonicalSignature)
      if (formatted.isDuplicateKeyAmbiguous) {
        hasDuplicateKeyAmbiguity = true
      }
      if (formatted.status === 'disputed') {
        hasDisputed = true
        disputedCount += 1
      }
      if (formatted.status === 'planned') hasPlanned = true
      if (formatted.status === 'pending') {
        hasPending = true
        pendingCount += 1
      }
      if (formatted.isMissing) {
        hasMissing = true
        missingCount += 1
      }
    }

    const allMissing = uniqueRecords.length > 0 && missingCount === uniqueRecords.length
    const allDisputed = uniqueRecords.length > 0 && disputedCount === uniqueRecords.length
    const allPending = uniqueRecords.length > 0 && pendingCount === uniqueRecords.length
    // Per PRD R11: keep all-missing, all-disputed, all-pending, and duplicate-key ambiguous columns visible in differenceColumns.
    const isCommon =
      uniqueRecords.length >= 2 &&
      signatures.size === 1 &&
      !allMissing &&
      !allDisputed &&
      !allPending &&
      !hasDuplicateKeyAmbiguity
    if (isCommon && firstFormatted) {
      const commonValueSummary =
        firstFormatted.showStatusBadge && firstFormatted.text !== firstFormatted.statusLabel
          ? `${firstFormatted.text}（${firstFormatted.statusLabel}）`
          : firstFormatted.text
      commonColumns.push({
        ...def,
        role: 'common',
        distinctSignatureCount: signatures.size,
        commonValueSummary,
        hasDisputed,
        hasPlanned,
        hasMissing,
        hasPending,
        hasDuplicateKeyAmbiguity,
      })
    } else {
      differenceColumns.push({
        ...def,
        role: 'difference',
        distinctSignatureCount: signatures.size,
        hasDisputed,
        hasPlanned,
        hasMissing,
        hasPending,
        hasDuplicateKeyAmbiguity,
      })
    }
  }

  return {
    allColumns: [...differenceColumns, ...commonColumns],
    differenceColumns,
    commonColumns,
  }
}

type ResolvedRecordFieldCell =
  | { readonly status: 'found'; readonly cell: LibraryRecordFieldCell }
  | { readonly status: 'missing' }
  | { readonly status: 'ambiguous'; readonly count: number }

function resolveRecordFieldCell(
  record: LibraryRecordItem,
  condition: SmartViewCondition,
): ResolvedRecordFieldCell {
  if (!record.fields || record.fields.length === 0) {
    return { status: 'missing' }
  }
  if (typeof condition.fieldKey === 'string' && condition.fieldKey.trim().length > 0) {
    const targetKey = condition.fieldKey.trim()
    // Strict key match only when fieldKey is specified — zero cross-field label fallback.
    const matches = record.fields.filter((cell) => cell.key === targetKey)
    if (matches.length === 0) return { status: 'missing' }
    if (matches.length > 1) return { status: 'ambiguous', count: matches.length }
    return { status: 'found', cell: matches[0]! }
  }
  const normalizedLabel = normalizeText(condition.label)
  const matches = record.fields.filter(
    (cell) =>
      normalizeText(cell.key) === normalizedLabel ||
      normalizeText(cell.label) === normalizedLabel,
  )
  if (matches.length === 0) return { status: 'missing' }
  if (matches.length > 1) return { status: 'ambiguous', count: matches.length }
  return { status: 'found', cell: matches[0]! }
}

type ExactDecimalRange = {
  readonly min?: ExactDecimal | undefined
  readonly max?: ExactDecimal | undefined
  readonly minExclusive?: boolean | undefined
  readonly maxExclusive?: boolean | undefined
}

function parseValueRangeFallback(raw: string): ExactDecimalRange | null {
  const normalized = raw.replace(/\u2212/g, '-').trim()
  const betweenMatch = normalized.match(RANGE_BETWEEN_RE)
  if (betweenMatch) {
    const min = parseExactDecimal(betweenMatch[1] ?? '')
    const max = parseExactDecimal(betweenMatch[2] ?? '')
    if (min && max) {
      return { min, max, minExclusive: false, maxExclusive: false }
    }
    return null
  }
  const gteMatch = normalized.match(RANGE_GTE_RE)
  if (gteMatch) {
    const min = parseExactDecimal(gteMatch[1] ?? '')
    return min ? { min, minExclusive: false } : null
  }
  const gtMatch = normalized.match(RANGE_GT_RE)
  if (gtMatch) {
    const min = parseExactDecimal(gtMatch[1] ?? '')
    return min ? { min, minExclusive: true } : null
  }
  const lteMatch = normalized.match(RANGE_LTE_RE)
  if (lteMatch) {
    const max = parseExactDecimal(lteMatch[1] ?? '')
    return max ? { max, maxExclusive: false } : null
  }
  const ltMatch = normalized.match(RANGE_LT_RE)
  if (ltMatch) {
    const max = parseExactDecimal(ltMatch[1] ?? '')
    return max ? { max, maxExclusive: true } : null
  }
  return null
}

type ExactRangeResolution =
  | { readonly ok: true; readonly range: ExactDecimalRange }
  | { readonly ok: false; readonly reason: string }

function stripMatchingRangeUnit(raw: string, expectedUnit?: string | undefined): string {
  const trimmed = raw.trim()
  const unit = (expectedUnit ?? '').trim()
  if (unit.length === 0 || !trimmed.endsWith(unit)) return trimmed
  const prefix = trimmed.slice(0, trimmed.length - unit.length).trimEnd()
  return prefix.length > 0 ? prefix : trimmed
}

function exactDecimalOptionalEqual(
  a: ExactDecimal | undefined,
  b: ExactDecimal | undefined,
): boolean {
  if (a === undefined && b === undefined) return true
  if (a === undefined || b === undefined) return false
  return compareExactDecimals(a, b) === 0
}

function exactRangesEqual(a: ExactDecimalRange, b: ExactDecimalRange): boolean {
  return (
    exactDecimalOptionalEqual(a.min, b.min) &&
    exactDecimalOptionalEqual(a.max, b.max) &&
    Boolean(a.minExclusive) === Boolean(b.minExclusive) &&
    Boolean(a.maxExclusive) === Boolean(b.maxExclusive)
  )
}

function resolveConditionExactRange(condition: SmartViewCondition): ExactRangeResolution {
  const rawValue = typeof condition.value === 'string' ? condition.value.trim() : ''
  const textCandidate = stripMatchingRangeUnit(rawValue, condition.numericRange?.unit)
  const textRange = textCandidate.length > 0 ? parseValueRangeFallback(textCandidate) : null

  if (condition.numericRange) {
    const nr = condition.numericRange
    let min: ExactDecimal | undefined
    let max: ExactDecimal | undefined
    if (nr.min !== undefined) {
      const parsedMin = parseExactDecimalBound(nr.min)
      if (!parsedMin) {
        return {
          ok: false,
          reason: `条件「${condition.label}」数值下界超出精确十进制安全范围，已拒绝模糊匹配`,
        }
      }
      min = parsedMin
    }
    if (nr.max !== undefined) {
      const parsedMax = parseExactDecimalBound(nr.max)
      if (!parsedMax) {
        return {
          ok: false,
          reason: `条件「${condition.label}」数值上界超出精确十进制安全范围，已拒绝模糊匹配`,
        }
      }
      max = parsedMax
    }
    if (min === undefined && max === undefined) {
      return {
        ok: false,
        reason: `条件「${condition.label}」数值范围未定义有效边界`,
      }
    }
    const numRange: ExactDecimalRange = {
      min,
      max,
      minExclusive: Boolean(nr.minExclusive),
      maxExclusive: Boolean(nr.maxExclusive),
    }

    // If condition.value carries an exact decimal range (e.g. ">= 1e-400" or ">= 9007199254740993"),
    // verify strict agreement against numericRange so IEEE-754 underflow (1e-400 -> 0) or rounding
    // can NEVER silently relax or distort the threshold.
    if (textRange !== null) {
      if (!exactRangesEqual(textRange, numRange)) {
        return {
          ok: false,
          reason: `条件「${condition.label}」的无损文本范围与数值范围存在精度或边界冲突，已拒绝匹配`,
        }
      }
      return { ok: true, range: textRange }
    }

    if (rawValue.length > 0 && LOOKS_LIKE_NUMERIC_RANGE_RE.test(rawValue)) {
      return {
        ok: false,
        reason: `条件「${condition.label}」的文本范围边界无法精确解析，无法核验与数值范围的一致性，已拒绝匹配`,
      }
    }

    return { ok: true, range: numRange }
  }

  if (textRange === null || (textRange.min === undefined && textRange.max === undefined)) {
    return {
      ok: false,
      reason: `条件「${condition.label}」范围边界未定义或精度不可靠`,
    }
  }
  return { ok: true, range: textRange }
}

function isSampleLikeField(cell: LibraryRecordFieldCell): boolean {
  const normKey = normalizeText(cell.key)
  const normLabel = normalizeText(cell.label)
  return (
    normKey === 'sample' ||
    normKey === 'sample_id' ||
    normKey === 'sample_code' ||
    normLabel.includes('样品') ||
    normLabel.includes('取样')
  )
}

function matchExactSampleIdentifier(rawValue: string, targets: readonly string[]): boolean {
  const tokens = rawValue
    .split(SAMPLE_ID_DELIMITERS_RE)
    .map(normalizeText)
    .filter((token) => token.length > 0)
  if (tokens.length === 0) return false
  return tokens.some((token) => targets.includes(token))
}

function evaluateConfirmedCellPrecondition(
  record: LibraryRecordItem,
  resolved: ResolvedRecordFieldCell,
  condition: SmartViewCondition,
):
  | { ok: true; cell: LibraryRecordFieldCell; formatted: FormattedFieldCellDisplay }
  | { ok: false; reason: string } {
  if (isNonMeasuredRecord(record)) {
    return {
      ok: false,
      reason: `记录当前为「${RECORD_KIND_LABELS[record.kind]}/${EXECUTION_LABELS[record.execution]}/${FILING_LABELS[record.filing]}」，非已确认实测记录，不满足「${condition.label}」`,
    }
  }
  if (resolved.status === 'ambiguous') {
    return {
      ok: false,
      reason: `存在 ${resolved.count} 个同名字段匹配「${condition.fieldKey ?? condition.label}」且未绑定唯一字段键，已拒绝按顺序猜取`,
    }
  }
  const cell = resolved.status === 'found' ? resolved.cell : null
  const fieldTitle = cell?.label ?? condition.fieldKey ?? condition.label
  // Do NOT substitute condition.numericRange?.unit onto the cell.
  const formatted = formatFieldCellDisplay(cell)
  if (!cell || formatted.isMissing) {
    return {
      ok: false,
      reason: `字段「${fieldTitle}」当前未记录，不满足「${condition.label}」`,
    }
  }
  if (cell.status !== 'confirmed') {
    if (cell.status === undefined) {
      return {
        ok: false,
        reason: `字段「${fieldTitle}」未明确标注为已确认实测状态，不满足「${condition.label}」`,
      }
    }
    if (formatted.status === 'disputed') {
      return {
        ok: false,
        reason: `字段「${fieldTitle}」当前处于争议状态（未确认为最终测定值），不满足「${condition.label}」`,
      }
    }
    if (formatted.status === 'planned') {
      return {
        ok: false,
        reason: `字段「${fieldTitle}」当前为计划值（非已确认实测值），不满足「${condition.label}」`,
      }
    }
    if (formatted.status === 'pending') {
      return {
        ok: false,
        reason: `字段「${fieldTitle}」当前待核对（非已确认值），不满足「${condition.label}」`,
      }
    }
    return {
      ok: false,
      reason: `字段「${fieldTitle}」状态为「${formatted.statusLabel}」，不满足「${condition.label}」`,
    }
  }
  return { ok: true, cell, formatted }
}

function checkExpectedUnitMatch(
  cell: LibraryRecordFieldCell,
  condition: SmartViewCondition,
): { ok: true } | { ok: false; reason: string } {
  const expectedUnit = condition.numericRange?.unit
    ? normalizeUnit(condition.numericRange.unit)
    : ''
  if (expectedUnit.length === 0) return { ok: true }
  const actualUnit = normalizeUnit(cell.unit ?? '')
  if (actualUnit.length === 0) {
    return {
      ok: false,
      reason: `字段「${cell.label}」未记录单位，不满足「${condition.label}」要求的单位「${expectedUnit}」`,
    }
  }
  if (actualUnit !== expectedUnit) {
    return {
      ok: false,
      reason: `字段「${cell.label}」单位为「${cell.unit}」，不满足「${condition.label}」要求的单位「${expectedUnit}」`,
    }
  }
  return { ok: true }
}

function evaluateSingleCondition(
  record: LibraryRecordItem,
  condition: SmartViewCondition,
  activeFolders: readonly LibraryFolderItem[],
): SmartViewConditionCheckResult {
  const memberFolders = getRecordActiveFolders(record, activeFolders)

  if (FOLDER_CONDITION_KINDS.has(condition.kind)) {
    const folderKind = condition.kind as FolderKind
    let matched = false
    if (typeof condition.targetId === 'string' && condition.targetId.trim().length > 0) {
      const targetId = condition.targetId.trim()
      matched = memberFolders.some(
        (dir) => dir.id === targetId && (folderKind === 'folder' || dir.kind === folderKind),
      )
    } else {
      const expected = (
        condition.expectedValues && condition.expectedValues.length > 0
          ? condition.expectedValues
          : [condition.value]
      )
        .map(normalizeText)
        .filter((v) => v.length > 0)
      matched =
        expected.length > 0 &&
        memberFolders.some(
          (dir) =>
            dir.kind === folderKind &&
            (expected.includes(normalizeText(dir.id)) ||
              expected.includes(normalizeText(dir.label))),
        )
    }
    return matched
      ? { condition, matched: true }
      : {
          condition,
          matched: false,
          reason: `不再归属${FOLDER_KIND_LABELS[folderKind]}「${condition.value || condition.label}」`,
        }
  }

  if (condition.kind === 'record_kind') {
    const expectedTokens =
      condition.expectedValues && condition.expectedValues.length > 0
        ? condition.expectedValues
        : [condition.value]
    const allowedKinds = expectedTokens
      .map(resolveRecordKindToken)
      .filter((k): k is RecordKind => k !== null)
    const matched = allowedKinds.includes(record.kind)
    return matched
      ? { condition, matched: true }
      : {
          condition,
          matched: false,
          reason: `记录类型为「${RECORD_KIND_LABELS[record.kind]}」，不满足「${condition.label}」`,
        }
  }

  if (condition.kind === 'execution') {
    const expectedTokens =
      condition.expectedValues && condition.expectedValues.length > 0
        ? condition.expectedValues
        : [condition.value]
    const allowed = expectedTokens
      .map(resolveExecutionToken)
      .filter((e): e is Execution => e !== null)
    const matched = allowed.includes(record.execution)
    return matched
      ? { condition, matched: true }
      : {
          condition,
          matched: false,
          reason: `执行状态为「${EXECUTION_LABELS[record.execution]}」，不满足「${condition.label}」`,
        }
  }

  if (condition.kind === 'filing') {
    const expectedTokens =
      condition.expectedValues && condition.expectedValues.length > 0
        ? condition.expectedValues
        : [condition.value]
    const allowed = expectedTokens
      .map(resolveFilingToken)
      .filter((f): f is FilingState => f !== null)
    const matched = allowed.includes(record.filing)
    return matched
      ? { condition, matched: true }
      : {
          condition,
          matched: false,
          reason: `归档状态为「${FILING_LABELS[record.filing]}」，不满足「${condition.label}」`,
        }
  }

  if (condition.kind === 'field_equals') {
    const resolved = resolveRecordFieldCell(record, condition)
    const pre = evaluateConfirmedCellPrecondition(record, resolved, condition)
    if (!pre.ok) {
      return { condition, matched: false, reason: pre.reason }
    }
    const unitCheck = checkExpectedUnitMatch(pre.cell, condition)
    if (!unitCheck.ok) {
      return { condition, matched: false, reason: unitCheck.reason }
    }
    const expectedValues =
      condition.expectedValues && condition.expectedValues.length > 0
        ? condition.expectedValues
        : [condition.value]
    const actualRaw = pre.formatted.rawText
    const actualDec = parseExactDecimal(actualRaw)
    const matched = expectedValues.some((expected) => {
      if (normalizeText(expected) === normalizeText(actualRaw)) return true
      const expectedDec = parseExactDecimal(expected)
      if (actualDec !== null && expectedDec !== null) {
        return compareExactDecimals(actualDec, expectedDec) === 0
      }
      return false
    })
    return matched
      ? { condition, matched: true }
      : {
          condition,
          matched: false,
          reason: `字段「${pre.cell.label}」当前值「${pre.formatted.text}」不满足「${condition.label}」`,
        }
  }

  if (condition.kind === 'field_range') {
    const resolved = resolveRecordFieldCell(record, condition)
    const pre = evaluateConfirmedCellPrecondition(record, resolved, condition)
    if (!pre.ok) {
      return { condition, matched: false, reason: pre.reason }
    }
    const unitCheck = checkExpectedUnitMatch(pre.cell, condition)
    if (!unitCheck.ok) {
      return { condition, matched: false, reason: unitCheck.reason }
    }
    const actualDec = parseExactDecimal(pre.formatted.rawText)
    if (actualDec === null) {
      return {
        condition,
        matched: false,
        reason: `字段「${pre.cell.label}」当前值「${pre.formatted.text}」无法按精确十进制范围核对「${condition.label}」`,
      }
    }
    const resolvedRange = resolveConditionExactRange(condition)
    if (!resolvedRange.ok) {
      return {
        condition,
        matched: false,
        reason: resolvedRange.reason,
      }
    }
    const { range } = resolvedRange
    const aboveMin =
      range.min === undefined ||
      (range.minExclusive === true
        ? compareExactDecimals(actualDec, range.min) > 0
        : compareExactDecimals(actualDec, range.min) >= 0)
    const belowMax =
      range.max === undefined ||
      (range.maxExclusive === true
        ? compareExactDecimals(actualDec, range.max) < 0
        : compareExactDecimals(actualDec, range.max) <= 0)
    return aboveMin && belowMax
      ? { condition, matched: true }
      : {
          condition,
          matched: false,
          reason: `字段「${pre.cell.label}」当前值「${pre.formatted.text}」超出范围，不满足「${condition.label}」`,
        }
  }

  if (condition.kind === 'unit') {
    const expectedUnits = (
      condition.expectedValues && condition.expectedValues.length > 0
        ? condition.expectedValues
        : [condition.value]
    )
      .map(normalizeUnit)
      .filter((u) => u.length > 0)

    if (expectedUnits.length === 0) {
      return {
        condition,
        matched: false,
        reason: `条件「${condition.label}」未指定有效单位`,
      }
    }

    if (typeof condition.fieldKey === 'string' && condition.fieldKey.trim().length > 0) {
      const resolved = resolveRecordFieldCell(record, condition)
      const pre = evaluateConfirmedCellPrecondition(record, resolved, condition)
      if (!pre.ok) {
        return { condition, matched: false, reason: pre.reason }
      }
      const actualUnit = normalizeUnit(pre.cell.unit ?? '')
      const matched = actualUnit.length > 0 && expectedUnits.includes(actualUnit)
      return matched
        ? { condition, matched: true }
        : {
            condition,
            matched: false,
            reason: `字段「${pre.cell.label}」单位为「${pre.cell.unit || '无'}」，不满足「${condition.label}」`,
          }
    }

    if (isNonMeasuredRecord(record)) {
      return {
        condition,
        matched: false,
        reason: `记录当前非已确认实测记录，不满足「${condition.label}」`,
      }
    }

    // Without fieldKey: require explicit confirmed status & non-missing value,
    // excluding duplicate-key ambiguous fields that ExperimentTable marks as disputed.
    const dupKeys = new Set<string>()
    const seenUnitFieldKeys = new Set<string>()
    for (const cell of record.fields ?? []) {
      const k = cell.key.trim()
      if (seenUnitFieldKeys.has(k)) {
        dupKeys.add(k)
      } else {
        seenUnitFieldKeys.add(k)
      }
    }
    const matched = Boolean(
      record.fields?.some((cell) => {
        if (dupKeys.has(cell.key.trim())) return false
        if (cell.status !== 'confirmed') return false
        const formatted = formatFieldCellDisplay(cell)
        if (formatted.isMissing) return false
        const actualUnit = normalizeUnit(cell.unit ?? '')
        return actualUnit.length > 0 && expectedUnits.includes(actualUnit)
      }),
    )
    return matched
      ? { condition, matched: true }
      : {
          condition,
          matched: false,
          reason: `记录缺少符合「${condition.label}」的已确认单位字段`,
        }
  }

  if (condition.kind === 'detection_state') {
    const expectedStatuses = (
      condition.expectedValues && condition.expectedValues.length > 0
        ? condition.expectedValues
        : [condition.value]
    )
      .map(resolveFieldStatusToken)
      .filter((s): s is LibraryFieldValueStatus => s !== null)

    if (typeof condition.fieldKey === 'string' && condition.fieldKey.trim().length > 0) {
      const resolved = resolveRecordFieldCell(record, condition)
      if (resolved.status === 'ambiguous') {
        return {
          condition,
          matched: false,
          reason: `存在 ${resolved.count} 个重复字段键匹配「${condition.fieldKey}」，已拒绝按顺序猜取`,
        }
      }
      const cell = resolved.status === 'found' ? resolved.cell : null
      const formatted = formatFieldCellDisplay(cell)
      const matched =
        expectedStatuses.includes(formatted.status) &&
        !(formatted.status === 'confirmed' && (isNonMeasuredRecord(record) || cell?.status !== 'confirmed'))
      return matched
        ? { condition, matched: true }
        : {
            condition,
            matched: false,
            reason: `字段「${cell?.label ?? condition.fieldKey}」检出状态为「${formatted.statusLabel}」，不满足「${condition.label}」`,
          }
    }

    const dupDetectKeys = new Set<string>()
    const seenDetectFieldKeys = new Set<string>()
    for (const cell of record.fields ?? []) {
      const k = cell.key.trim()
      if (seenDetectFieldKeys.has(k)) {
        dupDetectKeys.add(k)
      } else {
        seenDetectFieldKeys.add(k)
      }
    }
    const matched = Boolean(
      record.fields?.some((cell) => {
        if (dupDetectKeys.has(cell.key.trim())) return false
        const formatted = formatFieldCellDisplay(cell)
        if (!expectedStatuses.includes(formatted.status)) return false
        if (formatted.status === 'confirmed' && (isNonMeasuredRecord(record) || cell.status !== 'confirmed')) {
          return false
        }
        return true
      }),
    )
    return matched
      ? { condition, matched: true }
      : {
          condition,
          matched: false,
          reason: `记录中不存在满足「${condition.label}」的检出状态`,
        }
  }

  if (condition.kind === 'sample') {
    const targets = (
      condition.expectedValues && condition.expectedValues.length > 0
        ? condition.expectedValues
        : [condition.value]
    )
      .map(normalizeText)
      .filter((t) => t.length > 0)

    if (targets.length === 0) {
      return {
        condition,
        matched: false,
        reason: `样品条件「${condition.label}」缺少有效的样品标识`,
      }
    }

    const hasExplicitFieldKey =
      typeof condition.fieldKey === 'string' && condition.fieldKey.trim().length > 0
    let resolved: ResolvedRecordFieldCell
    if (hasExplicitFieldKey) {
      resolved = resolveRecordFieldCell(record, condition)
    } else {
      const sampleMatches = record.fields?.filter(isSampleLikeField) ?? []
      if (sampleMatches.length === 0) {
        resolved = { status: 'missing' }
      } else if (sampleMatches.length > 1) {
        resolved = { status: 'ambiguous', count: sampleMatches.length }
      } else {
        resolved = { status: 'found', cell: sampleMatches[0]! }
      }
    }

    // Confirmed sample conditions NEVER fall back to title/summary/code; raw text search stays in text_query.
    const pre = evaluateConfirmedCellPrecondition(record, resolved, condition)
    if (!pre.ok) {
      return { condition, matched: false, reason: pre.reason }
    }
    const matched = matchExactSampleIdentifier(pre.formatted.rawText, targets)
    return matched
      ? { condition, matched: true }
      : {
          condition,
          matched: false,
          reason: `样品字段「${pre.cell.label}」当前值「${pre.formatted.text}」不满足「${condition.label}」`,
        }
  }

  if (condition.kind === 'date_range') {
    const localDate = record.occurred.localDate?.trim() ?? ''
    if (record.occurred.precision === 'unknown' || localDate.length === 0) {
      return {
        condition,
        matched: false,
        reason: `发生日期待补，不满足日期条件「${condition.label}」`,
      }
    }
    let from = ''
    let to = ''
    if (condition.expectedValues && condition.expectedValues.length >= 2) {
      from = condition.expectedValues[0]!.trim()
      to = condition.expectedValues[1]!.trim()
    } else if (condition.value.includes('..') || condition.value.includes('~')) {
      const parts = condition.value.split(/\.\.|~/).map((p) => p.trim())
      from = parts[0] ?? ''
      to = parts[1] ?? ''
    } else {
      from = condition.value.trim()
      to = condition.value.trim()
    }
    const afterFrom = from.length === 0 || localDate >= from
    const beforeTo = to.length === 0 || localDate <= to
    return afterFrom && beforeTo
      ? { condition, matched: true }
      : {
          condition,
          matched: false,
          reason: `发生日期「${localDate}」不在条件「${condition.label}」范围内`,
        }
  }

  // text_query
  const needle = normalizeText(condition.value)
  if (needle.length === 0) {
    return { condition, matched: true }
  }
  const haystack = normalizeText(
    [
      record.code ?? '',
      record.title,
      record.summary ?? '',
      ...memberFolders.map((dir) => dir.label),
      ...(record.fields ?? []).map((cell) => `${cell.label} ${cell.value ?? ''} ${cell.unit ?? ''}`),
    ].join(' '),
  )
  const matched = haystack.includes(needle)
  return matched
    ? { condition, matched: true }
    : {
        condition,
        matched: false,
        reason: `内容不再包含关键词「${condition.value}」`,
      }
}

export function evaluateRecordAgainstSmartView(
  record: LibraryRecordItem,
  view: SmartViewItem,
  activeFolders: readonly LibraryFolderItem[],
): SmartViewRecordEvaluation {
  const checks = view.conditions.map((condition) =>
    evaluateSingleCondition(record, condition, activeFolders),
  )
  const unmetChecks = checks.filter((entry) => !entry.matched)
  return {
    matches: unmetChecks.length === 0,
    unmetConditions: unmetChecks.map((entry) => entry.condition),
    unmetConditionLabels: unmetChecks.map((entry) => entry.condition.label),
    reasons: unmetChecks
      .map((entry) => entry.reason)
      .filter((reason): reason is string => typeof reason === 'string' && reason.length > 0),
    checks,
  }
}

export function explainSmartViewConditionMismatch(
  record: LibraryRecordItem,
  view: SmartViewItem,
  activeFolders: readonly LibraryFolderItem[],
): SmartViewDepartureExplanation | null {
  const evaluation = evaluateRecordAgainstSmartView(record, view, activeFolders)
  if (evaluation.matches) return null
  const labels = evaluation.unmetConditionLabels
  const detailText =
    evaluation.reasons.length > 0
      ? evaluation.reasons.join('；')
      : `不再满足条件：${labels.join('、')}`
  return {
    unmetConditionLabels: labels,
    reason: `记录已保存且未被删除，但因不再满足「${view.label}」的筛选条件（${labels.join('、')}）而已离开当前视图：${detailText}。`,
  }
}

export function filterRecordsBySmartView(
  records: readonly LibraryRecordItem[],
  view: SmartViewItem,
  activeFolders: readonly LibraryFolderItem[],
): LibraryRecordItem[] {
  const unique = deduplicateRecordsById(records)
  return unique.filter(
    (record) => evaluateRecordAgainstSmartView(record, view, activeFolders).matches,
  )
}

const ALLOWED_SMART_VIEW_RECEIPT_KEYS = new Set([
  'id',
  'label',
  'version',
  'query',
  'mode',
  'conditions',
  'pinned',
  'visibleColumnKeys',
  'showCommonColumns',
  'defaultPresentation',
  'removed',
])

const ALLOWED_CONDITION_RECEIPT_KEYS = new Set([
  'id',
  'kind',
  'fieldKey',
  'label',
  'value',
  'explanation',
  'role',
  'targetId',
  'removable',
  'numericRange',
  'expectedValues',
])

const ALLOWED_NUMERIC_RANGE_KEYS = new Set([
  'min',
  'max',
  'minExclusive',
  'maxExclusive',
  'unit',
])

function failSmartViewReceipt(): SmartViewMutationReceiptValidationResult {
  return {
    ok: false,
    code: 'INVALID_RECEIPT',
    message: SMART_VIEW_INVALID_RECEIPT_MESSAGE,
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return false
  if (Object.getOwnPropertySymbols(value).length > 0) return false
  return true
}

function isStrictPlainArray(value: unknown): value is unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return false
  if (Object.getOwnPropertySymbols(value).length > 0) return false
  const len = value.length
  const ownNames = Object.getOwnPropertyNames(value)
  if (ownNames.length !== len + 1) return false
  for (const name of ownNames) {
    if (name === 'length') continue
    const idx = Number(name)
    if (!Number.isInteger(idx) || idx < 0 || idx >= len || String(idx) !== name) {
      return false
    }
  }
  return true
}

function readPlainStringArray(value: unknown): string[] | null {
  if (!isStrictPlainArray(value)) return null
  const out: string[] = []
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i]
    if (typeof item !== 'string' || findForbiddenUnicode(item) !== null) return null
    out.push(item)
  }
  return out
}

function parsePlainCondition(raw: unknown): SmartViewCondition | null {
  if (!isPlainObject(raw)) return null
  for (const key of Object.getOwnPropertyNames(raw)) {
    if (!ALLOWED_CONDITION_RECEIPT_KEYS.has(key)) return null
  }
  for (const req of ['id', 'kind', 'label', 'value', 'role'] as const) {
    if (!Object.prototype.hasOwnProperty.call(raw, req)) return null
  }

  // Single-read every property into a local const to eliminate TOCTOU on stateful getters.
  const id = raw.id
  const kind = raw.kind
  const label = raw.label
  const value = raw.value
  const role = raw.role
  if (
    typeof id !== 'string' ||
    id.trim().length === 0 ||
    findForbiddenUnicode(id) !== null ||
    typeof kind !== 'string' ||
    !VALID_CONDITION_KINDS.has(kind) ||
    typeof label !== 'string' ||
    label.trim().length === 0 ||
    findForbiddenUnicode(label) !== null ||
    typeof value !== 'string' ||
    findForbiddenUnicode(value) !== null ||
    typeof role !== 'string' ||
    !VALID_CONDITION_ROLES.has(role)
  ) {
    return null
  }

  const parsed: SmartViewCondition = {
    id,
    kind: kind as SmartViewConditionKind,
    label,
    value,
    role: role as SmartViewConditionRole,
  }

  if (Object.prototype.hasOwnProperty.call(raw, 'fieldKey')) {
    const fieldKey = raw.fieldKey
    if (fieldKey !== undefined) {
      if (typeof fieldKey !== 'string' || findForbiddenUnicode(fieldKey) !== null) return null
      parsed.fieldKey = fieldKey
    }
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'explanation')) {
    const explanation = raw.explanation
    if (explanation !== undefined) {
      if (typeof explanation !== 'string' || findForbiddenUnicode(explanation) !== null) {
        return null
      }
      parsed.explanation = explanation
    }
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'targetId')) {
    const targetId = raw.targetId
    if (targetId !== undefined) {
      if (typeof targetId !== 'string' || findForbiddenUnicode(targetId) !== null) return null
      parsed.targetId = targetId
    }
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'removable')) {
    const removable = raw.removable
    if (removable !== undefined) {
      if (typeof removable !== 'boolean') return null
      parsed.removable = removable
    }
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'numericRange')) {
    const rawRange = raw.numericRange
    if (rawRange !== undefined) {
      if (!isPlainObject(rawRange)) return null
      for (const k of Object.getOwnPropertyNames(rawRange)) {
        if (!ALLOWED_NUMERIC_RANGE_KEYS.has(k)) return null
      }
      const range: SmartViewConditionNumericRange = {}
      if (Object.prototype.hasOwnProperty.call(rawRange, 'min')) {
        const min = rawRange.min
        if (min !== undefined) {
          if (typeof min !== 'number' || !Number.isFinite(min)) return null
          range.min = min
        }
      }
      if (Object.prototype.hasOwnProperty.call(rawRange, 'max')) {
        const max = rawRange.max
        if (max !== undefined) {
          if (typeof max !== 'number' || !Number.isFinite(max)) return null
          range.max = max
        }
      }
      if (Object.prototype.hasOwnProperty.call(rawRange, 'minExclusive')) {
        const minExclusive = rawRange.minExclusive
        if (minExclusive !== undefined) {
          if (typeof minExclusive !== 'boolean') return null
          range.minExclusive = minExclusive
        }
      }
      if (Object.prototype.hasOwnProperty.call(rawRange, 'maxExclusive')) {
        const maxExclusive = rawRange.maxExclusive
        if (maxExclusive !== undefined) {
          if (typeof maxExclusive !== 'boolean') return null
          range.maxExclusive = maxExclusive
        }
      }
      if (Object.prototype.hasOwnProperty.call(rawRange, 'unit')) {
        const unit = rawRange.unit
        if (unit !== undefined) {
          if (typeof unit !== 'string' || findForbiddenUnicode(unit) !== null) return null
          range.unit = unit
        }
      }
      parsed.numericRange = range
    }
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'expectedValues')) {
    const rawExpected = raw.expectedValues
    if (rawExpected !== undefined) {
      const arr = readPlainStringArray(rawExpected)
      if (!arr) return null
      parsed.expectedValues = arr
    }
  }

  return parsed
}

function areStringArraysEqual(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === undefined && b === undefined) return true
  if (a === undefined || b === undefined) return false
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function areNumericRangesEqual(
  a: SmartViewConditionNumericRange | undefined,
  b: SmartViewConditionNumericRange | undefined,
): boolean {
  if (a === undefined && b === undefined) return true
  if (a === undefined || b === undefined) return false
  return (
    Object.is(a.min, b.min) &&
    Object.is(a.max, b.max) &&
    Boolean(a.minExclusive) === Boolean(b.minExclusive) &&
    Boolean(a.maxExclusive) === Boolean(b.maxExclusive) &&
    (a.unit ?? undefined) === (b.unit ?? undefined)
  )
}

function areSmartViewConditionsEqual(
  actual: readonly SmartViewCondition[],
  expected: readonly SmartViewCondition[],
): boolean {
  if (actual.length !== expected.length) return false
  for (let i = 0; i < actual.length; i += 1) {
    const a = actual[i]!
    const b = expected[i]!
    if (
      a.id !== b.id ||
      a.kind !== b.kind ||
      a.label !== b.label ||
      a.value !== b.value ||
      a.role !== b.role ||
      (a.fieldKey ?? undefined) !== (b.fieldKey ?? undefined) ||
      (a.explanation ?? undefined) !== (b.explanation ?? undefined) ||
      (a.targetId ?? undefined) !== (b.targetId ?? undefined) ||
      (a.removable ?? true) !== (b.removable ?? true) ||
      !areStringArraysEqual(a.expectedValues, b.expectedValues) ||
      !areNumericRangesEqual(a.numericRange, b.numericRange)
    ) {
      return false
    }
  }
  return true
}

export function cloneSmartViewConditions(
  conditions: readonly SmartViewCondition[],
): SmartViewCondition[] {
  return conditions.map((c) => ({
    ...c,
    ...(c.expectedValues !== undefined ? { expectedValues: [...c.expectedValues] } : {}),
    ...(c.numericRange !== undefined ? { numericRange: { ...c.numericRange } } : {}),
  }))
}

export function validateSmartViewMutationReceipt(
  command: SmartViewMutationCommand,
  result: unknown,
  baseline?: SmartViewMutationReceiptBaseline,
): SmartViewMutationReceiptValidationResult {
  if (result === undefined) {
    return { ok: true, smartView: null }
  }

  try {
    if (!isPlainObject(result)) {
      return failSmartViewReceipt()
    }
    for (const key of Object.getOwnPropertyNames(result)) {
      if (!ALLOWED_SMART_VIEW_RECEIPT_KEYS.has(key)) {
        return failSmartViewReceipt()
      }
    }
    for (const reqKey of ['id', 'label', 'version', 'conditions'] as const) {
      if (!Object.prototype.hasOwnProperty.call(result, reqKey)) {
        return failSmartViewReceipt()
      }
    }

    // Single-read every property into a local const to prevent TOCTOU getter flipping.
    const rawId = result.id
    const rawLabel = result.label
    const rawVersion = result.version
    const rawConditions = result.conditions

    if (
      typeof rawId !== 'string' ||
      rawId.trim().length === 0 ||
      findForbiddenUnicode(rawId) !== null ||
      typeof rawLabel !== 'string' ||
      rawLabel.trim().length === 0 ||
      findForbiddenUnicode(rawLabel) !== null ||
      typeof rawVersion !== 'number' ||
      !Number.isSafeInteger(rawVersion) ||
      rawVersion < 1
    ) {
      return failSmartViewReceipt()
    }

    if (!isStrictPlainArray(rawConditions)) {
      return failSmartViewReceipt()
    }

    const parsedConditions: SmartViewCondition[] = []
    const seenConditionIds = new Set<string>()
    for (let i = 0; i < rawConditions.length; i += 1) {
      const parsed = parsePlainCondition(rawConditions[i])
      if (!parsed || seenConditionIds.has(parsed.id)) {
        return failSmartViewReceipt()
      }
      seenConditionIds.add(parsed.id)
      parsedConditions.push(parsed)
    }

    const parsedView: SmartViewItem = {
      id: rawId,
      label: rawLabel,
      version: rawVersion,
      conditions: parsedConditions,
    }

    if (Object.prototype.hasOwnProperty.call(result, 'query')) {
      const query = result.query
      if (query !== undefined) {
        if (typeof query !== 'string' || findForbiddenUnicode(query) !== null) {
          return failSmartViewReceipt()
        }
        parsedView.query = query
      }
    }
    if (Object.prototype.hasOwnProperty.call(result, 'mode')) {
      const mode = result.mode
      if (mode !== undefined) {
        if (mode !== 'smart' && mode !== 'literal') {
          return failSmartViewReceipt()
        }
        parsedView.mode = mode
      }
    }
    if (Object.prototype.hasOwnProperty.call(result, 'pinned')) {
      const pinned = result.pinned
      if (pinned !== undefined) {
        if (typeof pinned !== 'boolean') {
          return failSmartViewReceipt()
        }
        parsedView.pinned = pinned
      }
    }
    if (Object.prototype.hasOwnProperty.call(result, 'visibleColumnKeys')) {
      const rawVisibleCols = result.visibleColumnKeys
      if (rawVisibleCols !== undefined) {
        const cols = readPlainStringArray(rawVisibleCols)
        if (!cols) return failSmartViewReceipt()
        parsedView.visibleColumnKeys = cols
      }
    }
    if (Object.prototype.hasOwnProperty.call(result, 'showCommonColumns')) {
      const showCommon = result.showCommonColumns
      if (showCommon !== undefined) {
        if (typeof showCommon !== 'boolean') {
          return failSmartViewReceipt()
        }
        parsedView.showCommonColumns = showCommon
      }
    }
    if (Object.prototype.hasOwnProperty.call(result, 'defaultPresentation')) {
      const defaultPresentation = result.defaultPresentation
      if (defaultPresentation !== undefined) {
        if (defaultPresentation !== 'table' && defaultPresentation !== 'cards') {
          return failSmartViewReceipt()
        }
        parsedView.defaultPresentation = defaultPresentation
      }
    }
    if (Object.prototype.hasOwnProperty.call(result, 'removed')) {
      const removed = result.removed
      if (removed !== undefined) {
        if (typeof removed !== 'boolean') {
          return failSmartViewReceipt()
        }
        parsedView.removed = removed
      }
    }

    if (parsedView.removed === true) {
      return failSmartViewReceipt()
    }

    if (!Number.isSafeInteger(command.baseVersion) || command.baseVersion < 1) {
      return failSmartViewReceipt()
    }
    const expectedVersion = command.baseVersion + 1
    if (
      !Number.isSafeInteger(expectedVersion) ||
      parsedView.id !== command.id ||
      parsedView.version !== expectedVersion
    ) {
      return failSmartViewReceipt()
    }

    if (baseline?.label !== undefined && parsedView.label !== baseline.label) {
      return failSmartViewReceipt()
    }

    const hasBaselineVisibleCols =
      baseline !== undefined &&
      Object.prototype.hasOwnProperty.call(baseline, 'visibleColumnKeys')

    if (command.action === 'pin') {
      if (parsedView.pinned !== command.pinned) {
        return failSmartViewReceipt()
      }
      if (
        baseline?.conditions !== undefined &&
        !areSmartViewConditionsEqual(parsedView.conditions, baseline.conditions)
      ) {
        return failSmartViewReceipt()
      }
      if (
        baseline?.conditionIds !== undefined &&
        !areStringArraysEqual(
          parsedView.conditions.map((c) => c.id),
          baseline.conditionIds,
        )
      ) {
        return failSmartViewReceipt()
      }
      if (
        hasBaselineVisibleCols &&
        !areStringArraysEqual(parsedView.visibleColumnKeys, baseline.visibleColumnKeys)
      ) {
        return failSmartViewReceipt()
      }
      if (
        baseline?.showCommonColumns !== undefined &&
        Boolean(parsedView.showCommonColumns) !== baseline.showCommonColumns
      ) {
        return failSmartViewReceipt()
      }
      return { ok: true, smartView: parsedView }
    }

    if (command.action === 'remove_condition') {
      if (parsedView.conditions.some((c) => c.id === command.conditionId)) {
        return failSmartViewReceipt()
      }
      if (baseline?.conditions !== undefined) {
        const expectedRemainingConditions = baseline.conditions.filter(
          (c) => c.id !== command.conditionId,
        )
        if (!areSmartViewConditionsEqual(parsedView.conditions, expectedRemainingConditions)) {
          return failSmartViewReceipt()
        }
      }
      if (baseline?.conditionIds !== undefined) {
        const expectedRemaining = baseline.conditionIds.filter((id) => id !== command.conditionId)
        if (
          !areStringArraysEqual(
            parsedView.conditions.map((c) => c.id),
            expectedRemaining,
          )
        ) {
          return failSmartViewReceipt()
        }
      }
      if (baseline?.pinned !== undefined && Boolean(parsedView.pinned) !== baseline.pinned) {
        return failSmartViewReceipt()
      }
      if (
        hasBaselineVisibleCols &&
        !areStringArraysEqual(parsedView.visibleColumnKeys, baseline.visibleColumnKeys)
      ) {
        return failSmartViewReceipt()
      }
      if (
        baseline?.showCommonColumns !== undefined &&
        Boolean(parsedView.showCommonColumns) !== baseline.showCommonColumns
      ) {
        return failSmartViewReceipt()
      }
      return { ok: true, smartView: parsedView }
    }

    // command.action === 'update_columns'
    if (parsedView.showCommonColumns !== command.showCommonColumns) {
      return failSmartViewReceipt()
    }
    if (!parsedView.visibleColumnKeys) {
      return failSmartViewReceipt()
    }
    if (!areStringArraysEqual(parsedView.visibleColumnKeys, command.visibleColumnKeys)) {
      return failSmartViewReceipt()
    }
    if (
      baseline?.conditions !== undefined &&
      !areSmartViewConditionsEqual(parsedView.conditions, baseline.conditions)
    ) {
      return failSmartViewReceipt()
    }
    if (
      baseline?.conditionIds !== undefined &&
      !areStringArraysEqual(
        parsedView.conditions.map((c) => c.id),
        baseline.conditionIds,
      )
    ) {
      return failSmartViewReceipt()
    }
    if (baseline?.pinned !== undefined && Boolean(parsedView.pinned) !== baseline.pinned) {
      return failSmartViewReceipt()
    }

    return { ok: true, smartView: parsedView }
  } catch {
    return failSmartViewReceipt()
  }
}
