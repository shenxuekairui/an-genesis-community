import { Check } from '@sinclair/typebox/value'
import {
  createRecord as createRecordSchema,
  patchRecord as patchRecordSchema,
  type CreateRecord,
  type Execution,
  type Occurred,
  type PatchRecord,
  type RecordDetail,
  type RecordKind,
  type SourceRef,
} from '../../contracts/records.ts'
import {
  canonicalSourceRefKey,
  cloneSourceRef,
  createSourceRef,
  dedupeSourceRefs,
  findForbiddenUnicode,
  formatLocatorLabel,
  isValidPositiveInt,
  isValidUuidV4,
} from './locators.ts'
import type {
  FieldResolutionChoice,
  PendingRevisionSelection,
  PendingRevisionSubmissionResult,
  RecordRevisionSnapshot,
  RecordSectionKey,
  RelatedIdDiffBreakdown,
  RevisionDiffFieldKey,
  SourceRefDiffBreakdown,
  SubsequentRevisionSummary,
  TextDiffHunk,
  ThreeWayFieldDiff,
  ThreeWayFieldStatus,
  ThreeWayRevisionDiffResult,
} from './types.ts'

export const DIFF_SECTION_KEYS: readonly RecordSectionKey[] = [
  'purpose',
  'plan',
  'procedure',
  'observation',
  'materials',
  'result',
  'interpretation',
  'todo',
]

const SECTION_LABELS: Readonly<Record<RecordSectionKey, string>> = {
  purpose: '实验目的',
  plan: '实验计划',
  procedure: '实验步骤',
  observation: '过程观察',
  materials: '材料与样品',
  result: '实测结果',
  interpretation: '解释与讨论',
  todo: '后续待办',
}

const EXECUTION_LABELS: Readonly<Record<Execution, string>> = {
  draft: '草稿（未执行）',
  planned: '已计划（未执行）',
  running: '运行中（计入运行）',
  ended: '已结束（计入运行）',
  aborted: '已中止（计入运行）',
  cancelled: '已取消（不计入运行）',
}

const FILING_LABELS: Readonly<Record<RecordDetail['filing'], string>> = {
  unfiled: '待整理',
  partial: '部分归档',
  archived: '已归档',
}

const GREGORIAN_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const MINUTE_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const SECOND_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/
const MAX_LCS_UNITS = 400
const MAX_REASON_UTF16_LENGTH = 4096

function isValidGregorianDate(date: string): boolean {
  const match = GREGORIAN_DATE_RE.exec(date)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (year < 1 || month < 1 || month > 12 || day < 1) return false
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  const lengths = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  const maxDay = lengths[month - 1]
  return maxDay !== undefined && day <= maxDay
}

