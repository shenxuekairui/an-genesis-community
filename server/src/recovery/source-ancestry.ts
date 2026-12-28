import { isDeepStrictEqual as same } from 'node:util'
import { Check } from '@sinclair/typebox/value'
import { textParent, type TextParent } from '../../../contracts/core.ts'
import type { SourceDetail } from '../../../contracts/sources.ts'

type History = { versions: Map<number, SourceDetail>, parent: TextParent | undefined }
type TextSource = Extract<SourceDetail['source'], { kind: 'text' }>
const maxEdges = 32
function invalid(): never { throw new Error('INVALID_SOURCE_ANCESTRY') }

// For ranges ending at the same position, a nonblank point in the shortest
// range proves all of them. Scan even a heavily quoted parent only once.
function checkSelections(text: string, starts: Map<number, number>) {
  let end = 0, lastContent = -1
  for (const point of text) {
    if (point.trim()) lastContent = end
    const start = starts.get(++end)
    if (start === undefined) continue
    if (lastContent < start) invalid()
    starts.delete(end)
    if (!starts.size) return
  }
  invalid() // An end offset exceeded the number of Unicode code points.
}

// The caller supplies one authorized space's complete K2 rows, with the
// usual per-row metadata and file checks. Never resolve against live heads.
export function validateSourceAncestry(history: readonly SourceDetail[]): void {
  const groups = new Map<string, History>()
  for (const row of history) {
    const { sourceId, version, parentVersion, source } = row
    if (!Number.isInteger(version) || version < 1 || version > history.length ||
        parentVersion !== (version === 1 ? null : version - 1)) invalid()
    if (source.kind === 'text' && (!source.text.trim() || /[\u0000\ud800-\udfff]/u.test(source.text))) invalid()
    if ('derivedFrom' in source && (source.kind !== 'text' || !Check(textParent, source.derivedFrom))) invalid()
    const parent = source.kind === 'text' ? source.derivedFrom : undefined
    const group = groups.get(sourceId) ?? { versions: new Map<number, SourceDetail>(), parent }
    // Older, unattributed sources can change kind. A retelling is always
    // text and must carry the same full pin from its first version onward.
    if (group.versions.has(version) || !same(group.parent, parent)) invalid()
    group.versions.set(version, row)
    groups.set(sourceId, group)
  }

  const selections = new Map<TextSource, Map<number, number>>()
  for (const [id, { versions, parent }] of groups) {
    for (let version = 1; version <= versions.size; version++) if (!versions.has(version)) invalid()
    if (!parent) continue
    const pinned = groups.get(parent.sourceId)?.versions.get(parent.version)?.source
    const { start, end } = parent.locator
    if (pinned?.kind !== 'text' || start >= end) invalid()
    const starts = selections.get(pinned) ?? new Map<number, number>()
    starts.set(end, Math.max(start, starts.get(end) ?? 0))
    selections.set(pinned, starts)

    const seen = new Set([id])
    let edge: TextParent | undefined = parent
    while (edge) {
      if (seen.has(edge.sourceId) || seen.size > maxEdges) invalid()
      seen.add(edge.sourceId)
      edge = (groups.get(edge.sourceId) ?? invalid()).parent
    }
  }
  for (const [source, starts] of selections) checkSelections(source.text, starts)
}
