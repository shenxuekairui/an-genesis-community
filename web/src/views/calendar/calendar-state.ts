import type { Execution, Occurred } from '../../../../contracts/records.ts'
import type {
  CalendarAvailability,
  CalendarDayEntry,
  CalendarDaySummary,
  CalendarDaySummaryMap,
  CalendarEntryKind,
  IsoDateParts,
  IsoYearMonthParts,
  MonthGridCell,
  UndatedItem,
} from './types.ts'

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const ISO_YEAR_MONTH_RE = /^(\d{4})-(\d{2})$/
const LOCAL_TIME_MINUTE_RE = /^([01]\d|2[0-3]):([0-5]\d)$/
const LOCAL_TIME_SECOND_RE = /^([01]\d|2[0-3]):([0-5]\d):([0-5]\d)$/
const ISO_INSTANT_RE =
  /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.(\d{1,9}))?)?(Z|([+-])([01]\d|2[0-3]):([0-5]\d))$/
const SAFE_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/

const MONTH_LENGTHS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const
const SAKAMOTO_OFFSETS = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4] as const
const MIN_CALENDAR_YEAR = 1
const MAX_CALENDAR_YEAR = 9999
const MIN_TOTAL_MONTHS = MIN_CALENDAR_YEAR * 12 // 0001-01
const MAX_TOTAL_MONTHS = MAX_CALENDAR_YEAR * 12 + 11 // 9999-12

export const CHINESE_WEEKDAYS = [
  '星期日',
  '星期一',
  '星期二',
  '星期三',
  '星期四',
  '星期五',
  '星期六',
] as const

export const MONDAY_FIRST_WEEKDAY_HEADERS = [
  { short: '一', full: '星期一', weekday: 1 },
  { short: '二', full: '星期二', weekday: 2 },
  { short: '三', full: '星期三', weekday: 3 },
  { short: '四', full: '星期四', weekday: 4 },
  { short: '五', full: '星期五', weekday: 5 },
  { short: '六', full: '星期六', weekday: 6 },
  { short: '日', full: '星期日', weekday: 0 },
] as const

export const UNDATED_OCCURRED_LABEL = '发生日期待补（未推断发生日）'
export const DAY_ONLY_OCCURRED_LABEL = '仅记录日期（未记具体时刻）'
export const DEFAULT_CALENDAR_ERROR_MESSAGE = '加载或更新日历数据时遇到问题，请稍后重试。'

const CALENDAR_ERROR_MESSAGES = {
  SESSION_EXPIRED: '登录会话已过期，请重新登录后再查看或更新日历记录。',
  FORBIDDEN: '当前账号无权访问或修改此空间的日历数据。',
  NOT_FOUND: '未找到对应的记录或日期条目，请刷新后重试。',
  INVALID_INPUT: '日期或筛选条件格式无效，请检查后重试。',
  VERSION_CONFLICT: '记录版本已更新，请先刷新核对后再补充发生日期。',
  NETWORK_INTERRUPTED: '网络连接中断，当前仅展示已加载内容，恢复连接后可重试。',
  TEMPORARY_FAILURE: '日历服务暂时不可用，请稍后重试。',
  RATE_LIMITED: '操作过于频繁，请稍后再试。',
  STORAGE_UNAVAILABLE: '本机离线缓存暂不可用，请联网后重试。',
} as const satisfies Record<string, string>

export type SafeCalendarErrorCode = keyof typeof CALENDAR_ERROR_MESSAGES

export const ALLOWED_CALENDAR_ERROR_CODES = Object.keys(
  CALENDAR_ERROR_MESSAGES,
) as readonly SafeCalendarErrorCode[]

const NON_RUN_ENTRY_KINDS: ReadonlySet<CalendarEntryKind> = new Set([
  'return_event',
  'file_append',
  'discussion',
  'reservation',
  'todo',
  'note',
  'observation',
  'measurement',
])

const NON_EXECUTED_STATES: ReadonlySet<Execution> = new Set([
  'draft',
  'planned',
  'cancelled',
])

export function hasForbiddenUnicode(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code === 0x0000) return true
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0
      if (next < 0xdc00 || next > 0xdfff) return true
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

export function buildCalendarIdentity(calendarKey: string | number | undefined): string {
  return JSON.stringify([
    typeof calendarKey,
    Object.is(calendarKey, -0) ? '-0' : String(calendarKey),
  ])
}

