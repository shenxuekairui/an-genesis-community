import { expect, test } from 'vitest'
import { handoffDocuments, isHandoffInput, type HandoffInput, type HandoffField } from './handoff-input.ts'

test('a shared field must reference its record edition and evidence, with no private labels or unapproved values', () => {
  const input = example()
  const code = 'R-01'
  const row = input.process.records[0]!
  row.code = code
  input.process.steps.forEach(step => { step.records = [code] })
  input.runs[0]!.records = [code]
  input.measurements[0]!.record = code
  const sources = row.evidence.map(({ code, version }, i) => ({ code, version, position: i + 1 }))
  for (const [i, item] of row.evidence.entries()) {
    input.sources[i] = { code: item.code, version: item.version, kind: 'text' }
    Object.assign(item, { status: 'text', location: '码点 [0, 2)', excerpt: '原文' })
  }
  const field: HandoffField = { record: code, version: row.version, role: 'actual', status: 'confirmed',
    judgment: 'uphold', sources, unit: 'V', quantity: { raw: '−1.40', reference: 'Ag/AgCl' } }
  expect(isHandoffInput({ ...input, fields: [field] })).toBe(true)
  expect(isHandoffInput({ ...input, fields: [] })).toBe(false)
  for (const patch of [
    { version: 1 }, { record: 'R-02' }, { role: 'planned' }, { unit: '内部专用' }, { status: 'disputed' },
    { quantity: { raw: '1 V' } }, { quantity: { raw: '1', reference: '私人说明' } }, { reason: '私人说明' },
    { judgment: 'undo-dispute' }, { detection: 'failed' }, { sources: sources.slice(1) },
    { sources: [sources[0], { ...sources[1], position: 3 }] }, { sources: [sources[0], { ...sources[1], version: 4 }] },
  ]) expect(isHandoffInput({ ...input, fields: [{ ...field, ...patch }] })).toBe(false)
  const { quantity, ...noValue } = field
  expect(isHandoffInput({ ...input, fields: [{ ...noValue, status: 'disputed', judgment: 'undo-uphold' }] })).toBe(true)
  delete row.evidence[1]!.location
  expect(isHandoffInput({ ...input, fields: [field] })).toBe(false)
})

function example(): HandoffInput {
  const raw = { label: '浓度', raw: '0.00', unit: 'mg/L', status: 'quantified' as const }
  const assets = [{ code: 'S-01', version: 1 }, { code: 'S-02', version: 3 }]
  const result = { code: 'A-1', label: '复算', body: '核对原始表达', runs: [], measurements: ['M-1'] }
  return {
    format: 'an-genesis-handoff-input', version: 1,
    process: {
      scope: 'workflow', code: 'WF-1', version: 4, asOf: '2025-01-17T02:11:23Z',
      title: '合成工作流', question: '浓度变化', gaps: [], todos: [], distinctRunCount: 1,
      records: [{
        code: 'R-1', version: 2, kind: 'experiment', execution: 'ended',
        occurred: { precision: 'unknown', localDate: null }, body: '', sections: {}, events: [],
        evidence: [{ ...assets[0]!, status: 'external' }, { ...assets[1]!, status: 'missing' }],
      }],
      steps: [{ action: '制备', state: 'done', records: ['R-1'] },
        { action: '再分析', state: 'done', records: ['R-1'] }],
    },
    graph: [{ dependsOn: [] }, { dependsOn: [1] }],
    runs: [{ code: 'R-1', records: ['R-1'] }],
    measurements: [{ code: 'M-1', label: '合成读数', record: 'R-1', run: 'R-1', readings: [raw], sources: assets }],
    analyses: [{ ...result, version: 1, selected: false, readings: [] },
      { ...result, version: 2, selected: true, readings: [raw] }],
    sources: [{ ...assets[0]!, kind: 'external' }, { ...assets[1]!, kind: 'managed', files: [
      { name: 'fid', status: 'included', bytes: 8, path: 'files/000001.bin', sha256: 'a'.repeat(64) },
      { name: 'fid', status: 'missing' }, { name: 'fid', status: 'unselected' },
    ] }],
  }
}

test('one selected analysis, multiple revisions, repeated run and duplicate names without a method', () => {
  expect(isHandoffInput(example())).toBe(true)
  expect(handoffDocuments).toEqual(['README.md', 'run.md', 'template.md', 'sources.md', 'runs.csv',
    'workflow.json', 'manifest.json'])
  const item = example()
  item.method = { scope: 'method', version: 7, execution: 'planned', title: '空白步骤',
    steps: [{ action: '提取', optional: false, dependsOn: [], inputs: [], outputs: [], fields: [] }] }
  expect(isHandoffInput(item)).toBe(true)
  item.method.title = '读取/mnt/instrument/raw/fid'
  expect(isHandoffInput(item)).toBe(false)
})

test('a station observation can have measurements without creating a fictitious run', () => {
  const item = example()
  item.runs = []
  item.process.distinctRunCount = 0
  const measurement = item.measurements[0]!
  delete measurement.run
  expect(isHandoffInput(item)).toBe(false)
  item.process.records[0]!.kind = 'observation'
  expect(isHandoffInput(item)).toBe(true)
  measurement.run = 'R-1'
  expect(isHandoffInput(item)).toBe(false)
  delete measurement.run
  measurement.record = 'R-2'
  expect(isHandoffInput(item)).toBe(false)
})

const invalid: [string, (value: HandoffInput) => void][] = [
  ['unknown format', (p: HandoffInput) => Object.assign(p, { version: 2 })],
  ['private data', (p: HandoffInput) => Object.assign(p.process.records[0]!, { accountId: 'private' })],
  ['cycle', (p: HandoffInput) => p.graph![0]!.dependsOn.push(2)],
  ['foreign source', (p: HandoffInput) => p.sources[1]!.version++],
  ['extra source', (p: HandoffInput) => p.sources.push({ code: 'S-03', version: 1, kind: 'text' })],
  ['file on reference', (p: HandoffInput) => Object.assign(p.sources[0]!, { path: 'files/000002.bin' })],
  ['duplicate selection', (p: HandoffInput) => p.analyses[0]!.selected = true],
  ['missing measurement', (p: HandoffInput) => p.measurements.pop()],
  ['missing run', (p: HandoffInput) => p.runs.pop()],
]
test.each(invalid)('reject %s', (_, change) => {
  const input = example()
  change(input)
  expect(isHandoffInput(input)).toBe(false)
})

test.each([{ path: '../README.md' }, { path: 'files/000002.bin' }, { name: '../fid' },
  { path: 'files/000001.bin\n' }, { sha256: '123' }, { status: 'unknown' },
  { status: 'unselected' }, { status: 'external' }, { bytes: -1 }])('reject attachment %o', change => {
  const input = example()
  const managed = input.sources[1]!
  if (managed.kind !== 'managed') throw Error()
  Object.assign(managed.files[0]!, change)
  expect(isHandoffInput(input)).toBe(false)
})
