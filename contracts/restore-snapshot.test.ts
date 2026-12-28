import { createHash } from 'node:crypto'
import { Ajv } from 'ajv'
import { expect, test } from 'vitest'
import { exampleRestoreEvidence, isRestoreEvidence, restoreEvidence } from './restore-snapshot.ts'

test('the synthetic fixture renumbers objects and preserves two distinct attachment uses', () => {
  const fixture = exampleRestoreEvidence()
  expect(new Ajv().compile(restoreEvidence)(fixture)).toBe(true)
  expect(isRestoreEvidence(fixture)).toBe(true)
  const { before, after, mapping } = fixture
  expect(new Set(mapping.map(m => m.ref)).size).toBe(4)
  expect(mapping.every(m => m.before !== m.after)).toBe(true)
  for (const side of ['before', 'after'] as const) {
    const snapshot = fixture[side]
    const targets = [...snapshot.objects, ...snapshot.files]
    expect(targets.map(item => [item.ref, item.alias])).toEqual(mapping.map(m => [m.ref, m[side]]))
    expect(snapshot.counts.versions).toBe(snapshot.objects.flatMap(node => node.versions).length)
    const uses = snapshot.links.filter(link => link.relation === 'attachment')
    expect(uses.map(link => link.from.version)).toEqual([1, 2])
    expect(uses.map(link => link.to.alias)).toEqual([mapping[3]![side], mapping[3]![side]])
    expect(snapshot.files[0]!.sha256).toBe(createHash('sha256').update('abc').digest('hex'))
  }
  expect(before.external[0]!.needsReview).toBe(false)
  expect(after.external[0]!.needsReview).toBe(true)
})

test('recognize field and template objects without admitting arbitrary kinds', () => {
  for (const kind of ['field', 'template', 'account', 'template2']) {
    const example = exampleRestoreEvidence()
    for (const side of [example.before, example.after]) {
      Object.assign(side.objects[0]!, { kind })
    }
    expect(isRestoreEvidence(example)).toBe(kind === 'field' || kind === 'template')
  }
})

test('reject forbidden account data, raw paths, unsafe lengths, future formats and incomplete evidence', () => {
  const { after, ...rest } = exampleRestoreEvidence()
  const file = after.files[0]!
  const link = after.links[0]!
  const source = after.objects[1]!
  for (const patch of [
    { token: 'synthetic' }, { counts: { ...after.counts, files: -1 } },
    { files: [{ ...file, path: 'synthetic' }] }, { files: [{ ...file, bytes: 2 ** 53 }] },
    { files: [{ ...file, sha256: 'short' }] }, { files: [{ ...file, alias: 'user@example.invalid' }] },
    { links: [{ ...link, position: -1 }] }, { links: [{ ...link, to: { alias: 'obj-1' } }] },
    { objects: [{ ...source, versions: [] }] }, { objects: [{ ...source, kind: 'session' }] },
    { external: [{ ...after.external[0], locator: 'synthetic' }] },
  ]) expect(isRestoreEvidence({ ...rest, after: { ...after, ...patch } })).toBe(false)
  expect(isRestoreEvidence(rest)).toBe(false)
  expect(isRestoreEvidence({ ...rest, after, format: 'restore-evidence/2' })).toBe(false)
  expect(isRestoreEvidence({ ...rest, after, mapping: [{ ...rest.mapping[0], realId: 'private' }] })).toBe(false)
})

test('semantic mutations remain representable for the independent A13 checker', () => {
  const sample = exampleRestoreEvidence()
  sample.after.objects[1]!.versions.shift()
  sample.after.links[0]!.to.version = 1
  sample.after.files[0]!.sha256 = '0'.repeat(64)
  sample.mapping.push(sample.mapping[0]!)
  sample.after.external[0]!.needsReview = false
  expect(isRestoreEvidence(sample)).toBe(true)
  expect(exampleRestoreEvidence().mapping).toHaveLength(4)
})