function isValidTimeZone(zone: string): boolean {
  if (!zone.trim() || findForbiddenUnicode(zone) !== null) return false
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

export function isValidEvidenceOccurred(occurred: Occurred): boolean {
  if (occurred.zone !== undefined && !isValidTimeZone(occurred.zone)) {
    return false
  }
  if (occurred.precision === 'unknown') {
    return occurred.localDate === null && occurred.localTime === undefined
  }
  if (typeof occurred.localDate !== 'string' || !isValidGregorianDate(occurred.localDate)) {
    return false
  }
  if (occurred.precision === 'day') {
    return occurred.localTime === undefined
  }
  if (typeof occurred.localTime !== 'string') return false
  if (occurred.precision === 'minute') return MINUTE_TIME_RE.test(occurred.localTime)
  if (occurred.precision === 'second') return SECOND_TIME_RE.test(occurred.localTime)
  return false
}

function cloneOccurred(occurred: Occurred): Occurred {
  return {
    precision: occurred.precision,
    localDate: occurred.localDate,
    ...(occurred.localTime !== undefined ? { localTime: occurred.localTime } : {}),
    ...(occurred.zone !== undefined ? { zone: occurred.zone } : {}),
  }
}

function canonicalOccurredKey(occurred: Occurred): string {
  return JSON.stringify([
    occurred.precision,
    occurred.localDate,
    occurred.localTime ?? null,
    occurred.zone ?? null,
  ])
}

function formatOccurredDisplay(occurred: Occurred): string {
  const zoneSuffix = occurred.zone ? `（${occurred.zone}）` : ''
  if (occurred.precision === 'unknown' || occurred.localDate === null) {
    return `日期未记录（未知，未推断发生日）${zoneSuffix}`
  }
  if (occurred.precision === 'day') {
    return `${occurred.localDate}${zoneSuffix}`
  }
  return `${occurred.localDate} ${occurred.localTime ?? ''}`.trim() + zoneSuffix
}

function formatSourceRefsDisplay(refs: readonly SourceRef[]): string {
  if (refs.length === 0) return '（无关联来源）'
  return refs
    .map((ref) => `${ref.sourceId.slice(0, 8)}… v${ref.version} · ${formatLocatorLabel(ref.locator)}`)
    .join('；')
}

function formatRelatedIdsDisplay(ids: readonly string[]): string {
  if (ids.length === 0) return '（无关联记录）'
  return ids.map((item) => `${item.slice(0, 8)}…`).join('、')
}

function canonicalSourceRefsListKey(refs: readonly SourceRef[]): string {
  return JSON.stringify(refs.map(canonicalSourceRefKey))
}

function canonicalIdSetKey(ids: readonly string[]): string {
  return JSON.stringify(Array.from(new Set(ids)).sort())
}

function normalizeTextUnits(text: string): string[] {
  if (text.length === 0) return []
  if (text.includes('\n')) {
    const rawLines = text.split('\n')
    const out: string[] = []
    for (let i = 0; i < rawLines.length; i += 1) {
      out.push(i < rawLines.length - 1 ? `${rawLines[i]!}\n` : rawLines[i]!)
    }
    return out.filter((part) => part.length > 0)
  }
  return Array.from(text)
}

function mergeAdjacentHunks(hunks: readonly TextDiffHunk[]): TextDiffHunk[] {
  const merged: TextDiffHunk[] = []
  for (const hunk of hunks) {
    if (hunk.text.length === 0) continue
    const prev = merged[merged.length - 1]
    if (prev && prev.kind === hunk.kind) {
      merged[merged.length - 1] = { kind: prev.kind, text: prev.text + hunk.text }
    } else {
      merged.push(hunk)
    }
  }
  return merged
}

/**
 * Pure Unicode-code-point-safe diff hunks between two strings.
 * Preserves whitespace, newlines, Chinese, scientific symbols, and astral emoji without
 * ever splitting surrogate pairs. Falls back to bounded prefix/suffix diff on huge texts.
 */
export function computeTextDiffHunks(before: string, after: string): readonly TextDiffHunk[] {
  if (before === after) {
    return before.length === 0 ? [] : [{ kind: 'equal', text: before }]
  }

  const a = normalizeTextUnits(before)
  const b = normalizeTextUnits(after)

  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix += 1
  }
  let suffix = 0
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const midA = a.slice(prefix, a.length - suffix)
  const midB = b.slice(prefix, b.length - suffix)
  const hunks: TextDiffHunk[] = []

  if (prefix > 0) {
    hunks.push({ kind: 'equal', text: a.slice(0, prefix).join('') })
  }

  if (midA.length === 0 && midB.length > 0) {
    hunks.push({ kind: 'added', text: midB.join('') })
  } else if (midB.length === 0 && midA.length > 0) {
    hunks.push({ kind: 'removed', text: midA.join('') })
  } else if (midA.length > MAX_LCS_UNITS || midB.length > MAX_LCS_UNITS) {
    hunks.push({ kind: 'removed', text: midA.join('') })
    hunks.push({ kind: 'added', text: midB.join('') })
  } else {
    const rows = midA.length + 1
    const cols = midB.length + 1
    const dp = new Int32Array(rows * cols)
    for (let i = midA.length - 1; i >= 0; i -= 1) {
      for (let j = midB.length - 1; j >= 0; j -= 1) {
        if (midA[i] === midB[j]) {
          dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)]! + 1
        } else {
          const down = dp[(i + 1) * cols + j]!
          const right = dp[i * cols + (j + 1)]!
          dp[i * cols + j] = down >= right ? down : right
        }
      }
    }
    let i = 0
    let j = 0
    while (i < midA.length && j < midB.length) {
      if (midA[i] === midB[j]) {
        hunks.push({ kind: 'equal', text: midA[i]! })
        i += 1
        j += 1
      } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + (j + 1)]!) {
        hunks.push({ kind: 'removed', text: midA[i]! })
        i += 1
      } else {
        hunks.push({ kind: 'added', text: midB[j]! })
        j += 1
      }
    }
    while (i < midA.length) {
      hunks.push({ kind: 'removed', text: midA[i]! })
      i += 1
    }
    while (j < midB.length) {
      hunks.push({ kind: 'added', text: midB[j]! })
      j += 1
    }
  }

  if (suffix > 0) {
    hunks.push({ kind: 'equal', text: a.slice(a.length - suffix).join('') })
  }

  return mergeAdjacentHunks(hunks)
}

export function recordDetailToRevisionSnapshot(
  record: RecordDetail,
  authorLabel?: string | undefined,
): RecordRevisionSnapshot {
  const sections: RecordDetail['sections'] = {}
  for (const key of DIFF_SECTION_KEYS) {
    const val = record.sections[key]
    if (typeof val === 'string' && val.length > 0) {
      sections[key] = val
    }
  }
  return {
    body: record.body,
    sections,
    occurred: cloneOccurred(record.occurred),
    execution: record.execution,
    filing: record.filing,
    sourceRefs: dedupeSourceRefs(record.sourceRefs),
    relatedIds: Array.from(new Set(record.relatedIds)),
    ...(record.runId !== undefined ? { runId: record.runId } : {}),
    events: record.events,
    mergedInto: record.mergedInto,
    mergedIds: [...record.mergedIds],
    modifiedAt: record.modifiedAt,
    ...(authorLabel !== undefined ? { authorLabel } : {}),
  }
}

