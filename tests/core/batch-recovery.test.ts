import { randomUUID } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import { expect, test } from 'vitest'
import { id } from '../../contracts/identity.ts'
import type { Measurement } from '../../contracts/measurements.ts'
import type { RecordDetail } from '../../contracts/records.ts'
import type { SampleUse } from '../../contracts/run-samples.ts'
import type { SampleCommand, SampleState } from '../../contracts/samples.ts'
import { planSamples } from '../../server/src/lineage/samples.ts'
import { prepareInventory, type Inventory } from '../../server/src/recovery/recovery-inventory.ts'
import { buildRestoreEvidence } from '../../server/src/recovery/restore-evidence.ts'
import { requireMatchingVersions } from '../../server/src/recovery/restore-probe.ts'
import { reconcileRestoreEvidence } from '../inspect/restore/index.ts'

type BatchRow = { rowId: string, targetId: string, childOperationId: string, useEventId?: string }
type Batch = {
  batchId: string
  rowKind: 'run' | 'sample' | 'reading'
  readingRun?: SampleUse['run']
  groups: { operationId: string, rowCount: number, rows: BatchRow[] }[]
}
type BatchInventory = Inventory & { batches: Batch[] }

const authorId = randomUUID()
const committedAt = '2026-12-24T11:20:00.123456Z'

function experiment() {
  const pin = { recordId: randomUUID(), revisionId: randomUUID(), version: 1, runId: randomUUID() }
  const createdAt = '2026-12-24T11:20:00.123Z'
  const head: RecordDetail = {
    ...pin, kind: 'experiment', execution: 'running', filing: 'unfiled', createdAt, modifiedAt: createdAt,
    occurred: { precision: 'unknown', localDate: null }, events: [], relatedIds: [], mergedIds: [],
    mergedInto: null, sections: {}, sourceRefs: [], body: '合成运行',
  }
  const revision = {
    action: 'create', authorId, operationId: randomUUID(), snapshot: head, createdAt: committedAt,
    evidence: [], reason: null, undoes: null, restores: null,
  }
  return { pin, head, revision }
}

function group(...rows: BatchRow[]) {
  return { operationId: randomUUID(), rowCount: rows.length, rows }
}

function runSamplesFixture() {
  const a = experiment(), b = experiment()
  const later = { ...a.pin, version: 2, revisionId: randomUUID() }
  const head = { ...a.head, ...later, body: '后续订正' }
  const edit = { ...a.revision, action: 'edit', operationId: randomUUID(), snapshot: head }
  const heads = new Map<string, SampleState>()
  function append(command: SampleCommand) {
    const snapshot = planSamples(command, heads)
    for (const state of snapshot.outputs) heads.set(state.sampleId, state)
    return { authorId, operationId: randomUUID(), committedAt, snapshot }
  }
  const first = append({ action: 'create', value: { label: '同名', state: '取用时' } })
  const second = append({ action: 'create', value: { label: '同名', state: '对照' } })
  const sampleId = first.snapshot.outputs[0]!.sampleId
  const moved = append({ action: 'transfer', base: { sampleId, version: 1 },
    value: { label: '同名', state: '已转移' }, reason: '转移' })
  const split = append({ action: 'split', parent: { sampleId, version: 2 },
    children: [{ label: '同名', state: '分装' }] })
  const use = (run: SampleUse['run'], role: SampleUse['role'], version = 1) => ({
    authorId, operationId: randomUUID(), committedAt,
    snapshot: { eventId: randomUUID(), run, role, sample: { sampleId, version } },
  })
  const original = use(a.pin, 'input')
  const batches: Batch[] = [
    { batchId: randomUUID(), rowKind: 'run', groups: [group(
      { rowId: randomUUID(), targetId: a.pin.runId, childOperationId: a.revision.operationId,
        useEventId: original.snapshot.eventId },
      { rowId: randomUUID(), targetId: b.pin.runId, childOperationId: b.revision.operationId },
    )] },
    { batchId: randomUUID(), rowKind: 'sample', groups: [first, second].map(row =>
      group({ rowId: randomUUID(), targetId: row.snapshot.outputs[0]!.sampleId, childOperationId: row.operationId })) },
  ]
  return {
    sources: { heads: [], versions: [], files: [] }, folders: [], workflows: [],
    records: { heads: [head, b.head], revisions: [a.revision, edit, b.revision] },
    sampleEvents: [first, second, moved, split],
    runSamples: [original, use(a.pin, 'output'), use(later, 'input', 2), use(b.pin, 'input')],
    batches,
  } satisfies BatchInventory
}

