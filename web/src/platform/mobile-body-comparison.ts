import type { RecordDetail } from '../../../contracts/records.ts'
import { computeTextDiffHunks, type TextDiffHunk } from '../../../modules/evidence/index.ts'
import type { RecordHit } from './mobile-revisions.ts'

export type CompareBodies = (earlier: number, later: number) => {
  same: boolean, hunks: readonly TextDiffHunk[],
} | undefined

// The evidence diff tokenizes a multi-line input by lines, a single line by
// code points. Remove shared edges first so adding just one LF cannot mark
// an entire long note. Never cut through a pair of UTF-16 code units.
function splitPair(text: string, offset: number) {
  return offset > 0 && offset < text.length && text.codePointAt(offset - 1)! > 0xffff
}

function compareText(before: string, after: string): readonly TextDiffHunk[] {
  if (before === after) return computeTextDiffHunks(before, after)
  const size = Math.min(before.length, after.length)
  let left = 0, tail = 0
  while (left < size && before[left] === after[left]) left++
  if (splitPair(before, left) || splitPair(after, left)) left--
  while (tail < size - left && before[before.length - tail - 1] === after[after.length - tail - 1]) tail++
  if (splitPair(before, before.length - tail) || splitPair(after, after.length - tail)) tail--
  const oldPart = before.slice(left, before.length - tail)
  const newPart = after.slice(left, after.length - tail)
  const hunks: TextDiffHunk[] = []
  if (left) hunks.push({ kind: 'equal', text: before.slice(0, left) })
  if (!oldPart) hunks.push({ kind: 'added', text: newPart })
  else if (!newPart) hunks.push({ kind: 'removed', text: oldPart })
  else hunks.push(...computeTextDiffHunks(oldPart, newPart))
  if (tail) hunks.push({ kind: 'equal', text: before.slice(-tail) })
  return hunks
}

// readHit has already checked the K3 envelope. Bind the pair to that one
// response, including versions outside the hit, without keeping a local draft.
export function bodyComparison(hit: RecordHit, versions: readonly RecordDetail[]): CompareBodies | undefined {
  const first = versions[0]
  if (!first || (!hit.latest && (hit.kind !== first.kind || !versions[hit.version - 1]))) return
  const bodies: string[] = []
  const seen = new Set<string>()
  for (const row of versions) {
    if (!row || row.recordId !== hit.recordId || row.kind !== first.kind ||
        row.version !== bodies.length + 1 || seen.has(row.revisionId) || typeof row.body !== 'string') return
    seen.add(row.revisionId)
    bodies.push(row.body)
  }
  return (earlier, later) => {
    if (!Number.isInteger(earlier) || !Number.isInteger(later) ||
        earlier < 1 || earlier >= later || later > bodies.length) return
    const before = bodies[earlier - 1]!
    const after = bodies[later - 1]!
    return { same: before === after, hunks: compareText(before, after) }
  }
}

const hiddenChar = /[\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u
export function hasHiddenText(text: string) { return hiddenChar.test(text) }

// Escape the escape character too. A literal "\n" must stay distinct from LF.
export function visibleWhitespace(text: string) {
  return text.replace(/[\\\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, char => {
    switch (char) {
      case '\\': return '\\\\'
      case ' ': return '\\s'
      case '\t': return '\\t'
      case '\n': return '\\n'
      case '\r': return '\\r'
      default: {
        const hex = char.codePointAt(0)!.toString(16)
        return hex.length > 4 ? '\\u{' + hex + '}' : '\\u' + hex.padStart(4, '0')
      }
    }
  })
}
