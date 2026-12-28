import type {
  ArchiveCompletenessSummary,
  CopyAsPlanPayload,
  CopyPlanProposedCondition,
  CopyPlanRetainedField,
  CopyPlanStepOption,
  DraftFieldEntry,
  FieldChoiceOption,
  FieldDefinition,
  FieldInputKind,
  FieldTemplateVersion,
  FieldValue,
  FieldsDraftState,
  FieldsErrorContext,
  FieldsSaveFieldPayload,
  FieldsSavePayload,
  FieldsValidationIssue,
  MandatoryClearedCategory,
  Occurred,
  RecordFieldEntry,
  ReferenceItem,
  SameLabelGroup,
  ScalarFieldInputKind,
  ScalarFieldValue,
  SourceRef,
  TableColumnDefinition,
  TableRowValue,
  TemplateDiffSummary,
  TemplateFieldDiffItem,
  TemplateFieldDiffKind,
} from './types.ts'

export const MAX_FIELD_TEXT_CODE_POINTS = 4096
export const MAX_FIELD_LABEL_CODE_POINTS = 128
export const MAX_SAFE_VERSION = 2147483647
export const MISSING_HISTORICAL_DEFINITION_VERSION_ID = '__missing_definition__'

export function createNullRecord<V>(): Record<string, V> {
  return Object.create(null) as Record<string, V>
}

export function getOwnRecordValue<V>(
  record: Readonly<Record<string, V>> | undefined,
  key: string,
): V | undefined {
  if (!record || !Object.prototype.hasOwnProperty.call(record, key)) {
    return undefined
  }
  return record[key]
}

export function setNullRecordValue<V>(
  record: Readonly<Record<string, V>>,
  key: string,
  value: V,
): Record<string, V> {
  const next = createNullRecord<V>()
  for (const [existingKey, existingValue] of Object.entries(record)) {
    next[existingKey] = existingValue
  }
  next[key] = value
  return next
}

export function deleteNullRecordKey<V>(
  record: Readonly<Record<string, V>>,
  key: string,
): Record<string, V> {
  const next = createNullRecord<V>()
  for (const [existingKey, existingValue] of Object.entries(record)) {
    if (existingKey !== key) {
      next[existingKey] = existingValue
    }
  }
  return next
}

export const SCALAR_FIELD_INPUT_KINDS: readonly ScalarFieldInputKind[] = [
  'text',
  'quantity',
  'datetime',
  'single',
  'multiple',
  'reference',
]

export const FIELD_INPUT_KINDS: readonly FieldInputKind[] = [...SCALAR_FIELD_INPUT_KINDS, 'table']

export const FIELD_KIND_LABELS: Readonly<Record<FieldInputKind, string>> = {
  text: '文本',
  quantity: '带单位数值',
  datetime: '日期/时间',
  single: '单选',
  multiple: '多选',
  reference: '关联引用',
  table: '单层重复表',
}

export const DATETIME_PRECISION_OPTIONS: readonly {
  value: Occurred['precision']
  label: string
}[] = [
  { value: 'unknown', label: '未知（不填日期）' },
  { value: 'day', label: '精确到日（不编造时间）' },
  { value: 'minute', label: '精确到分' },
  { value: 'second', label: '精确到秒' },
]

export const REFERENCE_TYPE_LABELS: Readonly<Record<ReferenceItem['refType'], string>> = {
  sample: '样品',
  record: '记录',
  equipment: '仪器',
  reagent: '试剂',
  other: '关联对象',
}

export const MANDATORY_CLEARED_ITEMS: readonly {
  category: MandatoryClearedCategory
  label: string
  detail: string
}[] = [
  {
    category: 'actual_dates',
    label: '发生日期与实测时间',
    detail: '强制清空为「未知（localDate: null）」，不继承原记录日期或时间。',
  },
  {
    category: 'actual_values',
    label: '实测值与字段填写内容',
    detail: '强制清空全部实测数值、自由文本及重复表数据行（0 条实测值带入）。',
  },
  {
    category: 'sample_identities',
    label: '样品身份与样品引用',
    detail: '强制清空样品编号与引用关系；原记录无样品时同样可直接复制。',
  },
  {
    category: 'attachments',
    label: '原件与附件（托管文件 / 外部位置引用）',
    detail: '强制清空所有照片、原始仪器导出文件与外部路径引用（0 个附件带入）。',
  },
  {
    category: 'observations_results_conclusions',
    label: '观察 / 结果 / 结论正文',
    detail: '强制清空过程观察、实测结果与解释结论，避免误将历史结果带入新计划。',
  },
  {
    category: 'run_id_and_execution_history',
    label: '运行编号（runId）与执行历史',
    detail: '强制清空历史 runId 与事件流水；新计划固定以 planned 状态起步，计入运行次数固定为 0。',
  },
]

const SCALAR_KIND_SET: ReadonlySet<string> = new Set(SCALAR_FIELD_INPUT_KINDS)
const ALL_KIND_SET: ReadonlySet<string> = new Set(FIELD_INPUT_KINDS)
const DECIMAL_STRING_RE = /^[+\-\u2212]?(?:\d+(?:\.\d+)?|\.\d+)$/
const ZERO_DECIMAL_STRING_RE = /^[+\-\u2212]?0*(?:\.0+)?$/
const GREGORIAN_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const MINUTE_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const SECOND_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/
const NON_WHITESPACE_RE = /\S/
const SAFE_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/

const FIELDS_ERROR_MESSAGES = {
  VERSION_CONFLICT: '记录或模板版本已在其他位置更新，本机字段修改已保留，请刷新核对后再试。',
  TEMPLATE_MISMATCH: '模板版本与记录锁定版本不一致，已阻止静默迁移，请刷新核对。',
  OPERATION_REUSED: '该操作请求标识已被处理，请刷新确认最新结果或修改后重试。',
  INVALID_INPUT: '部分结构化字段未通过格式或范围校验，请检查提示后重试。',
  FORBIDDEN: '当前账号无权修改此记录字段或创建新计划。',
  SESSION_EXPIRED: '当前登录会话已失效，本机字段草稿已保留，请重新登录后再提交。',
  NOT_FOUND: '未找到目标记录或模板版本，请刷新页面后重试。',
  RATE_LIMITED: '操作过于频繁，请稍后重试。',
  NETWORK_INTERRUPTED: '网络连接中断，本机字段草稿已保留，恢复联网后可重新提交。',
  TEMPORARY_FAILURE: '服务暂时不可用，本机字段草稿已保留，请稍后重试。',
} as const satisfies Record<string, string>

export type FieldsErrorCode = keyof typeof FIELDS_ERROR_MESSAGES

const FALLBACK_ERROR_BY_CONTEXT: Readonly<Record<FieldsErrorContext, string>> = {
  save: '保存结构化字段未完成，本机草稿已保留，请稍后重试。',
  copy_as_plan: '复制为新计划未完成，清空清单选项已保留，请稍后重试。',
  add_temp_field: '临时字段未能添加到当前草稿，请检查定义后重试。',
  archive_check: '归档完整度核对未能完成，请稍后重试。',
}

export type ForbiddenUnicodeKind =
  | 'nul'
  | 'lone_surrogate'
  | 'c0_control'
  | 'c1_control'
  | 'bidi_control'

let fallbackOpCounter = 0

export function createClientOperationId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  fallbackOpCounter += 1
  const hexSeq = fallbackOpCounter.toString(16).padStart(12, '0').slice(-12)
  const hexTime = Date.now().toString(16).padStart(12, '0').slice(-12)
  return `${hexTime.slice(0, 8)}-${hexTime.slice(8, 12)}-4000-a000-${hexSeq}`
}

export function buildFieldsContextIdentity(
  contextKey: string | number | undefined,
  recordId: string,
  templateId: string,
  templateVersion: number,
): string {
  const keyType = contextKey === undefined ? 'undefined' : typeof contextKey
  const keyValue =
    contextKey === undefined
      ? null
      : typeof contextKey === 'number'
        ? Object.is(contextKey, -0)
          ? '-0'
          : String(contextKey)
        : contextKey
  return JSON.stringify([keyType, keyValue, recordId, templateId, templateVersion])
}

export function isValidPositiveVersion(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= MAX_SAFE_VERSION
  )
}

export function isScalarFieldKind(value: unknown): value is ScalarFieldInputKind {
  return typeof value === 'string' && SCALAR_KIND_SET.has(value)
}

export function isFieldInputKind(value: unknown): value is FieldInputKind {
  return typeof value === 'string' && ALL_KIND_SET.has(value)
}

export function countCodePoints(value: string): number {
  let count = 0
  for (const _ of value) {
    count += 1
  }
  return count
}