function classifyThreeWayStatus(
  hasBase: boolean,
  baseKey: string | null,
  localKey: string,
  currentKey: string,
): { status: ThreeWayFieldStatus, defaultChoice: FieldResolutionChoice | null } {
  if (!hasBase || baseKey === null) {
    if (localKey === currentKey) {
      return { status: 'unchanged', defaultChoice: 'server' }
    }
    return { status: 'missing_base_diff', defaultChoice: null }
  }
  const localChanged = localKey !== baseKey
  const remoteChanged = currentKey !== baseKey
  if (!localChanged && !remoteChanged) {
    return { status: 'unchanged', defaultChoice: 'server' }
  }
  if (localChanged && !remoteChanged) {
    return { status: 'local_only', defaultChoice: 'local' }
  }
  if (!localChanged && remoteChanged) {
    return { status: 'remote_only', defaultChoice: 'server' }
  }
  if (localKey === currentKey) {
    return { status: 'converged', defaultChoice: 'server' }
  }
  return { status: 'conflict', defaultChoice: null }
}

function validateSnapshotTextAndRefs(snapshot: RecordRevisionSnapshot): string | null {
  if (typeof snapshot !== 'object' || snapshot === null) {
    return '快照结构无效，无法构建三方修订差异。'
  }
  if (typeof snapshot.body !== 'string' || findForbiddenUnicode(snapshot.body) !== null) {
    return '快照正文包含非法空字符或孤立代理码元。'
  }
  if (typeof snapshot.sections !== 'object' || snapshot.sections === null) {
    return '快照模块结构无效。'
  }
  for (const key of DIFF_SECTION_KEYS) {
    const val = snapshot.sections[key]
    if (val !== undefined && (typeof val !== 'string' || findForbiddenUnicode(val) !== null)) {
      return `快照模块「${SECTION_LABELS[key]}」包含非法字符。`
    }
  }
  if (
    typeof snapshot.occurred !== 'object' ||
    snapshot.occurred === null ||
    !isValidEvidenceOccurred(snapshot.occurred)
  ) {
    return '快照发生日期与精度不符合 K3 契约要求。'
  }
  if (typeof snapshot.execution !== 'string' || !Object.hasOwn(EXECUTION_LABELS, snapshot.execution)) {
    return '快照执行状态不是合法的 K3 枚举值。'
  }
  if (typeof snapshot.filing !== 'string' || !Object.hasOwn(FILING_LABELS, snapshot.filing)) {
    return '快照归档状态不是合法的 K3 枚举值。'
  }
  if (!Array.isArray(snapshot.sourceRefs)) {
    return '快照来源引用列表结构无效。'
  }
  for (const ref of snapshot.sourceRefs) {
    if (typeof ref !== 'object' || ref === null) {
      return '快照包含空或非对象的来源引用项。'
    }
    const checked = createSourceRef(ref.sourceId, ref.version, ref.locator)
    if (!checked.ok) return checked.message
  }
  if (!Array.isArray(snapshot.relatedIds)) {
    return '快照关联记录列表结构无效。'
  }
  for (const rid of snapshot.relatedIds) {
    if (!isValidUuidV4(rid)) return '快照关联记录标识不是有效的 UUID v4。'
  }
  return null
}

function buildSourceRefBreakdown(
  base: readonly SourceRef[] | null,
  local: readonly SourceRef[],
  current: readonly SourceRef[],
): SourceRefDiffBreakdown {
  const baseKeys = new Set((base ?? []).map(canonicalSourceRefKey))
  const localKeys = new Set(local.map(canonicalSourceRefKey))
  const currentKeys = new Set(current.map(canonicalSourceRefKey))

  const addedLocally = base ? local.filter((ref) => !baseKeys.has(canonicalSourceRefKey(ref))) : local.filter((ref) => !currentKeys.has(canonicalSourceRefKey(ref)))
  const removedLocally = base ? base.filter((ref) => !localKeys.has(canonicalSourceRefKey(ref))) : []
  const addedRemotely = base ? current.filter((ref) => !baseKeys.has(canonicalSourceRefKey(ref))) : current.filter((ref) => !localKeys.has(canonicalSourceRefKey(ref)))
  const removedRemotely = base ? base.filter((ref) => !currentKeys.has(canonicalSourceRefKey(ref))) : []
  const union = dedupeSourceRefs([...current, ...local])

  return {
    addedLocally: dedupeSourceRefs(addedLocally),
    removedLocally: dedupeSourceRefs(removedLocally),
    addedRemotely: dedupeSourceRefs(addedRemotely),
    removedRemotely: dedupeSourceRefs(removedRemotely),
    union,
  }
}

function buildRelatedIdBreakdown(
  base: readonly string[] | null,
  local: readonly string[],
  current: readonly string[],
): RelatedIdDiffBreakdown {
  const baseSet = new Set(base ?? [])
  const localSet = new Set(local)
  const currentSet = new Set(current)

  const addedLocally = base ? local.filter((id) => !baseSet.has(id)) : local.filter((id) => !currentSet.has(id))
  const removedLocally = base ? base.filter((id) => !localSet.has(id)) : []
  const addedRemotely = base ? current.filter((id) => !baseSet.has(id)) : current.filter((id) => !localSet.has(id))
  const removedRemotely = base ? base.filter((id) => !currentSet.has(id)) : []
  const union = Array.from(new Set([...current, ...local]))

  return {
    addedLocally: Array.from(new Set(addedLocally)),
    removedLocally: Array.from(new Set(removedLocally)),
    addedRemotely: Array.from(new Set(addedRemotely)),
    removedRemotely: Array.from(new Set(removedRemotely)),
    union,
  }
}

