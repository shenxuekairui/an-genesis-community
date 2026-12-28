import type { Execution, Occurred } from '../../../../contracts/records.ts'
import type {
  FindAvailability,
  FindErrorCode,
  FindFilingState,
  FindFilterChip,
  FindFilterChipKind,
  FindFilters,
  FindItemKind,
  FindMatchKind,
  FindMode,
  FindResultGroup,
  FindResultGroupId,
  FindResultItem,
  FindSmartViewAttributionItem,
  FindSmartViewReceipt,
  FindSmartViewSaveCommand,
  FindValueStatus,
  FindViewReturnState,
} from './types.ts'

export type ForbiddenUnicodeKind = 'nul' | 'lone_surrogate'

export type FindQueryValidationError = {
  code: 'FORBIDDEN_NUL' | 'FORBIDDEN_SURROGATE' | 'QUERY_TOO_LONG'
  message: string
}

export type FindQueryValidationResult =
  | { ok: true, query: string, codePoints: number }
  | { ok: false, error: FindQueryValidationError }

export type ImeKeyEventLike = {
  key: string
  isComposing?: boolean | undefined
  keyCode?: number | undefined
  timeStamp?: number | undefined
}

export type FindMeasuredPartitionResult = {
  visible: readonly FindResultItem[]
  excludedNonMeasured: readonly FindResultItem[]
}

export type FindSmartViewLabelValidationCode =
  | 'EMPTY_LABEL'
  | 'LABEL_TOO_LONG'
  | 'FORBIDDEN_NUL'
  | 'FORBIDDEN_SURROGATE'

export type FindSmartViewLabelValidationResult =
  | { ok: true, label: string, codePoints: number }
  | { ok: false, code: FindSmartViewLabelValidationCode, message: string }

export type FindSmartViewChipClassification = {
  inheritedAttribution: readonly FindSmartViewAttributionItem[]
  ambiguousAttributions: readonly FindFilterChip[]
  excludedResultThresholds: readonly FindFilterChip[]
  otherNonInheritedFilters: readonly FindFilterChip[]
}

export type FindSmartViewReceiptValidationResult =
  | { ok: true, receipt: FindSmartViewReceipt | null }
  | { ok: false, code: 'INVALID_RECEIPT', message: string }

export const MAX_FIND_QUERY_CODE_POINTS = 512
export const MAX_SMART_VIEW_LABEL_CODE_POINTS = 255

export const ALLOWED_FIND_ERROR_CODES = [
  'SESSION_EXPIRED',
  'FORBIDDEN',
  'NETWORK_INTERRUPTED',
  'RATE_LIMITED',
  'TEMPORARY_FAILURE',
  'INVALID_INPUT',
  'INVALID_RECEIPT',
  'UNKNOWN_FAILURE',
] as const satisfies readonly FindErrorCode[]

const FIND_ERROR_MESSAGES: Readonly<Record<FindErrorCode, string>> = {
  SESSION_EXPIRED: '登录会话已失效，请重新登录原账号后再查找。',
  FORBIDDEN: '当前账号无权访问此范围的检索结果，已保留当前查询条件。',
  NETWORK_INTERRUPTED: '网络连接中断，暂时无法向服务器检索，请检查网络后重试。',
  RATE_LIMITED: '检索请求过于频繁，请稍候片刻后再重试。',
  TEMPORARY_FAILURE: '检索服务暂时不可用，已保留当前关键词与筛选条件，请稍后重试。',
  INVALID_INPUT: '检索条件未通过校验，已保留原输入，请修正后再试。',
  INVALID_RECEIPT:
    '智能视图保存返回结果与预期名称、版本或状态不一致，未确认生效，请核对后重试。',
  UNKNOWN_FAILURE: '检索未能完成，已保留当前关键词与筛选条件，请稍后重试。',
}

export const MATCH_KIND_PRIORITY: Readonly<Record<FindMatchKind, number>> = {
  exact_code: 0,
  filename: 1,
  title: 2,
  body: 3,
  source_text: 4,
  tag_or_folder: 5,
  date: 6,
  unfiled_raw: 7,
  thumbnail_visual: 8,
  related: 9,
}

export const MATCH_KIND_LABELS: Readonly<Record<FindMatchKind, string>> = {
  exact_code: '精确编号命中',
  filename: '文件名命中',
  title: '标题命中',
  body: '正文命中',
  source_text: '来源原文命中',
  unfiled_raw: '未整理原文命中',
  thumbnail_visual: '无转写图片（文件名/缩略图）',
  tag_or_folder: '标签/目录命中',
  date: '日期命中',
  related: '关联命中',
}

const GROUP_TITLES: Readonly<Record<FindResultGroupId, string>> = {
  exact_and_filename: '编号与文件名精确命中',
  content_and_metadata: '标题、正文与来源命中',
  unfiled_and_visual: '未整理原件与无转写图片',
  related: '关联命中',
}

const GROUP_ORDER: readonly FindResultGroupId[] = [
  'exact_and_filename',
  'content_and_metadata',
  'unfiled_and_visual',
  'related',
]

// Monotonic, collision-free scope/account identity preserving type, NaN stability, and -0 vs 0.
export function buildFindIdentity(findKey: string | number | undefined): string {
  return JSON.stringify([
    typeof findKey,
    Object.is(findKey, -0) ? '-0' : String(findKey),
  ])
}

export function countCodePoints(value: string): number {
  let count = 0
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1
      }
    }
    count += 1
  }
  return count
}

