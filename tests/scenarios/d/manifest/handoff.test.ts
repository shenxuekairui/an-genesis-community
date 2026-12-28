import { expect, test, vi } from 'vitest'
import type { HandoffInput } from '../../../../contracts/handoff-input.ts'
import { renderHandoff } from '../../../../modules/render/handoff/index.ts'

const documents = ['README.md', 'run.md', 'template.md', 'sources.md', 'runs.csv', 'workflow.json']
const roots = [...documents, 'manifest.json']
const f1 = { code: 'S-1', version: 3 }, f2 = { code: 'S-2', version: 1 }
const item = { code: 'S-3', version: 1 }, revised = { code: 'S-3', version: 2 }
const text = { code: 'S-4', version: 1 }

function example(): HandoffInput {
  const occurred = { precision: 'unknown' as const, localDate: null }
  const result = { code: 'A-1', label: '复核', body: '取空白对照', runs: ['L-1'], measurements: ['M-1', 'M-2'] }
  return {
    format: 'an-genesis-handoff-input', version: 1,
    process: {
      scope: 'workflow', code: 'WF-1', version: 7, asOf: '2026-12-12T12:01:09Z',
      title: '合成实验', question: '对照是否有变化？', gaps: ['复测待补'], todos: ['核对外部位置'], distinctRunCount: 1,
      records: [{
        code: 'E-1', version: 3, kind: 'experiment', execution: 'ended', occurred,
        body: '保留原始记录', sections: { interpretation: '初步判断' },
        evidence: [{ ...f1, status: 'external', location: 'F1' }, { ...item, status: 'unselected' }],
        events: [{ kind: 'return', occurred, body: '核对后补充', evidence: [
          { ...f2, status: 'external', location: 'F2' }, { ...text, status: 'text', excerpt: '允许的摘录' },
        ] }],
      }, {
        code: 'R-2', version: 1, kind: 'observation', execution: 'draft', occurred,
        body: '', sections: {}, events: [], evidence: [],
      }],
      steps: [
        { action: '取样', state: 'done', records: ['E-1'], input: '合成材料', output: '样本' },
        { action: '复查', state: 'done', records: ['E-1', 'R-2'], parameters: '0.20 mL',
          decision: '修订体积', reason: '按回传记录核实', next: '保留旧版' },
        { action: '复测', state: 'planned', records: [], next: '检查基线' },
      ],
    },
    graph: [{ dependsOn: [], outputs: ['样本'] }, { dependsOn: [1], inputs: ['样本'] },
      { dependsOn: [1], retryOf: 2, optional: true }],
    runs: [{ code: 'L-1', records: ['E-1'] }],
    measurements: [
      { code: 'M-1', record: 'E-1', run: 'L-1', label: '浓度', sources: [item, revised],
        readings: [{ label: '浓度', timepoint: '0 min', raw: '0.00', unit: 'mg/L', status: 'quantified' }] },
      { code: 'M-2', record: 'R-2', label: '独立观察', sources: [f1], readings: [{ label: '对照', status: 'not_detected' }] },
    ],
    analyses: [{ ...result, version: 1, selected: false, readings: [{ label: '结果', status: 'pending' }] },
      { ...result, version: 2, selected: true, readings: [{ label: '结果', status: 'below_loq' }] }],
    sources: [
      { ...f1, kind: 'external' }, { ...text, kind: 'text' },
      { ...item, kind: 'managed', files: [
        { name: 'fid', status: 'missing' },
        { name: 'fid', status: 'included', path: 'files/000001.bin', bytes: 21, sha256: 'a'.repeat(64) },
      ] },
      { ...f2, kind: 'external' },
      { ...revised, kind: 'managed', files: [
        { name: 'fid', status: 'unselected' },
        { name: 'fid', status: 'included', path: 'files/000002.bin', bytes: 12, sha256: 'b'.repeat(64) },
      ] },
    ],
  }
}

test('one fixed workflow retains reasons, reuse, raw readings and all analysis versions without inventing a method', () => {
  const input = example()
  const original = structuredClone(input)
  const plan = renderHandoff(input)
  expect(input).toStrictEqual(original)
  expect(renderHandoff(input)).toStrictEqual(plan)
  const { asOf, steps, ...execution } = original.process
  const parsed = JSON.parse(plan.workflowJson)
  expect(parsed).toStrictEqual({
    format: 'eln-handoff', formatVersion: 1, asOf, method: null, execution,
    steps: steps.map((row, i) => ({ order: i + 1, ...row, ...original.graph![i] })),
    decisions: [
      { step: 2, decision: '修订体积', reason: '按回传记录核实', next: '保留旧版' },
      { step: 3, next: '检查基线' },
    ],
    runs: original.runs, measurements: original.measurements, analyses: original.analyses,
    sources: original.sources, externalFiles: [{ ...f1, status: 'external' }, { ...f2, status: 'external' }],
  })
  expect(plan.workflowJson).toBe(JSON.stringify(parsed, null, 2) + '\n')
  input.process.records[0]!.body = 'LATER-PRIVATE'
  input.sources.length = 0
  expect(plan).toStrictEqual(renderHandoff(original))
})

