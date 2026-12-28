import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'

const closed = { additionalProperties: false }
const label = T.String({ pattern: '\\S' })
const version = T.Integer({ minimum: 1, maximum: 2147483647 })
const code = T.String({ pattern: '^[A-Z][A-Z0-9]{0,11}-[0-9]{1,12}$' })
const citation = T.Object({ code, version, label, analysisVersion: T.Optional(version) }, closed)
const refs = T.Array(code, { uniqueItems: true })
const cited = T.Array(code, { uniqueItems: true, minItems: 1 })

// Only D01 can make a numeric result eligible. Printing never parses a display
// string, converts units, fills gaps, or recomputes a statistic.
// Existing frozen reports encode this exact exclusion reason. Keep it stable
// for K7 replay and never classify disputes via a substring of display text.
export const disputedExclusion = '有争议，待裁决' as const
const value = T.Union([
  T.Object({
    state: T.Literal('quantified'), value: T.Number(), original: label,
    role: T.Union([T.Literal('actual'), T.Literal('result')]),
    decision: T.Literal('confirmed'), disputed: T.Literal(false),
  }, closed),
  T.Object({
    state: T.Union([
      T.Literal('unrecorded'), T.Literal('pending'), T.Literal('received'), T.Literal('failed'),
      T.Literal('not_detected'), T.Literal('below_loq'),
    ]),
    note: T.Optional(label),
  }, closed),
  T.Object({ state: T.Literal('excluded'), reason: label, original: T.Optional(label) }, closed),
])
const comparison = T.Object({
  metric: label, context: label, unit: T.Optional(label),
  rows: T.Array(T.Object({ subject: label, refs: cited, result: value }, closed), { minItems: 1 }),
}, closed)
const statement = T.Union([
  T.Object({
    kind: T.Union([T.Literal('executed'), T.Literal('exception'), T.Literal('conclusion'), T.Literal('hypothesis')]),
    text: label, refs: cited,
  }, closed),
  T.Object({
    kind: T.Union([T.Literal('pending'), T.Literal('gap'), T.Literal('next')]), text: label, refs,
  }, closed),
])

// Picker provenance is a user-declared method, not a query, a permission,
// or an assertion that every result from a mutable catalogue was included.
export const reportSourceKind = T.Union([
  T.Literal('date'), T.Literal('project'), T.Literal('date-project'), T.Literal('view'),
])
export type ReportSourceKind = Static<typeof reportSourceKind>
const methods = {
  date: '按日期筛选后选择', project: '按课题筛选后选择',
  'date-project': '按日期和课题筛选后选择', view: '从智能视图选择',
} satisfies Record<ReportSourceKind, string>
export function describeSelection(count: number, sourceKind?: ReportSourceKind) {
  const method = sourceKind ? methods[sourceKind] : '手选'
  return method + ' ' + count + ' 条记录，含关联测量和输入全部在选区内的分析。仅列结构化数值和状态，正文与原件请查引文。'
}

export const reportSnapshot = T.Object({
  title: label, version, selection: label, sourceKind: T.Optional(reportSourceKind),
  asOf: T.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?Z$' }),
  citations: T.Array(citation), comparisons: T.Array(comparison), statements: T.Array(statement),
}, closed)

type Immutable<T> = T extends object ? { readonly [K in keyof T]: Immutable<T[K]> } : T
export type ReportSnapshot = Immutable<Static<typeof reportSnapshot>>
export type ReportResult = Immutable<Static<typeof value>>
export type RenderReport = (snapshot: ReportSnapshot) => string

export function isReportSnapshot(input: unknown): input is ReportSnapshot {
  if (!Check(reportSnapshot, input)) return false
  if (input.sourceKind) {
    const records = input.citations.filter(row => /^R-[1-9][0-9]*$/.test(row.code)).length
    if (!records || input.selection !== describeSelection(records, input.sourceKind)) return false
  }
  const cutoff = new Date(input.asOf)
  if (!Number.isFinite(cutoff.getTime()) || cutoff.toISOString().slice(0, 19) !== input.asOf.slice(0, 19)) return false
  const approved = new Set(input.citations.map(source => source.code))
  const used = new Set<string>()
  if (approved.size !== input.citations.length) return false
  for (const group of input.comparisons) {
    for (const row of group.rows) for (const ref of row.refs) used.add(ref)
  }
  for (const statement of input.statements) for (const ref of statement.refs) used.add(ref)
  return used.size === approved.size && [...used].every(ref => approved.has(ref))
}