// Reject NUL (U+0000) and unpaired UTF-16 surrogates without mutating user input.
export function findForbiddenUnicode(value: string): ForbiddenUnicodeKind | null {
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

export function validateFindQuery(query: string): FindQueryValidationResult {
  const forbidden = findForbiddenUnicode(query)
  if (forbidden === 'nul') {
    return {
      ok: false,
      error: {
        code: 'FORBIDDEN_NUL',
        message: '搜索词不能包含空字符（U+0000），原输入已保留，请修正后再查找。',
      },
    }
  }
  if (forbidden === 'lone_surrogate') {
    return {
      ok: false,
      error: {
        code: 'FORBIDDEN_SURROGATE',
        message: '搜索词包含无效的孤立代理码元，原输入已保留，请修正后再查找。',
      },
    }
  }
  const codePoints = countCodePoints(query)
  if (codePoints > MAX_FIND_QUERY_CODE_POINTS) {
    return {
      ok: false,
      error: {
        code: 'QUERY_TOO_LONG',
        message: `搜索词不能超过 ${MAX_FIND_QUERY_CODE_POINTS} 个字符（当前 ${codePoints} 个），原输入已保留。`,
      },
    }
  }
  return {
    ok: true,
    query,
    codePoints,
  }
}

// Modern Web Guidance (ime-safe-enter-submit): guards against premature IME Enter submission
// across Chrome/Firefox (isComposing), Safari/WebKit (keyCode === 229 & compositionend timestamp window).
export function isImeProtectedKeyEvent(
  event: ImeKeyEventLike,
  lastCompositionEndAt: number | null,
  windowMs = 50,
): boolean {
  if (event.isComposing === true) return true
  if (event.keyCode === 229) return true
  if (event.key === 'Process') return true
  if (
    lastCompositionEndAt !== null &&
    Number.isFinite(lastCompositionEndAt) &&
    lastCompositionEndAt > 0 &&
    typeof event.timeStamp === 'number' &&
    Number.isFinite(event.timeStamp) &&
    event.timeStamp > 0 &&
    Number.isFinite(windowMs) &&
    windowMs > 0 &&
    Math.abs(event.timeStamp - lastCompositionEndAt) < windowMs
  ) {
    return true
  }
  return false
}

export function isExactOrFilenameMatch(matchKind: FindMatchKind): boolean {
  return matchKind === 'exact_code' || matchKind === 'filename'
}

export function isUntranscribedImageItem(item: FindResultItem): boolean {
  return (
    item.availability === 'untranscribed_image' ||
    item.unTranscribed === true ||
    item.matchKind === 'thumbnail_visual'
  )
}

export function classifyMatchGroup(matchKind: FindMatchKind): FindResultGroupId {
  switch (matchKind) {
    case 'exact_code':
    case 'filename':
      return 'exact_and_filename'
    case 'title':
    case 'body':
    case 'source_text':
    case 'tag_or_folder':
    case 'date':
      return 'content_and_metadata'
    case 'unfiled_raw':
    case 'thumbnail_visual':
      return 'unfiled_and_visual'
    case 'related':
      return 'related'
  }
}

export function sortAndGroupFindItems(items: readonly FindResultItem[]): {
  sorted: readonly FindResultItem[]
  groups: readonly FindResultGroup[]
} {
  const indexed = items.map((item, index) => ({
    item,
    index,
    priority: MATCH_KIND_PRIORITY[item.matchKind] ?? 99,
  }))

  indexed.sort((left, right) => {
    if (left.priority !== right.priority) {
      return left.priority - right.priority
    }
    return left.index - right.index
  })

  const sorted = indexed.map((entry) => entry.item)
  const buckets = new Map<FindResultGroupId, FindResultItem[]>()
  for (const groupId of GROUP_ORDER) {
    buckets.set(groupId, [])
  }

  for (const item of sorted) {
    const groupId = classifyMatchGroup(item.matchKind)
    const bucket = buckets.get(groupId)
    if (bucket) {
      bucket.push(item)
    }
  }

  const groups: FindResultGroup[] = []
  for (const groupId of GROUP_ORDER) {
    const groupItems = buckets.get(groupId)
    if (groupItems && groupItems.length > 0) {
      groups.push({
        id: groupId,
        title: GROUP_TITLES[groupId],
        items: groupItems,
      })
    }
  }

  return { sorted, groups }
}

export function formatMatchKindLabel(matchKind: FindMatchKind): string {
  return MATCH_KIND_LABELS[matchKind] ?? '匹配结果'
}

export function formatFindItemKind(kind: FindItemKind): string {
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
    case 'source':
      return '原始来源'
    case 'file':
      return '文件附件'
    case 'unfiled_source':
      return '未整理原件'
    case 'workflow':
      return '工作流'
  }
}

