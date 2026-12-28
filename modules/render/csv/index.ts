import { isCsvTable, needsCsvTextGuard, type CsvTable } from '../../../contracts/csv.ts'

export type { CsvTable, RenderCsv } from '../../../contracts/csv.ts'

function textCell(value: string): string {
  const prefix = needsCsvTextGuard(value) ? "'" : ''
  return '"' + prefix + value.replaceAll('"', '""') + '"'
}

function cell(value: string | number | null): string {
  if (value === null) return ''
  if (typeof value === 'string') return textCell(value)
  return Object.is(value, -0) ? '-0' : String(value)
}

// The host supplies only authorized columns and handles encoding and download.
export function renderCsv(table: CsvTable): string {
  if (!isCsvTable(table)) throw new Error('INVALID_CSV_TABLE')
  const records = [table.columns.map(column => textCell(column.header)).join(',')]
  for (const row of table.rows) records.push(row.map(cell).join(','))
  return records.join('\r\n')
}
