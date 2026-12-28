// Independent B02/A13 gate. Run with node tests/core/lineage-audit.ts.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { RecordDetail } from '../../contracts/records.ts'
import type { SampleCommand, SampleState } from '../../contracts/samples.ts'
import { planSamples } from '../../server/src/lineage/samples.ts'
import { prepareInventory, type Inventory } from '../../server/src/recovery/recovery-inventory.ts'
import { buildRestoreEvidence } from '../../server/src/recovery/restore-evidence.ts'
import { reconcileRestoreEvidence } from '../inspect/restore/index.ts'

const authorId = randomUUID(), operator = randomUUID(), sourceId = randomUUID()
const committedAt = '2026-12-24T11:20:00.123456Z'
const createdAt = '2026-12-24T11:20:00.123Z'
const run = { recordId: randomUUID(), revisionId: randomUUID(), version: 1, runId: randomUUID() }
const head: RecordDetail = {
  ...run, kind: 'experiment', execution: 'ended', filing: 'unfiled', createdAt, modifiedAt: createdAt,
  occurred: { precision: 'unknown', localDate: null }, events: [], relatedIds: [], mergedIds: [],
  mergedInto: null, sections: {}, sourceRefs: [{ sourceId, version: 2 }], body: '合成运行 E-018',
}

const heads = new Map<string, SampleState>()
const sampleEvents: NonNullable<Inventory['sampleEvents']> = []
function append(command: SampleCommand) {
  const snapshot = planSamples(command, heads)
  for (const state of snapshot.outputs) heads.set(state.sampleId, state)
  sampleEvents.push({ snapshot, authorId, operationId: randomUUID(), committedAt })
  const { sampleId, version } = snapshot.outputs[0]!
  return { sampleId, version }
}
const initial = append({ action: 'create', value: { label: '母样', state: '初始' } })
const parent = append({ action: 'transfer', base: initial, reason: '转移', value: { label: '母样', state: '分装时' } })
const sample = append({ action: 'split', parent, children: [
  { label: '同名', state: '取用' }, { label: '同名', state: '留存' },
] })
append({ action: 'consume', base: sample, reason: '已完成', confirmed: true })
const useEventId = randomUUID(), measurementId = randomUUID()
const analysisId = randomUUID()
const analysis = { action: 'revise' as const, analysisId, inputs: { measurementIds: [measurementId], runs: [run] },
  label: '分析', readings: [], body: 'PRIVATE_ANALYSIS' }
const input: Inventory = {
  analysisEvents: [
    { authorId, operationId: randomUUID(), committedAt,
      snapshot: { ...analysis, baseSequence: 0, sequence: 1, version: 1 } },
    { authorId, operationId: randomUUID(), committedAt,
      snapshot: { ...analysis, body: '重新处理', baseSequence: 1, sequence: 2, version: 2 } },
    { authorId: operator, operationId: randomUUID(), committedAt, snapshot: {
      action: 'select', analysisId, baseSequence: 2, sequence: 3, version: 1, reason: 'PRIVATE_REASON',
    } },
  ],
  folders: [], workflows: [], sampleEvents,
  sources: {
    heads: [{ sourceId, version: 2, createdAt: committedAt }], files: [],
    versions: [1, 2].map(version => ({ authorId, detail: {
      sourceId, version, parentVersion: version === 1 ? null : 1, files: [], createdAt: committedAt,
      source: { kind: 'text', text: 'PRIVATE_SOURCE_' + version }, note: null,
    } })),
  },
  records: { heads: [head], revisions: [{
    action: 'create', authorId, operationId: randomUUID(), snapshot: head, createdAt: committedAt,
    evidence: [], reason: null, undoes: null, restores: null,
  }] },
  runSamples: [{ authorId: operator, operationId: randomUUID(), committedAt,
    snapshot: { role: 'input', run, sample, eventId: useEventId } }],
  measurements: [{ authorId: operator, operationId: randomUUID(), committedAt, snapshot: {
    measurementId, label: 'L-18', record: run, sample: { ...sample, useEventId },
    assets: [{ sourceId, version: 2, role: 'original' }],
    readings: [{ label: '电压', status: 'quantified', raw: '0.00', unit: 'mV' },
      { label: '复测', status: 'not_detected' }],
  } }],
}

