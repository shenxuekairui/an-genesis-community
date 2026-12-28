import { expect, test } from 'vitest'
import type { CreateSource, TextParent } from '../../contracts/core.ts'
import { checkBackup } from './backup.ts'
import { frame, pin, sample } from './demo.ts'
import { parseInventory } from './inventory.ts'

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const text = (value = '合成原文'): CreateSource => ({ kind: 'text', text: value })
const external: CreateSource = { kind: 'external', locator: 'synthetic-only/2/fid' }
function quote(parent: number, version = 1, start = 0, end = 1, value = '合成转述'): CreateSource {
  const derivedFrom: TextParent = { sourceId: id(parent), version, locator: { kind: 'text', start, end } }
  return { kind: 'text', text: value, derivedFrom }
}

// Each row names one source followed by all its versions, oldest first.
// The demo already has a managed source (2) and an external reference (3).
type History = [number, CreateSource, ...CreateSource[]]
function verify(rows: History[], reverse: boolean) {
  const { inventory, original } = sample()
  const { heads, versions } = inventory.sources
  const { authorId, detail: { createdAt } } = versions[0]!
  for (const [number, ...history] of rows) {
    const sourceId = id(number)
    heads.push({ sourceId, version: history.length, createdAt })
    history.forEach((source, i) => versions.push({ authorId, detail: {
      sourceId, version: i + 1, parentVersion: i || null, createdAt, source, files: [], note: null,
    } }))
  }
  if (reverse) {
    heads.reverse()
    versions.reverse()
  }
  // Every negative example must pass the wire schema. Issue both digests
  // over these exact bytes to isolate the independent provenance check.
  const json = JSON.stringify(inventory)
  parseInventory(Buffer.from(json))
  const bytes = frame(json, original)
  return checkBackup(bytes, pin(bytes))
}

test('copy verification follows a three-level chain through historical text even after a legacy type change', () => {
  // The combining mark and both characters of CRLF each occupy a code point.
  const rows: History[] = [
    [10, text('🧪e\u0301\r\n乙'), external],
    [11, quote(10, 1, 5, 6), quote(10, 1, 5, 6, '摘要🧪')],
    [12, quote(11, 2, 2, 3)], [13, quote(10, 1, 0, 1)], [14, quote(10, 1, 2, 3)],
  ]
  for (const reverse of [false, true]) {
    const result = verify(rows, reverse)
    expect(result).toMatchObject({ status: 'copy-verified', reconciliation: 'not-supplied',
      sources: 7, sourceVersions: 10, verifiedFiles: 1, externalToCheck: 2 })
    expect(JSON.stringify(result)).not.toMatch(/00000000|合成|摘要|synthetic-only|🧪/)
  }
})

const faults: [string, History[]][] = [
  ['external location', [[10, quote(3)]]],
  ['verified managed file', [[10, quote(2, 2)]]],
  ['external version with a text head', [[10, external, text()], [11, quote(10)]]],
  ['unknown source', [[10, quote(99)]]],
  ['absent parent version', [[10, text()], [11, quote(10, 2)]]],
  ['excerpt fitting only the head', [[10, text('乙'), text()], [11, quote(10, 1, 1, 2)]]],
  ['UTF-16 length instead of code points', [[10, text('🧪')], [11, quote(10, 1, 0, 2)]]],
  ['empty excerpt', [[10, text()], [11, quote(10, 1, 1, 1)]]],
  ['reversed excerpt', [[10, text()], [11, quote(10, 1, 2, 1)]]],
  ['whitespace after emoji', [[10, text('🧪　\r\n乙')], [11, quote(10, 1, 1, 4)]]],
  ['blank excerpt sharing an end with a valid excerpt',
    [[10, text('甲 乙')], [11, quote(10, 1, 1, 2)], [12, quote(10, 1, 0, 2)]]],
  ['blank child text', [[10, text()], [11, quote(10, 1, 0, 1, '　\t')]]],
  ['NUL in child text', [[10, text()], [11, quote(10, 1, 0, 1, '甲\u0000')]]],
  ['unpaired surrogate in parent text', [[10, text('甲\ud800')], [11, quote(10)]]],
  ['added parent', [[10, text()], [11, text(), quote(10)]]],
  ['lost parent in an intermediate revision', [[10, text()], [11, quote(10), text(), quote(10)]]],
  ['changed to an external source', [[10, text()], [11, quote(10), external]]],
  ['rebound to identical text in another source', [[10, text()], [11, text()], [12, quote(10), quote(11)]]],
  ['rebound to another version', [[10, text(), text()], [11, quote(10), quote(10, 2)]]],
  ['rebound to another selection', [[10, text()], [11, quote(10), quote(10, 1, 0, 2)]]],
  ['self-reference', [[10, quote(10)]]],
  ['cycle through historical versions', [[10, quote(11), quote(11)], [11, quote(10, 2), quote(10, 2)]]],
]
test.each(faults)('copy verification rejects %s in either wire order', (_, rows) => {
  for (const reverse of [false, true]) {
    expect(verify(rows, reverse)).toEqual({ status: 'failed', code: 'SOURCE_ATTRIBUTION' })
  }
})

test('copy verification allows 32 parent edges, including sibling and revision history, and refuses 33', () => {
  const rows: History[] = [[10, text()]]
  for (let n = 11; n < 42; n++) rows.push([n, quote(n - 1)])
  rows.push([42, quote(41), quote(41)], [43, quote(41)])
  for (const reverse of [false, true]) {
    expect(verify(rows, reverse).status).toBe('copy-verified')
    expect(verify([...rows, [44, quote(42, 2)]], reverse)).toEqual({ status: 'failed', code: 'SOURCE_ATTRIBUTION' })
  }
})
