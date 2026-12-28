import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { fieldLabel, fieldRole } from './field-definition.ts'
import { detection, fieldValue } from './field-value.ts'
import { id } from './identity.ts'
import { reading } from './measurements.ts'
import { recordDetail, recordReceipt } from './records.ts'
import { isReportSnapshot, reportSnapshot, reportSourceKind, type ReportSnapshot } from './report.ts'

// Only the selection and a server-issued operation number cross the boundary
// on first save. Authored text has its own revision, outside the fact snapshot.
const closed = { additionalProperties: false }
const version = recordReceipt.properties.version
const body = T.String({ maxLength: 65536 })
export const reportSelection = T.Object({
  recordIds: T.Array(id, { minItems: 1, maxItems: 100 }),
  sourceKind: T.Optional(reportSourceKind),
}, closed)
export const reportEdit = T.Object({ baseVersion: version, body }, closed)
export const reportRestore = T.Object({ baseVersion: version, fromVersion: version }, closed)
export const reportReceipt = T.Object({ reportId: id, version }, closed)
export const savedReport = T.Object({
  ...reportReceipt.properties, body, restores: T.Union([version, T.Null()]), snapshot: reportSnapshot,
}, closed)
export const reportPage = T.Object({
  items: T.Array(T.Object({
    ...reportReceipt.properties, title: reportSnapshot.properties.title, asOf: reportSnapshot.properties.asOf,
  }, closed), { maxItems: 20 }),
  next: T.Union([id, T.Null()]),
}, closed)

const code = (prefix: string) => T.String({ pattern: '^' + prefix + '-[1-9][0-9]{0,3}$' })
const field = T.Object({
  metric: fieldLabel, role: fieldRole, unit: fieldLabel,
  decision: T.Union([fieldValue.properties.status, T.Literal('absent')]), disputed: T.Boolean(), detection,
  raw: T.Optional(T.String({ maxLength: 256 })), reference: T.Optional(fieldLabel), timepoint: T.Optional(fieldLabel),
}, closed)
const readings = T.Array(reading, { maxItems: 256 })
// Only the on-demand record citation may contain this text. It is never
// part of the report facts, authored body, exports or model input.
const hypothesis = T.Object({ metric: fieldLabel,
  text: T.String({ minLength: 1, maxLength: 65536, pattern: '\\S' }) }, closed)
const label = T.String({ minLength: 1, maxLength: 256, pattern: '\\S' })
const analysis = { kind: T.Literal('analysis'), code: code('A'), version }
// Without an explicit selection there is no analysis text or number to show.
export const reportCitation = T.Union([
  T.Object({ kind: T.Literal('record'), code: code('R'), version, body: T.String(),
    sections: recordDetail.properties.sections, fields: T.Array(field),
    hypotheses: T.Optional(T.Array(hypothesis, { minItems: 1, maxItems: 256 })) }, closed),
  T.Object({ kind: T.Literal('measurement'), code: code('M'), version: T.Literal(1),
    recordVersion: version, label, readings }, closed),
  T.Object({ ...analysis, selectedVersion: T.Null() }, closed),
  T.Object({ ...analysis, selectedVersion: version, label, body, readings }, closed),
])
export type ReportSelection = Static<typeof reportSelection>
export type ReportEdit = Static<typeof reportEdit>
export type ReportRestore = Static<typeof reportRestore>
export type ReportReceipt = Static<typeof reportReceipt>
export type SavedReport = Omit<Static<typeof savedReport>, 'snapshot'> & { snapshot: ReportSnapshot }
export type ReportPage = Static<typeof reportPage>
export type ReportCitation = Static<typeof reportCitation>

export function isSavedReport(value: unknown): value is SavedReport {
  return Check(savedReport, value) && isReportSnapshot(value.snapshot) && value.version === value.snapshot.version &&
    (value.version !== 1 || value.body === '') &&
    (value.restores === null || value.restores < value.version - 1) && !/[\u0000\p{Cs}]/u.test(value.body)
}