test('manifest counts slots within a source version and paths across the package only for included bytes', () => {
  const input = example()
  const { paths, manifestDraft } = renderHandoff(input)
  expect(paths).toStrictEqual([...roots, 'files/000001.bin', 'files/000002.bin'])
  expect(manifestDraft).toStrictEqual({
    format: 'eln-handoff-manifest', formatVersion: 1, asOf: input.process.asOf, entries: [
      ...documents.map(path => ({ path, status: 'included' })),
      { ...f1, status: 'external' },
      { ...item, slot: 1, name: 'fid', status: 'missing' },
      { ...item, slot: 2, name: 'fid', status: 'included', path: 'files/000001.bin', bytes: 21, sha256: 'a'.repeat(64) },
      { ...f2, status: 'external' },
      { ...revised, slot: 1, name: 'fid', status: 'unselected' },
      { ...revised, slot: 2, name: 'fid', status: 'included', path: 'files/000002.bin', bytes: 12, sha256: 'b'.repeat(64) },
    ],
  })
})

test('external F1/F2 are references only, even with a method and without an execution graph', () => {
  const input = example()
  delete input.graph
  input.method = { scope: 'method', execution: 'planned', version: 4, title: '核对空白',
    steps: [{ action: '记录浓度', inputs: [], outputs: [], optional: false, dependsOn: [],
      fields: [{ label: '体积', unit: 'mL', proposed: { role: 'planned', value: '0.10' } }] }] }
  input.sources = input.sources.filter(s => s.kind === 'external')
  const record = input.process.records[0]!
  record.evidence = record.evidence.slice(0, 1)
  record.events[0]!.evidence = record.events[0]!.evidence.slice(0, 1)
  input.measurements[0]!.sources = [f2]
  const { paths, workflowJson, manifestDraft } = renderHandoff(input)
  expect(paths).toStrictEqual(roots)
  const expected = [{ ...f1, status: 'external' }, { ...f2, status: 'external' }]
  expect(manifestDraft.entries.slice(documents.length)).toStrictEqual(expected)
  const parsed = JSON.parse(workflowJson)
  expect(parsed.externalFiles).toStrictEqual(expected)
  expect(parsed.sources).toStrictEqual(input.sources)
  expect(parsed.method).toStrictEqual(input.method)
  expect(parsed.steps).toEqual(input.process.steps.map((step, i) => ({ order: i + 1, ...step })))
  expect(workflowJson).not.toContain('files/')
})

const invalid: [string, (input: HandoffInput) => void][] = [
  ['private column', input => Object.assign(input.process.records[0]!, { accountId: 'PRIVATE' })],
  ['hidden analysis metadata', input => Object.assign(input.analyses[1]!, { privateNote: 'PRIVATE' })],
  ['private file on external reference', input => Object.assign(input.sources[0]!, { path: 'files/000003.bin' })],
  ['unreferenced version', input => input.sources.push({ ...f1, version: 4, kind: 'external' })],
  ['wrong version', input => input.sources[2]!.version++],
  ['unknown source role', input => Object.assign(input.sources[1]!, { kind: 'unknown' })],
  ['unresolved step', input => input.process.steps[0]!.records.push('E-99')],
  ['graph cycle', input => input.graph![0]!.dependsOn.push(2)],
  ['wrong run', input => { input.measurements[0]!.run = 'L-99' }],
  ['two selected analysis versions', input => { input.analyses[0]!.selected = true }],
  ['missing analysis measurement', input => input.measurements.pop()],
  ['method with history', input => Object.assign(input, { method: {
    scope: 'method', execution: 'planned', version: 1, title: '读取/mnt/instrument/raw/fid',
    steps: [{ action: '取样', inputs: [], outputs: [], optional: false, dependsOn: [], fields: [] }],
  } })],
]
test.each(invalid)('rejects %s without returning a partial draft', (_, change) => {
  const input = example()
  change(input)
  expect(() => renderHandoff(input)).toThrow(/^INVALID_HANDOFF_INPUT$/)
})

test.each([
  { path: '../README.md' }, { path: 'C:/PRIVATE' }, { path: 'files/000001.bin' },
  { path: 'files/000003.bin' }, { path: 'files/000002.bin\n' }, { name: '../fid' }, { name: 'sub\\fid' },
  { status: 'unselected' }, { status: 'missing' }, { status: 'unknown' }, { bytes: -1 }, { sha256: 'xyz' },
])('rejects invalid attachment %o', change => {
  const input = example()
  const managed = input.sources[4]!
  if (managed.kind !== 'managed') throw Error()
  Object.assign(managed.files[1]!, change)
  expect(() => renderHandoff(input)).toThrow(/^INVALID_HANDOFF_INPUT$/)
})

test('does not evaluate getters, serialization hooks or hidden array properties', () => {
  const getter = vi.fn(() => 'PRIVATE')
  const input = example()
  Object.defineProperty(input.process, 'title', { enumerable: true, get: getter })
  expect(() => renderHandoff(input)).toThrow(/^INVALID_HANDOFF_INPUT$/)
  const other = example()
  Object.defineProperty(other.measurements[0]!, 'toJSON', { value: getter })
  expect(() => renderHandoff(other)).toThrow(/^INVALID_HANDOFF_INPUT$/)
  const third = example()
  Object.defineProperty(third.sources, 'private', { value: 'PRIVATE' })
  expect(() => renderHandoff(third)).toThrow(/^INVALID_HANDOFF_INPUT$/)
  expect(getter).not.toHaveBeenCalled()
})
