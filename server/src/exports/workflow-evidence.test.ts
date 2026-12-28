import { expect, test } from 'vitest'
import type { RestoreSnapshot } from '../../../contracts/restore-snapshot.ts'
import type { WorkflowDetail } from '../../../contracts/workflows.ts'
import { workflowEvidence } from './workflow-evidence.ts'

type Entity = RestoreSnapshot['objects'][number]
const secret = 'PRIVATE_SYNTHETIC_🧪'

function fixture(offset = 0) {
  const id = (n: number) => '00000000-0000-4000-8000-' + String(offset + n).padStart(12, '0')
  const alias = (n: number) => 'obj-' + (offset + n)
  const identity = { workflowId: id(1), ref: 'ref-1', alias: alias(1), current: 2 }
  const records = new Map<string, Entity>()
  for (const n of [2, 3]) {
    records.set(id(n), {
      kind: 'record', ref: 'ref-' + n, alias: alias(n), current: 2,
      versions: [1, 2].map(version => ({ version, sha256: String(n + version).repeat(64) })),
    })
  }
  const first: WorkflowDetail = {
    workflowId: id(1), code: 'WF-01', version: 1, title: secret, question: '复测？', gaps: [], todos: [],
    steps: [
      { id: id(4), order: 1, action: '初测', state: 'done', recordRefs: [{ recordId: id(2), version: 1 }] },
      { id: id(5), order: 2, action: '复核', state: 'planned', recordRefs: [{ recordId: id(3), version: 2 }] },
    ],
  }
  const next = structuredClone(first)
  next.version = 2
  next.steps[1]!.reason = secret
  return { identity, records, first, next, id }
}

test('renumbering local IDs and aliases preserves history without exposing identifiers or text', () => {
  const project = (offset: number) => {
    const { identity, first, next, records } = fixture(offset)
    const history = offset ? [next, first] : [first, next]
    const result = workflowEvidence(identity, history, records)
    expect(history[0]).toBe(offset ? next : first)
    expect(JSON.stringify(result)).not.toContain('00000000-0000-4000')
    expect(JSON.stringify(result)).not.toContain(secret)
    return result
  }
  const before = project(0)
  const after = project(100)
  expect(after.object.versions).toEqual(before.object.versions)
  expect(after.links).toHaveLength(4)
  expect(after.links.map(link => link.to.alias).sort()).toEqual(['obj-102', 'obj-102', 'obj-103', 'obj-103'])
})

test('a change to step order, continuity, text, version or grouping changes only that revision', () => {
  const { identity, first, next, records, id } = fixture()
  const project = (revision: WorkflowDetail) => workflowEvidence(identity, [first, revision], records)
  const original = project(next)
  const moved = structuredClone(next)
  moved.steps[1]!.recordRefs.unshift(moved.steps[0]!.recordRefs.pop()!)
  // Same flattened links, different step membership.
  expect(project(moved).links).toEqual(original.links)
  const reordered = structuredClone(next)
  reordered.steps.reverse().forEach((step, i) => { step.order = i + 1 })
  const replaced = structuredClone(next)
  replaced.steps[0]!.id = id(6)
  const edited = structuredClone(next)
  edited.steps[1]!.reason += ' '
  const repinned = structuredClone(next)
  repinned.steps[0]!.recordRefs[0]!.version = 2
  const linked = structuredClone(next)
  linked.graph = linked.steps.map((_, i) => ({ dependsOn: i ? [1] : [] }))
  for (const revision of [moved, reordered, replaced, edited, repinned, linked]) {
    const result = project(revision)
    expect(result.object.versions[0]).toEqual(original.object.versions[0])
    expect(result.object.versions[1]?.sha256).not.toBe(original.object.versions[1]?.sha256)
  }
})

test('incomplete, duplicated or mixed histories fail without reflecting the input', () => {
  const { identity, first, next, records, id } = fixture()
  for (const history of [
    [first], [next], [first, first], [next, next], [first, { ...next, workflowId: id(7) }],
    [first, { ...next, code: 'WF-02' }],
  ]) {
    expect(() => workflowEvidence(identity, history, records)).toThrow(/^INVALID_WORKFLOW_EVIDENCE$/)
  }
})

test('record mappings must be complete, unambiguous and contain the selected versions', () => {
  const { identity, records, first, next, id } = fixture()
  const a = records.get(id(2))!
  const b = records.get(id(3))!
  for (const patch of [
    { kind: 'run' as const }, { alias: a.alias }, { alias: identity.alias }, { ref: a.ref },
    { current: 1, versions: b.versions.slice(0, 1) }, { versions: b.versions.slice(1) },
  ]) {
    const changed = new Map(records).set(id(3), { ...b, ...patch })
    expect(() => workflowEvidence(identity, [first, next], changed)).toThrow(/^INVALID_WORKFLOW_EVIDENCE$/)
  }
  records.delete(id(2))
  expect(() => workflowEvidence(identity, [first, next], records)).toThrow(/^INVALID_WORKFLOW_EVIDENCE$/)
})
