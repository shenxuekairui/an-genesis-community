import { isDeepStrictEqual as same } from 'node:util'
import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { isAnalysisEvent, type AnalysisEvent } from '../../contracts/analyses.ts'
import { isFieldVersion, type FieldVersion } from '../../contracts/field-definition.ts'
import { matchesFieldValue } from '../../contracts/field-value.ts'
import { id } from '../../contracts/identity.ts'
import { isMeasurement, type Measurement, type Reading } from '../../contracts/measurements.ts'
import { recordReceipt, type RecordReceipt } from '../../contracts/records.ts'
import { reportEdit } from '../../contracts/report-history.ts'
import { isReportSnapshot, reportSnapshot } from '../../contracts/report.ts'
import type { RestoreSnapshot } from '../../contracts/restore-snapshot.ts'
import { compareDecimal } from '../../contracts/structured-search.ts'
import type { Inventory } from './inventory.ts'

// K7 stores the first frozen snapshot once, followed by prose-only editions.
// No server reader, fact renderer or restore implementation participates here.
const closed = { additionalProperties: false }
const version = recordReceipt.properties.version
const nullable = T.Union([version, T.Null()])
const code = T.String({ pattern: '^[RMA]-[1-9][0-9]{0,3}$' })
const stamp = T.String({ pattern: '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{6}Z$' })
const metadata = { authorId: id, operationId: id, committedAt: stamp }
const entry = T.Object({ ...metadata, snapshot: T.Unknown() }, closed)
const target = T.Union([
  T.Object({ kind: T.Literal('record'), code, record: recordReceipt }, closed),
  T.Object({ kind: T.Literal('measurement'), code, measurementId: id, record: recordReceipt }, closed),
  T.Object({ kind: T.Literal('analysis'), code, analysisId: id, sequence: version, selectedVersion: nullable }, closed),
])
export const reportHistory = T.Object({
  reportId: id,
  baseline: T.Object({ snapshot: reportSnapshot, targets: T.Array(target, { minItems: 1, maxItems: 4096 }) }, closed),
  revisions: T.Array(T.Object({ ...metadata, version, body: reportEdit.properties.body, restores: nullable }, closed),
    { minItems: 1 }),
}, closed)
type Report = Static<typeof reportHistory>
type Revision = Extract<AnalysisEvent, { action: 'revise' }>
type Prefix = { at: number, selected: Revision | undefined }
type History = { versions: Revision[], events: Prefix[] }

function validTime(value: string) {
  const at = Date.parse(value)
  return !value.startsWith('0000-') && Number.isFinite(at) && new Date(at).toISOString() === value.slice(0, 23) + 'Z'
}

function editions({ revisions, baseline: { snapshot } }: Report, operations: Set<string>) {
  if (!isReportSnapshot(snapshot) || snapshot.version !== 1 || new Date(snapshot.asOf).toISOString() !== snapshot.asOf ||
      Date.parse(revisions[0]!.committedAt) < Date.parse(snapshot.asOf)) return false
  const codes = new Set(snapshot.citations.map(c => c.code))
  for (const [i, row] of revisions.entries()) {
    const { body, version, restores, operationId, committedAt } = row
    if (version !== i + 1 || !validTime(committedAt) || operations.has(operationId) ||
        (!i && body !== '') || /[\u0000\p{Cs}]/u.test(body)) return false
    operations.add(operationId)
    if (restores !== null && (restores >= i || body !== revisions[restores - 1]!.body)) return false
    // Dates, counts and sample names (A1) are plain text. Mask only exact
    // citations before testing for unbound codes and confusable spellings.
    const remaining = body.replace(/(?<![\w-])[RMA]-[1-9]\d*(?![\w\p{N}-]|[.．]\p{N})/gu,
      name => codes.has(name) ? ' ' : name)
    if (/(?<![a-z])[rma](?:\p{Dash}+\s*|\s+\p{Dash}+\s+)\p{N}/iu.test(remaining.normalize('NFKC').replace(/\p{Cf}/gu, ''))) {
      return false
    }
  }
  return true
}

