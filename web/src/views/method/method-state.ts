import { containsMethodPath, methodPaths } from '../../../../contracts/method-path.ts'
import { isTemplateSnapshot, type TemplateSnapshot } from '../../../../contracts/template.ts'
import { escapeMarkdownInline } from '../../../../modules/render/markdown/escape.ts'
import { hasForbiddenTemplateText } from '../../../../modules/render/template/index.ts'
import type {
  MethodClearedAuditSummary,
  MethodDecoyHit,
  MethodDecoyHitCategory,
  MethodExtractionSource,
  MethodHandwrittenWarning,
  MethodSourceField,
  MethodStepDeleteImpact,
  ProposedConditionValue,
} from './types.ts'

export const HANDWRITTEN_CONFIRM_LABEL =
  '我已核对全部手写步骤说明，确认不含历史实测或私密信息'

export const ZERO_HISTORY_PROMISE_TEXT =
  '强制清空边界：历史实验/记录、历史样本、历史实测值与结果、实际日期、返工关联、附件/来源引用、个人身份、本机私有路径及讨论摘录均已剥离，零历史数据进入纯方法模板。'

export const MIN_PLAN_GROUP_COUNT = 1
export const MAX_PLAN_GROUP_COUNT = 20

const MAX_POSITIVE_INT = 2_147_483_647