export function formatFindExecution(execution: Execution): string {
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

export function formatFindFiling(filing: FindFilingState): string {
  switch (filing) {
    case 'unfiled':
      return '未整理'
    case 'partial':
      return '部分确认'
    case 'archived':
      return '已归档'
  }
}

export function formatAvailabilityLabel(
  availability: FindAvailability | undefined,
): string | null {
  switch (availability) {
    case 'managed':
      return '已托管原件'
    case 'external':
      return '仅外部位置引用（需在原设备打开）'
    case 'missing':
      return '原件缺失（需重新定位或核查）'
    case 'untranscribed_image':
      return '未转写图片 · 按文件名/缩略图命中'
    case undefined:
      return null
  }
}

function formatShortAvailabilityLabel(availability: FindAvailability): string {
  switch (availability) {
    case 'managed':
      return '已托管原件'
    case 'external':
      return '外部位置引用'
    case 'missing':
      return '原件缺失'
    case 'untranscribed_image':
      return '无转写图片'
  }
}

export function formatFindOccurred(occurred: Occurred | undefined): string {
  if (!occurred || occurred.precision === 'unknown' || occurred.localDate === null) {
    return '日期未记录（日期待补）'
  }
  const dateText = occurred.localDate.trim()
  if (dateText.length === 0) {
    return '日期未记录（日期待补）'
  }
  const zoneSuffix =
    occurred.zone && occurred.zone.trim().length > 0 ? `（${occurred.zone.trim()}）` : ''

  if (occurred.precision === 'day') {
    return `${dateText}${zoneSuffix}`
  }

  const timeText = occurred.localTime?.trim() ?? ''
  if (timeText.length === 0) {
    return `${dateText}${zoneSuffix}`
  }

  if (occurred.precision === 'minute') {
    const minuteText = timeText.length >= 5 ? timeText.slice(0, 5) : timeText
    return `${dateText} ${minuteText}${zoneSuffix}`
  }

  return `${dateText} ${timeText}${zoneSuffix}`
}

function formatDateRangeLabel(
  dateFrom: string | undefined,
  dateTo: string | undefined,
): string {
  if (dateFrom && dateTo) return `日期：${dateFrom} 至 ${dateTo}`
  if (dateFrom) return `日期：${dateFrom} 起`
  if (dateTo) return `日期：截至 ${dateTo}`
  return '日期范围'
}

export function formatFindValueStatus(valueStatus: FindValueStatus): string {
  switch (valueStatus) {
    case 'confirmed':
      return '已确认实测'
    case 'planned':
      return '计划值（非实测）'
    case 'disputed':
      return '存在争议（不计入实测对比）'
    case 'pending':
      return '待核对'
    case 'raw_text_only':
      return '仅原文命中'
  }
}

const NON_MEASURED_ITEM_KINDS: ReadonlySet<FindItemKind> = new Set([
  'plan',
  'discussion',
  'reservation',
  'todo',
  'unfiled_source',
])

const NON_MEASURED_EXECUTIONS: ReadonlySet<Execution> = new Set([
  'planned',
  'draft',
  'cancelled',
])

export function isExcludedFromConfirmedMeasured(item: FindResultItem): boolean {
  if (item.matchKind === 'unfiled_raw') {
    return true
  }
  if (NON_MEASURED_ITEM_KINDS.has(item.kind)) {
    return true
  }
  if (
    item.execution !== undefined &&
    NON_MEASURED_EXECUTIONS.has(item.execution)
  ) {
    return true
  }
  if (item.filing === 'unfiled') {
    return true
  }
  if (item.valueStatus !== 'confirmed') {
    return true
  }
  return false
}

export function partitionMeasuredFilterItems(
  items: readonly FindResultItem[],
  measuredOnly: boolean | undefined,
): FindMeasuredPartitionResult {
  if (measuredOnly !== true) {
    return {
      visible: items,
      excludedNonMeasured: [],
    }
  }
  const visible: FindResultItem[] = []
  const excludedNonMeasured: FindResultItem[] = []
  for (const item of items) {
    if (isExcludedFromConfirmedMeasured(item)) {
      excludedNonMeasured.push(item)
    } else {
      visible.push(item)
    }
  }
  return { visible, excludedNonMeasured }
}

export function formatExcludedFromMeasuredReason(item: FindResultItem): string {
  if (
    typeof item.excludedFromMeasuredReason === 'string' &&
    findForbiddenUnicode(item.excludedFromMeasuredReason) === null
  ) {
    const trimmed = item.excludedFromMeasuredReason.trim()
    if (trimmed.length > 0) {
      return trimmed
    }
  }
  if (item.valueStatus === 'planned') {
    return '属于计划值或下次实验建议，非实际测定数据。'
  }
  if (item.valueStatus === 'disputed') {
    return '数值存在争议，不计入实测对比。'
  }
  if (item.valueStatus === 'pending') {
    return '数值尚处于待核对状态，尚未确认为已核实实测值。'
  }
  if (item.valueStatus === 'raw_text_only') {
    return '仅为原文提及，尚未确认为结构化实测结果。'
  }
  if (item.matchKind === 'unfiled_raw') {
    return '未整理原文命中，尚未确认归档为实测值。'
  }
  if (item.kind === 'plan') {
    return '属于计划条目，非实际执行与测定记录。'
  }
  if (item.kind === 'discussion') {
    return '属于讨论记录，不直接计入已确认实测对比。'
  }
  if (item.kind === 'reservation') {
    return '属于预约记录，非实际测定数据。'
  }
  if (item.kind === 'todo') {
    return '属于待办事项，非实际测定数据。'
  }
  if (item.kind === 'unfiled_source') {
    return '属于未整理原件，尚未确认归档为实测记录。'
  }
  if (item.execution === 'planned') {
    return '执行状态为计划中，尚未产生实际测定数据。'
  }
  if (item.execution === 'draft') {
    return '执行状态为草稿，尚未确认为正式实测数据。'
  }
  if (item.execution === 'cancelled') {
    return '执行状态为已取消，不计入实测对比。'
  }
  if (item.filing === 'unfiled') {
    return '整理状态为未整理，尚未确认归档为实测记录。'
  }
  if (item.valueStatus === undefined) {
    return '未标注已确认实测状态（原文或未核实内容），不计入实测筛选。'
  }
  return '非已确认实测记录，已从实测视图隔离。'
}

export function cloneFindFilters(filters: FindFilters | undefined): FindFilters {
  if (!filters) return {}
  return {
    ...(filters.scopeId !== undefined ? { scopeId: filters.scopeId } : {}),
    ...(filters.scopeLabel !== undefined ? { scopeLabel: filters.scopeLabel } : {}),
    ...(filters.folderId !== undefined ? { folderId: filters.folderId } : {}),
    ...(filters.folderLabel !== undefined ? { folderLabel: filters.folderLabel } : {}),
    ...(filters.dateFrom !== undefined ? { dateFrom: filters.dateFrom } : {}),
    ...(filters.dateTo !== undefined ? { dateTo: filters.dateTo } : {}),
    ...(filters.kinds !== undefined ? { kinds: [...filters.kinds] } : {}),
    ...(filters.execution !== undefined ? { execution: [...filters.execution] } : {}),
    ...(filters.filing !== undefined ? { filing: [...filters.filing] } : {}),
    ...(filters.unfiledOnly !== undefined ? { unfiledOnly: filters.unfiledOnly } : {}),
    ...(filters.untranscribedImagesOnly !== undefined
      ? { untranscribedImagesOnly: filters.untranscribedImagesOnly }
      : {}),
    ...(filters.availability !== undefined
      ? { availability: [...filters.availability] }
      : {}),
    ...(filters.measuredOnly !== undefined ? { measuredOnly: filters.measuredOnly } : {}),
    ...(filters.sampleLabel !== undefined ? { sampleLabel: filters.sampleLabel } : {}),
    ...(filters.seriesLabel !== undefined ? { seriesLabel: filters.seriesLabel } : {}),
    ...(filters.detectionStates !== undefined
      ? { detectionStates: [...filters.detectionStates] }
      : {}),
    ...(filters.fieldConditions !== undefined
      ? {
          fieldConditions: filters.fieldConditions.map((condition) => ({
            ...condition,
          })),
        }
      : {}),
    ...(filters.chips !== undefined
      ? { chips: filters.chips.map((chip) => ({ ...chip })) }
      : {}),
  }
}

export function deriveActiveFilterChips(
  filters: FindFilters | undefined,
): FindFilterChip[] {
  if (!filters) return []
  const result: FindFilterChip[] = []
  const seenIds = new Set<string>()

  const pushUnique = (chip: FindFilterChip) => {
    if (seenIds.has(chip.id)) return
    seenIds.add(chip.id)
    result.push(chip)
  }

  if (filters.chips) {
    for (const chip of filters.chips) {
      if (chip.id.trim().length === 0 || chip.label.trim().length === 0) continue
      pushUnique({
        ...chip,
        removable: chip.removable ?? true,
      })
    }
  }

  if (filters.scopeId || filters.scopeLabel) {
    const display = (filters.scopeLabel ?? filters.scopeId ?? '').trim()
    const rawValue = (filters.scopeId ?? display).trim()
    if (display.length > 0) {
      pushUnique({
        id: 'filter:scope',
        kind: 'scope',
        label: `范围：${display}`,
        value: rawValue,
        removable: true,
        role: 'scope',
      })
    }
  }

  if (filters.folderId || filters.folderLabel) {
    const display = (filters.folderLabel ?? filters.folderId ?? '').trim()
    const rawValue = (filters.folderId ?? display).trim()
    if (display.length > 0) {
      pushUnique({
        id: 'filter:folder',
        kind: 'folder',
        label: `目录：${display}`,
        value: rawValue,
        removable: true,
        role: 'attribution',
      })
    }
  }

  if (filters.dateFrom || filters.dateTo) {
    pushUnique({
      id: 'filter:date_range',
      kind: 'date_range',
      label: formatDateRangeLabel(filters.dateFrom, filters.dateTo),
      value: `${filters.dateFrom ?? ''}..${filters.dateTo ?? ''}`,
      removable: true,
    })
  }

  if (filters.kinds) {
    for (const kind of filters.kinds) {
      pushUnique({
        id: `filter:kind:${kind}`,
        kind: 'kind',
        label: `类型：${formatFindItemKind(kind)}`,
        value: kind,
        removable: true,
      })
    }
  }

  if (filters.execution) {
    for (const exec of filters.execution) {
      pushUnique({
        id: `filter:execution:${exec}`,
        kind: 'execution',
        label: `执行：${formatFindExecution(exec)}`,
        value: exec,
        removable: true,
      })
    }
  }

  if (filters.filing) {
    for (const state of filters.filing) {
      pushUnique({
        id: `filter:filing:${state}`,
        kind: 'filing',
        label: `整理：${formatFindFiling(state)}`,
        value: state,
        removable: true,
      })
    }
  }

  if (filters.unfiledOnly) {
    pushUnique({
      id: 'filter:unfiled_only',
      kind: 'unfiled_only',
      label: '未整理原件',
      value: 'true',
      removable: true,
    })
  }

  if (filters.untranscribedImagesOnly) {
    pushUnique({
      id: 'filter:untranscribed_only',
      kind: 'untranscribed_only',
      label: '无转写图片',
      value: 'true',
      removable: true,
    })
  }

  if (filters.availability) {
    for (const avail of filters.availability) {
      pushUnique({
        id: `filter:availability:${avail}`,
        kind: 'availability',
        label: `原件：${formatShortAvailabilityLabel(avail)}`,
        value: avail,
        removable: true,
      })
    }
  }

  if (filters.measuredOnly) {
    pushUnique({
      id: 'filter:measured_only',
      kind: 'measured_only',
      label: '仅已确认实测',
      value: 'true',
      removable: true,
      explanation: '仅保留已确认的实测记录，自动隔离计划值、存在争议的说法与仅原文命中项。',
      role: 'result_threshold',
    })
  }

  if (filters.sampleLabel && filters.sampleLabel.trim().length > 0) {
    const trimmedSample = filters.sampleLabel.trim()
    pushUnique({
      id: 'filter:sample',
      kind: 'sample',
      label: `样品：${trimmedSample}`,
      value: trimmedSample,
      removable: true,
    })
  }

  if (filters.seriesLabel && filters.seriesLabel.trim().length > 0) {
    const trimmedSeries = filters.seriesLabel.trim()
    pushUnique({
      id: 'filter:series',
      kind: 'series',
      label: `系列：${trimmedSeries}`,
      value: trimmedSeries,
      removable: true,
    })
  }

  if (filters.detectionStates) {
    for (const rawState of filters.detectionStates) {
      const state = rawState.trim()
      if (state.length === 0) continue
      pushUnique({
        id: `filter:detection:${state}`,
        kind: 'detection_state',
        label: `检测状态：${state}`,
        value: state,
        removable: true,
        role: 'result_threshold',
      })
    }
  }

  if (filters.fieldConditions) {
    for (const condition of filters.fieldConditions) {
      const condId = condition.id.trim()
      const condLabel = condition.label.trim()
      const condValue = condition.value.trim()
      if (condId.length === 0 || condLabel.length === 0) continue
      const displayLabel =
        condValue.length > 0 && !condLabel.includes(condValue)
          ? `${condLabel}：${condValue}`
          : condLabel
      const chipId = condId.startsWith('filter:field:')
        ? condId
        : `filter:field:${condId}`
      pushUnique({
        id: chipId,
        kind: 'field_range',
        label: displayLabel,
        value: condValue || condLabel,
        removable: true,
        role: 'result_threshold',
        ...(condition.explanation !== undefined
          ? { explanation: condition.explanation }
          : {}),
      })
    }
  }

  return result
}

function stripChipById(filters: FindFilters, chipId: string): void {
  if (!filters.chips) return
  const remaining = filters.chips.filter((chip) => chip.id !== chipId)
  if (remaining.length > 0) {
    filters.chips = remaining
  } else {
    delete filters.chips
  }
}

export function removeFilterChip(
  filters: FindFilters | undefined,
  chipId: string,
): FindFilters {
  const next = cloneFindFilters(filters)

  if (chipId === 'filter:scope') {
    delete next.scopeId
    delete next.scopeLabel
    stripChipById(next, chipId)
    return next
  }

  if (chipId === 'filter:folder') {
    delete next.folderId
    delete next.folderLabel
    stripChipById(next, chipId)
    return next
  }

  if (chipId === 'filter:date_range') {
    delete next.dateFrom
    delete next.dateTo
    stripChipById(next, chipId)
    return next
  }

  if (chipId === 'filter:unfiled_only') {
    delete next.unfiledOnly
    stripChipById(next, chipId)
    return next
  }

  if (chipId === 'filter:untranscribed_only') {
    delete next.untranscribedImagesOnly
    stripChipById(next, chipId)
    return next
  }

  if (chipId === 'filter:measured_only') {
    delete next.measuredOnly
    stripChipById(next, chipId)
    return next
  }

  if (chipId === 'filter:sample') {
    delete next.sampleLabel
    stripChipById(next, chipId)
    return next
  }

  if (chipId === 'filter:series') {
    delete next.seriesLabel
    stripChipById(next, chipId)
    return next
  }

  if (chipId.startsWith('filter:detection:')) {
    const target = chipId.slice('filter:detection:'.length)
    const remaining = (next.detectionStates ?? []).filter(
      (item) => item.trim() !== target,
    )
    if (remaining.length > 0) {
      next.detectionStates = remaining
    } else {
      delete next.detectionStates
    }
    stripChipById(next, chipId)
    return next
  }

  if (chipId.startsWith('filter:field:')) {
    const target = chipId.slice('filter:field:'.length)
    const remaining = (next.fieldConditions ?? []).filter((cond) => {
      const normalized = cond.id.trim()
      return normalized !== target && normalized !== chipId
    })
    if (remaining.length > 0) {
      next.fieldConditions = remaining
    } else {
      delete next.fieldConditions
    }
    stripChipById(next, chipId)
    return next
  }

  if (chipId.startsWith('filter:kind:')) {
    const target = chipId.slice('filter:kind:'.length)
    const remaining = (next.kinds ?? []).filter((item) => item !== target)
    if (remaining.length > 0) {
      next.kinds = remaining
    } else {
      delete next.kinds
    }
    stripChipById(next, chipId)
    return next
  }

  if (chipId.startsWith('filter:execution:')) {
    const target = chipId.slice('filter:execution:'.length)
    const remaining = (next.execution ?? []).filter((item) => item !== target)
    if (remaining.length > 0) {
      next.execution = remaining
    } else {
      delete next.execution
    }
    stripChipById(next, chipId)
    return next
  }

  if (chipId.startsWith('filter:filing:')) {
    const target = chipId.slice('filter:filing:'.length)
    const remaining = (next.filing ?? []).filter((item) => item !== target)
    if (remaining.length > 0) {
      next.filing = remaining
    } else {
      delete next.filing
    }
    stripChipById(next, chipId)
    return next
  }

  if (chipId.startsWith('filter:availability:')) {
    const target = chipId.slice('filter:availability:'.length)
    const remaining = (next.availability ?? []).filter((item) => item !== target)
    if (remaining.length > 0) {
      next.availability = remaining
    } else {
      delete next.availability
    }
    stripChipById(next, chipId)
    return next
  }

  stripChipById(next, chipId)
  return next
}

export function clearAllFilters(): FindFilters {
  return {}
}

export function hasAutoParsedFilters(filters: FindFilters | undefined): boolean {
  if (!filters?.chips) return false
  return filters.chips.some(
    (chip) => chip.autoParsed === true || chip.kind === 'auto_parsed',
  )
}

export function removeAutoParsedFilters(
  filters: FindFilters | undefined,
): FindFilters {
  const next = cloneFindFilters(filters)
  if (!next.chips) return next
  const remaining = next.chips.filter(
    (chip) => chip.autoParsed !== true && chip.kind !== 'auto_parsed',
  )
  if (remaining.length > 0) {
    next.chips = remaining
  } else {
    delete next.chips
  }
  return next
}

export function toggleQuickFilter(
  filters: FindFilters | undefined,
  key: 'unfiledOnly' | 'untranscribedImagesOnly' | 'measuredOnly',
): FindFilters {
  const next = cloneFindFilters(filters)
  if (next[key]) {
    delete next[key]
  } else {
    next[key] = true
  }
  return next
}

export function hasActiveFilters(filters: FindFilters | undefined): boolean {
  return deriveActiveFilterChips(filters).length > 0
}

// Strict safe thumbnail URL validation:
// - Allows ONLY strict base64 raster `data:image/*` (png/jpeg/jpg/webp/gif/avif), `blob:`, or same-origin single-slash `/...` relative paths.
// - Disallows ALL `data:image/svg+xml`, `javascript:`, `vbscript:`, `data:text/html`, external `http://`/`https://`, protocol-relative `//`, and control characters.
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const SAFE_BLOB_URL_RE =
  /^blob:(?:null\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=-]+|nodedata:[A-Za-z0-9._~:-]+|https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=-]+)$/i