export type UndatedAssignTargetValidationFailureReason =
  | 'missing'
  | 'ambiguous'
  | 'not_undated'
  | 'invalid_version'
  | 'baseline_changed'

export type UndatedAssignTargetValidationResult =
  | { ok: true, liveItem: UndatedItem }
  | { ok: false, reason: UndatedAssignTargetValidationFailureReason, message: string }

export function isValidOptionalCalendarVersion(version: unknown): boolean {
  if (version === undefined) return true
  return typeof version === 'number' && Number.isSafeInteger(version) && version >= 1
}

export function isAssignableUndatedItem(item: UndatedItem): boolean {
  if (typeof item.entryId !== 'string' || item.entryId.trim().length === 0) return false
  if (typeof item.recordId !== 'string' || item.recordId.trim().length === 0) return false
  if (!isValidOptionalCalendarVersion(item.version)) return false
  return item.occurred.precision === 'unknown' && item.occurred.localDate === null
}

export function validateLiveUndatedAssignTarget(
  baseline: UndatedItem,
  liveItems: readonly UndatedItem[] | undefined,
): UndatedAssignTargetValidationResult {
  if (
    typeof baseline.entryId !== 'string' ||
    baseline.entryId.trim().length === 0 ||
    typeof baseline.recordId !== 'string' ||
    baseline.recordId.trim().length === 0
  ) {
    return {
      ok: false,
      reason: 'missing',
      message: '待补条目标识无效，已阻断提交；请关闭弹窗后刷新列表核对。',
    }
  }
  if (!isValidOptionalCalendarVersion(baseline.version)) {
    return {
      ok: false,
      reason: 'invalid_version',
      message: '该记录的版本信息无效，无法补录发生日期，请刷新列表后重试。',
    }
  }
  if (baseline.occurred.precision !== 'unknown' || baseline.occurred.localDate !== null) {
    return {
      ok: false,
      reason: 'not_undated',
      message: '该记录已具备明确发生日期，不再属于日期待补项，已阻断提交。',
    }
  }

  const matches = (liveItems ?? []).filter((item) => item.entryId === baseline.entryId)
  if (matches.length === 0) {
    return {
      ok: false,
      reason: 'missing',
      message:
        '该日期待补项已不在当前待补列表中（可能已完成补录、移除或切换），已阻断提交；已保留您填写的日期，请关闭弹窗后刷新列表核对。',
    }
  }
  if (matches.length > 1) {
    return {
      ok: false,
      reason: 'ambiguous',
      message: '待补列表中存在重复标识条目，无法唯一确认目标，已阻断提交；请刷新后重试。',
    }
  }

  const live = matches[0]!
  if (live.recordId !== baseline.recordId) {
    return {
      ok: false,
      reason: 'baseline_changed',
      message: '当前条目对应的记录标识已变化，原确认基线已失效，已阻断提交；请关闭弹窗后重新核对。',
    }
  }
  if (!isValidOptionalCalendarVersion(live.version)) {
    return {
      ok: false,
      reason: 'invalid_version',
      message: '该记录当前版本信息无效，无法补录发生日期，已阻断提交；请刷新列表后重试。',
    }
  }
  if (live.occurred.precision !== 'unknown' || live.occurred.localDate !== null) {
    return {
      ok: false,
      reason: 'not_undated',
      message: '该记录已具备明确发生日期，不再属于日期待补项，已阻断提交；请关闭弹窗后查看对应日期。',
    }
  }
  if (live.version !== baseline.version) {
    return {
      ok: false,
      reason: 'baseline_changed',
      message:
        '该记录版本已发生变化，原确认基线已失效，已阻断提交；已保留您填写的日期，请关闭弹窗并重新打开后再确认。',
    }
  }
  if (
    live.title !== baseline.title ||
    live.code !== baseline.code ||
    live.summary !== baseline.summary ||
    live.entryKind !== baseline.entryKind ||
    live.topicLabel !== baseline.topicLabel ||
    live.recordedAt !== baseline.recordedAt ||
    live.runId !== baseline.runId ||
    live.execution !== baseline.execution ||
    live.availability !== baseline.availability ||
    live.occurred.localTime !== baseline.occurred.localTime ||
    live.occurred.zone !== baseline.occurred.zone
  ) {
    return {
      ok: false,
      reason: 'baseline_changed',
      message:
        '该日期待补项内容已更新，原确认基线已失效，已阻断提交；已保留您填写的日期，请关闭弹窗并重新打开后再确认。',
    }
  }

  return { ok: true, liveItem: live }
}

