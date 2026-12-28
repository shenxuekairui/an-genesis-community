import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from './identity.ts'
import { sourceRef } from './records.ts'

const closed = { additionalProperties: false }
const version = sourceRef.properties.version
const label = T.String({ minLength: 1, pattern: '\\S' })
const asset = T.Union([T.Literal('source'), T.Literal('file')])
const entity = T.Union([
  T.Literal('run'), T.Literal('measurement'), T.Literal('analysis'), T.Literal('record'),
])
export const traceRef = T.Object({
  kind: T.Union([asset, entity, T.Literal('sample')]), id, version,
}, closed)

const common = { id, version, label }
const node = T.Union([
  T.Object({ ...common, kind: entity }, closed),
  T.Object({ ...common, kind: T.Literal('sample'), state: label }, closed),
  T.Object({
    ...common, kind: asset,
    availability: T.Union([T.Literal('managed'), T.Literal('external'), T.Literal('missing'), T.Literal('text')]),
  }, closed),
])
const edge = T.Object({ id, from: traceRef, to: traceRef, role: label }, closed)
export const traceSnapshot = T.Object({
  root: traceRef, nodes: T.Array(node, { minItems: 1 }), edges: T.Array(edge), truncated: T.Boolean(),
}, closed)

type Immutable<T> = T extends object ? { readonly [K in keyof T]: Immutable<T[K]> } : T
export type TraceRef = Immutable<Static<typeof traceRef>>
export type TraceSnapshot = Immutable<Static<typeof traceSnapshot>>
export type TraceNode = TraceSnapshot['nodes'][number]
export type TraceEdge = TraceSnapshot['edges'][number]

// Bound to one authenticated space and read snapshot by the host. No caller
// supplied tenant, database handles, paths or credentials. Null hides absence vs denial.
export interface TracePort {
  read(root: TraceRef, signal?: AbortSignal): Promise<TraceSnapshot | null>
}

function key(ref: TraceRef) {
  return ref.kind + '/' + ref.id + '/' + ref.version
}

function displayable(text: string) {
  return !/[\p{Cc}\p{Cs}]/u.test(text) && /[^\s\p{Cf}]/u.test(text)
}

// Structural checks only. The provider enforces authorization and limits.
// B07 owns path enumeration. Unrelated records cannot ride along in a response.
export function isTraceSnapshot(value: unknown, requested: TraceRef): value is TraceSnapshot {
  if (!Check(traceRef, requested) || !Check(traceSnapshot, value) || key(requested) !== key(value.root)) return false
  const adjacent = new Map<string, string[]>()
  for (const item of value.nodes) {
    if (!item || adjacent.has(key(item)) || !displayable(item.label)) return false
    if (item.kind === 'sample' && !displayable(item.state)) return false
    if (item.kind === 'file' && (item.availability === 'external' || item.availability === 'text')) return false
    adjacent.set(key(item), [])
  }
  const root = key(requested)
  if (!adjacent.has(root)) return false
  const edges = new Set<string>()
  for (const item of value.edges) {
    if (!item || edges.has(item.id) || !displayable(item.role)) return false
    edges.add(item.id)
    const from = key(item.from)
    const to = key(item.to)
    const left = adjacent.get(from)
    const right = adjacent.get(to)
    if (!left || !right || from === to) return false
    left.push(to)
    right.push(from)
  }
  const seen = new Set([root])
  for (const here of seen) for (const next of adjacent.get(here)!) seen.add(next)
  return seen.size === adjacent.size
}