function index(data: Inventory) {
  const records = new Map(data.records.revisions.map(row => [row.snapshot.revisionId, row]))
  const versions = new Map(data.records.revisions.map(({ snapshot: r }) => [r.recordId + '/' + r.version, r]))
  const fields = new Map<string, FieldVersion>()
  const measurements = new Map<string, { at: number, value: Measurement }>()
  const analyses = new Map<string, History>()
  for (const row of data.fields ?? []) {
    if (!Check(entry, row) || !isFieldVersion(row.snapshot) || fields.has(row.snapshot.fieldVersionId)) return
    fields.set(row.snapshot.fieldVersionId, row.snapshot)
  }
  for (const row of data.measurements ?? []) {
    if (!Check(entry, row) || !validTime(row.committedAt) || !isMeasurement(row.snapshot) ||
        measurements.has(row.snapshot.measurementId)) return
    measurements.set(row.snapshot.measurementId, { at: Date.parse(row.committedAt), value: row.snapshot })
  }
  for (const row of data.analysisEvents ?? []) {
    if (!Check(entry, row) || !validTime(row.committedAt) || !isAnalysisEvent(row.snapshot)) return
    const e = row.snapshot
    const history: History = analyses.get(e.analysisId) ?? { versions: [], events: [] }
    if (e.baseSequence !== history.events.length) return
    let selected = history.events.at(-1)?.selected
    if (e.action === 'revise') {
      if (e.version !== history.versions.length + 1 ||
          (history.versions.length && !same(history.versions[0]!.inputs, e.inputs))) return
      history.versions.push(e)
    } else {
      selected = history.versions[e.version - 1]
      if (!selected) return
    }
    history.events.push({ at: Date.parse(row.committedAt), selected })
    analyses.set(e.analysisId, history)
  }
  return { records, versions, fields, measurements, analyses }
}

type Index = NonNullable<ReturnType<typeof index>>
const labels = {
  experiment: '实验', observation: '观察', measurement: '测量', discussion: '讨论',
  plan: '计划', todo: '待办', note: '笔记', reservation: '预约',
}

