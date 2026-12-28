import { isDeepStrictEqual as same } from 'node:util'
import { Check } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import { sourceRef, type SourceRef } from '../../../contracts/records.ts'
import { sourceDetail, type SourceDetail } from '../../../contracts/sources.ts'
import { isParaphraseMarkerText } from '../features/candidates/classifier.ts'
import { validateLocator } from '../records/validation.ts'

// Supplied by the authenticated caller from current, visible K2 heads after
// checking original bytes. derivedFrom is a trusted provenance edge, never
// an assertion read from a model response or a user's pasted document.
export type ReviewSource = { spaceId: string, detail: SourceDetail, derivedFrom?: SourceRef }

export class ReviewError extends Error {
  readonly code: 'INVALID_INPUT' | 'NOT_FOUND' | 'STALE_PREVIEW' | 'REVIEW_REQUIRED'
  constructor(code: ReviewError['code']) {
    super(code)
    this.code = code
  }
}

export function invalid(): never { throw new ReviewError('INVALID_INPUT') }
export function stale(): never { throw new ReviewError('STALE_PREVIEW') }
export function missing(): never { throw new ReviewError('NOT_FOUND') }
export function manual(): never { throw new ReviewError('REVIEW_REQUIRED') }

// A declaration of retelling can only remove support. Never infer a positive
// provenance link, an author or a source ID from user-entered text.
function marked(text: string) {
  return isParaphraseMarkerText(text) ||
    /(?<!非|不是|没有)(?:整理自|摘编自|转引自|(?:转述|复述|重述|改写)(?:自|[:：]))/u.test(text)
}

// A quote may contain just a number. Check the sentence that owns the quote
// on the locked version, without treating every other sentence as a copy.
// Positions in the contract count Unicode code points, not UTF-16 units.
function attributed(text: string, start: number, end: number) {
  let point = 0, offset = 0, beginning = 0, heading = false
  for (const character of text) {
    const boundary = /[。！？!?；;\r\n]/u.test(character) ||
      (character === '.' && (offset + 1 === text.length || /\s/u.test(text[offset + 1]!)))
    if (boundary) {
      const sentence = text.slice(beginning, offset).trim()
      if (point >= start && sentence && (heading || marked(sentence))) return true
      if (point >= end - 1) return false
      if (sentence) heading = /[:：]$/u.test(sentence) && marked(sentence)
      beginning = offset + character.length
    }
    offset += character.length
    point++
  }
  return heading || marked(text.slice(beginning))
}

export function evidenceIndex(spaceId: string, sources: readonly ReviewSource[]) {
  if (!Check(id, spaceId)) invalid()
  const heads = new Map<string, ReviewSource>()
  for (const row of sources) {
    if (row.spaceId !== spaceId) missing()
    if (!Check(sourceDetail, row.detail) || heads.has(row.detail.sourceId)) invalid()
    heads.set(row.detail.sourceId, row)
  }

  function get(ref: SourceRef) {
    if (!Check(sourceRef, ref)) invalid()
    const row = heads.get(ref.sourceId)
    if (!row) missing()
    const { version, source, files } = row.detail
    if (version !== ref.version || files.some(f => f.state !== 'verified')) stale()
    if (source.kind === 'managed' && (files.length !== source.files.length ||
        source.files.some(file => !files.some(f => f.localFileId === file.localFileId)))) stale()
    if (source.kind === 'external' && source.details?.missing) stale()
    if (ref.locator) {
      try { validateLocator(source, ref.locator) } catch { stale() }
    }
    return row
  }

  const fragments = new Map<string, string>()
  function text(ref: SourceRef) {
    const { source } = get(ref).detail
    const range = ref.locator
    if (source.kind !== 'text' || range?.kind !== 'text') return undefined
    const key = [ref.sourceId, range.start, range.end].join('/')
    const cached = fragments.get(key)
    if (cached !== undefined) return cached
    let i = 0, result = ''
    for (const point of source.text) {
      if (i >= range.end) break
      if (i++ >= range.start) result += point
    }
    fragments.set(key, result)
    return result
  }

  const attributions = new Map<string, boolean>()
  function referenceOnly(ref: SourceRef) {
    const { source } = get(ref).detail
    if (source.kind !== 'text') return false
    // Keep a declared retelling as a reference. It does not authorize
    // loading or attaching an unselected ancestor to this review.
    if (source.derivedFrom) return true
    const range = ref.locator?.kind === 'text' ? ref.locator : undefined
    const start = range?.start ?? 0, end = range?.end ?? Infinity
    const key = [ref.sourceId, start, end].join('/')
    let result = attributions.get(key)
    if (result === undefined) {
      result = (!!source.title && marked(source.title)) || attributed(source.text, start, end)
      attributions.set(key, result)
    }
    return result
  }

  function collect(pins: readonly SourceRef[]) {
    const refs: SourceRef[] = []
    const links: { from: SourceRef, derivedFrom: SourceRef }[] = []
    const roots = new Set<string>()
    for (const pin of pins) {
      const visited = new Set<string>()
      let ref: SourceRef | undefined = pin
      while (ref) {
        const row = get(ref)
        if (visited.has(ref.sourceId)) invalid()
        visited.add(ref.sourceId)
        if (refs.some(item => same(item, ref))) break
        if (refs.length >= 256) manual()
        refs.push(ref)
        const parent = row.derivedFrom
        if (parent) links.push({ from: ref, derivedFrom: parent })
        else if (!referenceOnly(ref)) roots.add(ref.sourceId)
        ref = parent
      }
    }
    // Several locators, copies or transitive retellings of one source give
    // one provenance root. This is not a vote for any proposed value.
    return structuredClone({ refs, links, rootCount: roots.size })
  }
  return { collect, text, referenceOnly }
}

export type ReviewEvidence = ReturnType<ReturnType<typeof evidenceIndex>['collect']>
