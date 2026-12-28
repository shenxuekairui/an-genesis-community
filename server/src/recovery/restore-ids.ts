import { randomUUID } from 'node:crypto'
import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import { restoreSnapshot, type RestoreEvidence } from '../../../contracts/restore-snapshot.ts'

const kind = T.Union([restoreSnapshot.properties.objects.items.properties.kind, T.Literal('file')])
const identity = T.Object({ kind, id }, { additionalProperties: false })
type Identity = Static<typeof identity>
type Kind = Identity['kind']

function invalid(): never { throw new Error('INVALID_RESTORE_IDS') }

function key(type: Kind, value: string) {
  if (!Check(kind, type) || !Check(id, value)) invalid()
  return type + '/' + value
}

// One private plan per authorized source space and empty target. Only
// historical actor references are eligible, never sign-in identities.
// The host owns archive limits, authorization and the atomic database write.
type PrivateIds = {
  operationIds: readonly string[], eventIds: readonly string[], stepIds?: readonly string[], fieldVersionIds?: readonly string[],
  batches?: readonly { batchId: string, rowIds: readonly string[] }[],
}
type PrivateKind = 'operation' | 'event' | 'step' | 'fieldVersion' | 'batch' | 'batchRow'
export function planRestoreIds(items: readonly Identity[], allocate: () => string = randomUUID,
  internal: PrivateIds = { operationIds: [], eventIds: [] }) {
  // Preserve action groups and append-only events without allocating an
  // account, an idempotency receipt, or a new public evidence object.
  const privateIds = new Map<string, string>()
  const occupied = new Set<string>()
  const oldIds = new Map<string, number>()
  const newIds = new Map<string, number>()
  const targets: string[] = []
  const slots = new Map<number, string>()
  const counts = new Map<Kind, number>()
  try {
    if (!Array.isArray(items) || !items.length) invalid()
    // Reserve every old ID before allocation, including IDs encountered
    // later and IDs from other tables. Snapshot input before any callbacks.
    const types: Kind[] = []
    for (const item of items) {
      if (!Check(identity, item)) invalid()
      const source = key(item.kind, item.id)
      if (oldIds.has(source)) invalid()
      oldIds.set(source, types.length)
      occupied.add(item.id)
      types.push(item.kind)
      counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1)
    }
    const keys: string[] = []
    for (const [type, values] of [['event', internal.eventIds], ['operation', internal.operationIds],
      ['step', internal.stepIds === undefined ? [] : internal.stepIds],
      ['fieldVersion', internal.fieldVersionIds === undefined ? [] : internal.fieldVersionIds]] as const) {
      if (!Array.isArray(values) || new Set(values).size !== values.length) invalid()
      for (const value of values) {
        if (!Check(id, value)) invalid()
        occupied.add(value)
        keys.push(type + '/' + value)
      }
    }
    const batches = internal.batches ?? []
    if (!Array.isArray(batches) || new Set(batches.map(b => b.batchId)).size !== batches.length) invalid()
    for (const { batchId, rowIds } of batches) {
      if (!Check(id, batchId) || !Array.isArray(rowIds) || new Set(rowIds).size !== rowIds.length) invalid()
      occupied.add(batchId)
      keys.push('batch/' + batchId)
      for (const rowId of rowIds) {
        if (!Check(id, rowId) || rowId === batchId) invalid()
        occupied.add(rowId)
        keys.push('batchRow/' + batchId + '/' + rowId)
      }
    }
    function next() {
      const value = allocate()
      if (!Check(id, value) || occupied.has(value)) invalid()
      occupied.add(value)
      return value
    }
    for (const type of types) {
      const value = next()
      newIds.set(key(type, value), targets.length)
      if (type === 'file') slots.set(targets.length, next())
      targets.push(value)
    }
    for (const key of keys) privateIds.set(key, next())
  } catch {
    // Allocation errors can contain object IDs or private storage paths.
    invalid()
  }

  function index(side: Map<string, number>, type: Kind, value: string) {
    return side.get(key(type, value)) ?? invalid()
  }

  // Aliases are local to one side. A shared comparison ref comes from
  // the original inventory position, never from the UUID or data bytes.
  function label(i: number, offset: number) {
    return { ref: 'ref-' + (i + 1), alias: 'obj-' + (i + offset + 1) }
  }
  return Object.freeze({
    count: (type: Kind) => counts.get(type) ?? 0,
    privateId: (type: PrivateKind, value: string, batchId?: string) => {
      if (!Check(id, value)) invalid()
      if (type === 'batchRow') {
        if (!Check(id, batchId)) invalid()
        return privateIds.get('batchRow/' + batchId + '/' + value) ?? invalid()
      }
      if (batchId !== undefined || !['event', 'operation', 'step', 'fieldVersion', 'batch'].includes(type)) invalid()
      return privateIds.get(type + '/' + value) ?? invalid()
    },
    // Local upload slots are private metadata, not extra A13 entities.
    slot: (oldFileId: string) => slots.get(index(oldIds, 'file', oldFileId)) ?? invalid(),
    remap: (type: Kind, oldId: string) => targets[index(oldIds, type, oldId)]!,
    before: (type: Kind, oldId: string) => label(index(oldIds, type, oldId), 0),
    after: (type: Kind, newId: string) => label(index(newIds, type, newId), targets.length),
    mapping(): RestoreEvidence['mapping'] {
      return targets.map((_, i) => {
        const { ref, alias } = label(i, 0)
        return { ref, before: alias, after: label(i, targets.length).alias }
      })
    },
  })
}