const SAFE_RASTER_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpeg|jpg|webp|gif|avif);base64,[A-Za-z0-9+/=]+$/i

export function validateSafePreviewUrl(
  url: string | null | undefined,
): string | null {
  if (typeof url !== 'string') return null
  if (findForbiddenUnicode(url) !== null) return null
  if (CONTROL_CHAR_RE.test(url)) return null

  const trimmed = url.trim()
  if (trimmed.length === 0) return null

  // Same-origin relative path: must start with single `/`, never `//`, `/\`, or contain backslashes.
  if (trimmed.startsWith('/')) {
    if (
      trimmed.startsWith('//') ||
      trimmed.startsWith('/\\') ||
      trimmed.includes('\\')
    ) {
      return null
    }
    return trimmed
  }

  const lower = trimmed.toLowerCase()

  if (lower.startsWith('blob:')) {
    if (lower.includes('javascript:') || !SAFE_BLOB_URL_RE.test(trimmed)) {
      return null
    }
    return trimmed
  }

  if (lower.startsWith('data:image/')) {
    if (SAFE_RASTER_DATA_IMAGE_RE.test(trimmed)) {
      return trimmed
    }
    return null
  }

  // Reject data:image/svg+xml, javascript:, http://, https://, file://, data:text/html, bare relative strings, etc.
  return null
}

