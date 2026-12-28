import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import type { RecordDetail } from '../../../contracts/records.ts'
import type { RecordBindings } from '../../../contracts/record-bindings.ts'
import { defineField } from '../fields/versions.ts'
import { prepareInventory, type Inventory } from './recovery-inventory.ts'
import { buildRestoreEvidence } from './restore-evidence.ts'
import type { BackupRevision } from './restore-records.ts'

function fixture(): Inventory {
  const authorId = randomUUID()
  const field = defineField(null, 0, { label: '温度', meaning: '温度', subject: '合成', method: '探头',
    role: 'planned', input: { kind: 'quantity', unit: '°C' } })
  const { fieldVersionId } = field
  const raw = (num: string): RecordBindings => ({ fields: [{
    fieldVersionId, entry: { fieldVersionId, role: 'planned', status: 'confirmed', disputed: false,
      value: { kind: 'quantity', raw: num, unit: '°C' }, evidence: [] },
  }] })
  const recordId = randomUUID()
  const stamp = (n: number) => '2026-12-24T10:00:0' + n + '.000'
  const snapshots = [1, 2, 3, 4, 5].map<RecordDetail>(n => ({
    kind: 'experiment', filing: 'unfiled', execution: 'draft', occurred: { precision: 'unknown', localDate: null },
    relatedIds: [], events: [], sourceRefs: [], mergedIds: [], mergedInto: null, sections: {},
    body: n === 1 ? 'PRIVATE' : 'PRIVATE_EDIT', recordId, revisionId: randomUUID(), version: n,
    createdAt: stamp(1) + 'Z', modifiedAt: stamp(n) + 'Z',
  }))
  const revisions = snapshots.map<BackupRevision>((snapshot, i) => ({
    snapshot, authorId, createdAt: stamp(i + 1) + '001Z', operationId: randomUUID(), evidence: [],
    action: ['create', 'edit', 'edit', 'undo', 'restore'][i]!, reason: i >= 2 ? '合成修改' : null,
    undoes: i === 3 ? snapshots[2]!.revisionId : null, restores: i === 4 ? snapshots[2]!.revisionId : null,
    bindings: raw(i === 2 || i === 4 ? '1.00' : '0.00'),
  }))
  return {
    sources: { heads: [], versions: [], files: [] }, workflows: [], folders: [],
    records: { heads: [structuredClone(snapshots[4]!)], revisions },
    fields: [{ snapshot: field, authorId, operationId: randomUUID(), committedAt: stamp(0) + '001Z' }],
  }
}

test('K7 checks field inheritance, explicit amendments, inverse changes and restoration without local receipts', () => {
  const input = fixture()
  const { mapped, plan } = prepareInventory(input, new Map())
  const evidence = buildRestoreEvidence(plan, input, mapped, [])
  expect(JSON.stringify(evidence)).not.toContain('PRIVATE')
  const digests = (side: typeof evidence.before) => side.objects.map(o => [o.ref, o.versions]).sort()
  expect(digests(evidence.before)).toEqual(digests(evidence.after))
  const corrupt = structuredClone(mapped)
  corrupt.records.revisions[1]!.bindings!.fields[0]!.entry!.value = { kind: 'quantity', unit: '°C', raw: '1.00' }
  expect(digests(buildRestoreEvidence(plan, input, corrupt, []).after)).not.toEqual(digests(evidence.before))
  for (const i of [1, 3, 4]) {
    for (const change of ['drop', 'replace']) {
      const copy = structuredClone(input)
      const row = copy.records.revisions[i]!
      if (change === 'drop') delete row.bindings
      else row.bindings!.fields[0]!.entry!.value = { kind: 'quantity', unit: '°C', raw: '3.00' }
      expect(() => prepareInventory(copy, new Map())).toThrow('INVALID_RECOVERY_INVENTORY')
    }
  }
  const amend = input.records.revisions[2]!
  amend.reason = null
  expect(() => prepareInventory(input, new Map())).toThrow('INVALID_RECOVERY_INVENTORY')
})