const WINDOWS_PATH_GLOBAL_RE = /(?<![A-Za-z0-9+.-])[A-Za-z]:[\\/][^\s"'<>|）)】，,;；]*/g
const WINDOWS_PATH_TEST_RE = /(?<![A-Za-z0-9+.-])[A-Za-z]:[\\/]/
const UNC_PATH_GLOBAL_RE = /\\\\[^\s\\"'<>|]+\\[^\s\\"'<>|]+/g
const UNC_PATH_TEST_RE = /\\\\[^\s\\"'<>|]+\\[^\s\\"'<>|]+/
const EMAIL_GLOBAL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
const EMAIL_TEST_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/

const HISTORICAL_DATE_RE =
  /(?:\b\d{4}[-/.年]\d{1,2}(?:[-/.月]\d{1,2}日?)?|\d{1,2}月\d{1,2}日)/
const HISTORICAL_CODE_RE = /\b(?:E|L|S|WF|RUN|LOT|BATCH)-\d+\b/i
const HISTORICAL_MEASUREMENT_RE =
  /(?:实测|测得|读数|批号|首轮|上次|昨日|当天|pH\s*\d+(?:\.\d+)?|[+-]?\d+(?:\.\d+)?\s*(?:℃|°C|%|[mM]?[VvAa]|[mM]?[gGlL]|uL|μL|min)(?![A-Za-z]))/

const SCRUB_GLUE_WORDS_RE =
  /(?:参考|详见|见|来自|路径|编号|样本|记录|成员|用户|由|的|与|及|和|[\s/\\、，,：:；;·\-—]+)/g

let fallbackOpCounter = 0

export function serializeNumberKey(value: number): string {
  if (Number.isNaN(value)) return 'NaN'
  if (Object.is(value, -0)) return '-0'
  if (value === Number.POSITIVE_INFINITY) return '+Infinity'
  if (value === Number.NEGATIVE_INFINITY) return '-Infinity'
  return String(value)
}

export function serializeContextKey(key: string | number | undefined): string {
  if (key === undefined) return 'undef'
  if (typeof key === 'number') {
    return `num:${serializeNumberKey(key)}`
  }
  return `str:${key}`
}

export function buildMethodIdentity(
  contextKey: string | number | undefined,
  source: MethodExtractionSource,
): string {
  return JSON.stringify([
    serializeContextKey(contextKey),
    source.sourceWorkflowCode,
    serializeNumberKey(source.sourceWorkflowVersion),
    serializeNumberKey(source.currentMethodVersion),
  ])
}

export function createClientOperationId(prefix: 'method-export' | 'method-plan'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`
  }
  fallbackOpCounter += 1
  return `${prefix}-${Date.now().toString(36)}-${String(fallbackOpCounter)}`
}

export function makeProposedFieldKey(stepId: string, fieldIdx: number): string {
  return `${stepId}::${String(fieldIdx)}`
}

function serializePlannedCandidate(value: ProposedConditionValue | undefined): string {
  if (value === undefined) return 'undef'
  if (typeof value === 'boolean') return value ? 'bool:true' : 'bool:false'
  if (typeof value === 'number') return `num:${serializeNumberKey(value)}`
  return `str:${value}`
}

export function computeProposedFieldSignature(
  stepId: string,
  fieldIdx: number,
  field: MethodSourceField,
): string {
  return JSON.stringify([
    stepId,
    fieldIdx,
    field.label,
    field.unit ?? null,
    serializePlannedCandidate(field.plannedCandidate),
  ])
}

export function computeSourceCandidateStructureSignature(
  source: MethodExtractionSource,
): string {
  return JSON.stringify({
    title: source.title,
    steps: source.steps.map((step) => ({
      stepId: step.stepId,
      action: step.action,
      optional: step.optional,
      dependsOnIds: step.dependsOnIds,
      inputs: step.inputs,
      outputs: step.outputs,
      rule: step.rule ?? null,
      experiment: step.experiment
        ? {
            title: step.experiment.title,
            version: serializeNumberKey(step.experiment.version),
          }
        : null,
      handwrittenNote: step.handwrittenNote ?? null,
      fields: step.fields.map((field, fieldIdx) =>
        computeProposedFieldSignature(step.stepId, fieldIdx, field),
      ),
    })),
  })
}

export function computeSourceDecoyInventorySignature(
  source: MethodExtractionSource,
): string {
  return JSON.stringify({
    privateDecoys: source.privateDecoys,
    historicalStripped: {
      recordCodes: source.historicalStripped.recordCodes,
      sampleCodes: source.historicalStripped.sampleCodes,
      actualDates: source.historicalStripped.actualDates,
      attachmentNames: source.historicalStripped.attachmentNames,
      personalIdentifiers: source.historicalStripped.personalIdentifiers,
      privatePaths: source.historicalStripped.privatePaths,
      discussionComments: source.historicalStripped.discussionComments,
      reworkLinks: source.historicalStripped.reworkLinks,
    },
    stepHistorical: source.steps.map((step) => ({
      stepId: step.stepId,
      recordCodes: step.recordCodes ?? [],
      sampleCodes: step.sampleCodes ?? [],
      actualDate: step.actualDate ?? null,
      retryOfStepId: step.retryOfStepId ?? null,
      attachments: step.attachments ?? [],
      actualHistoricalValuePresent: step.fields.map(
        (field) => field.actualHistoricalValue !== undefined,
      ),
    })),
  })
}

export function buildProposedFieldSignatureMap(
  source: MethodExtractionSource,
): ReadonlyMap<string, string> {
  const map = new Map<string, string>()
  const seenStepIds = new Set<string>()
  const duplicateStepIds = new Set<string>()

  for (const step of source.steps) {
    if (seenStepIds.has(step.stepId)) {
      duplicateStepIds.add(step.stepId)
    } else {
      seenStepIds.add(step.stepId)
    }
  }

  for (const step of source.steps) {
    if (duplicateStepIds.has(step.stepId)) continue
    for (let fieldIdx = 0; fieldIdx < step.fields.length; fieldIdx += 1) {
      const field = step.fields[fieldIdx]
      if (!field || field.plannedCandidate === undefined) continue
      const key = makeProposedFieldKey(step.stepId, fieldIdx)
      map.set(key, computeProposedFieldSignature(step.stepId, fieldIdx, field))
    }
  }

  return map
}

export function pruneOptedInProposedMap(
  prev: ReadonlyMap<string, string>,
  currentFieldSigsByKey: ReadonlyMap<string, string>,
): { readonly next: ReadonlyMap<string, string>; readonly prunedCount: number } {
  const next = new Map<string, string>()
  let prunedCount = 0
  for (const [key, confirmedSig] of prev.entries()) {
    const currentSig = currentFieldSigsByKey.get(key)
    if (currentSig !== undefined && currentSig === confirmedSig) {
      next.set(key, confirmedSig)
    } else {
      prunedCount += 1
    }
  }
  return { next, prunedCount }
}

export function deriveActiveOptedInKeys(
  optedInByKey: ReadonlyMap<string, string>,
  currentFieldSigsByKey: ReadonlyMap<string, string>,
  hasStructureError: boolean,
): ReadonlySet<string> {
  const active = new Set<string>()
  if (hasStructureError) return active
  for (const [key, confirmedSig] of optedInByKey.entries()) {
    if (currentFieldSigsByKey.get(key) === confirmedSig) {
      active.add(key)
    }
  }
  return active
}

export function validateMethodSourceStructure(
  source: MethodExtractionSource,
): readonly string[] {
  const reasons: string[] = []
  const seenStepIds = new Set<string>()
  const duplicateStepIds = new Set<string>()
  const allStepIds = new Set<string>()

  for (let i = 0; i < source.steps.length; i += 1) {
    const step = source.steps[i]
    if (!step) continue
    const stepId = step.stepId
    if (
      typeof stepId !== 'string' ||
      stepId.trim().length === 0 ||
      hasInvalidUnicodeCodeUnit(stepId)
    ) {
      reasons.push(`第 ${String(i + 1)} 个步骤的标识无效或包含非法字符，已拒绝生成纯方法模板。`)
      continue
    }
    allStepIds.add(stepId)
    if (seenStepIds.has(stepId)) {
      if (!duplicateStepIds.has(stepId)) {
        duplicateStepIds.add(stepId)
        reasons.push(`检测到重复步骤标识「${stepId}」，已拒绝生成纯方法模板。`)
      }
    } else {
      seenStepIds.add(stepId)
    }
  }

  for (let i = 0; i < source.steps.length; i += 1) {
    const step = source.steps[i]
    if (!step) continue
    const stepId = step.stepId
    const validStepId =
      typeof stepId === 'string' &&
      stepId.trim().length > 0 &&
      !hasInvalidUnicodeCodeUnit(stepId)
    const stepLabel = validStepId ? stepId : `#${String(i + 1)}`
    let reportedSelfLoop = false
    const reportedUnknown = new Set<string>()
    const seenDeps = new Set<string>()
    const reportedDuplicateDeps = new Set<string>()

    for (const depId of step.dependsOnIds) {
      if (validStepId && depId === stepId) {
        if (!reportedSelfLoop) {
          reportedSelfLoop = true
          reasons.push(`步骤「${stepLabel}」存在自环依赖，已拒绝生成纯方法模板。`)
        }
        continue
      }
      if (
        typeof depId !== 'string' ||
        depId.trim().length === 0 ||
        hasInvalidUnicodeCodeUnit(depId)
      ) {
        reasons.push(`步骤「${stepLabel}」包含无效的前置依赖标识，已拒绝生成纯方法模板。`)
        continue
      }
      if (!allStepIds.has(depId)) {
        if (!reportedUnknown.has(depId)) {
          reportedUnknown.add(depId)
          reasons.push(`步骤「${stepLabel}」依赖了不存在的步骤标识「${depId}」。`)
        }
        continue
      }
      if (seenDeps.has(depId)) {
        if (!reportedDuplicateDeps.has(depId)) {
          reportedDuplicateDeps.add(depId)
          reasons.push(`步骤「${stepLabel}」包含重复的前置依赖标识「${depId}」，已拒绝生成纯方法模板。`)
        }
        continue
      }
      seenDeps.add(depId)
    }
  }

  return reasons
}

export function computeNextMethodVersion(currentMethodVersion: number): number {
  if (!Number.isFinite(currentMethodVersion) || currentMethodVersion < 0) {
    return 1
  }
  const next = Math.floor(currentMethodVersion) + 1
  if (next < 1) return 1
  if (next > MAX_POSITIVE_INT) return MAX_POSITIVE_INT
  return next
}

export function createActionMap(): Record<string, string> {
  return Object.create(null) as Record<string, string>
}

export function readDraftAction(
  draftActionsByStepId: Readonly<Record<string, string>>,
  stepId: string,
  fallback: string,
): string {
  return Object.prototype.hasOwnProperty.call(draftActionsByStepId, stepId)
    ? (draftActionsByStepId[stepId] ?? fallback)
    : fallback
}

export function updateDraftActionMap(
  prev: Readonly<Record<string, string>>,
  stepId: string,
  nextValue: string,
): Readonly<Record<string, string>> {
  const next = createActionMap()
  for (const key of Object.keys(prev)) {
    const value = prev[key]
    if (value !== undefined) {
      next[key] = value
    }
  }
  next[stepId] = nextValue
  return next
}

export function buildInitialActionsMap(
  source: MethodExtractionSource,
): Readonly<Record<string, string>> {
  const map = createActionMap()
  for (const step of source.steps) {
    map[step.stepId] = step.action
  }
  return map
}

export function buildInitialIncludedStepIds(source: MethodExtractionSource): readonly string[] {
  return source.steps.map((step) => step.stepId)
}

export function hasInvalidUnicodeCodeUnit(value: string): boolean {
  return hasForbiddenTemplateText(value)
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const SHORT_ASCII_ALNUM_TOKEN_RE = /^[A-Za-z0-9]{1,3}$/

const MARKDOWN_BACKSLASH_UNESCAPE_RE = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g

const HTML_ENTITY_DECODE_RE = /&(#[xX][0-9a-fA-F]{1,32}|#\d{1,32}|[a-zA-Z]{2,32});/g

const PERCENT_ENCODED_RUN_RE = /(?:%[0-9a-fA-F]{2})+/g

const INVISIBLE_SPLITTER_CLASS = '[\\p{Default_Ignorable_Code_Point}\\p{Cf}\\p{Variation_Selector}]'

const INVISIBLE_SPLITTERS_RE =
  /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Variation_Selector}]/gu

const HYPHEN_LOOKALIKE_CLASS = '[-\\u2010-\\u2013\\u2212]'

const HYPHEN_LOOKALIKES_RE = /[\u2010-\u2013\u2212]/g

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  commat: '@',
  sol: '/',
  bsol: '\\',
  colon: ':',
  hyphen: '-',
  dash: '-',
  minus: '-',
  period: '.',
  lowbar: '_',
  num: '#',
  semi: ';',
  comma: ',',
  lpar: '(',
  rpar: ')',
  lsqb: '[',
  rsqb: ']',
  lcub: '{',
  rcub: '}',
  vert: '|',
  excl: '!',
  quest: '?',
  percnt: '%',
  dollar: '$',
  plus: '+',
  equals: '=',
  ast: '*',
  tilde: '~',
  grave: '`',
  hat: '^',
  zwj: '\u200D',
  zwnj: '\u200C',
  zerowidthspace: '\u200B',
  negativethinspace: '\u200B',
  negativemediumspace: '\u200B',
  negativethickspace: '\u200B',
  negativeverythinspace: '\u200B',
  lrm: '\u200E',
  rlm: '\u200F',
  shy: '\u00AD',
  nobreak: '\u2060',
  applyfunction: '\u2061',
  af: '\u2061',
  invisibletimes: '\u2062',
  it: '\u2062',
  invisiblecomma: '\u2063',
  ic: '\u2063',
}

const EXACT_TEMPLATE_BOILERPLATE_LINES = new Set<string>([
  '> 状态：未执行（仅方法模板）。本模板仅包含已审核的方法结构、通用规则与明确选择的拟定条件，不包含任何历史记录、样品、实测结果、个人标识或附件原件，脱离应用离线可读。',
  '- 范围：仅方法模板（scope: method）',
  '- 执行状态：未执行（planned）',
])

const FIELD_PROPOSED_SEPARATOR = '：拟定条件（planned）：'
const STEP_HEADING_RE = /^### 步骤 (\d+)：(.*)$/
const NUMERIC_PROPOSED_VALUE_RE = /^([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?:\s+(.*))?$/

type ForbiddenDecoyMatcher = {
  readonly token: string
  readonly matchMode: 'substring' | 'boundary'
}

function buildDecoyTokenRegExp(matcher: ForbiddenDecoyMatcher, flags: 'i' | 'gi'): RegExp {
  const escaped = escapeRegExp(matcher.token)
  if (matcher.matchMode === 'boundary') {
    return new RegExp(
      `(?<![A-Za-z0-9_-]|\\d\\.)${escaped}(?![A-Za-z0-9_-]|\\.\\d|\\p{M})`,
      `${flags}u`,
    )
  }
  return new RegExp(escaped, flags)
}

function buildInvisibleTolerantDecoyRegExp(
  matcher: ForbiddenDecoyMatcher,
  flags: 'i' | 'gi',
): RegExp | null {
  const stripped = stripInvisibleSplitters(matcher.token)
  const chars = Array.from(stripped)
  if (chars.length === 0) return null

  const parts = chars.map((ch) => {
    if (matcher.matchMode === 'substring' && foldHyphenLookalikes(ch) === '-') {
      return HYPHEN_LOOKALIKE_CLASS
    }
    return escapeRegExp(ch)
  })
  const pattern = parts.join(`${INVISIBLE_SPLITTER_CLASS}*`)

  if (matcher.matchMode === 'boundary') {
    return new RegExp(
      `(?<![A-Za-z0-9_-]|\\d\\.)${pattern}(?![A-Za-z0-9_-]|\\.\\d|\\p{M})`,
      `${flags}u`,
    )
  }
  return new RegExp(pattern, `${flags}u`)
}

function collectForbiddenDecoyMatchers(
  source: MethodExtractionSource,
): readonly ForbiddenDecoyMatcher[] {
  const substringByLower = new Map<string, string>()
  const boundaryByLower = new Map<string, string>()

  const addSubstring = (item: string | undefined) => {
    if (typeof item !== 'string') return
    const trimmed = item.trim()
    if (trimmed.length === 0) return
    const key = trimmed.toLowerCase()
    if (!substringByLower.has(key)) {
      substringByLower.set(key, trimmed)
    }
    boundaryByLower.delete(key)
    const nfkcKey = stripInvisibleSplitters(trimmed).normalize('NFKC').toLowerCase()
    if (nfkcKey.length > 0) {
      boundaryByLower.delete(nfkcKey)
    }
  }

  const addAllSubstring = (items: readonly string[] | undefined) => {
    if (!items) return
    for (const item of items) {
      addSubstring(item)
    }
  }

  const addReworkToken = (item: string | undefined) => {
    if (typeof item !== 'string') return
    const trimmed = item.trim()
    if (trimmed.length === 0) return
    const key = trimmed.toLowerCase()
    if (substringByLower.has(key)) return
    const strippedForLength = stripInvisibleSplitters(trimmed)
    if (
      SHORT_ASCII_ALNUM_TOKEN_RE.test(trimmed) ||
      SHORT_ASCII_ALNUM_TOKEN_RE.test(strippedForLength)
    ) {
      if (!boundaryByLower.has(key)) {
        boundaryByLower.set(key, trimmed)
      }
    } else {
      substringByLower.set(key, trimmed)
    }
  }

  const addAllReworkTokens = (items: readonly string[] | undefined) => {
    if (!items) return
    for (const item of items) {
      addReworkToken(item)
    }
  }

  addAllSubstring(source.privateDecoys)
  addAllSubstring(source.historicalStripped.personalIdentifiers)
  addAllSubstring(source.historicalStripped.privatePaths)
  addAllSubstring(source.historicalStripped.discussionComments)
  addAllSubstring(source.historicalStripped.recordCodes)
  addAllSubstring(source.historicalStripped.sampleCodes)
  addAllSubstring(source.historicalStripped.attachmentNames)
  addAllSubstring(source.historicalStripped.actualDates)
  addAllReworkTokens(source.historicalStripped.reworkLinks)

  for (const step of source.steps) {
    addAllSubstring(step.recordCodes)
    addAllSubstring(step.sampleCodes)
    addAllSubstring(step.attachments)
    addSubstring(step.actualDate)
    addReworkToken(step.retryOfStepId)
  }

  const matchers: ForbiddenDecoyMatcher[] = []
  for (const token of substringByLower.values()) {
    matchers.push({ token, matchMode: 'substring' })
  }
  for (const token of boundaryByLower.values()) {
    matchers.push({ token, matchMode: 'boundary' })
  }

  return matchers.sort((a, b) => b.token.length - a.token.length)
}

export function collectForbiddenDecoys(source: MethodExtractionSource): readonly string[] {
  return collectForbiddenDecoyMatchers(source).map((matcher) => matcher.token)
}

type ExpectedProposedFieldLine = {
  readonly headerPart: string
  readonly kind: 'true' | 'false' | 'number' | 'string'
  readonly numericToken?: string | undefined
  readonly unitEscaped?: string | undefined
  remaining: number
}

function numericTokenMatchesSubstringDecoy(
  token: string,
  matchers: readonly ForbiddenDecoyMatcher[],
): boolean {
  const lower = token.toLowerCase()
  const nfkcLower = foldHyphenLookalikes(stripInvisibleSplitters(token).normalize('NFKC')).toLowerCase()
  for (const matcher of matchers) {
    if (matcher.matchMode !== 'substring') continue
    if (lower.includes(matcher.token.toLowerCase())) {
      return true
    }
    const nfkcMatcherLower = foldHyphenLookalikes(
      stripInvisibleSplitters(matcher.token).normalize('NFKC'),
    ).toLowerCase()
    if (nfkcMatcherLower.length > 0 && nfkcLower.includes(nfkcMatcherLower)) {
      return true
    }
  }
  return false
}

function buildExpectedProposedFieldLines(
  step: TemplateSnapshot['steps'][number],
  matchers: readonly ForbiddenDecoyMatcher[],
): ExpectedProposedFieldLine[] {
  const byKey = new Map<string, ExpectedProposedFieldLine>()
  for (const field of step.fields) {
    if (field.proposed === undefined) continue
    const labelEscaped = escapeMarkdownInline(field.label)
    const unitEscaped = field.unit !== undefined ? escapeMarkdownInline(field.unit) : undefined
    const fieldHeader =
      unitEscaped !== undefined ? `${labelEscaped}（单位：${unitEscaped}）` : labelEscaped
    const headerPart = `  - ${fieldHeader}`
    const val = field.proposed.value
    let kind: ExpectedProposedFieldLine['kind'] = 'string'
    let numericToken: string | undefined
    if (val === true) {
      kind = 'true'
    } else if (val === false) {
      kind = 'false'
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      const token = Object.is(val, -0) ? '0' : String(val)
      if (!numericTokenMatchesSubstringDecoy(token, matchers)) {
        kind = 'number'
        numericToken = token
      }
    }
    const key = JSON.stringify([headerPart, kind, numericToken ?? null, unitEscaped ?? null])
    const existing = byKey.get(key)
    if (existing !== undefined) {
      existing.remaining += 1
    } else {
      byKey.set(key, { headerPart, kind, numericToken, unitEscaped, remaining: 1 })
    }
  }
  return Array.from(byKey.values())
}

function stripExactTemplateChrome(
  markdown: string,
  snapshot: TemplateSnapshot | undefined,
  matchers: readonly ForbiddenDecoyMatcher[],
): string {
  const expectedVersionLine =
    snapshot !== undefined ? `- 版本：v${String(snapshot.version)}` : null
  const expectedStepCountLine =
    snapshot !== undefined ? `- 步骤数：${String(snapshot.steps.length)}` : null
  const perStepProposedLines =
    snapshot !== undefined
      ? snapshot.steps.map((step) => buildExpectedProposedFieldLines(step, matchers))
      : null

  const seenBoilerplateLines = new Set<string>()
  let seenVersionLine = false
  let seenStepCountLine = false
  const seenStepHeadings = new Set<number>()
  const seenDepForStep = new Set<number>()
  const seenExpForStep = new Set<number>()
  let currentStepIndex: number | null = null

  const lines = markdown.split('\n')
  const outLines: string[] = []

  for (const line of lines) {
    if (EXACT_TEMPLATE_BOILERPLATE_LINES.has(line) && !seenBoilerplateLines.has(line)) {
      seenBoilerplateLines.add(line)
      outLines.push('')
      continue
    }

    if (snapshot !== undefined) {
      if (!seenVersionLine && line === expectedVersionLine) {
        seenVersionLine = true
        outLines.push('')
        continue
      }

      if (!seenStepCountLine && line === expectedStepCountLine) {
        seenStepCountLine = true
        outLines.push('')
        continue
      }

      const headingMatch = STEP_HEADING_RE.exec(line)
      if (headingMatch !== null) {
        const stepNum = Number(headingMatch[1])
        const rest = headingMatch[2] ?? ''
        if (
          Number.isInteger(stepNum) &&
          stepNum >= 1 &&
          stepNum <= snapshot.steps.length &&
          !seenStepHeadings.has(stepNum)
        ) {
          const snapStep = snapshot.steps[stepNum - 1]
          if (snapStep !== undefined) {
            const expectedSuffix = snapStep.optional ? '（可选步骤）' : '（必选步骤）'
            const expectedActionEscaped = escapeMarkdownInline(snapStep.action)
            if (rest === `${expectedActionEscaped}${expectedSuffix}`) {
              seenStepHeadings.add(stepNum)
              currentStepIndex = stepNum - 1
              outLines.push(expectedActionEscaped)
              continue
            }
          }
        }
      }

      if (currentStepIndex !== null) {
        const snapStep = snapshot.steps[currentStepIndex]
        if (snapStep !== undefined) {
          if (!seenDepForStep.has(currentStepIndex)) {
            const expectedDepLine =
              snapStep.dependsOn.length > 0
                ? `- 前置依赖：${snapStep.dependsOn.map((dep) => `步骤 ${String(dep)}`).join('、')}`
                : '- 前置依赖：无'
            if (line === expectedDepLine) {
              seenDepForStep.add(currentStepIndex)
              outLines.push('')
              continue
            }
          }

          if (snapStep.experiment !== undefined && !seenExpForStep.has(currentStepIndex)) {
            const expectedExpTitleEscaped = escapeMarkdownInline(snapStep.experiment.title)
            const expectedExpLine = `- 关联实验模板：${expectedExpTitleEscaped}（v${String(snapStep.experiment.version)}）`
            if (line === expectedExpLine) {
              seenExpForStep.add(currentStepIndex)
              outLines.push(expectedExpTitleEscaped)
              continue
            }
          }
        }
      }
    }

    if (snapshot !== undefined && currentStepIndex !== null && line.startsWith('  - ')) {
      const sepIdx = line.lastIndexOf(FIELD_PROPOSED_SEPARATOR)
      const stepAllowances = perStepProposedLines?.[currentStepIndex]
      if (sepIdx !== -1 && stepAllowances !== undefined && stepAllowances.length > 0) {
        const headerPart = line.slice(0, sepIdx)
        const valuePart = line.slice(sepIdx + FIELD_PROPOSED_SEPARATOR.length)
        let matchedAllowance: ExpectedProposedFieldLine | undefined
        let cleanedValuePart = valuePart

        for (const allowance of stepAllowances) {
          if (allowance.remaining <= 0 || allowance.headerPart !== headerPart) continue
          if (allowance.kind === 'true' && valuePart === '是（true）') {
            matchedAllowance = allowance
            cleanedValuePart = ''
            break
          }
          if (allowance.kind === 'false' && valuePart === '否（false）') {
            matchedAllowance = allowance
            cleanedValuePart = ''
            break
          }
          if (allowance.kind === 'number' && allowance.numericToken !== undefined) {
            const numMatch = NUMERIC_PROPOSED_VALUE_RE.exec(valuePart)
            if (numMatch !== null && numMatch[1] === allowance.numericToken) {
              const trailingUnit = numMatch[2] ?? ''
              if (
                (allowance.unitEscaped === undefined && trailingUnit === '') ||
                (allowance.unitEscaped !== undefined && trailingUnit === allowance.unitEscaped)
              ) {
                matchedAllowance = allowance
                cleanedValuePart = trailingUnit
                break
              }
            }
          }
          if (allowance.kind === 'string') {
            matchedAllowance = allowance
            cleanedValuePart = valuePart
            break
          }
        }

        if (matchedAllowance !== undefined) {
          matchedAllowance.remaining -= 1
          outLines.push(
            cleanedValuePart.length > 0 ? `${headerPart} ${cleanedValuePart}` : headerPart,
          )
          continue
        }
      }
    }

    outLines.push(line)
  }

  return outLines.join('\n')
}

function decodeHtmlEntitiesOnce(input: string): string {
  if (!input.includes('&')) return input
  return input.replace(HTML_ENTITY_DECODE_RE, (whole, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const cp = Number.parseInt(body.slice(2), 16)
      if (Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)) {
        return String.fromCodePoint(cp)
      }
      return whole
    }
    if (body.startsWith('#')) {
      const cp = Number.parseInt(body.slice(1), 10)
      if (Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)) {
        return String.fromCodePoint(cp)
      }
      return whole
    }
    const lower = body.toLowerCase()
    if (Object.prototype.hasOwnProperty.call(NAMED_HTML_ENTITIES, lower)) {
      return NAMED_HTML_ENTITIES[lower]!
    }
    return whole
  })
}