function isAllowlistedFindErrorCode(candidate: unknown): candidate is FindErrorCode {
  return (
    typeof candidate === 'string' &&
    Object.prototype.hasOwnProperty.call(FIND_ERROR_MESSAGES, candidate)
  )
}

export function extractSafeFindErrorCode(error: unknown): FindErrorCode {
  try {
    if (error === null || error === undefined) {
      return 'UNKNOWN_FAILURE'
    }
    if (typeof error === 'string') {
      return isAllowlistedFindErrorCode(error) ? error : 'UNKNOWN_FAILURE'
    }
    if (typeof error === 'object') {
      const obj = error as { code?: unknown, error?: unknown }
      const directCode = obj.code
      if (isAllowlistedFindErrorCode(directCode)) {
        return directCode
      }
      const nested = obj.error
      if (nested !== null && typeof nested === 'object') {
        const nestedCode = (nested as { code?: unknown }).code
        if (isAllowlistedFindErrorCode(nestedCode)) {
          return nestedCode
        }
      }
    }
    if (error instanceof Error) {
      const message = error.message
      if (isAllowlistedFindErrorCode(message)) {
        return message
      }
    }
    return 'UNKNOWN_FAILURE'
  } catch {
    return 'UNKNOWN_FAILURE'
  }
}

