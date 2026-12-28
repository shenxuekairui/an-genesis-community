import { createHash } from 'node:crypto'
import { expect, test } from 'vitest'
import type { FieldVersion } from '../../../../contracts/field-definition.ts'
import type { BindingDetail } from '../../../../contracts/record-bindings.ts'
import type { SourceRef } from '../../../../contracts/records.ts'
import { projectFieldEvidence, type FieldEvidenceInput } from './field-evidence.ts'

const id = (n: number) => '00000000-0000-4000-a000-' + String(n).padStart(12, '0')
const fieldVersionId = id(40), runId = id(91)
const receipt = (version: number) => ({ recordId: id(90), revisionId: id(100 + version), version, runId })
const text = (n: number, start = 1) => ({ sourceId: id(n), version: 2, locator: { kind: 'text' as const, start, end: start + 4 } })
const s2 = text(2), s4 = text(4), s5 = text(5)
const whole = { sourceId: s5.sourceId, version: s5.version }
const reason = '私密判断理由，不转交。D:\\private\\log'
const definition: FieldVersion = {
  fieldId: id(39), fieldVersionId, version: 3, definition: {
    label: '私密标签', subject: '私密对象', meaning: '私密含义', method: '私密方法',
    input: { kind: 'quantity', unit: 'V' }, reference: 'Ag/AgCl', role: 'actual',
  },
}

function detail(version: number): BindingDetail {
  const { recordId, revisionId } = receipt(version)
  const evidence = version === 2 ? [] : version === 5 ? [s2, s4, s5] : [s2, s4]
  return structuredClone({
    recordId, revisionId, version, definitions: [definition],
    bindings: { fields: [{ fieldVersionId, entry: {
      fieldVersionId, runId, role: 'actual', status: 'confirmed', disputed: [3, 4, 6].includes(version),
      reference: 'Ag/AgCl', value: { kind: 'quantity', raw: '−1.40', unit: 'V' }, evidence,
    } }] },
  } satisfies BindingDetail)
}

// Use post-cut aliases, not the scenario's S2/S4/S5 labels. A whole-source
// reference at position 3 must never substitute for the selected range at 4.
function scope(refs: SourceRef[]): Pick<FieldEvidenceInput, 'sources' | 'projected'> {
  const aliases = new Map<string, string>()
  const sources: FieldEvidenceInput['sources'][number][] = []
  const evidence = refs.map(({ sourceId, version, locator }) => {
    const code = aliases.get(sourceId) ?? 'S-0' + (aliases.size + 1)
    if (!aliases.has(sourceId)) sources.push({ sourceId, code, version })
    aliases.set(sourceId, code)
    return { code, version, status: 'text' as const, ...(locator?.kind === 'text' && {
      location: '码点 [' + locator.start + ', ' + locator.end + ')', excerpt: '私密原文',
    }) }
  })
  return { sources, projected: { code: 'R-02', kind: 'experiment', version: 5, evidence } }
}

function sample(version: 3 | 5 | 6 = 5, selection?: SourceRef[]): FieldEvidenceInput {
  const dispute = version === 3
  const edit = dispute ? 3 : 5
  const refs = selection ?? (dispute ? [s2, s4, whole] : [s2, s4, whole, s5])
  const { sources, projected } = scope(refs)
  return structuredClone({
    pin: { ...receipt(version), code: 'R-02' },
    retained: { ...receipt(version), kind: 'experiment', sourceRefs: refs },
    projected: { ...projected, version }, sources, fields: detail(version), includeQuantity: fieldVersionId,
    review: {
      route: dispute ? 'POST /api/v1/review/dispute' : 'POST /api/v1/review/uphold',
      payload: { target: receipt(edit - 1), fieldVersionId, evidence: dispute ? [s2, s4] : [s5],
        reasonHash: createHash('sha256').update(reason).digest('hex') },
      result: { record: receipt(edit), childOperationId: id(66) },
      before: detail(edit - 1), edit: { action: 'edit', operationId: id(66), reason, fields: detail(edit) },
      ...(version === 6 && { undo: { action: 'undo' as const, undoes: receipt(edit).revisionId, record: receipt(version) } }),
    },
  } satisfies FieldEvidenceInput)
}

const refs = [{ code: 'S-01', version: 2, position: 1 }, { code: 'S-02', version: 2, position: 2 }]
const sources = [...refs, { code: 'S-03', version: 2, position: 4 }]
const base = { record: 'R-02', role: 'actual', unit: 'V' }
const disputed = { ...base, status: 'disputed', sources: refs }
const confirmed = { ...base, version: 5, status: 'confirmed', sources }

test('uses exact AC23 revision evidence, distinguishes a resolved value from its undo and never copies private text', () => {
  const input = sample()
  const before = structuredClone(input)
  const result = projectFieldEvidence(input)
  expect(result).toStrictEqual({ reviewVerified: true, content: [{
    ...confirmed, judgment: 'uphold', quantity: { raw: '−1.40', reference: 'Ag/AgCl' },
  }] })
  expect(projectFieldEvidence(sample(3))).toStrictEqual({
    reviewVerified: true, content: [{ ...disputed, version: 3, judgment: 'dispute' }],
  })
  expect(projectFieldEvidence(sample(6))).toStrictEqual({
    reviewVerified: true, content: [{ ...disputed, version: 6, judgment: 'undo-uphold' }],
  })
  expect(JSON.stringify(result)).not.toMatch(/私密|private|00000000-|reason|operation|task|suggestion|context/i)
  expect(input).toStrictEqual(before)
})