function unescapeMarkdownBackslashesOnce(input: string): string {
  if (!input.includes('\\')) return input
  return input.replace(MARKDOWN_BACKSLASH_UNESCAPE_RE, '$1')
}

function decodePercentRunSafely(seq: string): string {
  try {
    return decodeURIComponent(seq)
  } catch {
    // Mixed valid/invalid UTF-8 bytes in one %XX run: decode valid UTF-8 chunks and preserve invalid bytes.
    let out = ''
    let i = 0
    while (i < seq.length) {
      let decoded: string | null = null
      for (const byteCount of [4, 3, 2, 1]) {
        const end = i + byteCount * 3
        if (end <= seq.length) {
          try {
            decoded = decodeURIComponent(seq.slice(i, end))
            i = end
            break
          } catch {
            // Try shorter UTF-8 sequence
          }
        }
      }
      if (decoded !== null) {
        out += decoded
      } else {
        out += seq.slice(i, i + 3)
        i += 3
      }
    }
    return out
  }
}

function decodePercentEncodedOnce(input: string): string {
  if (!input.includes('%')) return input
  return input.replace(PERCENT_ENCODED_RUN_RE, decodePercentRunSafely)
}

function stripInvisibleSplitters(input: string): string {
  return input.replace(INVISIBLE_SPLITTERS_RE, '')
}

