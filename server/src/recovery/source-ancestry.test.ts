import { expect, test } from 'vitest'
import type { TextParent } from '../../../contracts/core.ts'
import type { SourceDetail } from '../../../contracts/sources.ts'
import { planRestoreIds } from './restore-ids.ts'
import { remapSources } from './restore-sources.ts'
import { validateSourceAncestry } from './source-ancestry.ts'

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
function pin(n: number, version = 1, start = 0, end = 1): TextParent {
  return { sourceId: id(n), version, locator: { kind: 'text', start, end } }
}
function text(n: number, version = 1, parent?: TextParent, value = '合成文字'): SourceDetail {
  return {
    sourceId: id(n), version, parentVersion: version === 1 ? null : version - 1,
    source: { kind: 'text', text: value, ...(parent && { derivedFrom: parent }) },
    files: [], note: null, createdAt: '2026-12-11T12:00:00.000000Z',
  }
}
function link(n: number, version: number): SourceDetail {
  return { ...text(n, version), source: { kind: 'external', locator: '合成位置' } }
}
function fixture(history: readonly SourceDetail[]) {
  const heads = new Map<string, number>()
  for (const { sourceId, version } of history) heads.set(sourceId, Math.max(version, heads.get(sourceId) ?? 0))
  const plan = planRestoreIds(Array.from(heads.keys(), id => ({ kind: 'source' as const, id })))
  return {
    mapped: (n: number) => plan.remap('source', id(n)),
    restore: () => remapSources(plan, heads, history, new Map()),
  }
}

test('K7 remaps every parent in shuffled history without upgrading pins or rewriting literal text', () => {
  const literal = '🧪 甲 ' + id(1)
  const history = [
    text(3, 1, pin(2, 2, 3, 4)), text(2, 2, pin(1, 1, 2, 3), '改写乙🧪'),
    text(1, 2, undefined, '乙'), text(2, 1, pin(1, 1, 2, 3), '转述甲'), text(1, 1, undefined, literal),
  ]
  const before = structuredClone(history)
  const { restore, mapped } = fixture(history)
  const { sources, external } = restore()
  expect(external).toEqual([])
  expect(sources.map(row => [row.sourceId, row.version, row.parentVersion])).toEqual([
    [mapped(3), 1, null], [mapped(2), 1, null], [mapped(2), 2, 1], [mapped(1), 1, null], [mapped(1), 2, 1],
  ])
  const parent = { ...pin(1, 1, 2, 3), sourceId: mapped(1) }
  expect(sources.map(row => row.source)).toStrictEqual([
    { kind: 'text', text: '合成文字', derivedFrom: { ...pin(2, 2, 3, 4), sourceId: mapped(2) } },
    { kind: 'text', text: '转述甲', derivedFrom: parent },
    { kind: 'text', text: '改写乙🧪', derivedFrom: parent },
    { kind: 'text', text: literal }, { kind: 'text', text: '乙' },
  ])
  expect(() => validateSourceAncestry(sources.toReversed())).not.toThrow()
  expect(restore().sources).toEqual(sources)
  expect(history).toEqual(before)
})

test('unattributed legacy changes of type still restore and an older text version remains selectable', () => {
  validateSourceAncestry([])
  const old = [link(1, 2), text(1)]
  const legacy = fixture(old)
  expect(legacy.restore().sources).toStrictEqual(old.toReversed().map(row => ({ ...row, sourceId: legacy.mapped(1) })))
  const withChild = fixture([...old, text(2, 1, pin(1))])
  expect(withChild.restore().sources[2]!.source).toMatchObject({
    derivedFrom: { sourceId: withChild.mapped(1), version: 1 },
  })
})

