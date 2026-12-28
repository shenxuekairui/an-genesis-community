import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import type { RecordDetail } from '../../../contracts/records.ts'
import type { SampleUse } from '../../../contracts/run-samples.ts'
import type { SampleCommand, SampleState } from '../../../contracts/samples.ts'
import { planSamples } from '../lineage/samples.ts'
import { prepareInventory, type Inventory } from './recovery-inventory.ts'
import { buildRestoreEvidence } from './restore-evidence.ts'

function fixture() {
  const authorId = randomUUID()
  const committedAt = '2026-12-24T11:20:00.123456Z'
  const createdAt = '2026-12-24T11:20:00.123Z'
  const run = { recordId: randomUUID(), revisionId: randomUUID(), version: 1, runId: randomUUID() }
  const head: RecordDetail = {
    ...run, kind: 'experiment', execution: 'running', filing: 'unfiled', createdAt, modifiedAt: createdAt,
    occurred: { precision: 'unknown', localDate: null }, events: [], relatedIds: [], mergedIds: [],
    mergedInto: null, sections: {}, sourceRefs: [], body: '合成运行',
  }
  const revision = { action: 'create', authorId, operationId: randomUUID(), snapshot: head, createdAt: committedAt,
    evidence: [], reason: null, undoes: null, restores: null }
  const heads = new Map<string, SampleState>()
  function append(command: SampleCommand) {
    const snapshot = planSamples(command, heads)
    for (const state of snapshot.outputs) heads.set(state.sampleId, state)
    return { authorId, operationId: randomUUID(), committedAt, snapshot }
  }
  const initial = append({ action: 'create', value: { label: '同名', state: '取用时' } })
  const sampleId = initial.snapshot.outputs[0]!.sampleId
  const sample = { sampleId, version: 1 }
  const product = append({ action: 'create', value: { label: '同名', state: '产出' } })
  const moved = append({ action: 'transfer', base: sample, value: { label: '同名', state: '后续' }, reason: '移位' })
  const consumed = append({ action: 'consume', base: { sampleId, version: 2 }, confirmed: true, reason: '消耗' })
  const use = (snapshot: SampleUse) => ({ authorId, operationId: randomUUID(), committedAt, snapshot })
  return {
    sources: { heads: [], versions: [], files: [] }, records: { heads: [head], revisions: [revision] },
    folders: [], workflows: [], sampleEvents: [initial, product, moved, consumed],
    runSamples: [
      use({ role: 'input', run, sample, eventId: randomUUID() }),
      use({ role: 'output', run, sample: { sampleId: product.snapshot.outputs[0]!.sampleId, version: 1 },
        eventId: randomUUID() }),
    ],
  } satisfies Inventory
}

test('use preflight rejects missing, consumed or inconsistent pins, duplicate roles and recycled keys', () => {
  const input = fixture()
  const [a, b] = input.runSamples
  const { run, sample, eventId } = a!.snapshot
  for (const change of [
    { run: { ...run, revisionId: randomUUID() } }, { run: { ...run, version: 2 } },
    { run: { ...run, runId: randomUUID() } }, { run: { ...run, recordId: randomUUID() } },
    { sample: { ...sample, version: 3 } }, { sample: { ...sample, version: 4 } },
    { sample: { ...sample, sampleId: randomUUID() } }, { eventId: input.sampleEvents[0]!.snapshot.eventId },
    { ...b!.snapshot, eventId }, { credentials: 'private' },
  ]) {
    const altered = { ...a!, snapshot: { ...a!.snapshot, ...change } }
    expect(() => prepareInventory({ ...input, runSamples: [altered, b!] }, new Map()))
      .toThrow('INVALID_RECOVERY_INVENTORY')
  }
  expect(() => prepareInventory({ ...input, sampleEvents: [] }, new Map())).toThrow('INVALID_RECOVERY_INVENTORY')
})

test('uses retain exact versions after ID remapping and row reordering, with roles and microseconds in evidence', () => {
  const input = fixture()
  const { plan, mapped } = prepareInventory(input, new Map())
  for (const [i, { authorId, operationId, committedAt, snapshot }] of input.runSamples.entries()) {
    const { run, sample, role, eventId } = snapshot
    expect(mapped.runSamples![i]).toEqual({
      authorId: plan.remap('actor', authorId), operationId: plan.privateId('operation', operationId), committedAt,
      snapshot: { role, eventId: plan.privateId('event', eventId),
        sample: { sampleId: plan.remap('sample', sample.sampleId), version: 1 },
        run: { runId: plan.remap('run', run.runId), revisionId: plan.remap('revision', run.revisionId),
          recordId: plan.remap('record', run.recordId), version: 1 } },
    })
  }
  const evidence = buildRestoreEvidence(plan, input, { ...mapped, runSamples: mapped.runSamples!.toReversed() }, [])
  const digest = (side: typeof evidence.after) => side.objects.find(item => item.kind === 'run')!.versions[0]!.sha256
  expect(digest(evidence.after)).toBe(digest(evidence.before))
  const run = evidence.after.objects.find(item => item.kind === 'run')!
  for (const [position, { snapshot }] of mapped.runSamples!.entries()) {
    expect(evidence.after.links).toContainEqual({ from: { alias: run.alias, version: 1 }, position,
      to: { alias: plan.after('sample', snapshot.sample.sampleId).alias, version: 1 },
      relation: snapshot.role === 'input' ? 'dependency' : 'member' })
  }
  for (const fault of ['role', 'version', 'time', 'missing']) {
    const altered = structuredClone(mapped)
    const row = altered.runSamples![0]!
    if (fault === 'role') row.snapshot.role = 'output'
    if (fault === 'version') row.snapshot.sample.version = 2
    if (fault === 'time') row.committedAt = '2026-12-24T11:20:00.123457Z'
    if (fault === 'missing') altered.runSamples!.shift()
    expect(digest(buildRestoreEvidence(plan, input, altered, []).after)).not.toBe(digest(evidence.before))
  }
})