function foldHyphenLookalikes(input: string): string {
  return input.replace(HYPHEN_LOOKALIKES_RE, '-')
}

type DecoyScanVariants = {
  readonly exact: readonly string[]
  readonly exactLower: readonly string[]
  readonly exactNfc: readonly string[]
  readonly nfkc: readonly string[]
  readonly nfkcLower: readonly string[]
}

function buildDecoyScanVariants(scannedText: string): DecoyScanVariants {
  const exactSet = new Set<string>([scannedText])
  const addExact = (value: string) => {
    if (value.length > 0 && !exactSet.has(value)) {
      exactSet.add(value)
    }
  }

  let current = scannedText
  let percentPassesUsed = 0
  const maxPasses = 3

  for (let pass = 0; pass < maxPasses; pass += 1) {
    const startOfPass = current

    const stripped = stripInvisibleSplitters(current)
    addExact(stripped)

    const entDecoded = decodeHtmlEntitiesOnce(stripped)
    addExact(entDecoded)
    const entStripped = stripInvisibleSplitters(entDecoded)
    addExact(entStripped)

    const bsDecoded = unescapeMarkdownBackslashesOnce(entStripped)
    addExact(bsDecoded)
    const bsStripped = stripInvisibleSplitters(bsDecoded)
    addExact(bsStripped)

    let next = bsStripped
    if (percentPassesUsed < 2 && next.includes('%')) {
      const pctDecoded = decodePercentEncodedOnce(next)
      if (pctDecoded !== next) {
        percentPassesUsed += 1
        addExact(pctDecoded)
        const pctStripped = stripInvisibleSplitters(pctDecoded)
        addExact(pctStripped)
        next = pctStripped
      }
    }

    current = next
    if (current === startOfPass) {
      break
    }
  }

  if (percentPassesUsed < 2 && current.includes('%')) {
    const pctDecoded = decodePercentEncodedOnce(current)
    if (pctDecoded !== current) {
      addExact(pctDecoded)
      addExact(stripInvisibleSplitters(pctDecoded))
    }
  }

  const exact = Array.from(exactSet)
  const exactLower = exact.map((variant) => variant.toLowerCase())

  const exactNfcSet = new Set<string>()
  for (const variant of exact) {
    const nfc = variant.normalize('NFC')
    if (nfc.length > 0 && !exactNfcSet.has(nfc)) {
      exactNfcSet.add(nfc)
    }
    const strippedNfc = stripInvisibleSplitters(variant).normalize('NFC')
    if (strippedNfc.length > 0 && !exactNfcSet.has(strippedNfc)) {
      exactNfcSet.add(strippedNfc)
    }
  }
  const exactNfc = Array.from(exactNfcSet)

  const nfkcSet = new Set<string>()
  const addNfkc = (value: string) => {
    if (value.length > 0 && !nfkcSet.has(value)) {
      nfkcSet.add(value)
    }
  }
  for (const variant of exact) {
    const folded = foldHyphenLookalikes(stripInvisibleSplitters(variant).normalize('NFKC'))
    addNfkc(folded)

    let foldedCurrent = folded
    for (let pass = 0; pass < 2; pass += 1) {
      const startOfPass = foldedCurrent
      if (
        !foldedCurrent.includes('&') &&
        !foldedCurrent.includes('\\') &&
        !foldedCurrent.includes('%')
      ) {
        break
      }

      const entDecoded = decodeHtmlEntitiesOnce(foldedCurrent)
      addNfkc(entDecoded)
      const entStripped = foldHyphenLookalikes(
        stripInvisibleSplitters(entDecoded).normalize('NFKC'),
      )
      addNfkc(entStripped)

      const bsDecoded = unescapeMarkdownBackslashesOnce(entStripped)
      addNfkc(bsDecoded)
      const bsStripped = foldHyphenLookalikes(
        stripInvisibleSplitters(bsDecoded).normalize('NFKC'),
      )
      addNfkc(bsStripped)

      const pctDecoded = decodePercentEncodedOnce(bsStripped)
      addNfkc(pctDecoded)
      const pctStripped = foldHyphenLookalikes(
        stripInvisibleSplitters(pctDecoded).normalize('NFKC'),
      )
      addNfkc(pctStripped)

      foldedCurrent = pctStripped
      if (foldedCurrent === startOfPass) {
        break
      }
    }
  }

  const nfkc = Array.from(nfkcSet)
  const nfkcLowerSet = new Set<string>()
  for (const variant of nfkc) {
    const lower = variant.toLowerCase()
    if (lower.length > 0) {
      nfkcLowerSet.add(lower)
      const lowerNfc = lower.normalize('NFC')
      if (lowerNfc.length > 0) {
        nfkcLowerSet.add(lowerNfc)
      }
    }
  }
  const nfkcLower = Array.from(nfkcLowerSet)

  return { exact, exactLower, exactNfc, nfkc, nfkcLower }
}

