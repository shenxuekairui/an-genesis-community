import { isDeepStrictEqual } from 'node:util'
import type { RestoreEvidence } from '../../contracts/restore-snapshot.ts'
import type { Inventory } from './inventory.ts'

type Before = RestoreEvidence['before']
type Node = {
  current: number
  versions: Set<number>
  children: Node[]
  parent?: { node: Node, version: number, pinned: Set<number> }
}

// A manual attribution is fixed for the lifetime of a source. A13 emits
// one dependency per child version. Collapse those edges only after
// checking their individual positions, endpoints and full coverage.
function forest() {
  const nodes = new Map<string, Node>()
  function add(id: string, current: number) {
    if (nodes.has(id) || !Number.isInteger(current) || current < 1) return false
    nodes.set(id, { current, versions: new Set(), children: [] })
    return true
  }
  function version(id: string, n: number) {
    const node = nodes.get(id)
    if (!node || !Number.isInteger(n) || n < 1 || n > node.current || node.versions.has(n)) return false
    node.versions.add(n)
    return true
  }
  function link(id: string, from: number, target: string, to: number, position: number) {
    const child = nodes.get(id), parent = nodes.get(target)
    if (position !== 0 || !child || !parent || child === parent || !child.versions.has(from) ||
        !parent.versions.has(to)) return false
    if (!child.parent) {
      child.parent = { node: parent, version: to, pinned: new Set() }
      parent.children.push(child)
    }
    const pin = child.parent
    if (pin.node !== parent || pin.version !== to || pin.pinned.has(from)) return false
    pin.pinned.add(from)
    return true
  }

  // Intern full shapes in a shared dictionary. Neither UUIDs nor evidence
  // aliases take part in matching. Repeated equal branches retain multiplicity.
  function shapes(dictionary: Map<string, number>) {
    let visited = 0
    function visit(node: Node, depth: number): number | null {
      if (depth > 32) return null
      visited++
      const branches: number[] = []
      for (const child of node.children) {
        const code = visit(child, depth + 1)
        if (code === null) return null
        branches.push(code)
      }
      const key = JSON.stringify([node.current, node.parent?.version ?? null, branches.sort((a, b) => a - b)])
      if (!dictionary.has(key)) dictionary.set(key, dictionary.size)
      return dictionary.get(key)!
    }
    const roots: number[] = []
    for (const node of nodes.values()) {
      if (node.versions.size !== node.current) return null
      if (node.parent) {
        if (node.parent.pinned.size !== node.current) return null
      } else {
        const code = visit(node, 0)
        if (code === null) return null
        roots.push(code)
      }
    }
    // With at most one parent, every component without a root contains a cycle.
    return visited === nodes.size ? roots.sort((a, b) => a - b) : null
  }
  return { add, version, link, shapes, has: (id: string) => nodes.has(id) }
}

// Compare only what the anonymous A13 relationships disclose. The K7
// inventory checker separately validates the actual text and code point spans.
export function matchAttributionEvidence(data: Inventory, before: Before): boolean {
  const expected = forest(), observed = forest()
  for (const head of data.sources.heads) if (!expected.add(head.sourceId, head.version)) return false
  for (const { detail } of data.sources.versions) {
    if (!expected.version(detail.sourceId, detail.version)) return false
  }
  for (const { detail: { sourceId, version, source } } of data.sources.versions) {
    if (source.kind !== 'text' || !source.derivedFrom) continue
    const parent = source.derivedFrom
    if (!expected.link(sourceId, version, parent.sourceId, parent.version, 0)) return false
  }
  for (const row of before.objects) {
    if (row.kind !== 'source') continue
    if (!observed.add(row.alias, row.current)) return false
    for (const item of row.versions) if (!observed.version(row.alias, item.version)) return false
  }
  // Attachment and external pins can rule out a text endpoint even when
  // two otherwise indistinguishable sources have the same version count.
  const nonText = new Set(before.external.map(({ source }) => source.alias + '/' + source.version))
  for (const { relation, from } of before.links) {
    if (relation === 'attachment') nonText.add(from.alias + '/' + from.version)
  }
  for (const { relation, from, to, position } of before.links) {
    if (relation !== 'dependency' || !observed.has(from.alias)) continue
    if (nonText.has(from.alias + '/' + from.version) || nonText.has(to.alias + '/' + to.version) ||
        !observed.link(from.alias, from.version, to.alias, to.version, position)) return false
  }
  const dictionary = new Map<string, number>()
  const roots = expected.shapes(dictionary)
  return roots !== null && isDeepStrictEqual(roots, observed.shapes(dictionary))
}