function references({ snapshot, targets }: Report['baseline'], db: Index) {
  if (snapshot.citations.length !== targets.length) return false
  const cutoff = Date.parse(snapshot.asOf)
  const scope = new Map<string, { code: string, record: RecordReceipt }>()
  const measured = new Map<string, { code: string, owner: string }>()
  const analyses = new Set<string>()
  const readings = new Map<string, { reading: Reading, refs: string[] }>()
  const quantities = new Map<string, { original?: string, role?: string }[]>()
  const claims = new Map<string, string[]>()
  for (const { refs } of snapshot.statements) if (refs[0] && !claims.has(refs[0])) claims.set(refs[0], refs)
  function resolve(pin: RecordReceipt) {
    const row = db.records.get(pin.revisionId)
    const r = row?.snapshot
    if (r && r.recordId === pin.recordId && r.version === pin.version && r.runId === pin.runId &&
        Date.parse(r.modifiedAt) <= cutoff) return row
  }
  function owner(pin: RecordReceipt) {
    const row = scope.get(pin.recordId)
    if (row && row.record.runId === pin.runId && pin.version <= row.record.version && resolve(pin)) return row.code
  }
  function addReadings(code: string, rows: Reading[], refs: string[]) {
    rows.forEach((reading, i) => readings.set(code + ' 读数 ' + (i + 1), { reading, refs }))
  }
  for (const [i, pin] of targets.entries()) {
    const cite = snapshot.citations[i]!
    const { code } = pin
    if (cite.code !== code || (pin.kind !== 'analysis' && cite.analysisVersion !== undefined)) return false
    if (pin.kind === 'record') {
      const row = resolve(pin.record)
      if (!row || measured.size || analyses.size || scope.has(pin.record.recordId) || code !== 'R-' + (scope.size + 1)) return false
      const r = row.snapshot
      const next = db.versions.get(r.recordId + '/' + (r.version + 1))
      // A later edit is legal. The report cutoff has only millisecond precision.
      if (r.mergedInto !== null || cite.version !== r.version || (next && !(Date.parse(next.modifiedAt) >= cutoff)) ||
          cite.label !== labels[r.kind] + ' · ' + (r.occurred.localDate ?? '日期待补')) return false
      scope.set(r.recordId, { code, record: pin.record })
      const values: { original?: string, role?: string }[] = []
      for (const { fieldVersionId, entry } of row.bindings?.fields ?? []) {
        const field = db.fields.get(fieldVersionId)
        if (!field || (entry && !matchesFieldValue(field, entry))) return false
        if (field.definition.input.kind !== 'quantity') continue
        const value = entry?.value
        const approved = entry?.status === 'confirmed' && !entry.disputed &&
          !['planned', 'cancelled'].includes(r.execution) && (r.runId || !['plan', 'experiment'].includes(r.kind))
        values.push({ ...(value?.kind === 'quantity' && { original: value.raw + ' ' + value.unit }),
          ...(approved && entry && { role: entry.role }) })
      }
      quantities.set(code, values)
    } else if (pin.kind === 'measurement') {
      const m = db.measurements.get(pin.measurementId)
      const parent = owner(pin.record)
      if (!m || !parent || analyses.size || measured.has(pin.measurementId) || code !== 'M-' + (measured.size + 1) ||
          cite.version !== 1 || m.at > cutoff || !same(m.value.record, pin.record) ||
          cite.label !== '测量 · ' + m.value.label + '（关联记录第 ' + pin.record.version + ' 版）') return false
      measured.set(pin.measurementId, { code, owner: parent })
      const refs = [code, parent]
      if (!m.value.readings.length && !same(claims.get(code), refs)) return false
      addReadings(code, m.value.readings, refs)
    } else {
      const { sequence, analysisId, selectedVersion } = pin
      const history = db.analyses.get(analysisId)
      const prefix = history?.events[sequence - 1], next = history?.events[sequence]
      if (!history || !prefix || analyses.has(analysisId) || code !== 'A-' + (analyses.size + 1) ||
          prefix.at > cutoff || (next && next.at < cutoff) || (prefix.selected?.version ?? null) !== selectedVersion ||
          cite.analysisVersion !== (selectedVersion ?? undefined) || cite.version !== sequence ||
          cite.label !== '分析 · ' + (prefix.selected?.label ?? '未选版')) return false
      analyses.add(analysisId)
      const parents = new Set<string>(), inputs: string[] = []
      const { runs, measurementIds } = history.versions[0]!.inputs
      for (const run of runs) {
        const parent = owner(run)
        if (!parent) return false
        parents.add(parent)
      }
      for (const id of measurementIds) {
        const m = measured.get(id)
        if (!m) return false
        parents.add(m.owner)
        if (prefix.selected) inputs.push(m.code)
      }
      const refs = claims.get(code)
      if (!refs || !same(new Set(refs.slice(1, 1 + parents.size)), parents) ||
          !same(refs.slice(1 + parents.size), inputs)) return false
      if (prefix.selected) addReadings(code, prefix.selected.readings, refs)
    }
  }
  if (!scope.size || scope.size > 100 || snapshot.title !== '实验简报' ||
      snapshot.selection !== '手选 ' + scope.size + ' 条记录，含关联测量和输入全部在选区内的分析。仅列结构化数值和状态，正文与原件请查引文。' ||
      snapshot.statements[0]?.kind !== 'executed' || !same(snapshot.statements[0].refs, [...scope.values()].map(r => r.code))) return false
  // Two slots can share the same raw spelling. Reserve the confirmed,
  // role-specific ones before matching exclusions that carry no role.
  const rows = snapshot.comparisons.flatMap(group => group.rows.map(row => ({ group, row })))
  rows.sort((a, b) => Number(b.row.result.state === 'quantified') - Number(a.row.result.state === 'quantified'))
  for (const { group, row: { subject, result, refs } } of rows) {
    const item = readings.get(subject)
    if (item) {
      const { reading } = item
      if (!same(refs, item.refs) || group.metric !== reading.label.trim().normalize('NFC')) return false
      if (reading.status === 'quantified' ? result.state !== 'excluded' || result.original !== reading.raw + ' ' + reading.unit
        : result.state !== reading.status) return false
      readings.delete(subject)
    } else {
      const values = quantities.get(subject)
      if (!values || !same(refs, [subject])) return false
      const original = 'original' in result ? result.original : undefined
      const at = values.findIndex(q => q.original === original && (result.state !== 'quantified' || q.role === result.role))
      if (at < 0) return false
      values.splice(at, 1)
      if (result.state === 'quantified') {
        const split = result.original.indexOf(' ')
        const raw = result.original.slice(0, split), unit = result.original.slice(split + 1).trim().normalize('NFC')
        const [digits, exponent = '0'] = raw.split(/[eE]/)
        const molar = ['M', 'mol/L', 'mol/l'].includes(unit)
        const expected = molar ? digits + 'e' + (BigInt(exponent) + 3n) : raw
        if (group.unit !== (molar || ['mM', 'mmol/L', 'mmol/l'].includes(unit) ? 'mM' : unit) ||
            compareDecimal(expected, String(result.value)) !== 0) return false
      }
    }
  }
  return !readings.size && [...quantities.values()].every(rows => !rows.length)
}

