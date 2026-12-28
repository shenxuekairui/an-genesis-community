import { isDeepStrictEqual } from 'node:util'
import { Check } from '@sinclair/typebox/value'
import { textParent, type CreateSource, type TextParent } from '../../../contracts/core.ts'
import { Failure } from '../identity/service.ts'

const invalid = () => new Failure(400, 'INVALID_INPUT')
const maxEdges = 32
type ReadVisible = (id: string, version?: number) => Promise<{ version: number, source: CreateSource }>

function parentOf(source: CreateSource) {
  if (source.kind === 'text') return source.derivedFrom
  if ('derivedFrom' in source) throw invalid()
  return undefined
}

// A revision can change the wording, but can never rewrite the attribution
// established by version one. A source without attribution stays that way.
export function preserveParent(before: CreateSource, after: CreateSource) {
  if (!isDeepStrictEqual(parentOf(before), parentOf(after))) throw invalid()
}

function checkExcerpt(text: string, { start, end }: TextParent['locator']) {
  if (start >= end) throw invalid()
  let position = 0, hasContent = false
  for (const point of text) {
    if (position >= start) {
      if (/[\u0000\p{Cs}]/u.test(point)) throw invalid()
      if (point.trim()) hasContent = true
    }
    if (++position === end) {
      if (!hasContent) throw invalid()
      return
    }
  }
  throw invalid()
}

// Each lookup uses the same authorized transaction as the child. Only a
// new edge must name the current parent. All existing edges pin history,
// including the first edge when replaying a successful operation.
export async function checkAncestry(childId: string, source: CreateSource,
  mode: 'create' | 'pinned', read: ReadVisible) {
  let parent = parentOf(source)
  if (parent === undefined) return
  const visited = new Set([childId])
  while (parent !== undefined) {
    if (!Check(textParent, parent) || visited.size > maxEdges || visited.has(parent.sourceId)) throw invalid()
    const head = mode === 'create' && visited.size === 1
    visited.add(parent.sourceId)
    const row = await read(parent.sourceId, head ? undefined : parent.version)
    if (row.version !== parent.version) throw new Failure(409, 'STALE_PREVIEW')
    if (row.source.kind !== 'text') throw invalid()
    checkExcerpt(row.source.text, parent.locator)
    parent = parentOf(row.source)
  }
}