export function isLeapYear(year: number): boolean {
  if (!Number.isInteger(year) || year < 1) return false
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
}

export function daysInMonth(year: number, month: number): number {
  if (!Number.isInteger(year) || year < 1 || !Number.isInteger(month) || month < 1 || month > 12) {
    return 0
  }
  if (month === 2) return isLeapYear(year) ? 29 : 28
  return MONTH_LENGTHS[month - 1] ?? 0
}

export function parseIsoDate(isoDate: string): IsoDateParts | null {
  if (typeof isoDate !== 'string') return null
  const match = ISO_DATE_RE.exec(isoDate)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const maxDay = daysInMonth(year, month)
  if (year < 1 || year > 9999 || maxDay === 0 || day < 1 || day > maxDay) {
    return null
  }
  return { year, month, day }
}

export function parseYearMonth(yearMonth: string): IsoYearMonthParts | null {
  if (typeof yearMonth !== 'string') return null
  const match = ISO_YEAR_MONTH_RE.exec(yearMonth)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  if (year < 1 || year > 9999 || month < 1 || month > 12) {
    return null
  }
  return { year, month }
}

export function formatIsoDate(year: number, month: number, day: number): string {
  const maxDay = daysInMonth(year, month)
  if (
    !Number.isInteger(year) ||
    year < 1 ||
    year > 9999 ||
    maxDay === 0 ||
    !Number.isInteger(day) ||
    day < 1 ||
    day > maxDay
  ) {
    throw new RangeError(`Invalid Gregorian date: ${year}-${month}-${day}`)
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

export function formatYearMonth(year: number, month: number): string {
  if (!Number.isInteger(year) || year < 1 || year > 9999 || !Number.isInteger(month) || month < 1 || month > 12) {
    throw new RangeError(`Invalid Gregorian year-month: ${year}-${month}`)
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`
}

export function yearMonthOf(isoDate: string): string | null {
  const parts = parseIsoDate(isoDate)
  if (!parts) return null
  return formatYearMonth(parts.year, parts.month)
}

/**
 * Pure integer Tomohiko Sakamoto algorithm (location-agnostic, zero Date calls).
 * Returns 0 = Sunday, 1 = Monday, ..., 6 = Saturday.
 */
export function weekdayOf(year: number, month: number, day: number): number {
  const maxDay = daysInMonth(year, month)
  if (
    !Number.isInteger(year) ||
    year < 1 ||
    year > 9999 ||
    maxDay === 0 ||
    !Number.isInteger(day) ||
    day < 1 ||
    day > maxDay
  ) {
    throw new RangeError(`Invalid Gregorian date: ${year}-${month}-${day}`)
  }
  const adjustedYear = month < 3 ? year - 1 : year
  const offset = SAKAMOTO_OFFSETS[month - 1]!
  const raw =
    adjustedYear +
    Math.floor(adjustedYear / 4) -
    Math.floor(adjustedYear / 100) +
    Math.floor(adjustedYear / 400) +
    offset +
    day
  return ((raw % 7) + 7) % 7
}

/** Converts 0=Sun..6=Sat to Monday-first column index 0=Mon..6=Sun. */
export function mondayFirstColumn(weekday: number): number {
  return ((weekday + 6) % 7 + 7) % 7
}

export function formatWeekdayChinese(weekday: number): string {
  return CHINESE_WEEKDAYS[((weekday % 7) + 7) % 7] ?? '星期日'
}

export function formatMonthHeadingChinese(yearMonth: string): string {
  const parts = parseYearMonth(yearMonth)
  if (!parts) return yearMonth
  return `${parts.year} 年 ${parts.month} 月`
}

export function formatDateHeadingChinese(isoDate: string): {
  shortDate: string
  fullDate: string
  weekdayLabel: string
} {
  const parts = parseIsoDate(isoDate)
  if (!parts) {
    return {
      shortDate: isoDate,
      fullDate: isoDate,
      weekdayLabel: '',
    }
  }
  const weekday = weekdayOf(parts.year, parts.month, parts.day)
  return {
    shortDate: `${parts.month} 月 ${parts.day} 日`,
    fullDate: `${parts.year} 年 ${parts.month} 月 ${parts.day} 日`,
    weekdayLabel: formatWeekdayChinese(weekday),
  }
}

/**
 * Howard Hinnant's exact integer civil-to-days conversion (days since 1970-01-01).
 * Pure integer arithmetic — completely independent of host timezone or DST.
 */
function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year
  const era = Math.floor(y / 400)
  const yoe = y - era * 400
  const m = month > 2 ? month - 3 : month + 9
  const doy = Math.floor((153 * m + 2) / 5) + day - 1
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy
  return era * 146097 + doe - 719468
}

function civilFromDays(serialDay: number): IsoDateParts {
  const shifted = serialDay + 719468
  const era = Math.floor(shifted / 146097)
  const doe = shifted - era * 146097
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365,
  )
  const y = yoe + era * 400
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100))
  const mp = Math.floor((5 * doy + 2) / 153)
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1
  const month = mp < 10 ? mp + 3 : mp - 9
  const year = month <= 2 ? y + 1 : y
  return { year, month, day }
}

const MIN_CIVIL_DAY = daysFromCivil(MIN_CALENDAR_YEAR, 1, 1)
const MAX_CIVIL_DAY = daysFromCivil(MAX_CALENDAR_YEAR, 12, 31)

export function shiftMonth(yearMonth: string, delta: number): string {
  const parts = parseYearMonth(yearMonth)
  if (!parts || !Number.isInteger(delta)) {
    throw new RangeError(`Invalid shiftMonth input: ${yearMonth}, ${delta}`)
  }
  const rawTotalMonths = parts.year * 12 + (parts.month - 1) + delta
  const clampedTotalMonths = Math.min(MAX_TOTAL_MONTHS, Math.max(MIN_TOTAL_MONTHS, rawTotalMonths))
  const nextYear = Math.floor(clampedTotalMonths / 12)
  const nextMonth = (clampedTotalMonths % 12) + 1
  return formatYearMonth(nextYear, nextMonth)
}

export function shiftDateByMonths(isoDate: string, deltaMonths: number): string {
  const parts = parseIsoDate(isoDate)
  if (!parts || !Number.isInteger(deltaMonths)) {
    throw new RangeError(`Invalid shiftDateByMonths input: ${isoDate}, ${deltaMonths}`)
  }
  const nextYm = parseYearMonth(shiftMonth(formatYearMonth(parts.year, parts.month), deltaMonths))!
  const clampedDay = Math.min(parts.day, daysInMonth(nextYm.year, nextYm.month))
  return formatIsoDate(nextYm.year, nextYm.month, clampedDay)
}

export function addDays(isoDate: string, delta: number): string {
  const parts = parseIsoDate(isoDate)
  if (!parts || !Number.isInteger(delta)) {
    throw new RangeError(`Invalid addDays input: ${isoDate}, ${delta}`)
  }
  const rawSerial = daysFromCivil(parts.year, parts.month, parts.day) + delta
  const clampedSerial = Math.min(MAX_CIVIL_DAY, Math.max(MIN_CIVIL_DAY, rawSerial))
  const next = civilFromDays(clampedSerial)
  return formatIsoDate(next.year, next.month, next.day)
}

/**
 * Builds a Monday-first Gregorian month grid (5 or 6 rows, up to 35 or 42 cells)
 * with exact location-agnostic YYYY-MM-DD keys.
 * Out-of-range cells beyond 0001-01-01..9999-12-31 are omitted cleanly without throwing.
 */
export function buildMonthGrid(year: number, month: number): MonthGridCell[] {
  const totalInMonth = daysInMonth(year, month)
  if (year < MIN_CALENDAR_YEAR || year > MAX_CALENDAR_YEAR || totalInMonth === 0) {
    throw new RangeError(`Invalid Gregorian month: ${year}-${month}`)
  }
  const firstWeekday = weekdayOf(year, month, 1)
  const leadingDays = mondayFirstColumn(firstWeekday)
  const totalRows = Math.max(5, Math.ceil((leadingDays + totalInMonth) / 7))
  const cellCount = totalRows * 7
  const startSerial = daysFromCivil(year, month, 1) - leadingDays

  const cells: MonthGridCell[] = []
  for (let i = 0; i < cellCount; i += 1) {
    const serial = startSerial + i
    if (serial < MIN_CIVIL_DAY || serial > MAX_CIVIL_DAY) {
      continue
    }
    const parts = civilFromDays(serial)
    const isoDate = formatIsoDate(parts.year, parts.month, parts.day)
    const weekday = weekdayOf(parts.year, parts.month, parts.day)
    cells.push({
      isoDate,
      year: parts.year,
      month: parts.month,
      day: parts.day,
      weekday,
      inCurrentMonth: parts.year === year && parts.month === month,
    })
  }
  return cells
}

export function isCrossDayCalendarEntry(entry: CalendarDayEntry): boolean {
  return (
    entry.isCrossDayEvent === true ||
    entry.entryKind === 'return_event' ||
    entry.entryKind === 'file_append'
  )
}

export function isCountedCalendarRun(entry: CalendarDayEntry): boolean {
  if (!entry.countsAsRun) return false
  if (isCrossDayCalendarEntry(entry)) return false
  if (NON_RUN_ENTRY_KINDS.has(entry.entryKind)) return false
  if (entry.execution !== undefined && NON_EXECUTED_STATES.has(entry.execution)) return false
  return typeof entry.runId === 'string' && entry.runId.trim().length > 0
}

/**
 * Computes distinct run count strictly deduplicated by runId.
 * Cross-day returns, file appends, discussions, reservations, todos, notes,
 * unexecuted plans, and repeated references to the same runId NEVER inflate count.
 */
export function computeDistinctRunCount(entries: readonly CalendarDayEntry[]): number {
  const seenRunIds = new Set<string>()
  for (const entry of entries) {
    if (isCountedCalendarRun(entry) && entry.runId) {
      seenRunIds.add(entry.runId.trim())
    }
  }
  return seenRunIds.size
}

export function computeDaySummary(
  date: string,
  entries: readonly CalendarDayEntry[],
): CalendarDaySummary {
  let todoCount = 0
  let crossDayReturnCount = 0
  for (const entry of entries) {
    if (entry.entryKind === 'todo' || entry.entryKind === 'reservation') {
      todoCount += 1
    }
    if (isCrossDayCalendarEntry(entry)) {
      crossDayReturnCount += 1
    }
  }
  return {
    date,
    totalItems: entries.length,
    distinctRunCount: computeDistinctRunCount(entries),
    todoCount,
    crossDayReturnCount,
  }
}

export function normalizeDaySummaries(
  daySummaries: CalendarDaySummaryMap | readonly CalendarDaySummary[] | undefined,
  entriesByDate: Readonly<Record<string, readonly CalendarDayEntry[]>> | undefined,
): ReadonlyMap<string, CalendarDaySummary> {
  const result = new Map<string, CalendarDaySummary>()

  if (Array.isArray(daySummaries)) {
    for (const summary of daySummaries) {
      if (summary && parseIsoDate(summary.date)) {
        result.set(summary.date, summary)
      }
    }
  } else if (daySummaries) {
    for (const [dateKey, summary] of Object.entries(daySummaries)) {
      if (summary && parseIsoDate(dateKey)) {
        result.set(dateKey, { ...summary, date: dateKey })
      }
    }
  }

  if (entriesByDate) {
    for (const [dateKey, entries] of Object.entries(entriesByDate)) {
      if (!parseIsoDate(dateKey)) continue
      if (entries.length > 0 || !result.has(dateKey)) {
        result.set(dateKey, computeDaySummary(dateKey, entries))
      }
    }
  }

  return result
}

function parseLocalTimeSeconds(occurred: Occurred): number | null {
  if (occurred.precision !== 'minute' && occurred.precision !== 'second') {
    return null
  }
  const raw = occurred.localTime?.trim()
  if (!raw) return null

  if (occurred.precision === 'minute') {
    const match = LOCAL_TIME_MINUTE_RE.exec(raw)
    if (!match) return null
    return Number(match[1]) * 3600 + Number(match[2]) * 60
  }

  const secMatch = LOCAL_TIME_SECOND_RE.exec(raw)
  if (!secMatch) return null
  return Number(secMatch[1]) * 3600 + Number(secMatch[2]) * 60 + Number(secMatch[3])
}

/**
 * Orders entries for a single day WITHOUT fabricating timestamps for untimed items:
 * - Timed entries (precision 'minute' | 'second' with valid localTime) are ordered
 *   chronologically among themselves by pure wall-clock seconds.
 * - Untimed entries (precision 'day', or missing time) preserve exact orderIndex
 *   ascending without ever being mapped to 00:00.
 */
export function sortDayEntries(entries: readonly CalendarDayEntry[]): CalendarDayEntry[] {
  const timed: { entry: CalendarDayEntry, seconds: number, originalIndex: number }[] = []
  const untimed: { entry: CalendarDayEntry, originalIndex: number }[] = []

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!
    const seconds = parseLocalTimeSeconds(entry.occurred)
    if (seconds !== null) {
      timed.push({ entry, seconds, originalIndex: i })
    } else {
      untimed.push({ entry, originalIndex: i })
    }
  }

  timed.sort((a, b) => {
    if (a.seconds !== b.seconds) return a.seconds - b.seconds
    if (a.entry.orderIndex !== b.entry.orderIndex) return a.entry.orderIndex - b.entry.orderIndex
    if (a.entry.entryId !== b.entry.entryId) return a.entry.entryId < b.entry.entryId ? -1 : 1
    return a.originalIndex - b.originalIndex
  })

  untimed.sort((a, b) => {
    if (a.entry.orderIndex !== b.entry.orderIndex) return a.entry.orderIndex - b.entry.orderIndex
    if (a.originalIndex !== b.originalIndex) return a.originalIndex - b.originalIndex
    return a.entry.entryId < b.entry.entryId ? -1 : a.entry.entryId > b.entry.entryId ? 1 : 0
  })

  return [...timed.map((item) => item.entry), ...untimed.map((item) => item.entry)]
}

/**
 * Pure integer ISO-8601 instant parser to UTC epoch milliseconds (zero Date calls).
 */
export function parseIsoInstantToEpochMs(isoInstant: string): number | null {
  if (typeof isoInstant !== 'string') return null
  const match = ISO_INSTANT_RE.exec(isoInstant.trim())
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const maxDay = daysInMonth(year, month)
  if (maxDay === 0 || day < 1 || day > maxDay) return null

  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = match[6] ? Number(match[6]) : 0
  const fracRaw = match[7] ?? ''
  const millis = fracRaw.length > 0 ? Number(fracRaw.slice(0, 3).padEnd(3, '0')) : 0

  let offsetMinutes = 0
  if (match[8] !== 'Z') {
    const sign = match[9] === '-' ? -1 : 1
    offsetMinutes = sign * (Number(match[10]) * 60 + Number(match[11]))
  }

  const dayMs = daysFromCivil(year, month, day) * 86_400_000
  const timeMs = ((hour * 60 + minute) * 60 + second) * 1000 + millis
  return dayMs + timeMs - offsetMinutes * 60_000
}

/**
 * Sorts undated items by recordedAt (newest first) with stable tie-break by entryId.
 * Never infers or writes an occurred date.
 */
export function sortUndatedEntries(items: readonly UndatedItem[]): UndatedItem[] {
  const indexed = items.map((item, index) => ({
    item,
    epochMs: parseIsoInstantToEpochMs(item.recordedAt),
    index,
  }))

  indexed.sort((a, b) => {
    if (a.epochMs !== null && b.epochMs !== null) {
      if (a.epochMs !== b.epochMs) return b.epochMs - a.epochMs
    } else if (a.epochMs !== null) {
      return -1
    } else if (b.epochMs !== null) {
      return 1
    } else if (a.item.recordedAt !== b.item.recordedAt) {
      return a.item.recordedAt > b.item.recordedAt ? -1 : 1
    }
    if (a.item.entryId !== b.item.entryId) {
      return a.item.entryId < b.item.entryId ? -1 : 1
    }
    return a.index - b.index
  })

  return indexed.map((entry) => entry.item)
}

/**
 * Formats occurred time verbatim according to its exact precision & optional IANA zone.
 * NEVER fabricates a clock time for precision === 'day' and NEVER infers an occurred date
 * for precision === 'unknown'.
 */
export function formatCalendarOccurred(occurred: Occurred): string {
  const zone =
    occurred.zone && occurred.zone.trim().length > 0 && !hasForbiddenUnicode(occurred.zone)
      ? occurred.zone.trim()
      : null

  if (occurred.precision === 'unknown' || occurred.localDate === null) {
    return zone ? `${UNDATED_OCCURRED_LABEL} · ${zone}` : UNDATED_OCCURRED_LABEL
  }

  if (occurred.precision === 'day') {
    return zone ? `${DAY_ONLY_OCCURRED_LABEL} · ${zone}` : DAY_ONLY_OCCURRED_LABEL
  }

  const rawTime = occurred.localTime?.trim() ?? ''
  if (occurred.precision === 'minute' && LOCAL_TIME_MINUTE_RE.test(rawTime)) {
    return zone ? `${rawTime} · ${zone}` : rawTime
  }
  if (occurred.precision === 'second' && LOCAL_TIME_SECOND_RE.test(rawTime)) {
    return zone ? `${rawTime} · ${zone}` : rawTime
  }

  return zone ? `${DAY_ONLY_OCCURRED_LABEL} · ${zone}` : DAY_ONLY_OCCURRED_LABEL
}

/**
 * Formats capture/log timestamp (recordedAt) purely from ISO string parts without
 * ambient timezone conversion.
 */
export function formatRecordedAtLabel(recordedAt: string): string {
  if (typeof recordedAt !== 'string' || recordedAt.trim().length === 0 || hasForbiddenUnicode(recordedAt)) {
    return '录入时间未记录'
  }
  const trimmed = recordedAt.trim()
  const match = ISO_INSTANT_RE.exec(trimmed)
  if (!match) return trimmed
  const datePart = `${match[1]}-${match[2]}-${match[3]}`
  const timePart = match[6] ? `${match[4]}:${match[5]}:${match[6]}` : `${match[4]}:${match[5]}`
  const zonePart = match[8] === 'Z' ? 'UTC' : match[8]
  return `${datePart} ${timePart} (${zonePart})`
}

export function formatEntryKindLabel(kind: CalendarEntryKind): string {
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
    case 'return_event':
      return '回传'
    case 'file_append':
      return '文件追加'
  }
}

export function formatExecutionLabel(execution: Execution): string {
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

export function formatAvailabilityLabel(availability: CalendarAvailability): string {
  switch (availability) {
    case 'managed':
      return '已托管原件'
    case 'external':
      return '仅外部位置引用'
    case 'missing':
      return '原件缺失'
  }
}

function asAllowlistedCalendarErrorCode(value: unknown): SafeCalendarErrorCode | null {
  if (typeof value !== 'string') return null
  if (!SAFE_ERROR_CODE_RE.test(value)) return null
  if (Object.prototype.hasOwnProperty.call(CALENDAR_ERROR_MESSAGES, value)) {
    return value as SafeCalendarErrorCode
  }
  return null
}

export function extractSafeCalendarErrorCode(error: unknown): SafeCalendarErrorCode | null {
  if (error === null || error === undefined) return null
  if (typeof error === 'string') {
    return asAllowlistedCalendarErrorCode(error)
  }
  if (typeof error === 'object') {
    const obj = error as { code?: unknown, error?: unknown }
    const direct = asAllowlistedCalendarErrorCode(obj.code)
    if (direct !== null) return direct
    if (obj.error !== null && typeof obj.error === 'object') {
      const nested = asAllowlistedCalendarErrorCode((obj.error as { code?: unknown }).code)
      if (nested !== null) return nested
    }
  }
  if (error instanceof Error) {
    return asAllowlistedCalendarErrorCode(error.message)
  }
  return null
}

export function mapCalendarError(error: unknown): string {
  const code = extractSafeCalendarErrorCode(error)
  if (code === null) return DEFAULT_CALENDAR_ERROR_MESSAGE
  return CALENDAR_ERROR_MESSAGES[code]
}

export function collectAvailableTopics(
  entriesByDate: Readonly<Record<string, readonly CalendarDayEntry[]>> | undefined,
  undatedItems: readonly UndatedItem[] | undefined,
  explicitTopics: readonly string[] | undefined,
): string[] {
  const seen = new Set<string>()
  const topics: string[] = []

  const add = (label: string | undefined) => {
    if (!label) return
    const trimmed = label.trim()
    if (trimmed.length === 0 || hasForbiddenUnicode(trimmed) || seen.has(trimmed)) return
    seen.add(trimmed)
    topics.push(trimmed)
  }

  if (explicitTopics) {
    for (const label of explicitTopics) add(label)
  }
  if (entriesByDate) {
    for (const entries of Object.values(entriesByDate)) {
      for (const entry of entries) add(entry.topicLabel)
    }
  }
  if (undatedItems) {
    for (const item of undatedItems) add(item.topicLabel)
  }

  return topics
}
