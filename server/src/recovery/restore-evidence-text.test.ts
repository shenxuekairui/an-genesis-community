import { expect, test } from 'vitest'
import type { TextParent } from '../../../contracts/core.ts'
import { reconcileRestoreEvidence } from '../../../tests/inspect/restore/index.ts'
import type { Inventory } from './recovery-inventory.ts'
import { buildRestoreEvidence } from './restore-evidence.ts'
import { planRestoreIds } from './restore-ids.ts'

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const stamp = (n: number) => '2026-12-28T00:00:0' + n + '.123456Z'

// Construct the two reads independently of the archive importer. The second
// original has identical text so a wrong parent cannot be detected by text alone.
function fixture() {
  const plan = planRestoreIds([{ kind: 'actor', id: id(1) },
    ...[2, 3, 4].map(n => ({ kind: 'source' as const, id: id(n) }))])
  function read(restored: boolean) {
    const authorId = restored ? plan.remap('actor', id(1)) : id(1)
    const source = (n: number) => restored ? plan.remap('source', id(n)) : id(n)
    const parent = source(2), child = source(3), other = source(4)
    const data: Inventory = {
      sources: {
        heads: [parent, child, other].map(sourceId => ({
          sourceId, version: sourceId === other ? 1 : 2, createdAt: stamp(sourceId === child ? 2 : 1),
        })),
        versions: [], files: [],
      },
      records: { heads: [], revisions: [] }, workflows: [], folders: [],
    }
    function add(sourceId: string, version: number, text: string, time: number, derivedFrom?: TextParent) {
      const body = { kind: 'text' as const, text, ...(derivedFrom ? { derivedFrom } : {}) }
      data.sources.versions.push({ authorId, detail: { sourceId, version, parentVersion: version === 1 ? null : 1,
        source: body, createdAt: stamp(time), note: null, files: [] } })
      return body
    }
    const pin = (): TextParent => ({ sourceId: parent, version: 1, locator: { kind: 'text', start: 1, end: 3 } })
    add(parent, 1, '甲🧪乙', 1)
    add(parent, 2, '甲🧪乙已修订', 4)
    add(other, 1, '甲🧪乙', 1)
    const first = add(child, 1, 'PRIVATE_COPY', 2, pin())
    const last = add(child, 2, 'PRIVATE_EDIT', 5, pin())
    if (restored) data.sources.versions.reverse()
    function hide(...ids: string[]) {
      data.trash = ids.map(objectId => ({ kind: 'source', objectId, version: 2, deletedAt: stamp(6) }))
    }
    return { data, parent, child, other, first, last, hide }
  }
  const before = read(false), after = read(true)
  const project = () => buildRestoreEvidence(plan, before.data, after.data, [])
  return { plan, before, after, project }
}

test('text dependencies keep their pinned source version distinct from the preceding local version', () => {
  const { plan, before, after, project } = fixture()
  const pair = project()
  expect(reconcileRestoreEvidence(pair).ok).toBe(true)
  expect(JSON.stringify(pair)).not.toMatch(/PRIVATE_|甲🧪乙|locator|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/iu)
  for (const side of ['before', 'after'] as const) {
    const data = side === 'before' ? before : after
    const parent = plan[side]('source', data.parent).alias
    const child = plan[side]('source', data.child).alias
    const { counts, links } = pair[side]
    expect(counts).toEqual({ objects: 4, versions: 6, links: 9, files: 0, external: 0 })
    expect(links.filter(link => link.relation === 'dependency').sort((a, b) => a.from.version - b.from.version))
      .toEqual([1, 2].map(version => ({ from: { alias: child, version }, to: { alias: parent, version: 1 },
        relation: 'dependency', position: 0 })))
    expect(links).toContainEqual({ from: { alias: child, version: 2 }, to: { alias: child, version: 1 },
      relation: 'derived', position: 0 })
    expect(data.last.derivedFrom!.sourceId).toBe(data.parent)
  }
})

test.each(['source', 'version', 'start', 'end', 'missing'])('detects a changed historical text parent %s', change => {
  const { after, project } = fixture()
  const pin = after.first.derivedFrom!
  if (change === 'source') pin.sourceId = after.other
  if (change === 'version') pin.version = 2
  if (change === 'start') pin.locator.start = 0
  if (change === 'end') pin.locator.end = 2
  if (change === 'missing') delete after.first.derivedFrom
  const pair = project()
  const codes = reconcileRestoreEvidence(pair).discrepancies.map(item => item.code)
  expect(codes).toContain('OBJECT_VERSION_DIGEST_MISMATCH')
  if (change === 'start' || change === 'end') expect(codes).not.toContain('LINK_MISSING_AFTER')
  else expect(codes).toContain('LINK_MISSING_AFTER')
  expect(pair.after.counts.links).toBe(change === 'missing' ? 8 : 9)
})

const invalidPins = ['old id', 'absent version', 'external', 'missing range', 'empty range', 'UTF-16 end']
test.each(invalidPins)('rejects an invalid parent %s', change => {
  const { before, after, project } = fixture()
  const pin = after.last.derivedFrom!
  if (change === 'old id') pin.sourceId = before.parent
  if (change === 'absent version') pin.version = 3
  if (change === 'external') {
    const original = after.data.sources.versions.find(({ detail }) =>
      detail.sourceId === after.parent && detail.version === 1)!
    original.detail.source = { kind: 'external', locator: 'PRIVATE_LOCATION' }
  }
  if (change === 'missing range') Reflect.deleteProperty(pin, 'locator')
  if (change === 'empty range') pin.locator.start = pin.locator.end
  if (change === 'UTF-16 end') pin.locator.end = 4
  expect(project).toThrow(/^INVALID_RESTORE_EVIDENCE$/)
})

test('a visible child cannot retain a hidden parent even only in history, regardless of read order', () => {
  const { before, after, project } = fixture()
  delete before.last.derivedFrom
  delete after.last.derivedFrom
  before.hide(before.parent)
  expect(project).toThrow(/^INVALID_RESTORE_EVIDENCE$/)
  before.hide(before.child, before.parent)
  after.hide(after.parent)
  expect(project).toThrow(/^INVALID_RESTORE_EVIDENCE$/)
  after.hide(after.child, after.parent)
  expect(reconcileRestoreEvidence(project()).ok).toBe(true)
  before.hide(before.child)
  after.hide(after.child)
  expect(reconcileRestoreEvidence(project()).ok).toBe(true)
})