function countDecoyCategoriesInText(
  text: string,
  matchers: readonly ForbiddenDecoyMatcher[],
  options?: {
    readonly isRenderedMarkdown?: boolean | undefined
    readonly snapshot?: TemplateSnapshot | undefined
  },
): readonly { category: MethodDecoyHitCategory; count: number }[] {
  if (!text) return []
  const results: { category: MethodDecoyHitCategory; count: number }[] = []

  const isMarkdown = Boolean(options?.isRenderedMarkdown)
  const scannedText = isMarkdown
    ? stripExactTemplateChrome(text, options?.snapshot, matchers)
    : text
  const variants = buildDecoyScanVariants(scannedText)

  let decoyMatches = 0
  for (const matcher of matchers) {
    if (matcher.matchMode === 'boundary') {
      const re = buildDecoyTokenRegExp(matcher, 'i')
      const nfcToken = stripInvisibleSplitters(matcher.token).normalize('NFC')
      const nfcRe =
        nfcToken.length > 0 && nfcToken !== matcher.token
          ? buildDecoyTokenRegExp({ token: nfcToken, matchMode: 'boundary' }, 'i')
          : re
      // Keep boundary short tokens off NFKC variants so superscripts (e.g. m² -> m2, cm⁻²)
      // never false-match a short retryOfStepId like '2' or 'm2'.
      if (
        variants.exact.some((variant) => re.test(variant)) ||
        variants.exactNfc.some((variant) => nfcRe.test(variant))
      ) {
        decoyMatches += 1
      }
    } else {
      const lowerToken = matcher.token.toLowerCase()
      const nfkcTokenLower = foldHyphenLookalikes(
        stripInvisibleSplitters(matcher.token).normalize('NFKC'),
      ).toLowerCase()
      const nfkcTokenLowerNfc = nfkcTokenLower.normalize('NFC')
      if (
        variants.exactLower.some((variant) => variant.includes(lowerToken)) ||
        (nfkcTokenLower.length > 0 &&
          variants.nfkcLower.some(
            (variant) =>
              variant.includes(nfkcTokenLower) ||
              (nfkcTokenLowerNfc !== nfkcTokenLower && variant.includes(nfkcTokenLowerNfc)),
          ))
      ) {
        decoyMatches += 1
      }
    }
  }
  if (decoyMatches > 0) {
    results.push({ category: 'private-decoy', count: decoyMatches })
  }

  let pathMatches = 0
  if (
    variants.exact.some((variant) => WINDOWS_PATH_TEST_RE.test(variant)) ||
    variants.nfkc.some((variant) => WINDOWS_PATH_TEST_RE.test(variant))
  ) {
    pathMatches += 1
  }
  if (
    variants.exact.some((variant) => containsMethodPath(variant)) ||
    variants.nfkc.some((variant) => containsMethodPath(variant))
  ) {
    pathMatches += 1
  }
  if (
    variants.exact.some((variant) => UNC_PATH_TEST_RE.test(variant)) ||
    variants.nfkc.some((variant) => UNC_PATH_TEST_RE.test(variant))
  ) {
    pathMatches += 1
  }
  if (pathMatches > 0) {
    results.push({ category: 'private-path', count: pathMatches })
  }

  if (
    variants.exact.some((variant) => EMAIL_TEST_RE.test(variant)) ||
    variants.nfkc.some((variant) => EMAIL_TEST_RE.test(variant))
  ) {
    results.push({ category: 'email-address', count: 1 })
  }

  return results
}

export function scanCandidateOutputsForDecoys(params: {
  source: MethodExtractionSource
  draftTitle: string
  includedStepIds: readonly string[]
  draftActionsByStepId: Readonly<Record<string, string>>
  optedInProposedKeys: ReadonlySet<string>
}): readonly MethodDecoyHit[] {
  const { source, draftTitle, includedStepIds, draftActionsByStepId, optedInProposedKeys } = params
  const decoyMatchers = collectForbiddenDecoyMatchers(source)
  const hits: MethodDecoyHit[] = []
  const includedSet = new Set(includedStepIds)

  const pushHits = (
    text: string,
    meta: Omit<MethodDecoyHit, 'category' | 'count'>,
  ) => {
    for (const match of countDecoyCategoriesInText(text, decoyMatchers)) {
      hits.push({
        ...meta,
        category: match.category,
        count: match.count,
      })
    }
  }

  pushHits(draftTitle, {
    location: 'title',
    fieldName: 'title',
    editable: true,
  })

  let includedNumber = 0
  for (const step of source.steps) {
    if (!includedSet.has(step.stepId)) continue
    includedNumber += 1

    const actionText = readDraftAction(draftActionsByStepId, step.stepId, step.action)
    pushHits(actionText, {
      location: 'step',
      stepId: step.stepId,
      stepNumber: includedNumber,
      fieldName: 'action',
      editable: true,
    })

    if (step.rule !== undefined) {
      pushHits(step.rule, {
        location: 'step',
        stepId: step.stepId,
        stepNumber: includedNumber,
        fieldName: 'rule',
        editable: false,
      })
    }

    for (const inputRole of step.inputs) {
      pushHits(inputRole, {
        location: 'step',
        stepId: step.stepId,
        stepNumber: includedNumber,
        fieldName: 'inputs',
        editable: false,
      })
    }

    for (const outputRole of step.outputs) {
      pushHits(outputRole, {
        location: 'step',
        stepId: step.stepId,
        stepNumber: includedNumber,
        fieldName: 'outputs',
        editable: false,
      })
    }

    if (step.experiment !== undefined) {
      pushHits(step.experiment.title, {
        location: 'step',
        stepId: step.stepId,
        stepNumber: includedNumber,
        fieldName: 'experiment.title',
        editable: false,
      })
    }

    for (let fieldIdx = 0; fieldIdx < step.fields.length; fieldIdx += 1) {
      const field = step.fields[fieldIdx]
      if (!field) continue
      pushHits(field.label, {
        location: 'step',
        stepId: step.stepId,
        stepNumber: includedNumber,
        fieldName: 'field.label',
        editable: false,
      })
      if (field.unit !== undefined) {
        pushHits(field.unit, {
          location: 'step',
          stepId: step.stepId,
          stepNumber: includedNumber,
          fieldName: 'field.unit',
          editable: false,
        })
      }
      const key = makeProposedFieldKey(step.stepId, fieldIdx)
      if (optedInProposedKeys.has(key)) {
        if (typeof field.plannedCandidate === 'string') {
          pushHits(field.plannedCandidate, {
            location: 'step',
            stepId: step.stepId,
            stepNumber: includedNumber,
            fieldName: 'field.proposed',
            editable: false,
          })
        } else if (
          typeof field.plannedCandidate === 'number' &&
          Number.isFinite(field.plannedCandidate)
        ) {
          const numText = Object.is(field.plannedCandidate, -0)
            ? '0'
            : String(field.plannedCandidate)
          const substringMatchers = decoyMatchers.filter((m) => m.matchMode === 'substring')
          for (const match of countDecoyCategoriesInText(numText, substringMatchers)) {
            hits.push({
              location: 'step',
              stepId: step.stepId,
              stepNumber: includedNumber,
              fieldName: 'field.proposed',
              editable: false,
              category: match.category,
              count: match.count,
            })
          }
        }
      }
    }
  }

  return hits
}

