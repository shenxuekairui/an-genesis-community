import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { defineField } from '../fields/versions.ts'
import { prepareInventory, type Inventory } from './recovery-inventory.ts'
import { buildRestoreEvidence } from './restore-evidence.ts'

function fixture() {
  const first = defineField(null, 0, {
    label: 'PRIVATE_LABEL', meaning: '温度', subject: 'PRIVATE_SUBJECT', method: '探头',
    role: 'actual', timepoint: '结束时', input: { kind: 'quantity', unit: '°C' },
  })
  const second = defineField(first, 1, { ...first.definition, label: '新名称', input: { kind: 'quantity', unit: 'K' } })
  const authorId = randomUUID()
  return {
    sources: { heads: [], versions: [], files: [] }, records: { heads: [], revisions: [] },
    folders: [], workflows: [], fields: [first, second].map(snapshot => ({
      snapshot, operationId: randomUUID(), authorId, committedAt: '2026-12-24T11:59:29.001234Z',
    })),
  } satisfies Inventory
}

test('field recovery rejects broken identities, missing versions, semantic changes and unexpected data', () => {
  const { fields: [a, b], ...rest } = fixture()
  const first = a!, next = b!
  for (const fields of [[], null, [next], [next, first], [first, first],
    [first, { ...next, operationId: first.operationId }],
    [first, { ...next, committedAt: '2026-02-30T11:59:29.001234Z' }],
    [first, { ...next, credentials: 'private' }],
    [first, { ...next, snapshot: { ...next.snapshot, fieldVersionId: first.snapshot.fieldVersionId } }],
    [first, { ...next, snapshot: { ...next.snapshot, fieldVersionId: first.snapshot.fieldId } }],
    [first, { ...next, snapshot: { ...next.snapshot, definition: { ...next.snapshot.definition, role: 'planned' } } }],
  ]) {
    expect(() => prepareInventory({ ...rest, fields } as Inventory, new Map())).toThrow('INVALID_RECOVERY_INVENTORY')
  }
})

test('field evidence binds historical units, operation, version identity and microseconds without exposing content', () => {
  const input = fixture()
  const { mapped, plan } = prepareInventory(input, new Map())
  const check = (after: Inventory) => {
    const evidence = buildRestoreEvidence(plan, input, after, [])
    for (const secret of ['PRIVATE_', input.fields[0]!.authorId, mapped.fields![1]!.snapshot.fieldVersionId]) {
      expect(JSON.stringify(evidence)).not.toContain(secret)
    }
    const fields = [evidence.before, evidence.after].map(snapshot => snapshot.objects.find(o => o.kind === 'field')!)
    expect(fields[0]!.versions).toHaveLength(2)
    expect(fields[1]!.ref).toBe(fields[0]!.ref)
    expect(fields[1]!.alias).not.toBe(fields[0]!.alias)
    return fields.map(entity => entity.versions)
  }
  const [before, after] = check(mapped)
  expect(after).toEqual(before)
  for (const change of ['unit', 'stamp', 'operation', 'versionId']) {
    const altered = structuredClone(mapped)
    const first = altered.fields![0]!, next = altered.fields![1]!
    if (change === 'unit') first.snapshot.definition.input = next.snapshot.definition.input
    if (change === 'stamp') first.committedAt = '2026-12-24T11:59:29.001235Z'
    if (change === 'operation') first.operationId = next.operationId
    if (change === 'versionId') first.snapshot.fieldVersionId = next.snapshot.fieldVersionId
    const [original, changed] = check(altered)
    expect(original).toEqual(before)
    expect(changed![0]!.sha256, change).not.toBe(original![0]!.sha256)
    expect(changed![1]).toEqual(original![1])
  }
})