test('a compensation may follow later prose edits only if it restores the reviewed bindings', () => {
  const input = sample(6)
  const later = receipt(8)
  input.pin = { ...input.pin, ...later }
  input.retained = { ...input.retained, ...later }
  input.projected = { ...input.projected, version: later.version }
  input.fields = { ...input.fields, revisionId: later.revisionId, version: later.version }
  input.review!.undo = { action: 'compensate', undoes: receipt(5).revisionId, record: later }
  expect(projectFieldEvidence(input)).toStrictEqual({
    reviewVerified: true, content: [{ ...disputed, version: 8, judgment: 'undo-uphold' }],
  })
  input.fields.bindings!.fields[0]!.entry!.disputed = false
  expect(() => projectFieldEvidence(input)).toThrow('INVALID_HANDOFF_FIELD_EVIDENCE')
})

test('a source cut, different locator, later source or whole-source link gives no partial disclosure', () => {
  for (const last of [[], [text(5, 8)], [{ ...s5, version: 3 }]]) {
    const input = sample(5, [s2, s4, ...last])
    expect(projectFieldEvidence(input)).toStrictEqual({ content: [], reviewVerified: false })
  }
  expect(projectFieldEvidence(sample(5, [s2, s4, whole])).content).toEqual([])
  // An undo still has S2/S4. Cutting S5 also withholds the decision about S5.
  expect(projectFieldEvidence(sample(6, [s2, s4]))).toStrictEqual({
    content: [{ ...disputed, version: 6 }], reviewVerified: false,
  })
  const hidden = sample()
  hidden.retained.kind = 'discussion'
  hidden.projected = { ...hidden.projected, kind: 'discussion' }
  expect(projectFieldEvidence(hidden).content).toEqual([])
})

test('no approval is inferred from a K7 binding, three sources, a missing reason or generic confirmation', () => {
  const recovered = sample()
  delete recovered.review
  const noReason = sample()
  noReason.review!.edit.reason = null
  for (const input of [recovered, noReason]) {
    expect(projectFieldEvidence(input)).toStrictEqual({ content: [confirmed], reviewVerified: false })
  }
  const unapproved = sample()
  delete unapproved.includeQuantity
  expect(projectFieldEvidence(unapproved)).toStrictEqual({
    content: [{ ...confirmed, judgment: 'uphold' }], reviewVerified: true,
  })
  const ordinary = sample(6)
  delete ordinary.review
  expect(projectFieldEvidence(ordinary)).toStrictEqual({ content: [{ ...disputed, version: 6 }], reviewVerified: false })
})

test('only permitted units and quantitative actual/result slots survive, with no unverified value', () => {
  const input = sample()
  delete input.review
  const { fields } = input
  const slot = fields.bindings!.fields[0]!
  slot.entry!.evidence = []
  expect(projectFieldEvidence(input).content).toStrictEqual([{ ...confirmed, sources: [] }])
  const def = fields.definitions[0]!.definition
  def.input = { kind: 'quantity', unit: 'D:\\私密单位' }
  slot.entry!.value = { kind: 'quantity', raw: '0.0123', unit: def.input.unit }
  expect(projectFieldEvidence(input).content).toStrictEqual([{
    record: 'R-02', version: 5, role: 'actual', status: 'confirmed', sources: [],
  }])
  def.role = 'planned'
  slot.entry!.role = 'planned'
  expect(projectFieldEvidence(input).content).toEqual([])
  def.role = 'actual'
  slot.entry!.role = 'actual'
  def.input = { kind: 'text' }
  slot.entry!.value = { kind: 'text', raw: '私密建议' }
  expect(projectFieldEvidence(input).content).toEqual([])
})

test('redacted evidence and private context cannot authorize a value even with a matching receipt', () => {
  const hidden = sample()
  hidden.projected = { ...hidden.projected, evidence: hidden.projected.evidence.map((ref, i) =>
    i === 3 ? { ...ref, excerpt: '（路径或标识已隐藏）' } : ref) }
  expect(projectFieldEvidence(hidden)).toStrictEqual({ content: [confirmed], reviewVerified: false })
  const contextual = sample()
  for (const item of [contextual.fields, contextual.review!.before, contextual.review!.edit.fields]) {
    item.bindings!.fields[0]!.entry!.timepoint = '私密上下文'
  }
  expect(projectFieldEvidence(contextual)).toStrictEqual({
    content: [{ ...confirmed, judgment: 'uphold' }], reviewVerified: true,
  })
})

test('rejects mismatched receipts, versions, aliases, locators, changed numbers and unrelated undo links', () => {
  const mutations: ((i: FieldEvidenceInput) => void)[] = [
    i => { i.fields.revisionId = id(999) },
    i => { i.fields.version++ },
    i => { i.pin.runId = id(818) },
    i => { i.sources = i.sources.slice(0, 2) },
    i => { i.sources = i.sources.map(s => ({ ...s, code: '私密标号' })) },
    i => { i.sources = i.sources.map(s => ({ ...s, code: 'S-01' })) },
    i => { i.projected = { ...i.projected, code: 'R-01' } },
    i => { i.retained.sourceRefs[3] = text(5, 2) },
    i => { i.review!.edit.reason = '另一个理由' },
    i => { i.review!.result.childOperationId = id(812) },
    i => { i.review!.result.record.version++ },
    i => { i.review!.before.bindings!.fields[0]!.entry!.value = { kind: 'quantity', raw: '9.2', unit: 'V' } },
    i => { i.review!.payload.evidence = [text(5, 6)] },
  ]
  for (const change of mutations) {
    const input = sample()
    change(input)
    expect(() => projectFieldEvidence(input)).toThrow('INVALID_HANDOFF_FIELD_EVIDENCE')
  }
  const undo = sample(6)
  undo.review!.undo!.undoes = id(400)
  expect(() => projectFieldEvidence(undo)).toThrow('INVALID_HANDOFF_FIELD_EVIDENCE')
})
