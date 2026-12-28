import { isDeepStrictEqual } from 'node:util'
import { Type as T } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { textParent, type TextParent } from '../../contracts/core.ts'
import { id } from '../../contracts/identity.ts'
import type { Inventory } from './inventory.ts'

const retired = T.Object({
  kind: T.Literal('source'), objectId: id, version: textParent.properties.version,
  deletedAt: T.String({ pattern: '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{6}Z$' }),
}, { additionalProperties: false })

type Range = TextParent['locator']
type Attribution = { pin: TextParent, versions: number }

// Keep non-whitespace prefix counts only at the requested boundaries. A
// heavily cited version still costs one pass, without copying its text.
function selections(text: string, ranges: Range[]) {
  const prefix = new Map<number, number>()
  for (const { start, end } of ranges) {
    prefix.set(start, 0)
    prefix.set(end, 0)
  }
  let offset = 0, content = 0
  for (const point of text) {
    if (/\S/u.test(point)) content++
    if (prefix.has(++offset)) prefix.set(offset, content)
  }
  return ranges.every(({ start, end }) => end <= offset && prefix.get(end)! > prefix.get(start)!)
}

// Each source has at most one parent. Mark the active path as -1 and cache
// completed distances so a shared ancestor never hides excess depth.
function bounded(parents: Map<string, Attribution>) {
  const depths = new Map<string, number>()
  for (const child of parents.keys()) {
    let cursor = child
    const path: string[] = []
    while (!depths.has(cursor)) {
      const edge = parents.get(cursor)
      if (!edge) break
      if (path.length === 32) return false
      depths.set(cursor, -1)
      path.push(cursor)
      cursor = edge.pin.sourceId
    }
    let depth = depths.get(cursor) ?? 0
    if (depth < 0 || depth + path.length > 32) return false
    while (path.length) depths.set(path.pop()!, ++depth)
  }
  return true
}

// The inventory reader checks uniqueness of (sourceId, version) and
// continuity separately. Local parentVersion never implies an attribution.
export function validAttributions(data: Inventory): boolean {
  const parents = new Map<string, Attribution>()
  for (const { detail: { sourceId, source } } of data.sources.versions) {
    if (source.kind === 'text' && (!/\S/u.test(source.text) || /[\u0000\p{Cs}]/u.test(source.text))) return false
    if (!('derivedFrom' in source)) continue
    if (source.kind !== 'text' || !Check(textParent, source.derivedFrom)) return false
    const pin = source.derivedFrom
    if (pin.locator.start >= pin.locator.end) return false
    const prior = parents.get(sourceId)
    if (!prior) parents.set(sourceId, { pin, versions: 1 })
    else if (!isDeepStrictEqual(prior.pin, pin)) return false
    else prior.versions++
  }
  if (!parents.size) return true
  const heads = new Map(data.sources.heads.map(row => [row.sourceId, row.version]))
  const hidden = new Set<string>()
  for (const row of data.trash ?? []) {
    if (row && typeof row === 'object' && 'kind' in row && row.kind === 'record') continue
    if (!Check(retired, row) || heads.get(row.objectId) !== row.version || hidden.has(row.objectId)) return false
    hidden.add(row.objectId)
  }

  const needed = new Map<string, Range[]>()
  for (const [child, { pin, versions }] of parents) {
    // A pin must be present from the first through the last revision.
    if (versions !== heads.get(child) || pin.version > (heads.get(pin.sourceId) ?? 0) ||
        (hidden.has(pin.sourceId) && !hidden.has(child))) return false
    const key = pin.sourceId + '/' + pin.version
    const ranges = needed.get(key) ?? []
    ranges.push(pin.locator)
    needed.set(key, ranges)
  }
  if (!bounded(parents)) return false
  for (const { detail: { sourceId, version, source } } of data.sources.versions) {
    const key = sourceId + '/' + version
    const ranges = needed.get(key)
    if (!ranges) continue
    if (source.kind !== 'text' || !selections(source.text, ranges)) return false
    needed.delete(key)
  }
  return !needed.size
}