type Readings = BatchInventory & { measurements: NonNullable<Inventory['measurements']> }

function readingFixture(): Readings {
  const { pin, head, revision } = experiment()
  const modifiedAt = new Date(Date.parse(head.modifiedAt) + 1).toISOString()
  const latest = { ...head, version: 2, revisionId: randomUUID(), modifiedAt, body: '合成运行更正' }
  const edit = { ...revision, action: 'edit', operationId: randomUUID(),
    createdAt: modifiedAt.replace(/Z$/, '000Z'), snapshot: structuredClone(latest) }
  const measurement = (label: string, raw: string) => {
    const snapshot: Measurement = {
      measurementId: randomUUID(), record: { ...pin }, label, assets: [],
      readings: [{ label, status: 'quantified', raw, unit: 'mV' }],
    }
    return { authorId, operationId: randomUUID(), committedAt, snapshot }
  }
  const measurements = [measurement('甲', '0.00'), measurement('乙', '−1.50'), measurement('丙', '2.10')]
  const [a, b, c] = measurements.map(({ operationId, snapshot }) => ({
    rowId: randomUUID(), targetId: snapshot.measurementId, childOperationId: operationId,
  }))
  return {
    sources: { heads: [], versions: [], files: [] }, folders: [], workflows: [],
    records: { heads: [latest], revisions: [revision, edit] }, measurements,
    batches: [{ batchId: randomUUID(), rowKind: 'reading', readingRun: { ...pin },
      groups: [group(c!, a!), group(b!)] }],
  }
}

function history({ batches: _, ...input }: BatchInventory): Inventory {
  return input
}

function sampleLimitFixture() {
  const sampleEvents = Array.from({ length: 5001 }, () => ({
    authorId, committedAt, operationId: randomUUID(),
    snapshot: planSamples({ action: 'create', value: { label: '合成', state: '就绪' } }, new Map()),
  }))
  const rows = sampleEvents.map(({ operationId, snapshot }) => ({
    rowId: randomUUID(), targetId: snapshot.outputs[0]!.sampleId, childOperationId: operationId,
  }))
  const groups = [group(...rows.slice(0, 5000)), group(rows[5000]!)]
  return {
    sources: { heads: [], versions: [], files: [] }, folders: [], workflows: [],
    records: { heads: [], revisions: [] }, sampleEvents,
    batches: [{ batchId: randomUUID(), rowKind: 'sample', groups }],
  } satisfies BatchInventory
}

// All of these variants must still be valid K7 histories when the batch membership is omitted.
const readingFaults: [string, (input: Readings) => void][] = [
  ['missing anchor', d => { delete d.batches[0]!.readingRun }],
  ['other record', d => { d.batches[0]!.readingRun!.recordId = randomUUID() }],
  ['other revision', d => { d.batches[0]!.readingRun!.revisionId = d.records.heads[0]!.revisionId }],
  ['other run', d => { d.batches[0]!.readingRun!.runId = randomUUID() }],
  ['one measurement on another valid experiment at v1', d => {
    const other = experiment()
    d.records.heads.push(other.head)
    d.records.revisions.push(other.revision)
    d.measurements[1]!.snapshot.record = other.pin
  }],
  ['one measurement on v2', d => {
    d.measurements[0]!.snapshot.record = {
      ...d.batches[0]!.readingRun!, version: 2, revisionId: d.records.heads[0]!.revisionId,
    }
  }],
  ['anchor and every measurement on v2', d => {
    const pin = d.batches[0]!.readingRun!
    pin.version = 2
    pin.revisionId = d.records.heads[0]!.revisionId
    for (const row of d.measurements) row.snapshot.record = { ...pin }
  }],
  ['plan execution', d => {
    for (const row of d.records.revisions) row.snapshot.kind = 'plan'
    d.records.heads[0]!.kind = 'plan'
  }],
  ['swapped measurement operations', d => {
    const [a, b] = d.measurements
    const operation = a!.operationId
    a!.operationId = b!.operationId
    b!.operationId = operation
  }],
  ['different label', d => { d.measurements[0]!.snapshot.label = '另一读数' }],
  ['multiple readings', d => { d.measurements[0]!.snapshot.readings.push(...d.measurements[1]!.snapshot.readings) }],
  ['original asset on the exact revision', d => {
    const pin = { sourceId: randomUUID(), version: 1 }
    const head = { ...pin, createdAt: committedAt }
    d.sources.heads.push(head)
    d.sources.versions.push({ authorId, detail: { ...head, parentVersion: null,
      source: { kind: 'text', text: '合成原文' }, note: null, files: [] } })
    d.records.revisions[0]!.snapshot.sourceRefs = [pin]
    d.measurements[0]!.snapshot.assets = [{ ...pin, role: 'original' }]
  }],
  ['use on reading row', d => { d.batches[0]!.groups[0]!.rows[0]!.useEventId = randomUUID() }],
  ['anchor also claimed as a run row', d => {
    const targetId = d.batches[0]!.readingRun!.runId
    const childOperationId = d.records.revisions[0]!.operationId
    const row = { rowId: randomUUID(), targetId, childOperationId }
    d.batches.push({ batchId: randomUUID(), rowKind: 'run', groups: [group(row)] })
  }],
]

