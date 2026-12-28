import { isCsvTable, type CsvTable } from '../../../contracts/csv.ts'
import type { HandoffInput } from '../../../contracts/handoff-input.ts'
import { Audit } from './audit.ts'
import { checkFieldRows } from './fields.ts'

type Cell = string | number | null

function dangerous(text: string) {
  const normalized = text.normalize('NFKC')
  return /^[\p{Z}\p{Cf}]*[\r\n\t]/u.test(normalized) || /^[\p{Z}\p{Cc}\p{Cf}]*[=+@-]/u.test(normalized)
}

// Read the G32 wire format independently. Retain the distinction between
// quoted empty text, an absent observation and a true numeric zero.
function parse(text: string, audit: Audit) {
  const rows: Cell[][] = []
  let i = text.startsWith('\ufeff') ? 1 : 0
  while (i < text.length) {
    const row: Cell[] = []
    while (true) {
      const at = 'runs.csv/' + rows.length + '/' + row.length
      if (text[i] === '"') {
        let value = ''
        i++
        while (true) {
          const end = text.indexOf('"', i)
          if (end < 0) return audit.fail('CSV', at)
          value += text.slice(i, end)
          i = end + 1
          if (text[i] !== '"') break
          value += '"'
          i++
        }
        if (dangerous(value)) audit.fail('FORMULA', at)
        row.push(value)
      } else {
        const start = i
        while (i < text.length && !/[,\r\n]/.test(text[i]!)) i++
        const raw = text.slice(start, i)
        if (!raw) row.push(null)
        else if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw) && Number.isFinite(Number(raw))) {
          const value = Number(raw)
          if (value === 0 && /[1-9]/.test(raw.split(/[eE]/)[0]!)) return audit.fail('CSV', at)
          row.push(value)
        } else return audit.fail(dangerous(raw) ? 'FORMULA' : 'CSV', at)
      }
      if (text[i] !== ',') break
      i++
    }
    if (i !== text.length) {
      if (!text.startsWith('\r\n', i)) return audit.fail('CSV', 'runs.csv/' + rows.length)
      i += 2
    }
    if (!rows.length) {
      const labels = new Set(row.map(cell => typeof cell === 'string' ? cell.trim().normalize('NFC') : ''))
      if (labels.has('') || labels.size !== row.length) return audit.fail('CSV', 'runs.csv/0')
    } else if (row.length !== rows[0]!.length) return audit.fail('CSV', 'runs.csv/' + rows.length)
    rows.push(row)
  }
  if (!rows.length) return audit.fail('CSV', 'runs.csv')
  return rows
}

export function checkCsv(audit: Audit, text: string, expected?: CsvTable, input?: HandoffInput) {
  const rows = parse(text, audit)
  if (!rows) return
  const protect = (value: Cell) => typeof value === 'string' && dangerous(value) ? "'" + value : value
  if (input) checkFieldRows(audit, rows, input, protect)
  if (!expected) return
  if (!isCsvTable(expected)) return audit.fail('INVALID_EXPECTATION', 'csv')
  audit.compare('runs.csv', [
    expected.columns.map(col => protect(col.header)), ...expected.rows.map(row => row.map(protect)),
  ], rows)
}

export function inspectCsv(text: string, expected: CsvTable, forbidden: readonly string[] = []) {
  const audit = new Audit(forbidden)
  audit.scan('runs.csv', text)
  checkCsv(audit, text, expected)
  return { ok: !audit.issues.length, issues: audit.issues }
}