const { mapped, plan } = prepareInventory(input, new Map())
const evidence = buildRestoreEvidence(plan, input, mapped, [])
const intact = reconcileRestoreEvidence(evidence)
assert.equal(intact.ok, true, JSON.stringify([intact.validationIssues, intact.discrepancies]))
for (const secret of ['PRIVATE_SOURCE_', 'PRIVATE_REASON', 'PRIVATE_ANALYSIS', analysisId, useEventId, measurementId, operator, authorId, sample.sampleId]) {
  assert.ok(!JSON.stringify(evidence).includes(secret))
}
const child = plan.before('sample', sample.sampleId)
const experiment = plan.before('run', run.runId)
const measurement = plan.before('measurement', measurementId)
const processed = plan.before('analysis', analysisId)
const mother = plan.before('sample', parent.sampleId)
for (const side of [evidence.before, evidence.after]) {
  const endpoint = (ref: string) => ({ alias: side.objects.find(row => row.ref === ref)!.alias, version: 1 })
  const from = endpoint(measurement.ref)
  const dependencies = side.links.filter(link => link.from.alias === from.alias && link.relation === 'dependency')
  assert.deepEqual(dependencies.toSorted((a, b) => a.position - b.position), [
    { from, to: endpoint(child.ref), relation: 'dependency', position: 0 },
    { from, to: endpoint(experiment.ref), relation: 'dependency', position: 1 },
  ])
  assert.deepEqual(side.links.filter(link => link.relation === 'execution'), [
    { from: endpoint(plan.before('record', run.recordId).ref), to: endpoint(experiment.ref),
      relation: 'execution', position: 0 },
  ])
}

// Tamper with the target inventory, then rebuild both projections. All substitutions
// refer to existing identities and versions, so dangling references alone cannot catch them.
const faults: [string, string, number, boolean, (after: Inventory) => void][] = [
  ['state before consumption', child.ref, 1, false, after => {
    after.sampleEvents![2]!.snapshot.outputs[0]!.state = '留存'
  }],
  ['choice of version', processed.ref, 1, true, after => {
    after.analysisEvents![2]!.snapshot.version = 2
  }],
  ['selection reason', processed.ref, 1, false, after => {
    const decision = after.analysisEvents![2]!.snapshot
    assert.equal(decision.action, 'select')
    decision.reason = '更换理由'
  }],
  ['reanalysis content', processed.ref, 2, false, after => {
    const result = after.analysisEvents![1]!.snapshot
    assert.equal(result.action, 'revise')
    result.body = '后改结果'
  }],
  ['parent version', child.ref, 1, true, after => {
    const command = after.sampleEvents![2]!.snapshot.command
    assert.equal(command.action, 'split')
    command.parent.version = 1
  }],
  ['historic time', mother.ref, 2, false, after => {
    after.sampleEvents![1]!.committedAt = '2026-12-24T11:20:00.123457Z'
  }],
  ['use role', experiment.ref, 1, true, after => { after.runSamples![0]!.snapshot.role = 'output' }],
  ['use version', experiment.ref, 1, true, after => { after.runSamples![0]!.snapshot.sample.version = 2 }],
  ['use event', measurement.ref, 1, false, after => {
    after.measurements![0]!.snapshot.sample!.useEventId = after.sampleEvents![2]!.snapshot.eventId
  }],
  ['reading precision', measurement.ref, 1, false, after => {
    const reading = after.measurements![0]!.snapshot.readings[0]!
    assert.equal(reading.status, 'quantified')
    reading.raw = '0'
  }],
  ['reading status', measurement.ref, 1, false, after => {
    after.measurements![0]!.snapshot.readings[1] = { label: '复测', status: 'pending' }
  }],
  ['asset version', measurement.ref, 1, true, after => { after.measurements![0]!.snapshot.assets[0]!.version = 1 }],
  ['asset role', measurement.ref, 1, false, after => { after.measurements![0]!.snapshot.assets[0]!.role = 'station' }],
  ['author', measurement.ref, 1, true, after => { after.measurements![0]!.authorId = plan.remap('actor', authorId) }],
]
for (const [name, ref, version, linksChanged, corrupt] of faults) {
  const altered = structuredClone(mapped)
  corrupt(altered)
  const result = reconcileRestoreEvidence(buildRestoreEvidence(plan, input, altered, []))
  assert.equal(result.ok, false, name)
  assert.equal(result.status, 'discrepancy', name)
  const matches = result.discrepancies.filter(issue => issue.ref === ref)
  assert.ok(matches.some(issue => issue.code === 'OBJECT_VERSION_DIGEST_MISMATCH' &&
    issue.path.endsWith('.versions[' + (version - 1) + '].sha256')), name)
  if (linksChanged) {
    assert.ok(matches.some(issue => issue.code === 'LINK_MISSING_AFTER'), name)
    assert.ok(matches.some(issue => issue.code === 'LINK_UNEXPECTED_AFTER'), name)
  }
}

const swapped = structuredClone(evidence)
const a = swapped.mapping.find(row => row.ref === plan.before('actor', authorId).ref)!
const b = swapped.mapping.find(row => row.ref === plan.before('actor', operator).ref)!
const previous = a.after
a.after = b.after
b.after = previous
const result = reconcileRestoreEvidence(swapped)
assert.equal(result.ok, false)
assert.equal(result.status, 'discrepancy')
for (const row of [a, b]) assert.ok(result.discrepancies.some(issue =>
  issue.code === 'MAPPING_ALIAS_MISMATCH' && issue.ref === row.ref && issue.side === 'after'))
console.log('B02/A13 samples, uses, measurements and analyses passed, including', faults.length + 1, 'independent mutations')