// All substituted operations, uses and target versions below exist in the same inventory.
const runSampleFaults: [string, (data: ReturnType<typeof runSamplesFixture>, run: BatchRow, sample: BatchRow) => void][] = [
  ['output use', (d, run) => { run.useEventId = d.runSamples[1]!.snapshot.eventId }],
  ['later run revision', (d, run) => { run.useEventId = d.runSamples[2]!.snapshot.eventId }],
  ['another run', (d, run) => { run.useEventId = d.runSamples[3]!.snapshot.eventId }],
  ['input operation as child', (d, run) => { run.childOperationId = d.runSamples[0]!.operationId }],
  ['record instead of run', (d, run) => { run.targetId = d.records.heads[0]!.recordId }],
  ['edit instead of create', (d, run) => { run.childOperationId = d.records.revisions[1]!.operationId }],
  ['transfer instead of create', (d, _, sample) => { sample.childOperationId = d.sampleEvents[2]!.operationId }],
  ['split output at v1', (d, _, sample) => {
    const split = d.sampleEvents[3]!
    sample.targetId = split.snapshot.outputs[0]!.sampleId
    sample.childOperationId = split.operationId
  }],
  ['use on a sample row', (d, _, sample) => { sample.useEventId = d.runSamples[0]!.snapshot.eventId }],
  ['group reuses a use operation', d => { d.batches[0]!.groups[0]!.operationId = d.runSamples[0]!.operationId }],
  ['same row across groups', (d, _, sample) => { d.batches[1]!.groups[1]!.rows[0]!.rowId = sample.rowId }],
  ['same target across batches', (d, _, sample) => {
    d.batches.push({ batchId: randomUUID(), rowKind: 'sample', groups: [group({ ...sample, rowId: randomUUID() })] })
  }],
]

function reject(input: BatchInventory) {
  expect(() => prepareInventory(input, new Map())).toThrow(/^INVALID_RECOVERY_INVENTORY$/)
}

test.each([runSamplesFixture, readingFixture])('batch creation cannot supply later-only fields to K7 (%#)', fixture => {
  for (const change of [{ sections: { result: '未录入' } }, { filing: 'archived' },
    { occurred: { precision: 'day', localDate: '2026-12-21' } }]) {
    const data = fixture()
    // A later edit can add a result, but cannot erase a section that
    // already existed. Keep that edit valid in both histories.
    for (const s of [data.records.heads[0]!, data.records.revisions[1]!.snapshot]) {
      s.sections = { result: '后续补录' }
    }
    expect(() => prepareInventory(data, new Map())).not.toThrow()
    const original = data.records.revisions[0]!.snapshot
    Object.assign(original, change)
    expect(data.records.heads[0]!.version).toBe(2)
    expect(() => prepareInventory(history(data), new Map())).not.toThrow()
    reject(data)
  }
})

test.each(runSampleFaults)('rejects run or sample ownership with %s', (_, change) => {
  const input = runSamplesFixture()
  change(input, input.batches[0]!.groups[0]!.rows[0]!, input.batches[1]!.groups[0]!.rows[0]!)
  reject(input)
})

test.each(readingFaults)('rejects reading ownership with %s', (_, change) => {
  const input = readingFixture()
  change(input)
  expect(() => prepareInventory(history(input), new Map())).not.toThrow()
  reject(input)
  if (input.batches.length > 1) reject({ ...input, batches: input.batches.toReversed() })
})

test('sample creations follow append order with gaps allowed only between groups', () => {
  const input = runSamplesFixture()
  const sample = input.batches[1]!
  const rows = sample.groups.flatMap(g => g.rows)
  sample.groups.reverse()
  reject(input)
  sample.groups = [group(...rows)]
  restore(input)
  sample.groups[0]!.rows.reverse()
  reject(input)

  // All three events have the same timestamp. The unrelated creation can
  // occur between two submissions but cannot interrupt an atomic group.
  input.sampleEvents.splice(1, 0, runSamplesFixture().sampleEvents[0]!)
  sample.groups = rows.map(row => group(row))
  restore(input)
  sample.groups = [group(...rows)]
  reject(input)
})