export function findForbiddenUnicode(value: string): ForbiddenUnicodeKind | null {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code === 0x0000) return 'nul'
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0
      if (next < 0xdc00 || next > 0xdfff) return 'lone_surrogate'
      i += 1
      continue
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return 'lone_surrogate'
    }
    if (
      (code >= 0x0001 && code <= 0x0008) ||
      code === 0x000b ||
      code === 0x000c ||
      (code >= 0x000e && code <= 0x001f) ||
      code === 0x007f
    ) {
      return 'c0_control'
    }
    if (code >= 0x0080 && code <= 0x009f) {
      return 'c1_control'
    }
    if (
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return 'bidi_control'
    }
  }
  return null
}

export function formatForbiddenUnicodeMessage(
  kind: ForbiddenUnicodeKind,
  subjectLabel: string,
): string {
  switch (kind) {
    case 'nul':
      return `「${subjectLabel}」包含空字符（NUL），请删除后再提交。`
    case 'lone_surrogate':
      return `「${subjectLabel}」包含孤立 UTF-16 代理字符，请修正后再提交。`
    case 'c0_control':
      return `「${subjectLabel}」包含不可打印控制字符（C0），请清除后再提交。`
    case 'c1_control':
      return `「${subjectLabel}」包含不可打印控制字符（C1），请清除后再提交。`
    case 'bidi_control':
      return `「${subjectLabel}」包含双向排版控制字符（BiDi），为防文本欺骗已阻止提交。`
  }
}

export function normalizeLabelForComparison(label: string): string {
  return label.normalize('NFC').trim()
}

export function isValidDecimalString(raw: string): boolean {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return false
  return DECIMAL_STRING_RE.test(trimmed)
}