export function mapFindError(error: unknown): {
  code: FindErrorCode
  message: string
} {
  const code = extractSafeFindErrorCode(error)
  return {
    code,
    message: FIND_ERROR_MESSAGES[code],
  }
}

export function normalizeScrollTop(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return 0
  }
  return Math.round(value)
}

export function createReturnStateSnapshot(params: {
  query: string
  mode: FindMode
  filters: FindFilters | undefined
  activeResultId: string | null
  scrollTop: number | null | undefined
}): FindViewReturnState {
  const safeScrollTop = normalizeScrollTop(params.scrollTop)
  return {
    query: params.query,
    mode: params.mode,
    filters: cloneFindFilters(params.filters),
    activeResultId: params.activeResultId,
    selectedId: params.activeResultId,
    scrollTop: safeScrollTop,
  }
}

export function resolveRestoredSelectionId(
  selectedId: string | null | undefined,
  returnState: FindViewReturnState | null | undefined,
): string | null {
  if (selectedId !== undefined) return selectedId
  if (!returnState) return null
  return returnState.activeResultId ?? returnState.selectedId ?? null
}

export function validateSmartViewLabel(
  rawLabel: string,
): FindSmartViewLabelValidationResult {
  const forbidden = findForbiddenUnicode(rawLabel)
  if (forbidden === 'nul') {
    return {
      ok: false,
      code: 'FORBIDDEN_NUL',
      message: '智能视图名称不能包含空字符（U+0000），请修正后再试。',
    }
  }
  if (forbidden === 'lone_surrogate') {
    return {
      ok: false,
      code: 'FORBIDDEN_SURROGATE',
      message: '智能视图名称包含无效的孤立代理字符，请修正后再试。',
    }
  }

  const trimmed = rawLabel.trim()
  if (trimmed.length === 0) {
    return {
      ok: false,
      code: 'EMPTY_LABEL',
      message: '请输入智能视图名称，不能仅包含空白字符。',
    }
  }

  const codePoints = countCodePoints(trimmed)
  if (codePoints > MAX_SMART_VIEW_LABEL_CODE_POINTS) {
    return {
      ok: false,
      code: 'LABEL_TOO_LONG',
      message: `智能视图名称不能超过 ${MAX_SMART_VIEW_LABEL_CODE_POINTS} 个字符（当前 ${codePoints} 个）。`,
    }
  }

  if (trimmed.length > MAX_SMART_VIEW_LABEL_CODE_POINTS) {
    return {
      ok: false,
      code: 'LABEL_TOO_LONG',
      message: `智能视图名称编码长度超过 ${MAX_SMART_VIEW_LABEL_CODE_POINTS} 字符上限，请精简后再试。`,
    }
  }

  return {
    ok: true,
    label: trimmed,
    codePoints,
  }
}

