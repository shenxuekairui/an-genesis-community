import { isDeepStrictEqual as same } from 'node:util'
import type { RecordDetail, SourceRef } from '../../../contracts/records.ts'
import type { BackupRevision } from './restore-records.ts'

function invalid(): never { throw new Error('INVALID_RESTORE_RECORDS') }

// Mirror the K3 split rule for an untrusted archive, without invoking any
// mutation or consulting the target's (still empty) record table.
export function includesPart(parent: SourceRef, child: SourceRef) {
  if (parent.sourceId !== child.sourceId || parent.version !== child.version) return false
  const box = parent.locator, part = child.locator
  if (!box) return true
  if (!part) return false
  switch (box.kind) {
    case 'cell': return same(part, box)
    case 'text': return part.kind === 'text' && box.start <= part.start && part.end <= box.end
    case 'page': return (part.kind === 'page' || part.kind === 'region') && part.page === box.page
    case 'region': return part.kind === 'region' && part.page === box.page &&
      box.x <= part.x && box.y <= part.y && part.x + part.w <= box.x + box.w && part.y + part.h <= box.y + box.h
  }
}

function key({ sourceId, version, locator }: SourceRef) {
  return JSON.stringify([sourceId, version, locator && Object.entries(locator).sort(([a], [b]) => a.localeCompare(b))])
}

// All targets got the same ordered list with existing pins skipped. Each
// appended sequence imposes precedence edges on that list. No new pins is
// legal only when at least one existing pin was common to all targets.
export function checkReferenceGroup(rows: BackupRevision[], previous: Map<string, RecordDetail>) {
  const occurrences = new Map<string, number>()
  const next = new Map<string, string[]>()
  const incoming = new Map<string, number>()
  for (const { snapshot } of rows) {
    const prefix = previous.get(snapshot.revisionId)!.sourceRefs.length
    let last: string | undefined
    for (const [i, ref] of snapshot.sourceRefs.entries()) {
      const pin = key(ref)
      occurrences.set(pin, (occurrences.get(pin) ?? 0) + 1)
      if (i < prefix) continue
      if (!next.has(pin)) next.set(pin, [])
      incoming.set(pin, (incoming.get(pin) ?? 0) + Number(last !== undefined))
      if (last !== undefined) next.get(last)!.push(pin)
      last = pin
    }
  }
  if (!next.size && ![...occurrences.values()].includes(rows.length)) invalid()
  const ready: string[] = []
  for (const [pin, count] of incoming) {
    if (occurrences.get(pin) !== rows.length) invalid()
    if (!count) ready.push(pin)
  }
  let consumed = 0
  while (ready.length) {
    consumed++
    for (const pin of next.get(ready.pop()!)!) {
      const count = incoming.get(pin)! - 1
      incoming.set(pin, count)
      if (!count) ready.push(pin)
    }
  }
  if (consumed !== next.size) invalid()
}