export function isZeroQuantityString(raw: string | null): boolean {
  if (raw === null) return false
  const trimmed = raw.trim()
  if (!DECIMAL_STRING_RE.test(trimmed)) return false
  return ZERO_DECIMAL_STRING_RE.test(trimmed)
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

export function isValidTimeZone(zone: string): boolean {
  if (!NON_WHITESPACE_RE.test(zone)) return false
  if (findForbiddenUnicode(zone) !== null) return false
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

export function isValidOccurred(occurred: unknown): occurred is Occurred {
  if (!occurred || typeof occurred !== 'object' || Array.isArray(occurred)) return false
  const candidate = occurred as Record<string, unknown>
  const precision = candidate.precision
  const localDate = candidate.localDate
  const localTime = candidate.localTime
  const zone = candidate.zone

  if (zone !== undefined) {
    if (typeof zone !== 'string' || !isValidTimeZone(zone)) return false
  }

  if (precision === 'unknown') {
    return localDate === null && localTime === undefined
  }
  if (typeof localDate !== 'string' || !isValidGregorianDate(localDate)) {
    return false
  }
  if (precision === 'day') {
    return localTime === undefined
  }
  if (typeof localTime !== 'string') return false
  if (precision === 'minute') {
    return MINUTE_TIME_RE.test(localTime)
  }
  if (precision === 'second') {
    return SECOND_TIME_RE.test(localTime)
  }
  return false
}

export function formatOccurredDisplay(occurred: Occurred): string {
  if (occurred.precision === 'unknown' || occurred.localDate === null) {
    return '未知（未记录日期）'
  }
  const zoneSuffix = occurred.zone ? ` (${occurred.zone})` : ''
  if (occurred.precision === 'day') {
    return `${occurred.localDate}${zoneSuffix}`
  }
  return `${occurred.localDate} ${occurred.localTime ?? ''}${zoneSuffix}`.trim()
}

export function cloneSourceRef(ref: SourceRef): SourceRef {
  if (!ref.locator) {
    return { sourceId: ref.sourceId, version: ref.version }
  }
  switch (ref.locator.kind) {
    case 'page':
      return {
        sourceId: ref.sourceId,
        version: ref.version,
        locator: { kind: 'page', page: ref.locator.page },
      }
    case 'region':
      return {
        sourceId: ref.sourceId,
        version: ref.version,
        locator: {
          kind: 'region',
          page: ref.locator.page,
          x: ref.locator.x,
          y: ref.locator.y,
          w: ref.locator.w,
          h: ref.locator.h,
        },
      }
    case 'text':
      return {
        sourceId: ref.sourceId,
        version: ref.version,
        locator: { kind: 'text', start: ref.locator.start, end: ref.locator.end },
      }
    case 'cell':
      return {
        sourceId: ref.sourceId,
        version: ref.version,
        locator: {
          kind: 'cell',
          sheet: ref.locator.sheet,
          row: ref.locator.row,
          column: ref.locator.column,
        },
      }
  }
}

export function createEmptyScalarValue(
  kind: ScalarFieldInputKind,
  unit?: string | undefined,
): ScalarFieldValue {
  switch (kind) {
    case 'text':
      return { kind: 'text', value: null }
    case 'quantity':
      return { kind: 'quantity', raw: null, ...(unit !== undefined ? { unit } : {}) }
    case 'datetime':
      return { kind: 'datetime', value: { localDate: null, precision: 'unknown' } }
    case 'single':
      return { kind: 'single', value: null }
    case 'multiple':
      return { kind: 'multiple', values: [] }
    case 'reference':
      return { kind: 'reference', refs: [] }
  }
}

export function createEmptyFieldValue(def: FieldDefinition): FieldValue {
  if (def.kind === 'table') {
    return { kind: 'table', rows: [] }
  }
  return createEmptyScalarValue(def.kind, def.unit)
}

export function cloneScalarValue(value: ScalarFieldValue): ScalarFieldValue {
  switch (value.kind) {
    case 'text':
      return { kind: 'text', value: value.value }
    case 'quantity':
      return {
        kind: 'quantity',
        raw: value.raw,
        ...(value.unit !== undefined ? { unit: value.unit } : {}),
      }
    case 'datetime':
      return {
        kind: 'datetime',
        value: {
          localDate: value.value.localDate,
          precision: value.value.precision,
          ...(value.value.localTime !== undefined ? { localTime: value.value.localTime } : {}),
          ...(value.value.zone !== undefined ? { zone: value.value.zone } : {}),
        },
      }
    case 'single':
      return { kind: 'single', value: value.value }
    case 'multiple':
      return { kind: 'multiple', values: [...value.values] }
    case 'reference':
      return {
        kind: 'reference',
        refs: value.refs.map((ref) => ({
          refId: ref.refId,
          label: ref.label,
          refType: ref.refType,
        })),
      }
  }
}

export function cloneFieldValue(value: FieldValue): FieldValue {
  if (value.kind === 'table') {
    return {
      kind: 'table',
      rows: value.rows.map((row) => {
        const clonedCells = createNullRecord<ScalarFieldValue>()
        for (const [colKey, cellVal] of Object.entries(row.cells)) {
          clonedCells[colKey] = cloneScalarValue(cellVal)
        }
        return { rowId: row.rowId, cells: clonedCells }
      }),
    }
  }
  return cloneScalarValue(value)
}

export function cloneRecordFieldEntry(entry: RecordFieldEntry): RecordFieldEntry {
  return {
    fieldKey: entry.fieldKey,
    fieldVersionId: entry.fieldVersionId,
    version: entry.version,
    value: cloneFieldValue(entry.value),
    ...(entry.blankDisposition !== undefined ? { blankDisposition: entry.blankDisposition } : {}),
    ...(entry.status !== undefined ? { status: entry.status } : {}),
    ...(entry.disputeNote !== undefined ? { disputeNote: entry.disputeNote } : {}),
    ...(entry.evidenceRefs !== undefined
      ? { evidenceRefs: entry.evidenceRefs.map(cloneSourceRef) }
      : {}),
    ...(entry.visible !== undefined ? { visible: entry.visible } : {}),
    ...(entry.compareColumn !== undefined ? { compareColumn: entry.compareColumn } : {}),
  }
}

export function isScalarValueBlank(value: ScalarFieldValue): boolean {
  switch (value.kind) {
    case 'text':
      return value.value === null || value.value.trim().length === 0
    case 'quantity':
      // Explicit zero ("0", "0.00") is NOT blank!
      return value.raw === null || value.raw.trim().length === 0
    case 'datetime':
      return (
        value.value.precision === 'unknown' ||
        value.value.localDate === null ||
        value.value.localDate.trim().length === 0
      )
    case 'single':
      return value.value === null || value.value.trim().length === 0
    case 'multiple':
      return value.values.length === 0
    case 'reference':
      return value.refs.length === 0
  }
}

export function isFieldValueBlank(value: FieldValue): boolean {
  if (value.kind === 'table') {
    if (value.rows.length === 0) return true
    return value.rows.every((row) => {
      const cells = Object.values(row.cells)
      return cells.length === 0 || cells.every((cell) => isScalarValueBlank(cell))
    })
  }
  return isScalarValueBlank(value)
}

export function validateTableColumns(
  columns: unknown,
  fieldKey: string,
  fieldLabel = fieldKey,
): readonly FieldsValidationIssue[] {
  const issues: FieldsValidationIssue[] = []
  if (!Array.isArray(columns) || columns.length === 0) {
    issues.push({
      fieldKey,
      code: 'TABLE_COLUMNS_REQUIRED',
      message: `「${fieldLabel}」至少需要定义 1 个标量子列。`,
    })
    return issues
  }

  const seenKeys = new Set<string>()
  for (let i = 0; i < columns.length; i += 1) {
    const rawCol = columns[i]
    if (!rawCol || typeof rawCol !== 'object' || Array.isArray(rawCol)) {
      issues.push({
        fieldKey,
        code: 'INVALID_TABLE_COLUMN',
        message: `「${fieldLabel}」第 ${i + 1} 列定义无效。`,
      })
      continue
    }
    const col = rawCol as Record<string, unknown>
    const colKey = typeof col.columnKey === 'string' ? col.columnKey.trim() : ''
    const colLabel = typeof col.label === 'string' ? col.label.trim() : `第 ${i + 1} 列`

    if (col.kind === 'table') {
      issues.push({
        fieldKey,
        ...(colKey ? { columnKey: colKey } : {}),
        code: 'NESTED_TABLE_FORBIDDEN',
        message: `「${fieldLabel}」的子列「${colLabel}」不可设为表格类型：表格严格仅限 1 层，禁止嵌套表格。`,
      })
      continue
    }

    if (!isScalarFieldKind(col.kind)) {
      issues.push({
        fieldKey,
        ...(colKey ? { columnKey: colKey } : {}),
        code: 'INVALID_TABLE_COLUMN_KIND',
        message: `「${fieldLabel}」的子列「${colLabel}」类型不受支持，仅允许 6 种标量输入类型。`,
      })
    }

    if (colKey.length === 0) {
      issues.push({
        fieldKey,
        code: 'MISSING_COLUMN_KEY',
        message: `「${fieldLabel}」第 ${i + 1} 列缺少稳定列键。`,
      })
    } else if (seenKeys.has(colKey)) {
      issues.push({
        fieldKey,
        columnKey: colKey,
        code: 'DUPLICATE_COLUMN_KEY',
        message: `「${fieldLabel}」存在重复子列键「${colKey}」。`,
      })
    } else {
      seenKeys.add(colKey)
    }

    if (typeof col.label !== 'string' || col.label.trim().length === 0) {
      issues.push({
        fieldKey,
        ...(colKey ? { columnKey: colKey } : {}),
        code: 'MISSING_COLUMN_LABEL',
        message: `「${fieldLabel}」第 ${i + 1} 列缺少列显示名称。`,
      })
    } else {
      const badUnicode = findForbiddenUnicode(col.label)
      if (badUnicode !== null) {
        issues.push({
          fieldKey,
          ...(colKey ? { columnKey: colKey } : {}),
          code: 'FORBIDDEN_UNICODE',
          message: formatForbiddenUnicodeMessage(badUnicode, `${fieldLabel} · 列名`),
        })
      }
    }

    if (col.unit !== undefined && typeof col.unit === 'string') {
      const badUnit = findForbiddenUnicode(col.unit)
      if (badUnit !== null) {
        issues.push({
          fieldKey,
          ...(colKey ? { columnKey: colKey } : {}),
          code: 'FORBIDDEN_UNICODE',
          message: formatForbiddenUnicodeMessage(badUnit, `${fieldLabel} · ${colLabel} 单位`),
        })
      }
    }
  }

  return issues
}

export function validateFieldDefinition(def: unknown): readonly FieldsValidationIssue[] {
  if (!def || typeof def !== 'object' || Array.isArray(def)) {
    return [{ fieldKey: '_general', code: 'INVALID_DEFINITION', message: '字段定义格式无效。' }]
  }
  const candidate = def as Record<string, unknown>
  const fieldKey = typeof candidate.fieldKey === 'string' ? candidate.fieldKey.trim() : '_general'
  const label = typeof candidate.label === 'string' ? candidate.label : ''
  const displayLabel = label.trim() || fieldKey
  const issues: FieldsValidationIssue[] = []

  if (typeof candidate.fieldKey !== 'string' || candidate.fieldKey.trim().length === 0) {
    issues.push({ fieldKey, code: 'MISSING_FIELD_KEY', message: '字段缺少稳定 fieldKey。' })
  } else {
    const keyBad = findForbiddenUnicode(candidate.fieldKey)
    if (keyBad !== null) {
      issues.push({
        fieldKey,
        code: 'FORBIDDEN_UNICODE',
        message: formatForbiddenUnicodeMessage(keyBad, '字段键'),
      })
    }
  }

  if (
    typeof candidate.fieldVersionId !== 'string' ||
    candidate.fieldVersionId.trim().length === 0
  ) {
    issues.push({
      fieldKey,
      code: 'MISSING_FIELD_VERSION_ID',
      message: `「${displayLabel}」缺少不可变 fieldVersionId。`,
    })
  }

  if (!isValidPositiveVersion(candidate.version)) {
    issues.push({
      fieldKey,
      code: 'INVALID_FIELD_VERSION',
      message: `「${displayLabel}」版本号必须为正整数。`,
    })
  }

  if (label.trim().length === 0) {
    issues.push({
      fieldKey,
      code: 'MISSING_LABEL',
      message: '字段显示名称不能为空。',
    })
  } else {
    const labelBad = findForbiddenUnicode(label)
    if (labelBad !== null) {
      issues.push({
        fieldKey,
        code: 'FORBIDDEN_UNICODE',
        message: formatForbiddenUnicodeMessage(labelBad, '字段名称'),
      })
    } else if (countCodePoints(label.trim()) > MAX_FIELD_LABEL_CODE_POINTS) {
      issues.push({
        fieldKey,
        code: 'LABEL_TOO_LONG',
        message: `字段名称不能超过 ${MAX_FIELD_LABEL_CODE_POINTS} 个字符。`,
      })
    }
  }

  if (!isFieldInputKind(candidate.kind)) {
    issues.push({
      fieldKey,
      code: 'INVALID_FIELD_KIND',
      message: `「${displayLabel}」类型不在 7 种固定字段类型范围内。`,
    })
    return issues
  }

  for (const metaKey of ['unit', 'meaning', 'subject', 'method', 'description'] as const) {
    const metaVal = candidate[metaKey]
    if (typeof metaVal === 'string') {
      const bad = findForbiddenUnicode(metaVal)
      if (bad !== null) {
        issues.push({
          fieldKey,
          code: 'FORBIDDEN_UNICODE',
          message: formatForbiddenUnicodeMessage(bad, displayLabel),
        })
      }
    }
  }

  if (candidate.kind === 'single' || candidate.kind === 'multiple') {
    const opts = candidate.options
    if (!Array.isArray(opts) || opts.length < 1) {
      issues.push({
        fieldKey,
        code: 'OPTIONS_REQUIRED',
        message: `「${displayLabel}」至少需要提供 1 个选项。`,
      })
    } else {
      for (const opt of opts as readonly FieldChoiceOption[]) {
        if (!opt || typeof opt.label !== 'string' || opt.label.trim().length === 0) {
          issues.push({
            fieldKey,
            code: 'INVALID_OPTION',
            message: `「${displayLabel}」存在空白选项标签。`,
          })
          break
        }
        const optBad = findForbiddenUnicode(opt.label) ?? findForbiddenUnicode(opt.value)
        if (optBad !== null) {
          issues.push({
            fieldKey,
            code: 'FORBIDDEN_UNICODE',
            message: formatForbiddenUnicodeMessage(optBad, `${displayLabel} 选项`),
          })
          break
        }
      }
    }
  }

  if (candidate.kind === 'table') {
    issues.push(...validateTableColumns(candidate.columns, fieldKey, displayLabel))
  }

  return issues
}

export function computeTemplateDiff(
  pinned: FieldTemplateVersion,
  latest: FieldTemplateVersion | null | undefined,
): TemplateDiffSummary {
  if (!latest) {
    return {
      hasDiff: false,
      pinnedTemplateId: pinned.templateId,
      pinnedTemplateTitle: pinned.title,
      pinnedVersion: pinned.version,
      latestVersion: null,
      items: [],
    }
  }

  const pinnedMap = new Map<string, FieldDefinition>()
  for (const field of pinned.fields) {
    pinnedMap.set(field.fieldKey, field)
  }
  const latestMap = new Map<string, FieldDefinition>()
  for (const field of latest.fields) {
    latestMap.set(field.fieldKey, field)
  }

  const orderedKeys: string[] = []
  const seen = new Set<string>()
  for (const field of pinned.fields) {
    if (!seen.has(field.fieldKey)) {
      seen.add(field.fieldKey)
      orderedKeys.push(field.fieldKey)
    }
  }
  for (const field of latest.fields) {
    if (!seen.has(field.fieldKey)) {
      seen.add(field.fieldKey)
      orderedKeys.push(field.fieldKey)
    }
  }

  const items: TemplateFieldDiffItem[] = []
  for (const fieldKey of orderedKeys) {
    const pinnedField = pinnedMap.get(fieldKey)
    const latestField = latestMap.get(fieldKey)
    const changes: TemplateFieldDiffKind[] = []

    if (pinnedField && !latestField) {
      changes.push('removed_in_latest')
    } else if (!pinnedField && latestField) {
      changes.push('added_in_latest')
    } else if (pinnedField && latestField) {
      if ((pinnedField.unit ?? '') !== (latestField.unit ?? '')) {
        changes.push('unit_changed')
      }
      if (
        normalizeLabelForComparison(pinnedField.label) !==
        normalizeLabelForComparison(latestField.label)
      ) {
        changes.push('label_changed')
      }
      if (pinnedField.kind !== latestField.kind) {
        changes.push('kind_changed')
      }
      if (
        pinnedField.fieldVersionId !== latestField.fieldVersionId ||
        pinnedField.version !== latestField.version
      ) {
        changes.push('version_changed')
      }
    }

    if (changes.length > 0) {
      items.push({
        fieldKey,
        changes,
        ...(pinnedField !== undefined ? { pinned: pinnedField } : {}),
        ...(latestField !== undefined ? { latest: latestField } : {}),
      })
    }
  }

  return {
    hasDiff: latest.version !== pinned.version || items.length > 0,
    pinnedTemplateId: pinned.templateId,
    pinnedTemplateTitle: pinned.title,
    pinnedVersion: pinned.version,
    latestVersion: latest.version,
    items,
  }
}

export function detectSameLabelConflicts(
  fields: readonly FieldDefinition[],
): readonly SameLabelGroup[] {
  const byNormalizedLabel = new Map<string, FieldDefinition[]>()
  for (const field of fields) {
    const norm = normalizeLabelForComparison(field.label)
    if (norm.length === 0) continue
    const list = byNormalizedLabel.get(norm)
    if (list) {
      if (!list.some((existing) => existing.fieldKey === field.fieldKey)) {
        list.push(field)
      }
    } else {
      byNormalizedLabel.set(norm, [field])
    }
  }

  const groups: SameLabelGroup[] = []
  for (const [normalizedLabel, groupFields] of byNormalizedLabel.entries()) {
    if (groupFields.length >= 2) {
      groups.push({
        normalizedLabel,
        displayLabel: groupFields[0]?.label.trim() ?? normalizedLabel,
        fields: groupFields,
      })
    }
  }
  return groups
}

export function computeArchiveCompleteness(
  definitions: readonly FieldDefinition[],
  entriesByKey: Readonly<Record<string, DraftFieldEntry>>,
): ArchiveCompletenessSummary {
  const recommended = definitions.filter((def) => def.archiveRecommended === true)
  const missingFields: FieldDefinition[] = []
  let filledRecommended = 0

  for (const def of recommended) {
    const entry = getOwnRecordValue(entriesByKey, def.fieldKey)
    if (entry && !isFieldValueBlank(entry.value)) {
      filledRecommended += 1
    } else {
      missingFields.push(def)
    }
  }

  return {
    totalRecommended: recommended.length,
    filledRecommended,
    missingFields,
    isComplete: missingFields.length === 0,
  }
}

function buildExactDefKey(fieldKey: string, fieldVersionId: string, version: number): string {
  return `${fieldKey}\0${fieldVersionId}\0${version}`
}

function buildOrphanPlaceholderDefinition(entry: RecordFieldEntry): FieldDefinition {
  const syntheticColumns: readonly TableColumnDefinition[] | undefined =
    entry.value.kind === 'table'
      ? (() => {
          const colKeys = new Set<string>()
          const cols: TableColumnDefinition[] = []
          for (const row of entry.value.rows) {
            for (const [colKey, cellVal] of Object.entries(row.cells)) {
              if (colKeys.has(colKey)) continue
              colKeys.add(colKey)
              cols.push({
                columnKey: colKey,
                columnVersionId: MISSING_HISTORICAL_DEFINITION_VERSION_ID,
                version: 1,
                label: colKey,
                kind: cellVal.kind,
                ...(cellVal.kind === 'quantity' && cellVal.unit !== undefined
                  ? { unit: cellVal.unit }
                  : {}),
              })
            }
          }
          if (cols.length === 0) {
            cols.push({
              columnKey: '_legacy_col',
              columnVersionId: MISSING_HISTORICAL_DEFINITION_VERSION_ID,
              version: 1,
              label: '历史列',
              kind: 'text',
            })
          }
          return cols
        })()
      : undefined

  const syntheticOptions: readonly FieldChoiceOption[] | undefined =
    entry.value.kind === 'single'
      ? entry.value.value !== null && entry.value.value.trim().length > 0
        ? [{ value: entry.value.value, label: entry.value.value }]
        : [{ value: '_legacy', label: '历史选项' }]
      : entry.value.kind === 'multiple'
        ? entry.value.values.length > 0
          ? entry.value.values.map((v) => ({ value: v, label: v }))
          : [{ value: '_legacy', label: '历史选项' }]
        : undefined

  return {
    fieldKey: entry.fieldKey,
    fieldVersionId: MISSING_HISTORICAL_DEFINITION_VERSION_ID,
    version: isValidPositiveVersion(entry.version) ? entry.version : 1,
    label: entry.fieldKey.trim() || '未知历史字段',
    kind: entry.value.kind,
    ...(entry.value.kind === 'quantity' && entry.value.unit !== undefined
      ? { unit: entry.value.unit }
      : {}),
    ...(syntheticOptions !== undefined ? { options: syntheticOptions } : {}),
    ...(syntheticColumns !== undefined ? { columns: syntheticColumns } : {}),
    description: '当前模板与历史定义中均缺失该字段定义（孤立历史条目，已锁定只读）',
  }
}

export function createInitialFieldsDraft(
  pinnedTemplate: FieldTemplateVersion,
  entries: readonly RecordFieldEntry[],
  temporaryFields: readonly FieldDefinition[] = [],
  historicalDefinitions: readonly FieldDefinition[] = [],
): FieldsDraftState {
  // Preserve ALL incoming entries per fieldKey in original order (never silently overwrite via Map.set).
  const entriesByFieldKey = new Map<string, RecordFieldEntry[]>()
  for (const entry of entries) {
    const existingList = entriesByFieldKey.get(entry.fieldKey)
    if (existingList) {
      existingList.push(entry)
    } else {
      entriesByFieldKey.set(entry.fieldKey, [entry])
    }
  }

  // Detect duplicate fieldKey definitions inside pinnedTemplate.fields / temporaryFields without silent drop.
  const duplicateDefinitionKeys: string[] = []
  const duplicateDefinitionKeySet = new Set<string>()
  const recordDuplicateDefKey = (fieldKey: string) => {
    if (!duplicateDefinitionKeySet.has(fieldKey)) {
      duplicateDefinitionKeySet.add(fieldKey)
      duplicateDefinitionKeys.push(fieldKey)
    }
  }

  const seenPinnedDefKeys = new Set<string>()
  for (const def of pinnedTemplate.fields) {
    if (seenPinnedDefKeys.has(def.fieldKey)) {
      recordDuplicateDefKey(def.fieldKey)
    } else {
      seenPinnedDefKeys.add(def.fieldKey)
    }
  }

  const seenTempDefKeys = new Set<string>()
  for (const temp of temporaryFields) {
    if (seenTempDefKeys.has(temp.fieldKey) || seenPinnedDefKeys.has(temp.fieldKey)) {
      recordDuplicateDefKey(temp.fieldKey)
    }
    seenTempDefKeys.add(temp.fieldKey)
  }

  // Keep pinned, temporary, and historical exact lookups strictly separate so
  // temporaryFields can NEVER hijack a pinned template slot.
  const pinnedExactDefsByTriple = new Map<string, FieldDefinition>()
  for (const def of pinnedTemplate.fields) {
    const key = buildExactDefKey(def.fieldKey, def.fieldVersionId, def.version)
    if (!pinnedExactDefsByTriple.has(key)) {
      pinnedExactDefsByTriple.set(key, def)
    }
  }

  const tempExactDefsByTriple = new Map<string, FieldDefinition>()
  for (const temp of temporaryFields) {
    const key = buildExactDefKey(temp.fieldKey, temp.fieldVersionId, temp.version)
    if (!tempExactDefsByTriple.has(key)) {
      tempExactDefsByTriple.set(key, { ...temp, isTemporary: true })
    }
  }

  const historicalExactDefsByTriple = new Map<string, FieldDefinition>()
  for (const hist of historicalDefinitions) {
    const key = buildExactDefKey(hist.fieldKey, hist.fieldVersionId, hist.version)
    if (!historicalExactDefsByTriple.has(key)) {
      historicalExactDefsByTriple.set(key, hist)
    }
  }

  const resolvePinnedSlotDefinition = (baseDef: FieldDefinition): FieldDefinition => {
    if (duplicateDefinitionKeySet.has(baseDef.fieldKey)) {
      return baseDef
    }
    const incomingList = entriesByFieldKey.get(baseDef.fieldKey)
    // When multiple entries share a fieldKey, NEVER silently switch to one duplicate's definition!
    if (!incomingList || incomingList.length !== 1) {
      return baseDef
    }
    const incoming = incomingList[0]!
    if (incoming.fieldVersionId !== baseDef.fieldVersionId || incoming.version !== baseDef.version) {
      const tripleKey = buildExactDefKey(
        incoming.fieldKey,
        incoming.fieldVersionId,
        incoming.version,
      )
      const exactPinned = pinnedExactDefsByTriple.get(tripleKey)
      if (exactPinned) return exactPinned
      const exactHistorical = historicalExactDefsByTriple.get(tripleKey)
      if (exactHistorical) {
        return exactHistorical.isTemporary
          ? { ...exactHistorical, isTemporary: false }
          : exactHistorical
      }
    }
    return baseDef
  }

  const resolveTempSlotDefinition = (baseDef: FieldDefinition): FieldDefinition => {
    if (duplicateDefinitionKeySet.has(baseDef.fieldKey)) {
      return { ...baseDef, isTemporary: true }
    }
    const incomingList = entriesByFieldKey.get(baseDef.fieldKey)
    if (!incomingList || incomingList.length !== 1) {
      return { ...baseDef, isTemporary: true }
    }
    const incoming = incomingList[0]!
    if (incoming.fieldVersionId !== baseDef.fieldVersionId || incoming.version !== baseDef.version) {
      const tripleKey = buildExactDefKey(
        incoming.fieldKey,
        incoming.fieldVersionId,
        incoming.version,
      )
      const exactTemp = tempExactDefsByTriple.get(tripleKey)
      if (exactTemp) return exactTemp
      const exactHistorical = historicalExactDefsByTriple.get(tripleKey)
      if (exactHistorical) return { ...exactHistorical, isTemporary: true }
    }
    return { ...baseDef, isTemporary: true }
  }

  const definitions: FieldDefinition[] = []
  const seenKeys = new Set<string>()

  for (const def of pinnedTemplate.fields) {
    if (!seenKeys.has(def.fieldKey)) {
      seenKeys.add(def.fieldKey)
      definitions.push(resolvePinnedSlotDefinition(def))
    }
  }
  for (const temp of temporaryFields) {
    if (!seenKeys.has(temp.fieldKey)) {
      seenKeys.add(temp.fieldKey)
      definitions.push(resolveTempSlotDefinition(temp))
    }
  }
  // Preserve orphan historical entries (including duplicate orphan keys) not present in pinnedTemplate or temporaryFields.
  for (const [entryKey, incomingList] of entriesByFieldKey.entries()) {
    if (seenKeys.has(entryKey)) continue
    seenKeys.add(entryKey)
    const primaryIncoming = incomingList[0]
    if (!primaryIncoming) continue
    const exactHistorical = historicalExactDefsByTriple.get(
      buildExactDefKey(
        primaryIncoming.fieldKey,
        primaryIncoming.fieldVersionId,
        primaryIncoming.version,
      ),
    )
    if (exactHistorical) {
      definitions.push(exactHistorical)
    } else {
      definitions.push(buildOrphanPlaceholderDefinition(primaryIncoming))
    }
  }

  const entriesByKey = createNullRecord<DraftFieldEntry>()
  let duplicateEntriesByKey: Record<string, readonly RecordFieldEntry[]> | undefined
  const order: string[] = []

  for (const def of definitions) {
    order.push(def.fieldKey)
    const incomingList = entriesByFieldKey.get(def.fieldKey)
    const hasDuplicates = incomingList !== undefined && incomingList.length > 1
    const clonedDuplicates = hasDuplicates ? incomingList.map(cloneRecordFieldEntry) : undefined
    if (hasDuplicates && incomingList) {
      if (!duplicateEntriesByKey) {
        duplicateEntriesByKey = createNullRecord<readonly RecordFieldEntry[]>()
      }
      duplicateEntriesByKey[def.fieldKey] = incomingList.map(cloneRecordFieldEntry)
    }

    const incoming = clonedDuplicates ? clonedDuplicates[0] : incomingList?.[0]
    const value = incoming ? cloneFieldValue(incoming.value) : createEmptyFieldValue(def)
    const blank = isFieldValueBlank(value)
    const disposition = incoming?.blankDisposition ?? (blank ? 'kept_blank' : 'filled')

    entriesByKey[def.fieldKey] = {
      fieldKey: def.fieldKey,
      fieldVersionId: incoming?.fieldVersionId ?? def.fieldVersionId,
      version: incoming?.version ?? def.version,
      value,
      blankDisposition: blank
        ? disposition === 'explicitly_cleared'
          ? 'explicitly_cleared'
          : 'kept_blank'
        : 'filled',
      status: incoming?.status ?? 'normal',
      ...(incoming?.disputeNote !== undefined ? { disputeNote: incoming.disputeNote } : {}),
      evidenceRefs: incoming?.evidenceRefs ? incoming.evidenceRefs.map(cloneSourceRef) : [],
      visible:
        hasDuplicates || duplicateDefinitionKeySet.has(def.fieldKey)
          ? true
          : (incoming?.visible ?? !def.hidden),
      compareColumn: incoming?.compareColumn ?? Boolean(def.showInComparison),
      ...(clonedDuplicates !== undefined ? { duplicateEntries: clonedDuplicates } : {}),
    }
  }

  return {
    definitions,
    order,
    entriesByKey,
    ...(duplicateEntriesByKey !== undefined ? { duplicateEntriesByKey } : {}),
    ...(duplicateDefinitionKeys.length > 0 ? { duplicateDefinitionKeys } : {}),
  }
}

export function getFieldDefinitionMismatchIssues(
  def: FieldDefinition,
  entry: DraftFieldEntry,
): readonly FieldsValidationIssue[] {
  const issues: FieldsValidationIssue[] = []

  if (entry.duplicateEntries && entry.duplicateEntries.length > 1) {
    issues.push({
      fieldKey: def.fieldKey,
      code: 'DUPLICATE_FIELD_ENTRY_KEY',
      message: `「${def.label}」（${def.fieldKey}）在存量记录中存在 ${entry.duplicateEntries.length} 条重复键条目（${entry.duplicateEntries
        .map((item) => `${item.fieldVersionId}@v${item.version}`)
        .join(' / ')}），已完整保留全部原始数据并阻止提交，禁止静默覆盖丢弃。`,
    })
  }

  if (def.fieldVersionId === MISSING_HISTORICAL_DEFINITION_VERSION_ID) {
    issues.push({
      fieldKey: def.fieldKey,
      code: 'ORPHAN_HISTORICAL_ENTRY',
      message: `「${def.label}」为历史孤立条目（${entry.fieldVersionId} · v${entry.version}），在当前锁定模板与历史定义中均未找到对应字段定义；已保留原值并锁定只读，阻止静默丢弃或提交。`,
    })
    return issues
  }

  if (entry.fieldVersionId !== def.fieldVersionId || entry.version !== def.version) {
    issues.push({
      fieldKey: def.fieldKey,
      code: 'FIELD_VERSION_MISMATCH',
      message: `「${def.label}」历史条目版本（${entry.fieldVersionId} · v${entry.version}）与当前锁定模板定义（${def.fieldVersionId} · v${def.version}）不一致，已保留原始数据并阻止静默替换或提交。`,
    })
  }

  if (entry.value.kind !== def.kind) {
    issues.push({
      fieldKey: def.fieldKey,
      code: 'FIELD_KIND_MISMATCH',
      message: `「${def.label}」历史条目数据类型（${FIELD_KIND_LABELS[entry.value.kind]} / ${entry.value.kind}）与当前锁定模板类型（${FIELD_KIND_LABELS[def.kind]} / ${def.kind}）不一致，已保留原始值并阻止清值或提交。`,
    })
  }

  if (
    def.kind === 'quantity' &&
    entry.value.kind === 'quantity' &&
    entry.value.unit !== undefined &&
    entry.value.unit !== def.unit
  ) {
    issues.push({
      fieldKey: def.fieldKey,
      code: 'QUANTITY_UNIT_MISMATCH',
      message: `「${def.label}」历史条目单位（${entry.value.unit}）与当前锁定模板单位（${def.unit ?? '无单位'}）不一致，已阻止静默换算或提交。`,
    })
  }

  if (def.kind === 'table' && entry.value.kind === 'table') {
    const columns = def.columns ?? []
    for (let rowIndex = 0; rowIndex < entry.value.rows.length; rowIndex += 1) {
      const row = entry.value.rows[rowIndex]
      if (!row) continue
      for (const col of columns) {
        const cellVal = getOwnRecordValue(row.cells, col.columnKey)
        if (!cellVal) continue
        if (cellVal.kind !== col.kind) {
          issues.push({
            fieldKey: def.fieldKey,
            rowId: row.rowId,
            columnKey: col.columnKey,
            code: 'FIELD_KIND_MISMATCH',
            message: `「${def.label}」第 ${rowIndex + 1} 行 · ${col.label} 的历史单元格类型（${cellVal.kind}）与列定义类型（${col.kind}）不一致，已保留原始值并阻止提交。`,
          })
        } else if (
          col.kind === 'quantity' &&
          cellVal.kind === 'quantity' &&
          cellVal.unit !== undefined &&
          cellVal.unit !== col.unit
        ) {
          issues.push({
            fieldKey: def.fieldKey,
            rowId: row.rowId,
            columnKey: col.columnKey,
            code: 'QUANTITY_UNIT_MISMATCH',
            message: `「${def.label}」第 ${rowIndex + 1} 行 · ${col.label} 的历史单元格单位（${cellVal.unit}）与列定义单位（${col.unit ?? '无单位'}）不一致，已阻止静默换算或提交。`,
          })
        }
      }
    }
  }

  return issues
}

export function moveFieldKey(
  order: readonly string[],
  fieldKey: string,
  direction: 'up' | 'down',
  visibleKeys?: ReadonlySet<string> | undefined,
): readonly string[] {
  const candidates = visibleKeys
    ? order.filter((key) => visibleKeys.has(key))
    : order
  const candidateIdx = candidates.indexOf(fieldKey)
  if (candidateIdx === -1) return order
  const targetCandidateIdx = direction === 'up' ? candidateIdx - 1 : candidateIdx + 1
  const neighborKey = candidates[targetCandidateIdx]
  if (neighborKey === undefined) return order
  const index = order.indexOf(fieldKey)
  const targetIndex = order.indexOf(neighborKey)
  if (index === -1 || targetIndex === -1) return order
  const next = [...order]
  const currentItem = next[index]
  const targetItem = next[targetIndex]
  if (currentItem === undefined || targetItem === undefined) return order
  next[index] = targetItem
  next[targetIndex] = currentItem
  return next
}

function validateScalarValue(
  value: ScalarFieldValue,
  fieldKey: string,
  label: string,
  options?: readonly FieldChoiceOption[] | undefined,
  rowId?: string | undefined,
  columnKey?: string | undefined,
): readonly FieldsValidationIssue[] {
  const issues: FieldsValidationIssue[] = []
  const loc = {
    ...(rowId !== undefined ? { rowId } : {}),
    ...(columnKey !== undefined ? { columnKey } : {}),
  }

  switch (value.kind) {
    case 'text': {
      if (value.value !== null && value.value.length > 0) {
        const bad = findForbiddenUnicode(value.value)
        if (bad !== null) {
          issues.push({
            fieldKey,
            ...loc,
            code: 'FORBIDDEN_UNICODE',
            message: formatForbiddenUnicodeMessage(bad, label),
          })
        } else if (countCodePoints(value.value) > MAX_FIELD_TEXT_CODE_POINTS) {
          issues.push({
            fieldKey,
            ...loc,
            code: 'TEXT_TOO_LONG',
            message: `「${label}」长度不能超过 ${MAX_FIELD_TEXT_CODE_POINTS} 个字符。`,
          })
        }
      }
      break
    }
    case 'quantity': {
      if (value.raw !== null && value.raw.trim().length > 0) {
        const bad = findForbiddenUnicode(value.raw)
        if (bad !== null) {
          issues.push({
            fieldKey,
            ...loc,
            code: 'FORBIDDEN_UNICODE',
            message: formatForbiddenUnicodeMessage(bad, label),
          })
        } else if (!isValidDecimalString(value.raw)) {
          issues.push({
            fieldKey,
            ...loc,
            code: 'INVALID_DECIMAL',
            message: `「${label}」须为有效十进制数值字符串（例如 0、0.00、-1.40），系统将保留原始精度。`,
          })
        }
      }
      break
    }
    case 'datetime': {
      const occ = value.value
      if (occ.zone !== undefined && occ.zone.length > 0) {
        const badZone = findForbiddenUnicode(occ.zone)
        if (badZone !== null) {
          issues.push({
            fieldKey,
            ...loc,
            code: 'FORBIDDEN_UNICODE',
            message: formatForbiddenUnicodeMessage(badZone, `${label} 时区`),
          })
          break
        }
        if (!isValidTimeZone(occ.zone.trim())) {
          issues.push({
            fieldKey,
            ...loc,
            code: 'INVALID_TIME_ZONE',
            message: `「${label}」时区无效，请填写标准 IANA 时区（如 Asia/Shanghai）或留空。`,
          })
          break
        }
      }

      if (occ.precision === 'unknown') {
        if (occ.localDate !== null || occ.localTime !== undefined) {
          issues.push({
            fieldKey,
            ...loc,
            code: 'UNKNOWN_DATE_MUST_BE_NULL',
            message: `「${label}」精度为未知时，日期必须为空且不可附带时间。`,
          })
        }
        break
      }

      if (typeof occ.localDate !== 'string' || !isValidGregorianDate(occ.localDate.trim())) {
        issues.push({
          fieldKey,
          ...loc,
          code: 'INVALID_LOCAL_DATE',
          message: `「${label}」请填写有效的公历日期（YYYY-MM-DD），或切换精度为「未知」。`,
        })
        break
      }

      if (occ.precision === 'day') {
        if (occ.localTime !== undefined && occ.localTime.trim().length > 0) {
          issues.push({
            fieldKey,
            ...loc,
            code: 'DAY_PRECISION_FORBIDS_TIME',
            message: `「${label}」精确到日时不可编造具体时间。`,
          })
        }
      } else if (occ.precision === 'minute') {
        if (typeof occ.localTime !== 'string' || !MINUTE_TIME_RE.test(occ.localTime.trim())) {
          issues.push({
            fieldKey,
            ...loc,
            code: 'INVALID_LOCAL_TIME',
            message: `「${label}」精确到分时请填写 24 小时制时间（HH:MM）。`,
          })
        }
      } else if (occ.precision === 'second') {
        if (typeof occ.localTime !== 'string' || !SECOND_TIME_RE.test(occ.localTime.trim())) {
          issues.push({
            fieldKey,
            ...loc,
            code: 'INVALID_LOCAL_TIME',
            message: `「${label}」精确到秒时请填写 24 小时制时间（HH:MM:SS）。`,
          })
        }
      }
      break
    }
    case 'single': {
      if (value.value !== null && value.value.length > 0) {
        const bad = findForbiddenUnicode(value.value)
        if (bad !== null) {
          issues.push({
            fieldKey,
            ...loc,
            code: 'FORBIDDEN_UNICODE',
            message: formatForbiddenUnicodeMessage(bad, label),
          })
        } else if (options && options.length > 0 && !options.some((o) => o.value === value.value)) {
          issues.push({
            fieldKey,
            ...loc,
            code: 'INVALID_CHOICE',
            message: `「${label}」所选值不在可选列表范围内。`,
          })
        }
      }
      break
    }
    case 'multiple': {
      for (const selected of value.values) {
        const bad = findForbiddenUnicode(selected)
        if (bad !== null) {
          issues.push({
            fieldKey,
            ...loc,
            code: 'FORBIDDEN_UNICODE',
            message: formatForbiddenUnicodeMessage(bad, label),
          })
          break
        }
        if (options && options.length > 0 && !options.some((o) => o.value === selected)) {
          issues.push({
            fieldKey,
            ...loc,
            code: 'INVALID_CHOICE',
            message: `「${label}」包含不在可选列表范围内的选项。`,
          })
          break
        }
      }
      break
    }
    case 'reference': {
      for (const ref of value.refs) {
        const bad = findForbiddenUnicode(ref.refId) ?? findForbiddenUnicode(ref.label)
        if (bad !== null) {
          issues.push({
            fieldKey,
            ...loc,
            code: 'FORBIDDEN_UNICODE',
            message: formatForbiddenUnicodeMessage(bad, label),
          })
          break
        }
      }
      break
    }
  }

  return issues
}

export function validateFieldsDraft(draft: FieldsDraftState): readonly FieldsValidationIssue[] {
  const issues: FieldsValidationIssue[] = []
  const defByKey = new Map<string, FieldDefinition>()
  for (const def of draft.definitions) {
    defByKey.set(def.fieldKey, def)
  }

  const emittedDuplicateEntryKeys = new Set<string>()

  if (draft.duplicateDefinitionKeys && draft.duplicateDefinitionKeys.length > 0) {
    const seenDupDefKeys = new Set<string>()
    for (const dupDefKey of draft.duplicateDefinitionKeys) {
      if (seenDupDefKeys.has(dupDefKey)) continue
      seenDupDefKeys.add(dupDefKey)
      const def = defByKey.get(dupDefKey)
      const label = def?.label ?? (dupDefKey.trim() || '未知字段')
      issues.push({
        fieldKey: dupDefKey,
        code: 'DUPLICATE_FIELD_DEFINITION_KEY',
        message: `模板或临时字段定义中存在重复字段键「${label}」（${dupDefKey}），已锁定只读并阻止提交，禁止静默覆盖字段定义。`,
      })
    }
  }

  for (const fieldKey of draft.order) {
    const def = defByKey.get(fieldKey)
    const entry = getOwnRecordValue(draft.entriesByKey, fieldKey)
    if (!def || !entry) continue

    issues.push(...validateFieldDefinition(def))
    const mismatchIssues = getFieldDefinitionMismatchIssues(def, entry)
    issues.push(...mismatchIssues)
    if (mismatchIssues.some((issue) => issue.code === 'DUPLICATE_FIELD_ENTRY_KEY')) {
      emittedDuplicateEntryKeys.add(fieldKey)
    }

    if (def.kind === 'table') {
      const columns = def.columns ?? []
      const tableVal = entry.value
      if (tableVal.kind !== 'table') continue
      const seenRowIds = new Set<string>()
      for (let rowIndex = 0; rowIndex < tableVal.rows.length; rowIndex += 1) {
        const row = tableVal.rows[rowIndex]
        if (!row) continue
        const rawRowId = typeof row.rowId === 'string' ? row.rowId : ''
        const normalizedRowId = rawRowId.trim()
        if (normalizedRowId.length === 0) {
          issues.push({
            fieldKey: def.fieldKey,
            rowId: rawRowId,
            code: 'MISSING_TABLE_ROW_ID',
            message: `「${def.label}」第 ${rowIndex + 1} 行缺少有效行标识（rowId），已阻止保存。`,
          })
        } else {
          const badRowId = findForbiddenUnicode(rawRowId)
          if (badRowId !== null) {
            issues.push({
              fieldKey: def.fieldKey,
              rowId: rawRowId,
              code: 'FORBIDDEN_UNICODE',
              message: formatForbiddenUnicodeMessage(
                badRowId,
                `${def.label} 第 ${rowIndex + 1} 行标识`,
              ),
            })
          }
          if (seenRowIds.has(normalizedRowId)) {
            issues.push({
              fieldKey: def.fieldKey,
              rowId: rawRowId,
              code: 'DUPLICATE_TABLE_ROW_ID',
              message: `「${def.label}」第 ${rowIndex + 1} 行存在重复行标识「${rawRowId}」，请删除或修正重复行后再保存。`,
            })
          } else {
            seenRowIds.add(normalizedRowId)
          }
        }

        for (const col of columns) {
          if (!isScalarFieldKind(col.kind)) continue
          const cellVal = getOwnRecordValue(row.cells, col.columnKey)
          if (!cellVal) continue
          issues.push(
            ...validateScalarValue(
              cellVal,
              def.fieldKey,
              `${def.label} 第 ${rowIndex + 1} 行 · ${col.label}`,
              cellVal.kind === col.kind ? col.options : undefined,
              row.rowId,
              col.columnKey,
            ),
          )
        }
      }
    } else if (entry.value.kind !== 'table') {
      issues.push(
        ...validateScalarValue(
          entry.value,
          def.fieldKey,
          def.label,
          entry.value.kind === def.kind ? def.options : undefined,
        ),
      )
    }
  }

  if (draft.duplicateEntriesByKey) {
    for (const [dupKey, dupList] of Object.entries(draft.duplicateEntriesByKey)) {
      if (emittedDuplicateEntryKeys.has(dupKey)) continue
      if (Array.isArray(dupList) && dupList.length > 1) {
        emittedDuplicateEntryKeys.add(dupKey)
        const def = defByKey.get(dupKey)
        const label = def?.label ?? (dupKey.trim() || '未知字段')
        issues.push({
          fieldKey: dupKey,
          code: 'DUPLICATE_FIELD_ENTRY_KEY',
          message: `「${label}」（${dupKey}）在存量记录中存在 ${dupList.length} 条重复键条目（${dupList
            .map((item) => `${item.fieldVersionId}@v${item.version}`)
            .join(' / ')}），已完整保留全部原始数据并阻止提交，禁止静默覆盖丢弃。`,
        })
      }
    }
  }

  return issues
}

function normalizeScalarValueForPayload(value: ScalarFieldValue): ScalarFieldValue {
  switch (value.kind) {
    case 'text':
      return {
        kind: 'text',
        value: value.value === null || value.value.trim().length === 0 ? null : value.value,
      }
    case 'quantity': {
      // Preserve exact decimal string precision ("-1.40", "0", "0.00", "001")!
      const rawTrimmed = value.raw === null ? '' : value.raw.trim()
      return {
        kind: 'quantity',
        raw: rawTrimmed.length === 0 ? null : rawTrimmed,
        ...(value.unit !== undefined ? { unit: value.unit } : {}),
      }
    }
    case 'datetime': {
      const occ = value.value
      if (occ.precision === 'unknown') {
        return { kind: 'datetime', value: { localDate: null, precision: 'unknown' } }
      }
      const trimmedDate = occ.localDate?.trim() ?? ''
      const trimmedZone = occ.zone?.trim() ?? ''
      const zoneProp = trimmedZone.length > 0 ? { zone: trimmedZone } : {}
      if (occ.precision === 'day') {
        return {
          kind: 'datetime',
          value: {
            localDate: trimmedDate,
            precision: 'day',
            ...zoneProp,
          },
        }
      }
      return {
        kind: 'datetime',
        value: {
          localDate: trimmedDate,
          localTime: occ.localTime?.trim() ?? '',
          precision: occ.precision,
          ...zoneProp,
        },
      }
    }
    case 'single':
      return {
        kind: 'single',
        value: value.value === null || value.value.trim().length === 0 ? null : value.value,
      }
    case 'multiple':
      return { kind: 'multiple', values: [...new Set(value.values)] }
    case 'reference':
      return {
        kind: 'reference',
        refs: value.refs.map((ref) => ({
          refId: ref.refId,
          label: ref.label,
          refType: ref.refType,
        })),
      }
  }
}

export function normalizeFieldValueForPayload(value: FieldValue): FieldValue {
  if (value.kind === 'table') {
    const normalizedRows: TableRowValue[] = value.rows.map((row) => {
      const nextCells = createNullRecord<ScalarFieldValue>()
      for (const [colKey, cellVal] of Object.entries(row.cells)) {
        nextCells[colKey] = normalizeScalarValueForPayload(cellVal)
      }
      return { rowId: row.rowId, cells: nextCells }
    })
    return { kind: 'table', rows: normalizedRows }
  }
  return normalizeScalarValueForPayload(value)
}

export function buildFieldsSavePayload(args: {
  clientOperationId: string
  recordId: string
  pinnedTemplate: FieldTemplateVersion
  draft: FieldsDraftState
}): FieldsSavePayload {
  const { clientOperationId, recordId, pinnedTemplate, draft } = args
  const defByKey = new Map<string, FieldDefinition>()
  for (const def of draft.definitions) {
    defByKey.set(def.fieldKey, def)
  }

  const fields: FieldsSaveFieldPayload[] = []
  const hiddenFieldKeys: string[] = []
  const comparisonFieldKeys: string[] = []
  const keptBlankFieldKeys: string[] = []
  const clearedFieldKeys: string[] = []
  const temporaryFields: FieldDefinition[] = []

  draft.order.forEach((fieldKey, index) => {
    const def = defByKey.get(fieldKey)
    const entry = getOwnRecordValue(draft.entriesByKey, fieldKey)
    if (!def || !entry) return

    const normalizedVal = normalizeFieldValueForPayload(entry.value)
    const blank = isFieldValueBlank(normalizedVal)
    const disposition = blank
      ? entry.blankDisposition === 'explicitly_cleared'
        ? 'explicitly_cleared'
        : 'kept_blank'
      : 'filled'

    if (!entry.visible) hiddenFieldKeys.push(fieldKey)
    if (entry.compareColumn) comparisonFieldKeys.push(fieldKey)
    if (disposition === 'kept_blank') keptBlankFieldKeys.push(fieldKey)
    if (disposition === 'explicitly_cleared') clearedFieldKeys.push(fieldKey)
    if (def.isTemporary) temporaryFields.push(def)

    const hasDuplicateConflict =
      (entry.duplicateEntries !== undefined && entry.duplicateEntries.length > 1) ||
      Boolean(draft.duplicateDefinitionKeys?.includes(def.fieldKey))
    const versionMatches =
      !hasDuplicateConflict &&
      def.fieldVersionId !== MISSING_HISTORICAL_DEFINITION_VERSION_ID &&
      entry.fieldVersionId === def.fieldVersionId &&
      entry.version === def.version
    const effectiveKind = normalizedVal.kind
    const effectiveUnit =
      normalizedVal.kind === 'quantity'
        ? normalizedVal.unit !== undefined
          ? normalizedVal.unit
          : versionMatches
            ? def.unit
            : undefined
        : undefined

    fields.push({
      fieldKey: def.fieldKey,
      fieldVersionId: entry.fieldVersionId,
      version: entry.version,
      label: def.label,
      kind: effectiveKind,
      ...(effectiveUnit !== undefined ? { unit: effectiveUnit } : {}),
      isTemporary: Boolean(def.isTemporary),
      visible: entry.visible,
      compareColumn: entry.compareColumn,
      order: index,
      blankDisposition: disposition,
      value: normalizedVal,
    })
  })

  const completeness = computeArchiveCompleteness(draft.definitions, draft.entriesByKey)

  return {
    clientOperationId,
    recordId,
    templateId: pinnedTemplate.templateId,
    templateVersion: pinnedTemplate.version,
    fields,
    fieldOrder: [...draft.order],
    hiddenFieldKeys,
    comparisonFieldKeys,
    keptBlankFieldKeys,
    clearedFieldKeys,
    temporaryFields,
    archiveCompleteness: {
      totalRecommended: completeness.totalRecommended,
      filledRecommended: completeness.filledRecommended,
      missingFieldKeys: completeness.missingFields.map((f) => f.fieldKey),
      isComplete: completeness.isComplete,
    },
  }
}

export function buildCopyAsPlanPayload(args: {
  clientOperationId: string
  sourceRecordId: string
  sourceDisplayCode?: string | undefined
  title: string
  pinnedTemplate: FieldTemplateVersion
  selectedFieldKeys: readonly string[]
  selectedStepIds: readonly string[]
  availableSteps: readonly CopyPlanStepOption[]
  selectedConditionIds: readonly string[]
  availableConditions: readonly CopyPlanProposedCondition[]
}):
  | { ok: true; payload: CopyAsPlanPayload }
  | { ok: false; code: string; message: string } {
  const titleBad = findForbiddenUnicode(args.title)
  if (titleBad !== null) {
    return {
      ok: false,
      code: 'FORBIDDEN_UNICODE',
      message: formatForbiddenUnicodeMessage(titleBad, '新计划标题'),
    }
  }
  const trimmedTitle = args.title.trim()
  if (trimmedTitle.length === 0) {
    return {
      ok: false,
      code: 'TITLE_REQUIRED',
      message: '请填写新实验计划标题后再确认复制。',
    }
  }
  if (countCodePoints(trimmedTitle) > MAX_FIELD_LABEL_CODE_POINTS) {
    return {
      ok: false,
      code: 'TITLE_TOO_LONG',
      message: `新计划标题长度不能超过 ${MAX_FIELD_LABEL_CODE_POINTS} 个字符。`,
    }
  }

  const seenTemplateFieldKeys = new Set<string>()
  const duplicateTemplateFieldKeys: string[] = []
  const seenDuplicateTemplateKeys = new Set<string>()
  for (const def of args.pinnedTemplate.fields) {
    if (seenTemplateFieldKeys.has(def.fieldKey)) {
      if (!seenDuplicateTemplateKeys.has(def.fieldKey)) {
        seenDuplicateTemplateKeys.add(def.fieldKey)
        duplicateTemplateFieldKeys.push(def.fieldKey)
      }
    } else {
      seenTemplateFieldKeys.add(def.fieldKey)
    }
  }
  if (duplicateTemplateFieldKeys.length > 0) {
    return {
      ok: false,
      code: 'DUPLICATE_FIELD_DEFINITION_KEY',
      message: `锁定模板「${args.pinnedTemplate.title}」存在重复字段键（${duplicateTemplateFieldKeys.join('、')}），已阻止复制为新计划，禁止带入冲突字段定义。`,
    }
  }

  const selectedFieldSet = new Set(args.selectedFieldKeys)
  const retainedFields: CopyPlanRetainedField[] = args.pinnedTemplate.fields
    .filter((def) => selectedFieldSet.has(def.fieldKey))
    .map((def) => ({
      fieldKey: def.fieldKey,
      fieldVersionId: def.fieldVersionId,
      version: def.version,
      label: def.label,
      kind: def.kind,
      ...(def.unit !== undefined ? { unit: def.unit } : {}),
    }))

  const selectedStepSet = new Set(args.selectedStepIds)
  const retainedSteps = args.availableSteps
    .filter((step) => selectedStepSet.has(step.stepId))
    .map((step) => ({ stepId: step.stepId, title: step.title }))

  const selectedCondSet = new Set(args.selectedConditionIds)
  // Strict allowlist: ONLY explicitly selected planned proposed conditions, never actuals!
  const proposedConditions: CopyPlanProposedCondition[] = args.availableConditions
    .filter((cond) => cond.role === 'planned' && selectedCondSet.has(cond.id))
    .map((cond) => ({
      id: cond.id,
      ...(cond.fieldKey !== undefined ? { fieldKey: cond.fieldKey } : {}),
      label: cond.label,
      value: cond.value,
      ...(cond.unit !== undefined ? { unit: cond.unit } : {}),
      role: 'planned' as const,
    }))

  return {
    ok: true,
    payload: {
      clientOperationId: args.clientOperationId,
      sourceRecordId: args.sourceRecordId,
      ...(args.sourceDisplayCode !== undefined
        ? { sourceDisplayCode: args.sourceDisplayCode }
        : {}),
      title: trimmedTitle,
      execution: 'planned',
      countedRuns: 0,
      runId: null,
      occurred: { localDate: null, precision: 'unknown' },
      templateId: args.pinnedTemplate.templateId,
      templateTitle: args.pinnedTemplate.title,
      templateVersion: args.pinnedTemplate.version,
      retainedFields,
      retainedSteps,
      proposedConditions,
      actualFieldValues: {},
      sampleRefs: [],
      sourceRefs: [],
      clearedCategories: MANDATORY_CLEARED_ITEMS.map((item) => item.category),
    },
  }
}

export function extractAllowlistedFieldsErrorCode(error: unknown): FieldsErrorCode | null {
  if (!error || typeof error !== 'object') return null
  try {
    const candidate = error as Record<string, unknown>
    const rawCode = candidate.code
    if (typeof rawCode !== 'string' || !SAFE_ERROR_CODE_RE.test(rawCode)) return null
    if (Object.prototype.hasOwnProperty.call(FIELDS_ERROR_MESSAGES, rawCode)) {
      return rawCode as FieldsErrorCode
    }
    return null
  } catch {
    return null
  }
}

// Never echo raw error.message, secrets, or payloads to the UI.
export function mapFieldsError(error: unknown, context: FieldsErrorContext): string {
  const code = extractAllowlistedFieldsErrorCode(error)
  if (code !== null) {
    return FIELDS_ERROR_MESSAGES[code]
  }
  return FALLBACK_ERROR_BY_CONTEXT[context]
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function generateUniqueTableRowId(
  fieldKey: string,
  existingRows: readonly TableRowValue[],
  minSeq?: number | undefined,
): string {
  const existingIds = new Set<string>()
  const rowPattern = new RegExp(`^row-${escapeRegExp(fieldKey)}-(\\d+)$`)
  let maxExistingSuffix = 0

  for (const row of existingRows) {
    const rawId = typeof row.rowId === 'string' ? row.rowId : ''
    const trimmedId = rawId.trim()
    if (trimmedId.length === 0) continue
    existingIds.add(trimmedId)
    const match = rowPattern.exec(trimmedId)
    if (match && match[1] !== undefined) {
      const parsed = Number.parseInt(match[1], 10)
      if (
        Number.isSafeInteger(parsed) &&
        parsed >= 1 &&
        parsed < Number.MAX_SAFE_INTEGER &&
        parsed > maxExistingSuffix
      ) {
        maxExistingSuffix = parsed
      }
    }
  }

  const safeMinSeq =
    minSeq !== undefined &&
    Number.isSafeInteger(minSeq) &&
    minSeq >= 1 &&
    minSeq < Number.MAX_SAFE_INTEGER
      ? minSeq
      : 1
  let seq = Math.max(safeMinSeq, maxExistingSuffix + 1)
  if (seq >= Number.MAX_SAFE_INTEGER) {
    seq = 1
  }
  let candidate = `row-${fieldKey}-${seq}`
  let attempts = 0
  while (existingIds.has(candidate) && attempts <= existingIds.size + 1) {
    seq = seq + 1 < Number.MAX_SAFE_INTEGER ? seq + 1 : 1
    candidate = `row-${fieldKey}-${seq}`
    attempts += 1
  }
  return candidate
}

export function createEmptyTableRow(
  columns: readonly TableColumnDefinition[],
  rowId: string,
): TableRowValue {
  const cells = createNullRecord<ScalarFieldValue>()
  for (const col of columns) {
    if (isScalarFieldKind(col.kind)) {
      cells[col.columnKey] = createEmptyScalarValue(col.kind, col.unit)
    }
  }
  return { rowId, cells }
}