test('code points include an astral symbol, combining mark and unmodified CRLF', () => {
  const rows = [text(1, 1, undefined, '🧪e\u0301\r\n乙'), text(2, 1, pin(1, 1, 0, 1)),
    text(3, 1, pin(1, 1, 2, 3)), text(4, 1, pin(1, 1, 5, 6)), text(5, 1, pin(1, 1, 0, 6))]
  expect(fixture(rows.toReversed()).restore().sources).toHaveLength(rows.length)
})

function refuses(rows: SourceDetail[]) {
  for (const history of [rows, rows.toReversed()]) {
    const before = structuredClone(history)
    expect(() => validateSourceAncestry(history)).toThrow(/^INVALID_SOURCE_ANCESTRY$/)
    expect(fixture(history).restore).toThrow(/^INVALID_RESTORE_SOURCES$/)
    expect(history).toEqual(before)
  }
}

const faults: [string, SourceDetail[]][] = [
  ['missing parent', [text(2, 1, pin(1))]],
  ['absent version', [text(1), text(2, 1, pin(1, 2))]],
  ['wrong kind even though the latest is text', [link(1, 1), text(1, 2), text(2, 1, pin(1))]],
  ['wrong version even though latest fits', [text(1, 1, undefined, '甲'), text(1, 2), text(2, 1, pin(1, 1, 1, 2))]],
  ['empty range', [text(1), text(2, 1, pin(1, 1, 1, 1))]],
  ['backwards range', [text(1), text(2, 1, pin(1, 1, 2, 1))]],
  ['fractional start', [text(1), text(2, 1, pin(1, 1, 0.5, 1))]],
  ['extra caller-supplied excerpt', [text(1), text(2, 1, Object.assign(pin(1), { excerpt: '合成' }))]],
  ['UTF-16 end past the last point', [text(1, 1, undefined, '🧪'), text(2, 1, pin(1, 1, 0, 2))]],
  ['malformed Unicode', [text(1, 1, undefined, '甲\ud800'), text(2, 1, pin(1))]],
  ['whitespace after emoji', [text(1, 1, undefined, '🧪　\r\n甲'), text(2, 1, pin(1, 1, 1, 4))]],
  ['blank short range masked by a valid longer one', [
    text(1, 1, undefined, '甲 乙'), text(2, 1, pin(1, 1, 1, 2)), text(3, 1, pin(1, 1, 0, 2)),
  ]],
  ['missing intermediate revision', [text(1), text(1, 3), text(2, 1, pin(1, 3))]],
  ['duplicate revision', [text(1), text(1), text(2, 1, pin(1))]],
  ['incorrect previous revision', [text(1), text(2, 1, pin(1)), { ...text(2, 2, pin(1)), parentVersion: null }]],
  ['new parent', [text(1), text(2), text(2, 2, pin(1))]],
  ['lost parent in middle', [text(1), text(2, 1, pin(1)), text(2, 2), text(2, 3, pin(1))]],
  ['changed source', [text(1), text(2, 1, pin(1)), text(2, 2, pin(3)), text(3)]],
  ['changed version', [text(1), text(1, 2), text(2, 1, pin(1)), text(2, 2, pin(1, 2))]],
  ['changed selection', [text(1), text(2, 1, pin(1)), text(2, 2, pin(1, 1, 0, 2))]],
  ['changed retelling type', [text(1), text(2, 1, pin(1)), link(2, 2)]],
  ['self reference', [text(1, 1, pin(1))]],
  ['cycle across historical pins', [text(1, 1, pin(2)), text(1, 2, pin(2)), text(2, 1, pin(1, 2))]],
]
test.each(faults)('rejects %s independently of input order', (_, rows) => refuses(rows))

test('the depth limit counts edges, not nodes, revisions or siblings', () => {
  const rows = [text(1), ...Array.from({ length: 32 }, (_, i) => text(i + 2, 1, pin(i + 1))),
    text(33, 2, pin(32)), text(34, 1, pin(32))]
  expect(fixture(rows.toReversed()).restore().sources).toHaveLength(rows.length)
  refuses([...rows, text(35, 1, pin(33, 2))])
})
