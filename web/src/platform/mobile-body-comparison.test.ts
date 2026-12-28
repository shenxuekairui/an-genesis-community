import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { RecordDetail } from '../../../contracts/records.ts'
import { bodyComparison, visibleWhitespace } from './mobile-body-comparison.ts'

const recordId = crypto.randomUUID()
const latest = { recordId, latest: true } as const
const hit = { recordId, version: 2, kind: 'observation' } as const
const now = '2026-12-25T02:00:00.000Z'

function row(version: number, body = ''): RecordDetail {
  return {
    recordId, version, revisionId: crypto.randomUUID(), body, kind: 'observation', execution: 'draft',
    createdAt: now, modifiedAt: now, filing: 'unfiled', occurred: { precision: 'unknown', localDate: null },
    sourceRefs: [], relatedIds: [], sections: {}, events: [], mergedInto: null, mergedIds: [],
  }
}

test('the entire sequence must belong to the selected record and kind, even outside the pair', () => {
  const first = row(1), second = row(2), third = row(3)
  const invalid: RecordDetail[][] = [
    [], [second], [first, third], [first, third, second], [first, second, second],
    [first, second, { ...third, revisionId: first.revisionId }],
    [first, second, { ...third, recordId: crypto.randomUUID() }],
    [first, second, { ...third, kind: 'note' }],
  ]
  for (const rows of invalid) {
    assert.equal(bodyComparison(latest, rows), undefined)
    assert.equal(bodyComparison(hit, rows), undefined)
  }
  assert.equal(bodyComparison(hit, [first]), undefined)
  assert.equal(bodyComparison({ ...hit, kind: 'note' }, [first, second]), undefined)
  assert.equal(bodyComparison(latest, [first])!(1, 2), undefined)
})

test('no fallback or stale text for an invalid selection or a reused bridge array', () => {
  const rows = [row(1, '旧值'), row(2, '过渡'), row(3, '新值')]
  const compare = bodyComparison(hit, rows)!
  rows[0]!.body = '后改'
  rows.reverse()
  for (const [a, b] of [[0, 1], [1, 1], [2, 1], [1, 4], [1.5, 3], [1, NaN], [1, Infinity]] as const) {
    assert.equal(compare(a, b), undefined)
  }
  assert.deepEqual(compare(1, 3)?.hunks, [
    { kind: 'removed', text: '旧' }, { kind: 'added', text: '新' }, { kind: 'equal', text: '值' },
  ])
})

test('both sides reconstruct exactly without trimming, coercion or eliding long passages', () => {
  for (const [a, b] of [
    ['', ''], ['', '无正文'], [' ', ''], ['甲\r\n乙', '甲\n乙\n'],
    [' 🧪−0.00 mV\t', '🧪−0.00 mV\t '], ['μL', 'µL'], ['a\u0301', 'á'],
    ['甲'.repeat(600) + '😀', '乙'.repeat(600) + '😃'],
  ] as const) {
    const { same, hunks } = bodyComparison(hit, [row(1, a), row(2, b)])!(1, 2)!
    assert.equal(same, a === b)
    assert.equal(hunks.filter(h => h.kind !== 'added').map(h => h.text).join(''), a)
    assert.equal(hunks.filter(h => h.kind !== 'removed').map(h => h.text).join(''), b)
    for (const { text } of hunks) assert.doesNotMatch(text, /[\ud800-\udfff]/u)
  }
})

test('visible whitespace distinguishes literal escapes, line endings, tabs and unusual spaces', () => {
  assert.equal(visibleWhitespace(' \t\r\n\\n\u00a0\u3000\u200b'), '\\s\\t\\r\\n\\\\n\\u00a0\\u3000\\u200b')
  assert.notEqual(visibleWhitespace('\\s'), visibleWhitespace(' '))
  assert.equal(visibleWhitespace(' 🧪 −0.00 mV '), '\\s🧪\\s−0.00\\smV\\s')
})

test('a line ending or a narrow change inside a long line highlights only the changed code points', () => {
  const prefix = '仪器🧪'.repeat(300)
  const suffix = ' 21.70 µA'.repeat(300)
  for (const [a, b] of [['', '\n'], ['\r\n', '\n'], ['🧪', '🧫'], ['😀', '🈀'], ['−', '']] as const) {
    for (const end of ['', suffix]) {
      const comparison = bodyComparison(hit, [row(1, prefix + a + end), row(2, prefix + b + end)])!(1, 2)!
      const changed = comparison.hunks.filter(h => h.kind !== 'equal')
      expectUnchanged(comparison.hunks.map(h => h.text))
      assert.equal(changed.filter(h => h.kind === 'removed').map(h => h.text).join(''), a === '\r\n' ? '\r' : a)
      assert.equal(changed.filter(h => h.kind === 'added').map(h => h.text).join(''), a === '\r\n' ? '' : b)
    }
  }
  function expectUnchanged(parts: string[]) {
    assert.ok(parts[0]?.startsWith(prefix))
    for (const part of parts) assert.doesNotMatch(part, /[\ud800-\udfff]/u)
  }
})

test('invisible edits remain distinguishable from literal escape text in display mode', () => {
  const value = '\u0085\u200d\u2060\u202e\ufe0f\u{e0100}'
  const visible = '\\u0085\\u200d\\u2060\\u202e\\ufe0f\\u{e0100}'
  assert.equal(visibleWhitespace(value), visible)
  assert.notEqual(visibleWhitespace(visible), visible)
})
