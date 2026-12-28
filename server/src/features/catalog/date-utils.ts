import type { Occurred } from '../../../../contracts/records.ts'

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const LOCAL_MINUTE_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const LOCAL_SECOND_RE = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/
const MAX_CALENDAR_RANGE_DAYS = 400
const FALLBACK_UTC_ISO = '0000-01-01T00:00:00.000Z'

export type PlainGregorianDate = {
  readonly year: number
  readonly month: number
  readonly day: number
}

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
}

export function daysInGregorianMonth(year: number, month: number): number {
  switch (month) {
    case 1:
    case 3:
    case 5:
    case 7:
    case 8:
    case 10:
    case 12:
      return 31
    case 4:
    case 6:
    case 9:
    case 11:
      return 30
    case 2:
      return isLeapYear(year) ? 29 : 28
    default:
      return 0
  }
}

/**
 * Location-agnostic Gregorian YYYY-MM-DD parser with zero ambient Date/timezone drift.
 */
export function parsePlainIsoDate(value: unknown): PlainGregorianDate | null {
  if (typeof value !== 'string') return null
  const match = ISO_DATE_RE.exec(value)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (!Number.isSafeInteger(year) || year < 1 || year > 9999) return null
  if (month < 1 || month > 12) return null
  const maxDay = daysInGregorianMonth(year, month)
  if (day < 1 || day > maxDay) return null
  return { year, month, day }
}

export function formatPlainIsoDate(date: PlainGregorianDate): string {
  const y = String(date.year).padStart(4, '0')
  const m = String(date.month).padStart(2, '0')
  const d = String(date.day).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function nextPlainIsoDate(isoDate: string): string | null {
  const parsed = parsePlainIsoDate(isoDate)
  if (!parsed) return null
  let { year, month, day } = parsed
  day += 1
  if (day > daysInGregorianMonth(year, month)) {
    day = 1
    month += 1
    if (month > 12) {
      month = 1
      year += 1
      if (year > 9999) return null
    }
  }
  return formatPlainIsoDate({ year, month, day })
}

export function enumeratePlainIsoDateRange(from: string, to: string): readonly string[] | null {
  if (!parsePlainIsoDate(from) || !parsePlainIsoDate(to)) return null
  if (from > to) return null
  const out: string[] = []
  let current: string | null = from
  while (current !== null && current <= to) {
    out.push(current)
    if (out.length > MAX_CALENDAR_RANGE_DAYS) return null
    if (current === to) break
    current = nextPlainIsoDate(current)
  }
  return out
}

/**
 * Extracts explicit local calendar date (YYYY-MM-DD) from an Occurred object.
 * Strictly returns null when precision === 'unknown' (never infers from timestamps).
 */
export function getExplicitOccurredDate(occurred: Occurred): string | null {
  if (occurred.precision === 'unknown' || occurred.localDate === null) {
    return null
  }
  return parsePlainIsoDate(occurred.localDate) ? occurred.localDate : null
}

/**
 * Builds a deterministic chronological sort key for Occurred without ambient timezone shifts.
 * Fixed width: YYYY-MM-DDTHH:mm:ss.000Z for known dates, empty string for unknown dates.
 */
export function buildOccurredSortKey(occurred: Occurred): string {
  const date = getExplicitOccurredDate(occurred)
  if (!date) return ''
  let time = '00:00:00'
  if (occurred.precision === 'second' && typeof occurred.localTime === 'string' && LOCAL_SECOND_RE.test(occurred.localTime)) {
    time = occurred.localTime
  } else if (occurred.precision === 'minute' && typeof occurred.localTime === 'string' && LOCAL_MINUTE_RE.test(occurred.localTime)) {
    time = `${occurred.localTime}:00`
  }
  return `${date}T${time}.000Z`
}

/**
 * Normalizes any RFC 3339 instant timestamp (with timezone offsets or varying fractional digits)
 * into a fixed-width 24-character UTC ISO-8601 string (YYYY-MM-DDTHH:mm:ss.sssZ) for exact
 * chronological sorting and inversion.
 */
export function normalizeInstantSortKey(isoTimestamp: unknown): string {
  if (typeof isoTimestamp !== 'string' || isoTimestamp.length === 0) return FALLBACK_UTC_ISO
  const ms = Date.parse(isoTimestamp)
  if (!Number.isFinite(ms)) return FALLBACK_UTC_ISO
  const d = new Date(ms)
  const y = d.getUTCFullYear()
  if (y < 0 || y > 9999) return FALLBACK_UTC_ISO
  return d.toISOString()
}

export function invertFixedIsoKey(fixed24Iso: string): string {
  const padded = fixed24Iso.slice(0, 24).padEnd(24, '0')
  return Array.from(padded)
    .map((ch) => {
      const code = ch.charCodeAt(0)
      if (code >= 48 && code <= 57) return String.fromCharCode(105 - code) // '0'..'9' -> '9'..'0'
      return ch
    })
    .join('')
}

export function hasForbiddenUnicode(value: string): boolean {
  if (typeof value !== 'string') return true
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

export function countCodePoints(value: string): number {
  let count = 0
  for (const _ of value) {
    count += 1
  }
  return count
}