test('runs may share one sample version or advance between groups, never within a group or backwards', () => {
  const input = runSamplesFixture()
  const run = input.batches[0]!
  const [first, second] = run.groups[0]!.rows
  const use = input.runSamples[3]!.snapshot
  second!.useEventId = use.eventId
  restore(input)
  use.sample.version = 2
  expect(() => prepareInventory(history(input), new Map())).not.toThrow()
  reject(input)
  run.groups = [group(first!), group(second!)]
  restore(input)
  run.groups.reverse()
  reject(input)
})

test('reading pins must coexist even when different sample IDs and equal timestamps hide a transfer', () => {
  const input = readingFixture()
  const { sampleEvents } = runSamplesFixture()
  input.sampleEvents = sampleEvents
  function pin(index: number) {
    const { sampleId, version } = sampleEvents[index]!.snapshot.outputs[0]!
    return { sampleId, version }
  }
  // First group: measurements 2 and 0. Second group: measurement 1.
  input.measurements[2]!.snapshot.sample = pin(0)
  input.measurements[0]!.snapshot.sample = pin(1)
  input.measurements[1]!.snapshot.sample = pin(2)
  restore(input)
  // The split child appeared only after its parent moved from v1 to v2.
  input.measurements[0]!.snapshot.sample = pin(3)
  expect(() => prepareInventory(history(input), new Map())).not.toThrow()
  reject(input)
  input.batches[0]!.groups[0]!.rows.reverse()
  reject(input)
  input.measurements[2]!.snapshot.sample = pin(2)
  restore(input)
})

test('consumption ends availability without invalidating a prior group', () => {
  const input = readingFixture()
  const { sampleEvents } = runSamplesFixture()
  const state = sampleEvents[1]!.snapshot.outputs[0]!
  const base = { sampleId: state.sampleId, version: 1 }
  const snapshot = planSamples({ action: 'consume', base, confirmed: true, reason: '合成消耗' },
    new Map([[state.sampleId, state]]))
  sampleEvents.splice(2, 0, { authorId, operationId: randomUUID(), committedAt, snapshot })
  input.sampleEvents = sampleEvents
  input.measurements[2]!.snapshot.sample = base
  input.measurements[1]!.snapshot.sample = { sampleId: sampleEvents[3]!.snapshot.outputs[0]!.sampleId, version: 2 }
  restore(input)
  input.batches[0]!.groups.reverse()
  expect(() => prepareInventory(history(input), new Map())).not.toThrow()
  reject(input)
})

test('legacy inventories reconcile without inventing batches, but an explicit empty array is invalid', () => {
  for (const input of [history(runSamplesFixture()), history(readingFixture())]) {
    const { plan, mapped } = prepareInventory(input, new Map())
    expect(mapped).not.toHaveProperty('batches')
    expect(reconcileRestoreEvidence(buildRestoreEvidence(plan, input, structuredClone(mapped), [])))
      .toMatchObject({ status: 'reconciled', ok: true, discrepancies: [] })
    reject({ ...input, batches: [] })
  }
})

test('requires distinct group operations outside the domain histories, UUIDs and exact nonempty counts', () => {
  const input = runSamplesFixture()
  const [run, sample] = input.batches
  const first = run!.groups[0]!
  for (const operationId of [
    'not-a-uuid', sample!.groups[0]!.operationId, input.records.revisions[0]!.operationId,
    input.sampleEvents[2]!.operationId,
  ]) reject({ ...input, batches: [{ ...run!, groups: [{ ...first, operationId }] }, sample!] })
  for (const groups of [
    [], [group()], [{ ...first, rowCount: 1 }],
    [{ ...first, rows: [{ ...first.rows[0]!, rowId: 'local-row' }, first.rows[1]!] }],
  ]) reject({ ...input, batches: [{ ...run!, groups }] })
  reject({ ...input, batches: [{ ...run!, batchId: 'local-batch' }] })
  reject({ ...input, batches: [{ ...run!, batchId: sample!.batchId }, sample!] })
  reject({ ...input, batches: [{ ...run!, readingRun: input.runSamples[0]!.snapshot.run }] })
  const readings = readingFixture()
  readings.batches[0]!.groups[1]!.operationId = readings.measurements[0]!.operationId
  reject(readings)
})