export function scanRenderedMarkdownForDecoys(
  markdown: string,
  source: MethodExtractionSource,
  snapshot?: TemplateSnapshot,
): readonly MethodDecoyHit[] {
  const decoyMatchers = collectForbiddenDecoyMatchers(source)
  return countDecoyCategoriesInText(markdown, decoyMatchers, {
    isRenderedMarkdown: true,
    snapshot,
  }).map((match) => ({
    location: 'markdown',
    fieldName: 'markdown',
    category: match.category,
    editable: false,
    count: match.count,
  }))
}

function tokensToFallbackMatchers(
  forbiddenDecoys: readonly string[],
): readonly ForbiddenDecoyMatcher[] {
  const seen = new Set<string>()
  const matchers: ForbiddenDecoyMatcher[] = []
  for (const raw of forbiddenDecoys) {
    const token = raw.trim()
    if (!token) continue
    const key = token.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const strippedForLength = stripInvisibleSplitters(token)
    matchers.push({
      token,
      matchMode:
        SHORT_ASCII_ALNUM_TOKEN_RE.test(token) ||
        SHORT_ASCII_ALNUM_TOKEN_RE.test(strippedForLength)
          ? 'boundary'
          : 'substring',
    })
  }
  return matchers.sort((a, b) => b.token.length - a.token.length)
}

function stripEncodedForbiddenSegmentsOnce(
  input: string,
  matchers: readonly ForbiddenDecoyMatcher[],
): string {
  // Keep ASCII `;` and `:` inside a segment so HTML entities (`E&#45;017`) and encoded paths
  // (`C&#58;\Users\...`) are evaluated and removed as intact segments.
  return input.replace(/[^\s，,。；：、（）()]+/g, (segment) =>
    countDecoyCategoriesInText(segment, matchers).length > 0 ? ' ' : segment,
  )
}

function stripForbiddenTokensOnce(
  input: string,
  matchers: readonly ForbiddenDecoyMatcher[],
): string {
  // Never strip invisible/format characters globally across clean prose (e.g. ZWJ emoji or accents);
  // only remove matched decoy spans or segments that actually trigger a decoy hit below.
  let out = input
  for (const matcher of matchers) {
    if (!matcher.token) continue
    const re = buildDecoyTokenRegExp(matcher, 'gi')
    out = out.replace(re, ' ')
    const tolerantRe = buildInvisibleTolerantDecoyRegExp(matcher, 'gi')
    if (tolerantRe !== null) {
      out = out.replace(tolerantRe, ' ')
    }
  }
  out = out.replace(WINDOWS_PATH_GLOBAL_RE, ' ')
  out = out.replace(methodPaths, ' ')
  out = out.replace(UNC_PATH_GLOBAL_RE, ' ')
  out = out.replace(EMAIL_GLOBAL_RE, ' ')
  if (countDecoyCategoriesInText(out, matchers).length > 0) {
    out = stripEncodedForbiddenSegmentsOnce(out, matchers)
  }
  return out
}

function scrubDecoysWithMatchers(
  text: string,
  matchers: readonly ForbiddenDecoyMatcher[],
  fallbackText: string,
): string {
  // Run up to 3 fixpoint passes so nested split tokens (e.g. PRIVATE_(PRIVATE_USER)USER) scrub cleanly.
  let cleaned = text
  for (let pass = 0; pass < 3; pass += 1) {
    const before = cleaned
    cleaned = cleaned.replace(/[（(]([^（）()]*)[）)]/g, (whole, inner: string) => {
      const innerHits = countDecoyCategoriesInText(inner, matchers)
      if (innerHits.length === 0) return whole
      const stripped = stripForbiddenTokensOnce(inner, matchers)
      const remainder = stripped.replace(SCRUB_GLUE_WORDS_RE, '').trim()
      if (remainder.length === 0) return ''
      const compact = stripped.replace(/\s+/g, ' ').trim()
      return whole.startsWith('（') ? `（${compact}）` : `(${compact})`
    })

    cleaned = stripForbiddenTokensOnce(cleaned, matchers)
    cleaned = cleaned
      .replace(/[（(]\s*[）)]/g, '')
      .replace(/\s{2,}/g, ' ')
      .replace(/\s+([，,。；;：:）)])/g, '$1')
      .replace(/([（(])\s+/g, '$1')
      .trim()

    if (cleaned === before) break
  }

  if (!/\S/.test(cleaned)) {
    return fallbackText
  }
  return cleaned
}

export function scrubDecoysFromText(
  text: string,
  forbiddenDecoys: readonly string[],
  fallbackText: string,
): string {
  return scrubDecoysWithMatchers(text, tokensToFallbackMatchers(forbiddenDecoys), fallbackText)
}

export function scrubDecoysFromTextForSource(
  text: string,
  source: MethodExtractionSource,
  fallbackText: string,
): string {
  return scrubDecoysWithMatchers(text, collectForbiddenDecoyMatchers(source), fallbackText)
}

export function formatDecoyCategoryLabel(category: MethodDecoyHitCategory): string {
  switch (category) {
    case 'private-decoy':
      return '私有标识或历史编号诱饵'
    case 'private-path':
      return '本机绝对路径特征'
    case 'email-address':
      return '个人邮箱地址特征'
  }
}

export function formatDecoyFieldLabel(fieldName: MethodDecoyHit['fieldName']): string {
  switch (fieldName) {
    case 'title':
      return '模板标题'
    case 'action':
      return '步骤说明'
    case 'rule':
      return '分列/判断规则'
    case 'inputs':
      return '输入角色'
    case 'outputs':
      return '产出角色'
    case 'experiment.title':
      return '关联实验模板名称'
    case 'field.label':
      return '参数名称'
    case 'field.unit':
      return '参数单位'
    case 'field.proposed':
      return '推荐条件值'
    case 'markdown':
      return 'Markdown 渲染输出'
  }
}

function detectHandwrittenReasons(text: string): readonly string[] {
  const stripped = stripInvisibleSplitters(text)
  const reasons: string[] = []
  if (HISTORICAL_DATE_RE.test(text) || HISTORICAL_DATE_RE.test(stripped)) {
    reasons.push('包含疑似历史日期')
  }
  if (HISTORICAL_CODE_RE.test(text) || HISTORICAL_CODE_RE.test(stripped)) {
    reasons.push('包含疑似历史记录/样本/批次编号')
  }
  if (HISTORICAL_MEASUREMENT_RE.test(text) || HISTORICAL_MEASUREMENT_RE.test(stripped)) {
    reasons.push('包含疑似历史实测数值或量纲')
  }
  return reasons
}