export function buildThreeWayRevisionDiff(input: {
  readonly recordId: string
  readonly recordKind: RecordKind
  readonly baseVersion: number
  readonly currentVersion: number
  readonly base: RecordRevisionSnapshot | null
  readonly local: RecordRevisionSnapshot
  readonly current: RecordRevisionSnapshot
  readonly subsequentRevisions?: readonly SubsequentRevisionSummary[] | undefined
}): ThreeWayRevisionDiffResult {
  if (!isValidUuidV4(input.recordId)) {
    return {
      ok: false,
      code: 'INVALID_RECORD_ID',
      message: '记录标识须为合法 UUID v4，无法生成三方修订差异。',
    }
  }
  if (
    !isValidPositiveInt(input.baseVersion) ||
    !isValidPositiveInt(input.currentVersion) ||
    input.currentVersion < input.baseVersion
  ) {
    return {
      ok: false,
      code: 'INVALID_VERSION_RANGE',
      message: '基线版本或当前服务器版本号无效（禁止猜测或降版），请重新载入记录后核对。',
    }
  }

  for (const snap of [input.base, input.local, input.current]) {
    if (!snap) continue
    const snapErr = validateSnapshotTextAndRefs(snap)
    if (snapErr !== null) {
      return {
        ok: false,
        code: snapErr.includes('非法') ? 'FORBIDDEN_UNICODE' : 'INVALID_SNAPSHOT',
        message: snapErr,
      }
    }
  }

  const hasBase = input.base !== null
  const fields: ThreeWayFieldDiff[] = []

  // 1) Body
  const bodyBase = input.base?.body ?? null
  const bodyClass = classifyThreeWayStatus(hasBase, bodyBase, input.local.body, input.current.body)
  fields.push({
    key: 'body',
    label: '自由正文',
    kind: 'text',
    status: bodyClass.status,
    requiresExplicitChoice: bodyClass.status === 'conflict' || bodyClass.status === 'missing_base_diff',
    defaultChoice: bodyClass.defaultChoice,
    baseDisplay: bodyBase === null ? '（未提供基线快照）' : bodyBase.length === 0 ? '（空）' : bodyBase,
    localDisplay: input.local.body.length === 0 ? '（空）' : input.local.body,
    currentDisplay: input.current.body.length === 0 ? '（空）' : input.current.body,
    ...(bodyBase !== null ? { baseText: bodyBase } : {}),
    localText: input.local.body,
    currentText: input.current.body,
    ...(bodyBase !== null
      ? {
          localVsBaseHunks: computeTextDiffHunks(bodyBase, input.local.body),
          currentVsBaseHunks: computeTextDiffHunks(bodyBase, input.current.body),
        }
      : {}),
    localVsCurrentHunks: computeTextDiffHunks(input.current.body, input.local.body),
  })

  // 2) Eight optional sections
  for (const sectionKey of DIFF_SECTION_KEYS) {
    const baseVal = hasBase ? (input.base?.sections[sectionKey] ?? '') : null
    const localVal = input.local.sections[sectionKey] ?? ''
    const currentVal = input.current.sections[sectionKey] ?? ''
    const cls = classifyThreeWayStatus(hasBase, baseVal, localVal, currentVal)
    fields.push({
      key: `section:${sectionKey}`,
      label: `模块：${SECTION_LABELS[sectionKey]}`,
      kind: 'text',
      status: cls.status,
      requiresExplicitChoice: cls.status === 'conflict' || cls.status === 'missing_base_diff',
      defaultChoice: cls.defaultChoice,
      baseDisplay: baseVal === null ? '（未提供基线快照）' : baseVal.length === 0 ? '（空）' : baseVal,
      localDisplay: localVal.length === 0 ? '（空）' : localVal,
      currentDisplay: currentVal.length === 0 ? '（空）' : currentVal,
      ...(baseVal !== null ? { baseText: baseVal } : {}),
      localText: localVal,
      currentText: currentVal,
      ...(baseVal !== null
        ? {
            localVsBaseHunks: computeTextDiffHunks(baseVal, localVal),
            currentVsBaseHunks: computeTextDiffHunks(baseVal, currentVal),
          }
        : {}),
      localVsCurrentHunks: computeTextDiffHunks(currentVal, localVal),
    })
  }

  // 3) Occurred
  const baseOccKey = input.base ? canonicalOccurredKey(input.base.occurred) : null
  const occClass = classifyThreeWayStatus(
    hasBase,
    baseOccKey,
    canonicalOccurredKey(input.local.occurred),
    canonicalOccurredKey(input.current.occurred),
  )
  fields.push({
    key: 'occurred',
    label: '发生日期与时间',
    kind: 'occurred',
    status: occClass.status,
    requiresExplicitChoice: occClass.status === 'conflict' || occClass.status === 'missing_base_diff',
    defaultChoice: occClass.defaultChoice,
    baseDisplay: input.base ? formatOccurredDisplay(input.base.occurred) : '（未提供基线快照）',
    localDisplay: formatOccurredDisplay(input.local.occurred),
    currentDisplay: formatOccurredDisplay(input.current.occurred),
  })

  // 4) Execution
  const execClass = classifyThreeWayStatus(
    hasBase,
    input.base?.execution ?? null,
    input.local.execution,
    input.current.execution,
  )
  fields.push({
    key: 'execution',
    label: '执行状态',
    kind: 'execution',
    status: execClass.status,
    requiresExplicitChoice: execClass.status === 'conflict' || execClass.status === 'missing_base_diff',
    defaultChoice: execClass.defaultChoice,
    baseDisplay: input.base ? EXECUTION_LABELS[input.base.execution] : '（未提供基线快照）',
    localDisplay: EXECUTION_LABELS[input.local.execution],
    currentDisplay: EXECUTION_LABELS[input.current.execution],
  })

  // 5) Filing
  const filingClass = classifyThreeWayStatus(
    hasBase,
    input.base?.filing ?? null,
    input.local.filing,
    input.current.filing,
  )
  fields.push({
    key: 'filing',
    label: '归档状态',
    kind: 'filing',
    status: filingClass.status,
    requiresExplicitChoice: filingClass.status === 'conflict' || filingClass.status === 'missing_base_diff',
    defaultChoice: filingClass.defaultChoice,
    baseDisplay: input.base ? FILING_LABELS[input.base.filing] : '（未提供基线快照）',
    localDisplay: FILING_LABELS[input.local.filing],
    currentDisplay: FILING_LABELS[input.current.filing],
  })

  // 6) SourceRefs (pinned evidence references)
  const baseRefs = input.base ? dedupeSourceRefs(input.base.sourceRefs) : null
  const localRefs = dedupeSourceRefs(input.local.sourceRefs)
  const currentRefs = dedupeSourceRefs(input.current.sourceRefs)
  const refsClass = classifyThreeWayStatus(
    hasBase,
    baseRefs ? canonicalSourceRefsListKey(baseRefs) : null,
    canonicalSourceRefsListKey(localRefs),
    canonicalSourceRefsListKey(currentRefs),
  )
  fields.push({
    key: 'sourceRefs',
    label: '原件片段引用',
    kind: 'sourceRefs',
    status: refsClass.status,
    requiresExplicitChoice: refsClass.status === 'conflict' || refsClass.status === 'missing_base_diff',
    defaultChoice: refsClass.defaultChoice,
    baseDisplay: baseRefs ? formatSourceRefsDisplay(baseRefs) : '（未提供基线快照）',
    localDisplay: formatSourceRefsDisplay(localRefs),
    currentDisplay: formatSourceRefsDisplay(currentRefs),
    sourceRefBreakdown: buildSourceRefBreakdown(baseRefs, localRefs, currentRefs),
  })

  // 7) RelatedIds
  const baseRelated = input.base ? Array.from(new Set(input.base.relatedIds)) : null
  const localRelated = Array.from(new Set(input.local.relatedIds))
  const currentRelated = Array.from(new Set(input.current.relatedIds))
  const relClass = classifyThreeWayStatus(
    hasBase,
    baseRelated ? canonicalIdSetKey(baseRelated) : null,
    canonicalIdSetKey(localRelated),
    canonicalIdSetKey(currentRelated),
  )
  fields.push({
    key: 'relatedIds',
    label: '关联记录',
    kind: 'relatedIds',
    status: relClass.status,
    requiresExplicitChoice: relClass.status === 'conflict' || relClass.status === 'missing_base_diff',
    defaultChoice: relClass.defaultChoice,
    baseDisplay: baseRelated ? formatRelatedIdsDisplay(baseRelated) : '（未提供基线快照）',
    localDisplay: formatRelatedIdsDisplay(localRelated),
    currentDisplay: formatRelatedIdsDisplay(currentRelated),
    relatedIdBreakdown: buildRelatedIdBreakdown(baseRelated, localRelated, currentRelated),
  })

  const changedFields = fields.filter((field) => field.status !== 'unchanged')
  const conflictKeys = fields
    .filter((field) => field.requiresExplicitChoice)
    .map((field) => field.key)

  const subsequentRevisions = (input.subsequentRevisions ?? [])
    .filter((rev) => rev.version > input.baseVersion && rev.version <= input.currentVersion)
    .sort((a, b) => a.version - b.version)

  return {
    ok: true,
    recordId: input.recordId,
    recordKind: input.recordKind,
    baseVersion: input.baseVersion,
    currentVersion: input.currentVersion,
    hasBaseSnapshot: hasBase,
    fields,
    changedFields,
    conflictKeys,
    subsequentRevisions,
    preservedRunId: input.current.runId ?? input.base?.runId ?? null,
    preservedEventCount: input.current.events?.length ?? 0,
    base: input.base,
    local: input.local,
    current: input.current,
  }
}