const RESULT_THRESHOLD_CHIP_KINDS: ReadonlySet<FindFilterChipKind> = new Set([
  'field_range',
  'unit',
  'detection_state',
  'auto_parsed',
  'measured_only',
])

function stripFolderLabelPrefix(label: string): string {
  return label.replace(/^(?:目录|课题|系列|标签)\s*[:：]\s*/, '').trim()
}

export function classifyFindChipsForNewRecordPreview(
  filters: FindFilters | undefined,
): FindSmartViewChipClassification {
  const activeChips = deriveActiveFilterChips(filters)
  const inheritedAttribution: FindSmartViewAttributionItem[] = []
  const ambiguousAttributions: FindFilterChip[] = []
  const excludedResultThresholds: FindFilterChip[] = []
  const otherNonInheritedFilters: FindFilterChip[] = []
  const folderCandidates: {
    chip: FindFilterChip
    item: FindSmartViewAttributionItem
    canonicalLabel: string
  }[] = []

  // Collect folder attributions from BOTH filters.chips AND top-level filters.folderId/folderLabel
  // BEFORE id-based deduplication so conflicting folder specifications sharing id 'filter:folder'
  // are always caught as ambiguous instead of silently dropped, while preserving original chip order.
  if (filters?.chips) {
    for (const chip of filters.chips) {
      if (chip.kind !== 'folder') continue
      const isResultThreshold =
        RESULT_THRESHOLD_CHIP_KINDS.has(chip.kind) ||
        chip.autoParsed === true ||
        chip.role === 'result_threshold'
      if (isResultThreshold || chip.role === 'scope') continue

      const trimmedValue = chip.value.trim()
      const trimmedLabel = chip.label.trim()
      if (
        trimmedValue.length > 0 &&
        trimmedLabel.length > 0 &&
        findForbiddenUnicode(trimmedValue) === null &&
        findForbiddenUnicode(trimmedLabel) === null
      ) {
        folderCandidates.push({
          chip,
          item: {
            id: chip.id,
            kind: chip.kind,
            label: trimmedLabel,
            value: trimmedValue,
          },
          canonicalLabel: stripFolderLabelPrefix(trimmedLabel),
        })
      }
    }
  }

  if (filters?.folderId || filters?.folderLabel) {
    const display = (filters.folderLabel ?? filters.folderId ?? '').trim()
    const rawValue = (filters.folderId ?? display).trim()
    if (
      display.length > 0 &&
      rawValue.length > 0 &&
      findForbiddenUnicode(display) === null &&
      findForbiddenUnicode(rawValue) === null
    ) {
      const topLevelLabel = `目录：${display}`
      const topLevelChip: FindFilterChip = {
        id: 'filter:folder',
        kind: 'folder',
        label: topLevelLabel,
        value: rawValue,
        removable: true,
        role: 'attribution',
      }
      folderCandidates.push({
        chip: topLevelChip,
        item: {
          id: topLevelChip.id,
          kind: topLevelChip.kind,
          label: topLevelChip.label,
          value: topLevelChip.value,
        },
        canonicalLabel: stripFolderLabelPrefix(topLevelLabel),
      })
    }
  }

  for (const chip of activeChips) {
    const isResultThreshold =
      RESULT_THRESHOLD_CHIP_KINDS.has(chip.kind) ||
      chip.autoParsed === true ||
      chip.role === 'result_threshold'

    if (isResultThreshold) {
      excludedResultThresholds.push(chip)
      continue
    }

    if (chip.role === 'scope' || chip.kind === 'scope') {
      otherNonInheritedFilters.push(chip)
      continue
    }

    if (chip.kind === 'folder') {
      // Folder chips (both top-level and filters.chips) were already collected above pre-dedup.
      continue
    }

    otherNonInheritedFilters.push(chip)
  }

  if (folderCandidates.length === 1) {
    inheritedAttribution.push(folderCandidates[0]!.item)
  } else if (folderCandidates.length >= 2) {
    const distinctValues = new Set(
      folderCandidates.map((entry) => entry.item.value.toLowerCase()),
    )
    const distinctCanonicalLabels = new Set(
      folderCandidates.map((entry) => entry.canonicalLabel),
    )
    if (distinctValues.size === 1 && distinctCanonicalLabels.size === 1) {
      inheritedAttribution.push(folderCandidates[0]!.item)
    } else {
      for (const entry of folderCandidates) {
        ambiguousAttributions.push(entry.chip)
        otherNonInheritedFilters.push(entry.chip)
      }
    }
  }

  return {
    inheritedAttribution,
    ambiguousAttributions,
    excludedResultThresholds,
    otherNonInheritedFilters,
  }
}

