import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'

const closed = { additionalProperties: false }
const column = T.Object({
  header: T.String({ pattern: '\\S' }),
  kind: T.Union([T.Literal('text'), T.Literal('number')]),
}, closed)

export const csvTable = T.Object({
  columns: T.Array(column, { minItems: 1 }),
  rows: T.Array(T.Array(T.Union([T.String(), T.Number(), T.Null()]))),
}, closed)

type Column = Readonly<Static<typeof column>>
export type CsvTable = {
  readonly columns: readonly Column[]
  readonly rows: readonly (readonly (string | number | null)[])[]
}
export type RenderCsv = (table: CsvTable) => string

function validText(value: string) {
  return !/[\u0000\ud800-\udfff]/u.test(value)
}

export function isCsvTable(input: unknown): input is CsvTable {
  if (!Check(csvTable, input)) return false
  const headers = new Set<string>()
  for (const col of input.columns) {
    if (!col || !validText(col.header)) return false
    const name = col.header.trim().normalize('NFC')
    if (headers.has(name)) return false
    headers.add(name)
  }
  for (const row of input.rows) {
    if (!row || row.length !== input.columns.length) return false
    for (const [index, cell] of row.entries()) {
      if (cell === null) continue
      if (input.columns[index]!.kind === 'text') {
        if (typeof cell !== 'string' || !validText(cell)) return false
      } else if (typeof cell !== 'number' || !Number.isFinite(cell)) return false
    }
  }
  return true
}

// Apply only to text (including headers), before CSV quoting. Never coerce a
// numeric cell to text to decide this. Inspect compatibility forms without
// altering any leading whitespace, units, punctuation or scientific notation.
export function needsCsvTextGuard(text: string): boolean {
  const normalized = text.normalize('NFKC')
  return /^[\p{Z}\p{Cc}\p{Cf}]*[=+@-]/u.test(normalized) ||
    /^[\p{Z}\p{Cf}]*[\t\r\n]/u.test(normalized)
}
