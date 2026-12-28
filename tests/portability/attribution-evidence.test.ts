import { expect, test } from 'vitest'
import type { RestoreEvidence } from '../../contracts/restore-snapshot.ts'
import { matchAttributionEvidence } from './attribution-evidence.ts'
import type { Inventory } from './inventory.ts'

type Before = RestoreEvidence['before']
type Link = Before['links'][number]
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const at = (n: number, version: number) => ({ alias: 'obj-' + n, version })
const stamp = '2026-12-24T03:00:00.000000Z'

// K7 and A13 are built separately. B1 and B2 point to A1, C and D
// both point to B2. E is an unrelated source with two versions.
function fixture(attributed = true) {
  const data: Inventory = {
    sources: { heads: [], versions: [], files: [] }, records: { heads: [], revisions: [] }, folders: [], workflows: [],
  }
  function source(n: number, current: number, parent?: [number, number]) {
    const sourceId = id(n)
    data.sources.heads.push({ sourceId, version: current, createdAt: stamp })
    for (let version = current; version > 0; version--) {
      data.sources.versions.push({ authorId: id(90), detail: {
        sourceId, version, createdAt: stamp, parentVersion: version === 1 ? null : version - 1, files: [], note: null,
        source: { kind: 'text', text: '甲🧪乙', ...(attributed && parent && { derivedFrom: {
          sourceId: id(parent[0]), version: parent[1], locator: { kind: 'text', start: 1, end: 2 },
        } }) },
      } })
    }
  }
  source(4, 1, [2, 2])
  source(1, 2)
  source(3, 1, [2, 2])
  source(5, 2)
  source(2, 2, [1, 1])

  function entity(n: number, current: number, kind: Before['objects'][number]['kind'] = 'source') {
    return { kind, current, ref: 'ref-' + (100 - n), alias: 'obj-' + n,
      versions: Array.from({ length: current }, (_, i) => ({ version: i + 1, sha256: 'a'.repeat(64) })) }
  }
  const edges: Link[] = [
    { from: at(47, 1), to: at(31, 2), relation: 'dependency', position: 0 },
    { from: at(31, 2), to: at(72, 1), relation: 'dependency', position: 0 },
    { from: at(13, 1), to: at(31, 2), relation: 'dependency', position: 0 },
    { from: at(31, 1), to: at(72, 1), relation: 'dependency', position: 0 },
  ]
  const links: Link[] = [
    { from: at(29, 1), to: at(53, 1), relation: 'dependency', position: 0 },
    { from: at(53, 1), to: at(31, 2), relation: 'evidence', position: 0 },
    { from: at(31, 2), to: at(31, 1), relation: 'derived', position: 0 },
    ...(attributed ? edges : []),
  ]
  const before: Before = {
    objects: [entity(31, 2), entity(29, 1, 'report'), entity(72, 2), entity(47, 1),
      entity(53, 1, 'record'), entity(13, 1), entity(98, 2)],
    counts: { objects: 7, versions: 10, files: 0, links: links.length, external: 0 },
    files: [], links, external: [],
  }
  function matches() {
    before.counts.links = before.links.length
    return matchAttributionEvidence(data, before)
  }
  return { before, edges, matches }
}

test('handles unmarked histories without confusing record evidence, report dependencies or prior versions', () => {
  const { before, edges, matches } = fixture(false)
  expect(matches()).toBe(true)
  before.links.push(edges[0]!)
  expect(matches()).toBe(false)
})

test('matches a fixed older parent and repeated branches despite unrelated alias and array order', () => {
  const { before, matches } = fixture()
  expect(matches()).toBe(true)
  before.objects.reverse()
  before.links.reverse()
  for (const row of before.objects) row.versions.reverse()
  expect(matches()).toBe(true)
})

test('requires a unique dependency from every child version to the same parent at position zero', () => {
  const { before, edges, matches } = fixture()
  before.links.pop()
  expect(matches()).toBe(false)
  before.links.push(edges[1]!)
  expect(matches()).toBe(false)
  before.links.pop()
  before.links.push(edges[3]!)
  expect(matches()).toBe(true)
  edges[3]!.position = 1
  expect(matches()).toBe(false)
  edges[3]!.position = 0
  edges[3]!.to = at(98, 1)
  expect(matches()).toBe(false)
  edges[3]!.to = at(72, 2)
  expect(matches()).toBe(false)
  edges[1]!.to.version = 2
  expect(matches()).toBe(false)
})

test('detects a split branch or changed depth even when every individual version pair and total still match', () => {
  const { edges, matches } = fixture()
  edges[0]!.to = at(98, 2)
  expect(matches()).toBe(false)
  edges[2]!.to = at(98, 2)
  expect(matches()).toBe(false)
})

test('rejects cycles, invented versions, non-source targets and a visibly external parent', () => {
  const { before, edges, matches } = fixture()
  for (const alias of [47, 53, 72]) {
    edges[1]!.to = edges[3]!.to = at(alias, alias === 72 ? 3 : 1)
    expect(matches()).toBe(false)
  }
  edges[1]!.to = edges[3]!.to = at(72, 1)
  expect(matches()).toBe(true)
  before.external.push({ source: at(72, 1), needsReview: false })
  before.counts.external++
  expect(matches()).toBe(false)
})