function areStringArraysEqual(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  const left = a ?? []
  const right = b ?? []
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

export function areFindFiltersEqual(
  a: FindFilters | undefined,
  b: FindFilters | undefined,
): boolean {
  const left = a ?? {}
  const right = b ?? {}
  if (
    (left.scopeId ?? '') !== (right.scopeId ?? '') ||
    (left.scopeLabel ?? '') !== (right.scopeLabel ?? '') ||
    (left.folderId ?? '') !== (right.folderId ?? '') ||
    (left.folderLabel ?? '') !== (right.folderLabel ?? '') ||
    (left.dateFrom ?? '') !== (right.dateFrom ?? '') ||
    (left.dateTo ?? '') !== (right.dateTo ?? '') ||
    (left.sampleLabel ?? '') !== (right.sampleLabel ?? '') ||
    (left.seriesLabel ?? '') !== (right.seriesLabel ?? '') ||
    Boolean(left.unfiledOnly) !== Boolean(right.unfiledOnly) ||
    Boolean(left.untranscribedImagesOnly) !==
      Boolean(right.untranscribedImagesOnly) ||
    Boolean(left.measuredOnly) !== Boolean(right.measuredOnly)
  ) {
    return false
  }

  if (
    !areStringArraysEqual(left.kinds, right.kinds) ||
    !areStringArraysEqual(left.execution, right.execution) ||
    !areStringArraysEqual(left.filing, right.filing) ||
    !areStringArraysEqual(left.availability, right.availability) ||
    !areStringArraysEqual(left.detectionStates, right.detectionStates)
  ) {
    return false
  }

  const leftFields = left.fieldConditions ?? []
  const rightFields = right.fieldConditions ?? []
  if (leftFields.length !== rightFields.length) return false
  for (let i = 0; i < leftFields.length; i += 1) {
    const lf = leftFields[i]!
    const rf = rightFields[i]!
    if (
      lf.id !== rf.id ||
      lf.label !== rf.label ||
      lf.value !== rf.value ||
      (lf.explanation ?? '') !== (rf.explanation ?? '')
    ) {
      return false
    }
  }

  const leftChips = left.chips ?? []
  const rightChips = right.chips ?? []
  if (leftChips.length !== rightChips.length) return false
  for (let i = 0; i < leftChips.length; i += 1) {
    const lc = leftChips[i]!
    const rc = rightChips[i]!
    if (
      lc.id !== rc.id ||
      lc.kind !== rc.kind ||
      lc.label !== rc.label ||
      lc.value !== rc.value ||
      Boolean(lc.autoParsed) !== Boolean(rc.autoParsed) ||
      (lc.removable ?? true) !== (rc.removable ?? true) ||
      (lc.explanation ?? '') !== (rc.explanation ?? '') ||
      (lc.role ?? '') !== (rc.role ?? '')
    ) {
      return false
    }
  }

  return true
}

export function cloneFindSmartViewSaveCommand(
  cmd: FindSmartViewSaveCommand,
): FindSmartViewSaveCommand {
  return {
    label: cmd.label,
    query: cmd.query,
    mode: cmd.mode,
    filters: cloneFindFilters(cmd.filters),
    pinToHome: Boolean(cmd.pinToHome),
  }
}

const ALLOWED_SMART_VIEW_RECEIPT_KEYS = new Set([
  'id',
  'label',
  'version',
  'pinned',
])

function failInvalidSmartViewReceipt(): FindSmartViewReceiptValidationResult {
  return {
    ok: false,
    code: 'INVALID_RECEIPT',
    message: FIND_ERROR_MESSAGES.INVALID_RECEIPT,
  }
}

export function validateFindSmartViewReceipt(
  cmd: FindSmartViewSaveCommand,
  result: unknown,
  existingIds?: readonly string[] | ReadonlySet<string> | undefined,
): FindSmartViewReceiptValidationResult {
  if (result === undefined) {
    return { ok: true, receipt: null }
  }

  try {
    if (typeof result !== 'object' || result === null || Array.isArray(result)) {
      return failInvalidSmartViewReceipt()
    }
    const proto = Object.getPrototypeOf(result)
    if (proto !== Object.prototype && proto !== null) {
      return failInvalidSmartViewReceipt()
    }

    const rawRecord = result as Record<string, unknown>
    if (Object.getOwnPropertySymbols(rawRecord).length > 0) {
      return failInvalidSmartViewReceipt()
    }

    const ownNames = Object.getOwnPropertyNames(rawRecord)
    for (const key of ownNames) {
      if (!ALLOWED_SMART_VIEW_RECEIPT_KEYS.has(key)) {
        return failInvalidSmartViewReceipt()
      }
    }

    const requiredKeys = ['id', 'label', 'version'] as const
    for (const reqKey of requiredKeys) {
      if (!Object.prototype.hasOwnProperty.call(rawRecord, reqKey)) {
        return failInvalidSmartViewReceipt()
      }
    }

    const rawId = rawRecord.id
    const rawLabel = rawRecord.label
    const rawVersion = rawRecord.version
    const hasPinned = Object.prototype.hasOwnProperty.call(rawRecord, 'pinned')
    let validatedPinned: boolean | undefined
    if (hasPinned) {
      const rawPinned = rawRecord.pinned
      if (typeof rawPinned !== 'boolean') {
        return failInvalidSmartViewReceipt()
      }
      validatedPinned = rawPinned
    }

    if (
      typeof rawId !== 'string' ||
      rawId.length === 0 ||
      rawId.length > MAX_SMART_VIEW_LABEL_CODE_POINTS ||
      rawId.trim() !== rawId ||
      CONTROL_CHAR_RE.test(rawId) ||
      findForbiddenUnicode(rawId) !== null
    ) {
      return failInvalidSmartViewReceipt()
    }

    if (
      typeof rawVersion !== 'number' ||
      !Number.isSafeInteger(rawVersion) ||
      rawVersion !== 1
    ) {
      return failInvalidSmartViewReceipt()
    }

    const labelValidation = validateSmartViewLabel(cmd.label)
    if (
      !labelValidation.ok ||
      typeof rawLabel !== 'string' ||
      findForbiddenUnicode(rawLabel) !== null ||
      rawLabel !== labelValidation.label
    ) {
      return failInvalidSmartViewReceipt()
    }

    if (cmd.pinToHome === true) {
      if (validatedPinned !== true) {
        return failInvalidSmartViewReceipt()
      }
    } else if (validatedPinned !== undefined && validatedPinned !== false) {
      return failInvalidSmartViewReceipt()
    }

    if (existingIds !== undefined) {
      const normalizedId = rawId.toLowerCase()
      for (const existing of existingIds) {
        if (typeof existing === 'string' && existing.toLowerCase() === normalizedId) {
          return failInvalidSmartViewReceipt()
        }
      }
    }

    const receipt: FindSmartViewReceipt = {
      id: rawId,
      label: rawLabel,
      version: rawVersion,
      ...(validatedPinned !== undefined ? { pinned: validatedPinned } : {}),
    }

    return { ok: true, receipt }
  } catch {
    return failInvalidSmartViewReceipt()
  }
}