function isRunnableKind(kind: RecordKind): boolean {
  return kind === 'experiment' || kind === 'plan'
}

function isCountedExecution(exec: Execution): boolean {
  return exec === 'running' || exec === 'ended' || exec === 'aborted'
}

function validateExecutionTransition(
  kind: RecordKind,
  previous: Execution,
  next: Execution,
  confirmed: boolean,
): { ok: true, needsConfirm: boolean } | { ok: false, code: 'INVALID_EXECUTION_TRANSITION' | 'CONFIRM_EXECUTION_REQUIRED', message: string } {
  if (!isRunnableKind(kind) && next !== 'draft') {
    return {
      ok: false,
      code: 'INVALID_EXECUTION_TRANSITION',
      message: '非实验/计划类型记录不计入运行次数，执行状态须保持为草稿。',
    }
  }
  if (previous === next) return { ok: true, needsConfirm: false }
  if (previous === 'ended' || previous === 'aborted' || previous === 'cancelled') {
    return {
      ok: false,
      code: 'INVALID_EXECUTION_TRANSITION',
      message: '已终结的执行状态不可回退或覆写。',
    }
  }
  if (previous === 'running' && next !== 'ended' && next !== 'aborted') {
    return {
      ok: false,
      code: 'INVALID_EXECUTION_TRANSITION',
      message: '进行中的实验运行不可回退为未启动状态。',
    }
  }
  if ((previous === 'draft' || previous === 'planned') && isCountedExecution(next)) {
    if (!confirmed) {
      return {
        ok: false,
        code: 'CONFIRM_EXECUTION_REQUIRED',
        message: '将记录首次置为实际运行状态前，须显式勾选确认计入独立运行次数。',
      }
    }
    return { ok: true, needsConfirm: true }
  }
  return { ok: true, needsConfirm: false }
}