test('the 5000-row limit applies per group even when every target is a distinct valid creation', () => {
  const input = sampleLimitFixture()
  const result = prepareInventory(input, new Map()).mapped as BatchInventory
  expect(result.batches[0]!.groups.map(g => [g.rowCount, g.rows.length])).toEqual([[5000, 5000], [1, 1]])
  const batch = input.batches[0]!
  const combined = group(...batch.groups.flatMap(g => g.rows))
  reject({ ...input, batches: [{ ...batch, groups: [combined] }] })
})

function restore(input: BatchInventory) {
  const { mapped, plan } = prepareInventory(input, new Map())
  const after = structuredClone(mapped) as BatchInventory
  expect(after.batches).toHaveLength(input.batches.length)
  return { plan, after }
}

test('remaps every target, creation and input event in group and row order with fresh private IDs', () => {
  for (const input of [runSamplesFixture(), readingFixture()]) {
    const { plan, after } = restore(input)
    const reserved = JSON.stringify([input, history(after)])
    const minted = new Set<string>()
    function fresh(value: string) {
      expect(Check(id, value)).toBe(true)
      expect(reserved).not.toContain(value)
      expect(minted.has(value)).toBe(false)
      minted.add(value)
      return value
    }
    for (const { rowKind, groups, readingRun: run } of input.batches) {
      const target = after.batches.find(b => b.rowKind === rowKind)!
      const kind = rowKind === 'reading' ? 'measurement' : rowKind
      // Batch and row IDs have no public alias. The independent comparison below
      // also swaps just those IDs while preserving all domain records.
      expect(target).toStrictEqual({
        batchId: fresh(target.batchId), rowKind,
        ...(run && { readingRun: { recordId: plan.remap('record', run.recordId), version: 1,
          revisionId: plan.remap('revision', run.revisionId), runId: plan.remap('run', run.runId) } }),
        groups: groups.map(({ rows, rowCount }, i) => ({
          operationId: fresh(target.groups[i]!.operationId), rowCount,
          rows: rows.map(({ targetId, childOperationId, useEventId }, j) => ({
            rowId: fresh(target.groups[i]!.rows[j]!.rowId), targetId: plan.remap(kind, targetId),
            childOperationId: plan.privateId('operation', childOperationId),
            ...(useEventId && { useEventId: plan.privateId('event', useEventId) }),
          })),
        })),
      })
    }
    const evidence = buildRestoreEvidence(plan, input, after, [])
    expect(() => requireMatchingVersions(evidence)).not.toThrow()
    expect(reconcileRestoreEvidence(evidence)).toMatchObject({ status: 'reconciled', ok: true, discrepancies: [] })
    expect(JSON.stringify(evidence)).not.toMatch(/合成运行|[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/i)
  }
})

test('independent evidence detects missing or reassigned membership despite intact domain histories', () => {
  function check(input: BatchInventory, changes: ((batches: Batch[]) => void)[]) {
    const { plan, after } = restore(input)
    function mismatch(readback: Inventory) {
      const pair = buildRestoreEvidence(plan, input, readback, [])
      expect(() => requireMatchingVersions(pair)).toThrow('RESTORE_READBACK_MISMATCH')
      const report = reconcileRestoreEvidence(pair)
      expect(report.status).toBe('discrepancy')
      expect(report.discrepancies.map(d => d.code)).toContain('OBJECT_VERSION_DIGEST_MISMATCH')
    }
    mismatch(history(after))
    for (const change of changes) {
      const copy = structuredClone(after)
      change(copy.batches)
      mismatch(copy)
    }
  }
  check(runSamplesFixture(), [
    batches => { delete batches.find(b => b.rowKind === 'run')!.groups[0]!.rows[0]!.useEventId },
    ([a, b]) => { [a!.batchId, b!.batchId] = [b!.batchId, a!.batchId] },
  ])
  check(readingFixture(), [
    ([b]) => { b!.groups.reverse() },
    ([b]) => { b!.groups[0]!.rows.reverse() },
    ([b]) => {
      const [x, y] = b!.groups
      const row = x!.rows.pop()!
      y!.rows.unshift(row)
      x!.rowCount--
      y!.rowCount++
    },
    ([b]) => {
      const [x, y] = b!.groups
      const operationId = x!.operationId
      x!.operationId = y!.operationId
      y!.operationId = operationId
    },
    ([b]) => {
      const [x, y] = b!.groups[0]!.rows
      const rowId = x!.rowId
      x!.rowId = y!.rowId
      y!.rowId = rowId
    },
  ])
})
