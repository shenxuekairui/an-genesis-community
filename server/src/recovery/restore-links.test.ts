import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { exampleWorkflowRestoreEvidence, isRestoreEvidence } from '../../../contracts/restore-snapshot.ts'
import { planRestoreIds } from './restore-ids.ts'

test('typed remapping keeps attachment reuse, execution and ordered step pins through independent reads', () => {
  const pair = exampleWorkflowRestoreEvidence()
  const { before, after } = pair
  const manifest = new Map<string, Parameters<typeof planRestoreIds>[0][number]>()
  for (const row of before.objects) manifest.set(row.alias, { kind: row.kind, id: randomUUID() })
  for (const row of before.files) manifest.set(row.alias, { kind: 'file', id: randomUUID() })
  // A13's public fixture has no UUIDs. Use private test IDs in its original
  // ref order, then resolve the restored objects in a different order.
  const plan = planRestoreIds(pair.mapping.map(row => manifest.get(row.before)!))
  const aliases = new Map<string, string>()
  for (const entry of pair.mapping.toReversed()) {
    const { kind, id } = manifest.get(entry.before)!
    expect(plan.before(kind, id)).toEqual({ ref: entry.ref, alias: entry.before })
    const target = plan.after(kind, plan.remap(kind, id))
    expect(target.ref).toBe(entry.ref)
    aliases.set(entry.after, target.alias)
  }

  // Relabel the independent expected fixture. No alias is inferred from
  // the position of a record in a step or the number of uses of a file.
  for (const node of [...after.objects, ...after.files]) node.alias = aliases.get(node.alias)!
  for (const endpoint of after.external) endpoint.source.alias = aliases.get(endpoint.source.alias)!
  for (const { from, to } of after.links) {
    from.alias = aliases.get(from.alias)!
    to.alias = aliases.get(to.alias)!
  }
  const remap = (endpoint: { alias: string, version: number }) => {
    const { kind, id } = manifest.get(endpoint.alias)!
    const target = plan.after(kind, plan.remap(kind, id))
    return { alias: target.alias, version: endpoint.version }
  }
  expect(before.links.map(link => ({ ...link, from: remap(link.from), to: remap(link.to) }))).toEqual(after.links)
  expect(before.external.map(row => ({ source: remap(row.source), needsReview: true }))).toEqual(after.external)
  const mapping = plan.mapping()
  expect(mapping).toEqual(pair.mapping.map(row => ({ ...row, after: aliases.get(row.after) })))
  expect(isRestoreEvidence({ ...pair, mapping })).toBe(true)
})
