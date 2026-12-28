import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { reading, validReading } from './measurements.ts'
import { handoffFields, validHandoffFields } from './handoff-fields.ts'
export type { HandoffField } from './handoff-fields.ts'
import { isProcessSnapshot, processSnapshot } from './process.ts'
import { templateSnapshot } from './template.ts'
import { validGraph, workflowGraph } from './workflow-graph.ts'
import { exportableMethod } from './workflow-method.ts'

// B05 boundary only. The caller must authorize and redact every field at
// the pinned revision before projecting to this shape. No private K7 objects.
export const handoffDocuments = [
  'README.md', 'run.md', 'template.md', 'sources.md', 'runs.csv', 'workflow.json', 'manifest.json',
] as const
const closed = { additionalProperties: false }
const positive = T.Integer({ minimum: 1, maximum: 2147483647 })
const label = T.String({ pattern: '\\S' })
const codes = T.Array(label, { uniqueItems: true })
const ref = T.Object({ code: T.String({ pattern: '^S-[0-9]{1,12}$' }), version: positive }, closed)
const asset = T.Union([
  T.Object({ name: label, status: T.Union([T.Literal('missing'), T.Literal('unselected')]) }, closed),
  T.Object({
    name: label, status: T.Literal('included'), path: T.String(),
    bytes: T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    sha256: T.String({ pattern: '^[0-9a-f]{64}$' }),
  }, closed),
])
const source = T.Union([
  T.Object({ ...ref.properties, kind: T.Union([T.Literal('text'), T.Literal('external')]) }, closed),
  T.Object({ ...ref.properties, kind: T.Literal('managed'), files: T.Array(asset, { minItems: 1 }) }, closed),
])
const readings = T.Array(reading)
const run = T.Object({ code: label, records: T.Array(label, { minItems: 1, uniqueItems: true }) }, closed)
const measurement = T.Object({
  code: label, label, record: label, run: T.Optional(label), readings, sources: T.Array(ref, { uniqueItems: true }),
}, closed)
const analysis = T.Object({
  code: label, version: positive, label, body: T.String(), readings, selected: T.Boolean(),
  runs: codes, measurements: codes,
}, closed)

export const handoffInput = T.Object({
  format: T.Literal('an-genesis-handoff-input'), version: T.Literal(1),
  process: processSnapshot.anyOf[1], graph: T.Optional(workflowGraph), method: T.Optional(templateSnapshot),
  runs: T.Array(run), measurements: T.Array(measurement), analyses: T.Array(analysis), sources: T.Array(source),
  fields: T.Optional(handoffFields),
}, closed)
export type HandoffInput = Static<typeof handoffInput>
const display = /^[A-Z][A-Z0-9]{0,11}-[0-9]{1,12}$/
const key = (ref: { code: string, version: number }) => ref.code + '/' + ref.version

export function isHandoffInput(input: unknown): input is HandoffInput {
  if (!Check(handoffInput, input)) return false
  const { process: flow, graph, method, runs, measurements, analyses, sources } = input
  if (!isProcessSnapshot(flow) || !display.test(flow.code) ||
      (graph && !validGraph({ graph, steps: flow.steps })) || (method && !exportableMethod(method))) return false

  // File names are display text only. A unique ordinal determines the entire
  // relative path, even when different versions have the same display name.
  const kinds = new Map<string, string>()
  let ordinal = 0
  for (const item of sources) {
    if (kinds.has(key(item))) return false
    kinds.set(key(item), item.kind)
    if (item.kind !== 'managed') continue
    for (const file of item.files) {
      if (/[\\/:<>"|?*\p{Cc}]/u.test(file.name) || /^[. ]+$/.test(file.name)) return false
      if (file.status === 'included' && file.path !== 'files/' + String(++ordinal).padStart(6, '0') + '.bin') return false
    }
  }
  const used = new Set<string>()
  const records = new Map<string, string>()
  const standalone = new Set<string>()
  for (const record of flow.records) {
    if (!display.test(record.code)) return false
    if (record.kind === 'observation' || record.kind === 'measurement') standalone.add(record.code)
    if ((record.kind === 'experiment' || record.kind === 'plan') &&
        ['running', 'ended', 'aborted'].includes(record.execution)) records.set(record.code, '')
    for (const row of [record, ...record.events]) {
      for (const item of row.evidence) {
        const kind = item.status === 'text' || item.status === 'external' ? item.status : 'managed'
        if (kinds.get(key(item)) !== kind) return false
        used.add(key(item))
      }
    }
  }
  const execution = new Set<string>(), measured = new Set<string>()
  if (runs.length !== flow.distinctRunCount) return false
  for (const item of runs) {
    if (!display.test(item.code) || execution.has(item.code) || !item.records.every(code => records.get(code) === '')) return false
    for (const record of item.records) records.set(record, item.code)
    execution.add(item.code)
  }
  if ([...records.values()].includes('')) return false
  for (const item of measurements) {
    if (!display.test(item.code) || measured.has(item.code) ||
        (item.run === undefined ? !standalone.has(item.record) : records.get(item.record) !== item.run) ||
        !item.readings.every(validReading)) return false
    measured.add(item.code)
    for (const ref of item.sources) {
      if (!kinds.has(key(ref))) return false
      used.add(key(ref))
    }
  }
  const versions = new Set<string>(), selected = new Set<string>()
  for (const item of analyses) {
    if (!display.test(item.code) || versions.has(key(item)) || (item.selected && selected.has(item.code)) ||
        !item.readings.every(validReading) || !(item.runs.length + item.measurements.length) ||
        !item.runs.every(code => execution.has(code)) || !item.measurements.every(code => measured.has(code))) return false
    versions.add(key(item))
    if (item.selected) selected.add(item.code)
  }
  return used.size === kinds.size && (!input.fields || validHandoffFields(input.fields, flow.records))
}