export function validReports(data: Inventory, operations: Set<string>) {
  const db = index(data)
  if (!db) return false
  const seen = new Set<string>()
  for (const report of data.reports ?? []) {
    if (seen.has(report.reportId) || !editions(report, operations) || !references(report.baseline, db)) return false
    seen.add(report.reportId)
  }
  return true
}

// A13's aliases do not disclose IDs. Compare the multiset of report shapes,
// retaining the pin order and restore endpoints within each report.
export function matchReportEvidence(reports: Report[], before: RestoreSnapshot) {
  const expected = reports.map(({ baseline, revisions }) => JSON.stringify([revisions.length,
    baseline.targets.map((pin, i) => [i, pin.kind, pin.kind === 'record' ? pin.record.version :
      pin.kind === 'analysis' ? pin.selectedVersion ?? pin.sequence : 1]),
    revisions.flatMap(r => r.restores === null ? [] : [[r.version, r.restores]]),
  ]))
  const kinds = new Map(before.objects.map(row => [row.alias, row.kind]))
  const links = new Map<string, RestoreSnapshot['links']>()
  for (const link of before.links) {
    if (kinds.get(link.from.alias) !== 'report' || link.relation === 'author') continue
    const group = links.get(link.from.alias) ?? []
    group.push(link)
    links.set(link.from.alias, group)
  }
  const observed: string[] = []
  for (const { kind, alias, current } of before.objects) {
    if (kind !== 'report') continue
    const pins: [number, string | undefined, number][] = [], restores: [number, number][] = []
    for (const { from, to, relation, position } of links.get(alias) ?? []) {
      if (relation === 'dependency' && from.version === 1) pins.push([position, kinds.get(to.alias), to.version])
      else if (relation === 'restore' && to.alias === alias && position === 0) restores.push([from.version, to.version])
      else return false
    }
    observed.push(JSON.stringify([current, pins.sort((a, b) => a[0] - b[0]), restores.sort((a, b) => a[0] - b[0])]))
  }
  return same(observed.sort(), expected.sort())
}