export function scanHandwrittenWarnings(params: {
  source: MethodExtractionSource
  draftTitle: string
  includedStepIds: readonly string[]
  draftActionsByStepId: Readonly<Record<string, string>>
}): readonly MethodHandwrittenWarning[] {
  const { source, draftTitle, includedStepIds, draftActionsByStepId } = params
  const includedSet = new Set(includedStepIds)
  const warnings: MethodHandwrittenWarning[] = []

  const titleReasons = detectHandwrittenReasons(draftTitle)
  if (titleReasons.length > 0) {
    warnings.push({
      id: 'warn-title',
      location: 'title',
      reason: `模板标题${titleReasons.join('、')}，请核对是否为通用方法表述。`,
    })
  }

  let includedNumber = 0
  for (let stepIdx = 0; stepIdx < source.steps.length; stepIdx += 1) {
    const step = source.steps[stepIdx]
    if (!step || !includedSet.has(step.stepId)) continue
    includedNumber += 1

    const actionText = readDraftAction(draftActionsByStepId, step.stepId, step.action)
    const actionReasons = detectHandwrittenReasons(actionText)
    if (actionReasons.length > 0) {
      warnings.push({
        id: `warn-action-${String(stepIdx)}-${step.stepId}`,
        location: 'step',
        stepId: step.stepId,
        stepNumber: includedNumber,
        reason: `步骤 ${String(includedNumber)} 动作说明${actionReasons.join('、')}，请确认不含历史实测或私密信息。`,
      })
    }

    if (step.handwrittenNote !== undefined && /\S/.test(step.handwrittenNote)) {
      const noteReasons = detectHandwrittenReasons(step.handwrittenNote)
      const detail =
        noteReasons.length > 0
          ? `${noteReasons.join('、')}（备注不会写入模板，请仍核对步骤说明）`
          : '存在手写补充备注（备注不会写入模板，请确认步骤正文已脱敏）'
      warnings.push({
        id: `warn-note-${String(stepIdx)}-${step.stepId}`,
        location: 'step',
        stepId: step.stepId,
        stepNumber: includedNumber,
        reason: `步骤 ${String(includedNumber)} 原手写备注${detail}。`,
      })
    }
  }

  return warnings
}

export function computeStepDeleteImpacts(params: {
  source: MethodExtractionSource
  includedStepIds: readonly string[]
  draftActionsByStepId: Readonly<Record<string, string>>
}): readonly MethodStepDeleteImpact[] {
  const { source, includedStepIds, draftActionsByStepId } = params
  const includedSet = new Set(includedStepIds)

  const newIndexByStepId = new Map<string, number>()
  let idx = 0
  for (const step of source.steps) {
    if (includedSet.has(step.stepId)) {
      idx += 1
      newIndexByStepId.set(step.stepId, idx)
    }
  }

  const impacts: MethodStepDeleteImpact[] = []
  for (const removedStep of source.steps) {
    if (includedSet.has(removedStep.stepId)) continue
    const affected: {
      stepId: string
      action: string
      remappedDependsOn: number[]
    }[] = []

    for (const candidate of source.steps) {
      if (!includedSet.has(candidate.stepId)) continue
      if (!candidate.dependsOnIds.includes(removedStep.stepId)) continue

      const remapped: number[] = []
      const seen = new Set<number>()
      for (const depId of candidate.dependsOnIds) {
        const mapped = newIndexByStepId.get(depId)
        if (mapped !== undefined && depId !== candidate.stepId && !seen.has(mapped)) {
          seen.add(mapped)
          remapped.push(mapped)
        }
      }

      affected.push({
        stepId: candidate.stepId,
        action: readDraftAction(draftActionsByStepId, candidate.stepId, candidate.action),
        remappedDependsOn: remapped,
      })
    }

    if (affected.length > 0) {
      impacts.push({
        removedStepId: removedStep.stepId,
        removedStepAction: readDraftAction(
          draftActionsByStepId,
          removedStep.stepId,
          removedStep.action,
        ),
        affectedSteps: affected,
      })
    }
  }

  return impacts
}

export function computeClearedAuditSummary(
  source: MethodExtractionSource,
): MethodClearedAuditSummary {
  const records = new Set<string>(source.historicalStripped.recordCodes)
  const samples = new Set<string>(source.historicalStripped.sampleCodes)
  const dates = new Set<string>(source.historicalStripped.actualDates)
  const attachments = new Set<string>(source.historicalStripped.attachmentNames)
  const rework = new Set<string>(source.historicalStripped.reworkLinks)
  let actualValueCount = 0

  for (const step of source.steps) {
    for (const code of step.recordCodes ?? []) records.add(code)
    for (const sample of step.sampleCodes ?? []) samples.add(sample)
    if (step.actualDate) dates.add(step.actualDate)
    for (const att of step.attachments ?? []) attachments.add(att)
    if (step.retryOfStepId) {
      rework.add(`${step.stepId}<-${step.retryOfStepId}`)
    }
    for (const field of step.fields) {
      if (field.actualHistoricalValue !== undefined) {
        actualValueCount += 1
      }
    }
  }

  return {
    recordCount: records.size,
    sampleCount: samples.size,
    actualValueCount,
    actualDateCount: dates.size,
    reworkLinkCount: rework.size,
    attachmentCount: attachments.size,
    personalIdentifierCount: source.historicalStripped.personalIdentifiers.length,
    privatePathCount: source.historicalStripped.privatePaths.length,
    discussionCommentCount: source.historicalStripped.discussionComments.length,
  }
}

export function formatProposedValue(value: ProposedConditionValue): string {
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return Object.is(value, -0) ? '0' : String(value)
  return value
}

function normalizePlannedValue(
  candidate: ProposedConditionValue,
): ProposedConditionValue | null {
  if (typeof candidate === 'boolean') return candidate
  if (typeof candidate === 'number') {
    if (!Number.isFinite(candidate)) return null
    return Object.is(candidate, -0) ? 0 : candidate
  }
  const trimmed = candidate.trim()
  if (trimmed.length === 0 || hasInvalidUnicodeCodeUnit(trimmed)) return null
  return trimmed
}

function buildClosedField(
  srcField: MethodSourceField,
  optedIn: boolean,
): Record<string, unknown> | null {
  const label = srcField.label.trim()
  if (label.length === 0 || hasInvalidUnicodeCodeUnit(label)) return null

  const out: Record<string, unknown> = { label }

  if (srcField.unit !== undefined) {
    const unit = srcField.unit.trim()
    if (unit.length > 0) {
      if (hasInvalidUnicodeCodeUnit(unit)) return null
      out['unit'] = unit
    }
  }

  // Strictly allowlist plannedCandidate ONLY when explicitly opted in.
  // Never read or forward srcField.actualHistoricalValue!
  if (optedIn && srcField.plannedCandidate !== undefined) {
    const normalized = normalizePlannedValue(srcField.plannedCandidate)
    if (normalized === null) return null
    out['proposed'] = {
      role: 'planned' as const,
      value: normalized,
    }
  }

  return out
}

export type BuildTemplateSnapshotResult =
  | { readonly ok: true; readonly snapshot: TemplateSnapshot }
  | { readonly ok: false; readonly reasons: readonly string[] }

function cloneAndFreezeTemplateSnapshot(snapshot: TemplateSnapshot): TemplateSnapshot {
  return Object.freeze({
    scope: snapshot.scope,
    execution: snapshot.execution,
    title: snapshot.title,
    version: snapshot.version,
    steps: Object.freeze(
      snapshot.steps.map((step) => {
        const closedStep: Record<string, unknown> = {
          action: step.action,
          optional: step.optional,
          dependsOn: Object.freeze([...step.dependsOn]),
          inputs: Object.freeze([...step.inputs]),
          outputs: Object.freeze([...step.outputs]),
          fields: Object.freeze(
            step.fields.map((field) => {
              const closedField: Record<string, unknown> = { label: field.label }
              if (field.unit !== undefined) {
                closedField['unit'] = field.unit
              }
              if (field.proposed !== undefined) {
                closedField['proposed'] = Object.freeze({
                  role: field.proposed.role,
                  value: field.proposed.value,
                })
              }
              return Object.freeze(closedField)
            }),
          ),
        }
        if (step.rule !== undefined) {
          closedStep['rule'] = step.rule
        }
        if (step.experiment !== undefined) {
          closedStep['experiment'] = Object.freeze({
            title: step.experiment.title,
            version: step.experiment.version,
          })
        }
        return Object.freeze(closedStep)
      }),
    ),
  }) as unknown as TemplateSnapshot
}

