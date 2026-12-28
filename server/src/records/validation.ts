import type { CreateSource } from '../../../contracts/core.ts'
import type { Execution, Locator, Occurred, RecordKind } from '../../../contracts/records.ts'
import { Failure } from '../identity/service.ts'

const invalid = () => new Failure(400, 'INVALID_INPUT')

export function validateOccurred({ localDate, localTime, zone, precision }: Occurred): void {
  if (zone !== undefined) {
    try {
      new Intl.DateTimeFormat('en', { timeZone: zone })
    } catch {
      throw invalid()
    }
  }
  if (precision === 'unknown') {
    if (localDate !== null || localTime !== undefined) throw invalid()
    return
  }

  // Round-trip the calendar date independently of the host time zone.
  if (!localDate || !/^\d{4}-\d{2}-\d{2}$/.test(localDate) || localDate.startsWith('0000-')) throw invalid()
  const date = new Date(localDate)
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== localDate) throw invalid()
  switch (precision) {
    case 'day':
      if (localTime !== undefined) throw invalid()
      return
    case 'minute':
      if (!localTime || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(localTime)) throw invalid()
      return
    case 'second':
      if (!localTime || !/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(localTime)) throw invalid()
      return
    default:
      throw invalid()
  }
}

const positiveIndex = (n: number) => Number.isSafeInteger(n) && n >= 1

export function validateLocator(source: CreateSource, locator: Locator): void {
  switch (locator.kind) {
    case 'text': {
      const { start, end } = locator
      if (source.kind !== 'text' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)
          || start < 0 || start >= end) throw invalid()
      // Iterate Unicode code points without copying the whole source to an array.
      let count = 0
      for (const _ of source.text) {
        if (++count === end) return
      }
      throw invalid()
    }
    case 'cell':
      if (source.kind === 'text' || !locator.sheet.trim() ||
          !positiveIndex(locator.row) || !positiveIndex(locator.column)) throw invalid()
      return
    case 'page':
    case 'region':
      if (source.kind !== 'managed' || !positiveIndex(locator.page) || locator.page > source.files.length) throw invalid()
      if (locator.kind === 'region') {
        const { x, y, w, h } = locator
        if (![x, y, w, h].every(Number.isFinite) || x < 0 || y < 0 || x >= 1 || y >= 1 ||
            w <= 0 || h <= 0 || x + w > 1 || y + h > 1) throw invalid()
      }
      return
    default:
      throw invalid()
  }
}

export function validateExecution(kind: RecordKind, previous: Execution | null, next: Execution, confirmed: boolean): void {
  if (kind !== 'experiment' && kind !== 'plan' && next !== 'draft') throw invalid()
  if (previous === next) return
  if (previous === 'ended' || previous === 'aborted' || previous === 'cancelled') throw invalid()
  if (previous === 'running') {
    // An actual run cannot be silently reclassified as never started.
    if (next !== 'ended' && next !== 'aborted') throw invalid()
    return
  }
  if ((next === 'running' || next === 'ended' || next === 'aborted') && confirmed !== true) throw invalid()
}
