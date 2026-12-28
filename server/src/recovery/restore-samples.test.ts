import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import type { SampleCommand, SampleState } from '../../../contracts/samples.ts'
import { planSamples } from '../lineage/samples.ts'
import { prepareInventory, type Inventory } from './recovery-inventory.ts'
import { buildRestoreEvidence } from './restore-evidence.ts'

const ref = ({ sampleId, version }: SampleState) => ({ sampleId, version })

function fixture() {
  const authorId = randomUUID()
  const heads = new Map<string, SampleState>()
  const append = (command: SampleCommand) => {
    const snapshot = planSamples(command, heads)
    for (const row of snapshot.outputs) heads.set(row.sampleId, row)
    // Equal timestamps must not erase the original append order.
    return { snapshot, authorId, operationId: randomUUID(), committedAt: '2026-12-24T11:20:00.123456Z' }
  }
  const start = append({ action: 'create', value: { label: 'PRIVATE_PARENT', state: '原始' } })
  const first = start.snapshot.outputs[0]!
  const transfer = append({ action: 'transfer', base: ref(first), reason: '转移',
    value: { label: first.sampleId, state: '分装时' } })
  const parent = ref(transfer.snapshot.outputs[0]!)
  const split = append({ action: 'split', parent, children: [
    { label: 'PRIVATE_CHILD', state: '左' }, { label: 'PRIVATE_CHILD', state: '右' },
  ] })
  const change = append({ action: 'change', base: parent, reason: first.sampleId,
    value: { label: 'PRIVATE_PARENT', state: '后续状态' } })
  const combine = append({ action: 'combine', parents: split.snapshot.outputs.map(ref).reverse(),
    value: { label: 'PRIVATE_BATCH', state: '合批' } })
  return {
    sources: { heads: [], versions: [], files: [] }, records: { heads: [], revisions: [] },
    folders: [], workflows: [], sampleEvents: [start, transfer, split, change, combine],
  } satisfies Inventory
}

test('sample preflight rejects reordered or missing history, corrupt positions and operation reuse', () => {
  const { sampleEvents: rows, ...legacy } = fixture()
  expect(() => prepareInventory(legacy, new Map())).toThrow('INVALID_RECOVERY_INVENTORY')
  const original: Inventory = { ...legacy, folders: [
    { id: randomUUID(), kind: 'folder', label: '原目录', version: 1, removed: false, recordIds: [] },
  ] }
  expect(prepareInventory(original, new Map()).mapped).not.toHaveProperty('sampleEvents')
  const split = rows[2]!
  const leaked = { ...split, credentials: 'private' }
  const reversed = { ...split, snapshot: { ...split.snapshot, outputs: split.snapshot.outputs.toReversed() } }
  for (const sampleEvents of [
    [], null, rows.toSpliced(1, 1), rows.toSpliced(2, 2, rows[3]!, split), rows.with(2, reversed),
    rows.with(2, { ...split, operationId: rows[0]!.operationId }),
    rows.with(2, { ...split, committedAt: '2026-12-24T11:20:00.123Z' }),
    rows.with(2, leaked),
  ]) {
    expect(() => prepareInventory({ ...legacy, sampleEvents } as Inventory, new Map()))
      .toThrow('INVALID_RECOVERY_INVENTORY')
  }
})

test('sample remapping preserves literal UUID text, split positions and reversed blend inputs', () => {
  const input = fixture()
  const { mapped, plan } = prepareInventory(input, new Map())
  const rows = mapped.sampleEvents!
  const original = input.sampleEvents[0]!.snapshot.outputs[0]!.sampleId
  const parent = plan.remap('sample', original)
  expect(parent).not.toBe(original)
  expect(rows).toHaveLength(5)
  for (const [i, row] of rows.entries()) {
    const source = input.sampleEvents[i]!
    expect(row.authorId).toBe(plan.remap('actor', source.authorId))
    expect(row.operationId).toBe(plan.privateId('operation', source.operationId))
    expect(row.snapshot.eventId).toBe(plan.privateId('event', source.snapshot.eventId))
    expect(row.committedAt).toBe(source.committedAt)
    expect(row.snapshot.outputs).toEqual(source.snapshot.outputs.map(state => ({
      ...state, sampleId: plan.remap('sample', state.sampleId), eventId: row.snapshot.eventId,
    })))
  }
  expect(rows[1]!.snapshot.outputs[0]!.label).toBe(original)
  expect(rows[2]!.snapshot.command).toMatchObject({ parent: { sampleId: parent, version: 2 } })
  expect(rows[3]!.snapshot.command).toMatchObject({ reason: original })
  expect(rows[4]!.snapshot.command).toMatchObject({ parents: rows[2]!.snapshot.outputs.map(ref).reverse() })
})

test('evidence binds each child to parent v2, every author and the exact private state', () => {
  const input = fixture()
  const { mapped, plan } = prepareInventory(input, new Map())
  const evidence = buildRestoreEvidence(plan, input, mapped, [])
  const json = JSON.stringify(evidence)
  expect(json).not.toContain('PRIVATE')
  for (const [side, rows] of [[evidence.before, input.sampleEvents], [evidence.after, mapped.sampleEvents!]] as const) {
    const samples = side.objects.filter(o => o.kind === 'sample')
    expect(samples).toHaveLength(4)
    const parent = samples.find(o => o.current === 3)!
    const writer = side.objects.find(o => o.kind === 'actor')!
    expect(side.links.filter(link => link.relation === 'author')).toHaveLength(6)
    for (const sample of samples) {
      for (const { version } of sample.versions) {
        expect(side.links).toContainEqual({ from: { alias: sample.alias, version },
          to: { alias: writer.alias, version: 1 }, relation: 'author', position: 0 })
      }
      expect(sample.versions).toEqual(evidence.before.objects.find(item => item.ref === sample.ref)!.versions)
    }
    for (const child of rows[2]!.snapshot.outputs) {
      const identity = side === evidence.before ? plan.before : plan.after
      const alias = identity('sample', child.sampleId).alias
      expect(side.links.filter(link => link.from.alias === alias && link.relation === 'derived')).toEqual([
        { from: { alias, version: 1 }, to: { alias: parent.alias, version: 2 }, relation: 'derived', position: 0 },
      ])
    }
    for (const row of rows) {
      for (const secret of [row.authorId, row.operationId, row.snapshot.eventId, ...row.snapshot.outputs.map(o => o.sampleId)]) {
        expect(json).not.toContain(secret)
      }
    }
  }
  const altered = structuredClone(mapped)
  altered.sampleEvents![1]!.snapshot.outputs[0]!.state = '替换状态'
  const changed = buildRestoreEvidence(plan, input, altered, [])
  const digest = (side: typeof evidence.after) => side.objects.find(o => o.kind === 'sample' && o.current === 3)!
    .versions.find(v => v.version === 2)!.sha256
  expect(digest(changed.after)).not.toBe(digest(evidence.after))
})