/**
 * Builds the pending K3 submission (PatchRecord / CreateRecord / adopt_server) from a
 * ThreeWayRevisionDiffResult and explicit user selections.
 * HARD SAFETY INVARIANT: Never auto-overwrites conflicting fields without explicit choice.
 */
export function buildPendingRevisionSubmission(
  diff: Extract<ThreeWayRevisionDiffResult, { ok: true }>,
  selection: PendingRevisionSelection,
): PendingRevisionSubmissionResult {
  if (selection.strategy === 'adopt_server') {
    return {
      ok: true,
      kind: 'adopt_server',
      targetVersion: diff.currentVersion,
      resolvedSnapshot: diff.current,
    }
  }

  // Validate optional audit reason
  let cleanReason: string | undefined
  if (selection.reason !== undefined) {
    if (findForbiddenUnicode(selection.reason) !== null) {
      return {
        ok: false,
        code: 'FORBIDDEN_UNICODE',
        message: '修订说明包含非法空字符或孤立代理码元，请修正后再提交。',
      }
    }
    const trimmed = selection.reason.trim()
    if (trimmed.length > 0) {
      if (trimmed.length > MAX_REASON_UTF16_LENGTH) {
        return {
          ok: false,
          code: 'INVALID_REASON',
          message: `修订说明长度不能超过 ${MAX_REASON_UTF16_LENGTH} 个字符单元。`,
        }
      }
      cleanReason = trimmed
    }
  }

  // Validate optional evidence SourceRefs
  let cleanEvidence: SourceRef[] | undefined
  if (selection.evidence !== undefined && selection.evidence.length > 0) {
    const validated: SourceRef[] = []
    for (const ref of selection.evidence) {
      const check = createSourceRef(ref.sourceId, ref.version, ref.locator)
      if (!check.ok) {
        return {
          ok: false,
          code: 'INVALID_EVIDENCE',
          message: `修订依据引用无效：${check.message}`,
        }
      }
      validated.push(check.value)
    }
    cleanEvidence = dedupeSourceRefs(validated)
  }

  if (selection.strategy === 'save_as_new') {
    const sectionsPayload: RecordDetail['sections'] = {}
    for (const key of DIFF_SECTION_KEYS) {
      const val = diff.local.sections[key]
      if (typeof val === 'string' && val.length > 0) {
        sectionsPayload[key] = val
      }
    }
    const execution: Execution = isRunnableKind(diff.recordKind) ? diff.local.execution : 'draft'
    const needsConfirm = isRunnableKind(diff.recordKind) && isCountedExecution(execution)
    if (needsConfirm && selection.confirmExecution !== true) {
      return {
        ok: false,
        code: 'CONFIRM_EXECUTION_REQUIRED',
        message: '另存为已进入执行态的新记录须显式确认计入独立运行次数。',
      }
    }
    const relatedIds = Array.from(new Set(diff.local.relatedIds)).filter((id) => id !== diff.recordId)
    const createPayload: CreateRecord = {
      kind: diff.recordKind,
      body: diff.local.body,
      sections: sectionsPayload,
      occurred: cloneOccurred(diff.local.occurred),
      execution,
      filing: diff.local.filing,
      sourceRefs: dedupeSourceRefs(diff.local.sourceRefs),
      relatedIds,
      ...(needsConfirm ? { confirmExecution: true } : {}),
    }
    if (!Check(createRecordSchema, createPayload)) {
      return {
        ok: false,
        code: 'CONTRACT_INVALID',
        message: '另存为新记录载荷未通过 K3 契约校验，请检查字段后重试。',
      }
    }
    return {
      ok: true,
      kind: 'save_as_new',
      createPayload,
      resolvedSnapshot: diff.local,
    }
  }

  // strategy === 'merge_selected'
  const fieldChoices = selection.fieldChoices ?? {}
  const customTexts = selection.customTexts ?? {}

  // HARD GATE: Every conflicting / missing-base-diff field MUST have an explicit choice!
  const unresolvedKeys: RevisionDiffFieldKey[] = []
  for (const conflictKey of diff.conflictKeys) {
    if (fieldChoices[conflictKey] === undefined) {
      unresolvedKeys.push(conflictKey)
    }
  }
  if (unresolvedKeys.length > 0) {
    return {
      ok: false,
      code: 'UNRESOLVED_CONFLICTS',
      unresolvedKeys,
      message: `仍有 ${unresolvedKeys.length} 项冲突字段未做出明确选择，系统禁止自动覆盖；请逐项选择保留本机、采用服务器或合并文本后再提交。`,
    }
  }

  let resolvedBody = diff.current.body
  const resolvedSections: Record<RecordSectionKey, string> = {
    purpose: diff.current.sections.purpose ?? '',
    plan: diff.current.sections.plan ?? '',
    procedure: diff.current.sections.procedure ?? '',
    observation: diff.current.sections.observation ?? '',
    materials: diff.current.sections.materials ?? '',
    result: diff.current.sections.result ?? '',
    interpretation: diff.current.sections.interpretation ?? '',
    todo: diff.current.sections.todo ?? '',
  }
  let resolvedOccurred = cloneOccurred(diff.current.occurred)
  let resolvedExecution = diff.current.execution
  let resolvedFiling = diff.current.filing
  let resolvedSourceRefs = dedupeSourceRefs(diff.current.sourceRefs)
  let resolvedRelatedIds = Array.from(new Set(diff.current.relatedIds))

  for (const field of diff.fields) {
    const choice = fieldChoices[field.key] ?? field.defaultChoice ?? 'server'

    if (field.kind === 'text') {
      if (choice !== 'local' && choice !== 'server' && choice !== 'custom') {
        return {
          ok: false,
          code: 'INVALID_CHOICE',
          message: `文本字段「${field.label}」仅支持保留本机、采用服务器或自定义合并文本。`,
        }
      }
      let nextText: string
      if (choice === 'custom') {
        const custom = customTexts[field.key]
        if (typeof custom !== 'string') {
          return {
            ok: false,
            code: 'INVALID_CHOICE',
            message: `字段「${field.label}」选择了自定义合并，但尚未提供合并文本。`,
          }
        }
        if (findForbiddenUnicode(custom) !== null) {
          return {
            ok: false,
            code: 'FORBIDDEN_UNICODE',
            message: `字段「${field.label}」的合并文本包含非法空字符或孤立代理码元。`,
          }
        }
        nextText = custom
      } else if (choice === 'local') {
        nextText = field.localText ?? ''
      } else {
        nextText = field.currentText ?? ''
      }

      if (field.key === 'body') {
        resolvedBody = nextText
      } else if (field.key.startsWith('section:')) {
        const secKey = field.key.slice('section:'.length) as RecordSectionKey
        resolvedSections[secKey] = nextText
      }
      continue
    }

    if (field.kind === 'occurred') {
      if (choice !== 'local' && choice !== 'server') {
        return {
          ok: false,
          code: 'INVALID_CHOICE',
          message: '发生日期与时间仅支持选择本机版本或服务器版本。',
        }
      }
      resolvedOccurred = cloneOccurred(choice === 'local' ? diff.local.occurred : diff.current.occurred)
      if (!isValidEvidenceOccurred(resolvedOccurred)) {
        return {
          ok: false,
          code: 'INVALID_OCCURRED',
          message: '所选发生日期与时间不符合 K3 精度约束。',
        }
      }
      continue
    }

    if (field.kind === 'execution') {
      if (choice !== 'local' && choice !== 'server') {
        return {
          ok: false,
          code: 'INVALID_CHOICE',
          message: '执行状态仅支持选择本机版本或服务器版本。',
        }
      }
      resolvedExecution = choice === 'local' ? diff.local.execution : diff.current.execution
      continue
    }

    if (field.kind === 'filing') {
      if (choice !== 'local' && choice !== 'server') {
        return {
          ok: false,
          code: 'INVALID_CHOICE',
          message: '归档状态仅支持选择本机版本或服务器版本。',
        }
      }
      resolvedFiling = choice === 'local' ? diff.local.filing : diff.current.filing
      continue
    }

    if (field.kind === 'sourceRefs') {
      if (choice !== 'local' && choice !== 'server' && choice !== 'union') {
        return {
          ok: false,
          code: 'INVALID_CHOICE',
          message: '原件片段引用仅支持选择本机、服务器或双方合并去重。',
        }
      }
      resolvedSourceRefs =
        choice === 'local'
          ? dedupeSourceRefs(diff.local.sourceRefs)
          : choice === 'union'
            ? dedupeSourceRefs(field.sourceRefBreakdown?.union ?? [...diff.current.sourceRefs, ...diff.local.sourceRefs])
            : dedupeSourceRefs(diff.current.sourceRefs)
      continue
    }

    if (field.kind === 'relatedIds') {
      if (choice !== 'local' && choice !== 'server' && choice !== 'union') {
        return {
          ok: false,
          code: 'INVALID_CHOICE',
          message: '关联记录仅支持选择本机、服务器或双方合并去重。',
        }
      }
      resolvedRelatedIds =
        choice === 'local'
          ? Array.from(new Set(diff.local.relatedIds))
          : choice === 'union'
            ? Array.from(new Set(field.relatedIdBreakdown?.union ?? [...diff.current.relatedIds, ...diff.local.relatedIds]))
            : Array.from(new Set(diff.current.relatedIds))
      if (resolvedRelatedIds.includes(diff.recordId)) {
        return {
          ok: false,
          code: 'INVALID_RELATED_IDS',
          message: '关联记录集合不能引用当前记录自身。',
        }
      }
    }
  }

  // Validate execution transition relative to server's current execution
  const execCheck = validateExecutionTransition(
    diff.recordKind,
    diff.current.execution,
    resolvedExecution,
    selection.confirmExecution === true,
  )
  if (!execCheck.ok) {
    return execCheck
  }

  // Build minimal K3 PatchRecord delta against diff.current (baseVersion = diff.currentVersion)
  const changes: PatchRecord['changes'] = {}
  const changedFields: RevisionDiffFieldKey[] = []

  if (resolvedBody !== diff.current.body) {
    changes.body = resolvedBody
    changedFields.push('body')
  }

  const sectionPatch: RecordDetail['sections'] = {}
  let hasSectionPatch = false
  for (const key of DIFF_SECTION_KEYS) {
    const curVal = diff.current.sections[key] ?? ''
    const nextVal = resolvedSections[key]
    if (nextVal !== curVal) {
      sectionPatch[key] = nextVal
      hasSectionPatch = true
      changedFields.push(`section:${key}`)
    }
  }
  if (hasSectionPatch) {
    changes.sections = sectionPatch
  }

  if (canonicalOccurredKey(resolvedOccurred) !== canonicalOccurredKey(diff.current.occurred)) {
    changes.occurred = resolvedOccurred
    changedFields.push('occurred')
  }

  if (resolvedExecution !== diff.current.execution) {
    changes.execution = resolvedExecution
    changedFields.push('execution')
    if (execCheck.needsConfirm) {
      changes.confirmExecution = true
    }
  }

  if (resolvedFiling !== diff.current.filing) {
    changes.filing = resolvedFiling
    changedFields.push('filing')
  }

  if (
    canonicalSourceRefsListKey(resolvedSourceRefs) !==
    canonicalSourceRefsListKey(dedupeSourceRefs(diff.current.sourceRefs))
  ) {
    changes.sourceRefs = resolvedSourceRefs.map(cloneSourceRef)
    changedFields.push('sourceRefs')
  }

  if (canonicalIdSetKey(resolvedRelatedIds) !== canonicalIdSetKey(diff.current.relatedIds)) {
    changes.relatedIds = resolvedRelatedIds
    changedFields.push('relatedIds')
  }

  const resolvedSectionsNormalized: RecordDetail['sections'] = {}
  for (const key of DIFF_SECTION_KEYS) {
    if (resolvedSections[key].length > 0) {
      resolvedSectionsNormalized[key] = resolvedSections[key]
    }
  }
  const resolvedSnapshot: RecordRevisionSnapshot = {
    body: resolvedBody,
    sections: resolvedSectionsNormalized,
    occurred: resolvedOccurred,
    execution: resolvedExecution,
    filing: resolvedFiling,
    sourceRefs: resolvedSourceRefs,
    relatedIds: resolvedRelatedIds,
    ...(diff.current.runId !== undefined ? { runId: diff.current.runId } : {}),
    ...(diff.current.events !== undefined ? { events: diff.current.events } : {}),
    ...(diff.current.mergedInto !== undefined ? { mergedInto: diff.current.mergedInto } : {}),
    ...(diff.current.mergedIds !== undefined ? { mergedIds: diff.current.mergedIds } : {}),
  }

  if (changedFields.length === 0) {
    return {
      ok: true,
      kind: 'no_op',
      targetVersion: diff.currentVersion,
      resolvedSnapshot,
    }
  }

  const patch: PatchRecord = {
    baseVersion: diff.currentVersion,
    ...(cleanReason !== undefined ? { reason: cleanReason } : {}),
    ...(cleanEvidence !== undefined ? { evidence: cleanEvidence } : {}),
    changes,
  }

  if (!Check(patchRecordSchema, patch)) {
    return {
      ok: false,
      code: 'CONTRACT_INVALID',
      message: '合并提交补丁未通过 K3 契约校验，请检查字段后重试。',
    }
  }

  return {
    ok: true,
    kind: 'patch',
    targetVersion: diff.currentVersion,
    patch,
    changedFields,
    resolvedSnapshot,
  }
}