export function buildMethodTemplateSnapshot(params: {
  source: MethodExtractionSource
  draftTitle: string
  includedStepIds: readonly string[]
  draftActionsByStepId: Readonly<Record<string, string>>
  optedInProposedKeys: ReadonlySet<string>
}): BuildTemplateSnapshotResult {
  const { source, draftTitle, includedStepIds, draftActionsByStepId, optedInProposedKeys } = params
  const structureErrors = validateMethodSourceStructure(source)
  if (structureErrors.length > 0) {
    return { ok: false, reasons: structureErrors }
  }

  const reasons: string[] = []

  const trimmedTitle = draftTitle.trim()
  if (trimmedTitle.length === 0 || hasInvalidUnicodeCodeUnit(trimmedTitle)) {
    reasons.push('方法模板标题不能为空且不得包含非法或控制字符。')
  }

  const allSourceStepIds = new Set(source.steps.map((step) => step.stepId))
  const includedSet = new Set(includedStepIds)
  const includedSourceSteps = source.steps.filter((step) => includedSet.has(step.stepId))
  if (includedSourceSteps.length === 0) {
    reasons.push('方法模板至少需要保留 1 个步骤。')
  }

  const newIndexByStepId = new Map<string, number>()
  for (let i = 0; i < includedSourceSteps.length; i += 1) {
    const step = includedSourceSteps[i]
    if (step) {
      newIndexByStepId.set(step.stepId, i + 1)
    }
  }

  const closedSteps: Record<string, unknown>[] = []
  for (let i = 0; i < includedSourceSteps.length; i += 1) {
    const srcStep = includedSourceSteps[i]
    if (!srcStep) continue

    const rawAction = readDraftAction(draftActionsByStepId, srcStep.stepId, srcStep.action)
    const trimmedAction = rawAction.trim()
    if (trimmedAction.length === 0 || hasInvalidUnicodeCodeUnit(trimmedAction)) {
      reasons.push(`步骤 ${String(i + 1)} 的动作说明不能为空且不得包含非法或控制字符。`)
      continue
    }

    const dependsOn: number[] = []
    const seenDepId = new Set<string>()
    const seenDep = new Set<number>()
    let hasInvalidDep = false
    for (const depId of srcStep.dependsOnIds) {
      if (depId === srcStep.stepId) {
        reasons.push(`步骤「${srcStep.stepId}」存在自环依赖，已拒绝生成纯方法模板。`)
        hasInvalidDep = true
        continue
      }
      if (!allSourceStepIds.has(depId)) {
        reasons.push(`步骤「${srcStep.stepId}」依赖了不存在的步骤标识「${depId}」。`)
        hasInvalidDep = true
        continue
      }
      if (seenDepId.has(depId)) {
        reasons.push(`步骤「${srcStep.stepId}」包含重复的前置依赖标识「${depId}」，已拒绝生成纯方法模板。`)
        hasInvalidDep = true
        continue
      }
      seenDepId.add(depId)
      const mapped = newIndexByStepId.get(depId)
      if (mapped !== undefined && !seenDep.has(mapped)) {
        seenDep.add(mapped)
        dependsOn.push(mapped)
      }
    }
    if (hasInvalidDep) {
      continue
    }

    const inputs = srcStep.inputs.map((item) => item.trim()).filter((item) => item.length > 0)
    const outputs = srcStep.outputs.map((item) => item.trim()).filter((item) => item.length > 0)
    if (
      inputs.some((item) => hasInvalidUnicodeCodeUnit(item)) ||
      outputs.some((item) => hasInvalidUnicodeCodeUnit(item))
    ) {
      reasons.push(`步骤 ${String(i + 1)} 的输入或产出角色包含非法字符。`)
      continue
    }

    const fields: Record<string, unknown>[] = []
    for (let fieldIdx = 0; fieldIdx < srcStep.fields.length; fieldIdx += 1) {
      const srcField = srcStep.fields[fieldIdx]
      if (!srcField) continue
      const optedIn = optedInProposedKeys.has(makeProposedFieldKey(srcStep.stepId, fieldIdx))
      const closedField = buildClosedField(srcField, optedIn)
      if (closedField === null) {
        reasons.push(`步骤 ${String(i + 1)} 的第 ${String(fieldIdx + 1)} 个参数格式无效。`)
        continue
      }
      fields.push(closedField)
    }

    const closedStep: Record<string, unknown> = {
      action: trimmedAction,
      optional: Boolean(srcStep.optional),
      dependsOn,
      inputs,
      outputs,
      fields,
    }

    if (srcStep.rule !== undefined) {
      const trimmedRule = srcStep.rule.trim()
      if (trimmedRule.length > 0) {
        if (hasInvalidUnicodeCodeUnit(trimmedRule)) {
          reasons.push(`步骤 ${String(i + 1)} 的规则说明包含非法字符。`)
          continue
        }
        closedStep['rule'] = trimmedRule
      }
    }

    if (srcStep.experiment !== undefined) {
      const expTitle = srcStep.experiment.title.trim()
      if (
        expTitle.length === 0 ||
        hasInvalidUnicodeCodeUnit(expTitle) ||
        !Number.isInteger(srcStep.experiment.version) ||
        srcStep.experiment.version < 1
      ) {
        reasons.push(`步骤 ${String(i + 1)} 的固定实验模板版本无效。`)
        continue
      }
      closedStep['experiment'] = {
        title: expTitle,
        version: srcStep.experiment.version,
      }
    }

    closedSteps.push(closedStep)
  }

  if (reasons.length > 0) {
    return { ok: false, reasons }
  }

  const candidate: Record<string, unknown> = {
    scope: 'method',
    execution: 'planned',
    title: trimmedTitle,
    version: computeNextMethodVersion(source.currentMethodVersion),
    steps: closedSteps,
  }

  if (!isTemplateSnapshot(candidate)) {
    return {
      ok: false,
      reasons: ['方法模板快照未通过封闭结构与无环依赖校验，请检查步骤顺序与依赖关系。'],
    }
  }

  return { ok: true, snapshot: cloneAndFreezeTemplateSnapshot(candidate) }
}

export function parsePlanGroupCount(raw: string):
  | { readonly valid: true; readonly value: number }
  | { readonly valid: false; readonly message: string } {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) {
    return {
      valid: false,
      message: `请输入 ${String(MIN_PLAN_GROUP_COUNT)} 至 ${String(MAX_PLAN_GROUP_COUNT)} 之间的整数计划组数。`,
    }
  }
  const num = Number(trimmed)
  if (!Number.isSafeInteger(num) || num < MIN_PLAN_GROUP_COUNT || num > MAX_PLAN_GROUP_COUNT) {
    return {
      valid: false,
      message: `计划组数须在 ${String(MIN_PLAN_GROUP_COUNT)} 至 ${String(MAX_PLAN_GROUP_COUNT)} 之间。`,
    }
  }
  return { valid: true, value: num }
}

function extractErrorCode(error: unknown): string | null {
  if (typeof error === 'object' && error !== null) {
    const rec = error as Record<string, unknown>
    if (typeof rec['code'] === 'string') return rec['code']
    const nested = rec['error']
    if (typeof nested === 'object' && nested !== null) {
      const nestedCode = (nested as Record<string, unknown>)['code']
      if (typeof nestedCode === 'string') return nestedCode
    }
  }
  if (error instanceof Error && error.message === 'INVALID_TEMPLATE_SNAPSHOT') {
    return 'INVALID_TEMPLATE_SNAPSHOT'
  }
  return null
}

export function mapMethodError(error: unknown): { readonly code: string; readonly message: string } {
  const code = extractErrorCode(error)
  switch (code) {
    case 'OFFLINE':
    case 'NETWORK_INTERRUPTED':
      return {
        code,
        message: '当前处于离线状态或网络中断，未完成提交，已保留草稿，请联网后重试。',
      }
    case 'FORBIDDEN':
    case 'READ_ONLY':
      return {
        code,
        message: '当前为只读状态或无权执行该操作，未修改任何模板或计划。',
      }
    case 'INVALID_TEMPLATE_SNAPSHOT':
      return {
        code,
        message: '纯方法模板快照校验未通过，请检查模板标题与步骤依赖后重试。',
      }
    case 'PRIVATE_DECOY_DETECTED':
      return {
        code,
        message: '检测到未清除的私有标识或历史编号，已阻止导出纯方法模板。',
      }
    case 'TEMPORARY_FAILURE':
      return {
        code,
        message: '操作暂时失败，已保留本次幂等请求编号，您可直接重试。',
      }
    default:
      return {
        code: 'UNKNOWN_FAILURE',
        message: '操作未能完成，当前方法提取草稿已保留，您可直接重试。',
      }
  }
}
