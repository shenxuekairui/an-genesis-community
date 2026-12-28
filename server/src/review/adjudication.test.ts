import { expect, test } from 'vitest'
import type { FieldVersion } from '../../../contracts/field-definition.ts'
import { confirmedQuantity, type FieldValue } from '../../../contracts/field-value.ts'
import { modelExample } from '../../../contracts/model-fixture.ts'
import type { SelectedSource } from '../../../contracts/model-preview.ts'
import type { ModelSuggestion } from '../../../contracts/model-suggestions.ts'
import type { RecordDetail, RecordReceipt } from '../../../contracts/records.ts'
import { reviewCandidates } from '../features/candidates/index.ts'
import { decideReview, previewReview, upholdConfirmed, type ReviewInput, type ReviewSource } from './adjudication.ts'

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const spaceId = id(100)
const target = { recordId: id(1), version: 3, revisionId: id(101), runId: id(102) }
const stamp = '2026-12-23T00:00:00Z'
const receipt = { jobId: id(103), elapsedMs: 12, modelId: 'synthetic-text', status: 'succeeded', failure: null } as const

function source(n: number, text: string, version = 1) {
  const ref: SelectedSource = {
    sourceId: id(n), version, locator: { kind: 'text', start: 0, end: Array.from(text).length },
  }
  const row: ReviewSource = { spaceId, detail: {
    sourceId: ref.sourceId, version, files: [], source: { kind: 'text', text }, createdAt: stamp,
    parentVersion: version > 1 ? version - 1 : null, note: null,
  } }
  return { ref, row, text }
}

function field(n: number, label: string, role: FieldValue['role'], unit: string): FieldVersion {
  return {
    fieldId: id(200 + n), fieldVersionId: id(300 + n), version: 1,
    definition: { label, meaning: label, subject: 'B 组', method: '人工核对', role,
      input: { kind: 'quantity', unit }, ...(unit === 'V' && { reference: 'Ag/AgCl' }) },
  }
}

function owner(definitions: FieldVersion[], entry?: FieldValue, pin: RecordReceipt = target) {
  const record: RecordDetail = {
    ...pin, kind: 'experiment', body: '合成实验', occurred: { localDate: null, precision: 'unknown' },
    sourceRefs: entry?.evidence ?? [], execution: 'ended', sections: {}, relatedIds: [], events: [],
    filing: 'partial', createdAt: stamp, modifiedAt: stamp, mergedInto: null, mergedIds: [],
  }
  return { spaceId, record, fields: {
    recordId: pin.recordId, version: pin.version, revisionId: pin.revisionId, definitions,
    bindings: { fields: definitions.map(({ fieldVersionId }) => ({
      fieldVersionId, ...(entry?.fieldVersionId === fieldVersionId && { entry }),
    })) },
  } }
}

const s2 = source(12, '−1.40 V')
const s4 = source(14, '−1.50 V')
const s5 = source(15, '已核对原始日志，维持纸本电位')
const potential = field(1, '电位', 'actual', 'V')
const { fieldVersionId } = potential
const current: FieldValue = {
  fieldVersionId, role: 'actual', runId: target.runId, reference: 'Ag/AgCl', status: 'confirmed',
  disputed: false, value: { kind: 'quantity', raw: '−1.40', unit: 'V' }, evidence: [s2.ref],
}
const suggestion = (s: ReturnType<typeof source>, n = 1): ModelSuggestion => ({
  id: id(400 + n), sourceRefs: [s.ref], value: s.text, role: 'operation', uncertain: false, reason: '核对电位',
})
function review(s = s4, entry: FieldValue | null = current): ReviewInput {
  const item = suggestion(s)
  return structuredClone({
    spaceId, records: [owner([potential], entry ?? undefined)], sources: [s2.row, s.row],
    job: { spaceId, receipt, scope: {
      modelId: receipt.modelId, context: '', sourceRefs: [s.ref], targetVersions: [{ recordId: id(1), version: 3 }],
    }, suggestions: { transcript: s.text, suggestions: [item] } },
    alignments: [{ suggestionId: item.id, target, field: potential, semantic: 'operation' }],
  })
}
const choose = { target, fieldVersionId, suggestionId: id(401) }
const accept = { action: 'accept', choices: [choose], reason: '人工确认', jobId: receipt.jobId } as const
const flag = { ...accept, action: 'flag', reason: '讨论与纸本冲突' } as const

test('AC23 · S4 只挂争议，S5 在新修订维持 S2，三处依据保留，重识别不能改值', () => {
  const input = review()
  expect(previewReview(input)[0]).toMatchObject({ state: 'conflict', batchEligible: false })
  expect(() => decideReview(input, accept)).toThrow('REVIEW_REQUIRED')
  const change = decideReview(input, flag).changes[0]!
  expect(change.before).toEqual(current)
  expect(change.after).toEqual({ ...current, disputed: true, evidence: [s2.ref, s4.ref] })
  expect(confirmedQuantity(potential, change.after)).toBeNull()
  const next = { ...target, revisionId: id(113), version: 4 }
  const records = [owner([potential], change.after, next)]
  const world = { spaceId, records, sources: [s2.row, s4.row, s5.row] }
  const decision = { target: next, fieldVersionId, evidence: [s5.ref], reason: '核对原始日志' }
  expect(() => decideReview({ ...input, ...world }, flag)).toThrow('STALE_PREVIEW')
  expect(() => upholdConfirmed(world, { ...decision, target })).toThrow('STALE_PREVIEW')
  const upheld = upholdConfirmed(world, decision)
  expect(upheld.evidence.rootCount).toBe(3)
  expect(upheld.after.evidence).toEqual([s2.ref, s4.ref, s5.ref])
  expect(confirmedQuantity(potential, upheld.after)).toEqual({ raw: '−1.40', unit: 'V' })
  expect(change.after.disputed).toBe(true)
  expect(input).toEqual(review())
})

test('AC24 · K6 原有三句六排列经 C04 后按角色归属，顺序不改变最终字段', () => {
  const { request, result } = modelExample()
  const lines = result.transcript.split('\n')
  const fields = [field(2, '读数时点', 'actual', '分钟'), field(3, '实际时长', 'actual', '分钟'),
    field(4, '计划时长', 'planned', '分钟')]
  const byRole = { timepoint: fields[0]!, duration: fields[1]!, plan: fields[2]! }
  for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    const scope = { ...request, sourceRefs: order.map(i => request.sourceRefs[i]!) }
    const normalized = reviewCandidates({
      scope, renderedInputs: { context: '', items: order.map(i => ({ kind: 'text', text: lines[i]! })) },
      response: { transcript: result.transcript, suggestions: order.map(i => result.suggestions[i]!) },
    })
    const alignments = normalized.suggestions.suggestions.map(item => ({
      suggestionId: item.id, target, field: byRole[item.role as keyof typeof byRole], semantic: item.role,
    }))
    const input: ReviewInput = {
      spaceId, records: [owner(fields)], sources: [source(2, result.transcript, 2).row], alignments,
      job: { spaceId, receipt, scope, suggestions: normalized.suggestions },
    }
    const choices = alignments.map(a => ({ target, fieldVersionId: a.field.fieldVersionId, suggestionId: a.suggestionId }))
    const plan = decideReview(input, { ...accept, choices })
    const changes = new Map(plan.changes.map(c => [c.fieldVersionId, c.after]))
    expect(fields.map(f => changes.get(f.fieldVersionId)?.value)).toEqual(
      ['10', '25', '30'].map(raw => ({ kind: 'quantity', raw, unit: '分钟' })))
    expect(changes.get(fields[2]!.fieldVersionId)?.role).toBe('planned')
    expect(changes.get(fields[2]!.fieldVersionId)).not.toHaveProperty('runId')
    expect(confirmedQuantity(fields[2]!, changes.get(fields[2]!.fieldVersionId))).toBeNull()
  }
})

test('AC24 · 裁掉转述标签的数值不能直接采纳或触发冲突，原文仍可引用', () => {
  const clip = (prefix: string, suffix: string) => {
    const input = review(s4, null)
    const source = input.sources[1]!.detail.source
    if (source.kind !== 'text') throw new Error('Expected text')
    source.text = prefix + s4.text + suffix
    const start = Array.from(prefix).length
    const ref = { ...s4.ref, locator: { kind: 'text' as const, start, end: start + Array.from(s4.text).length } }
    input.job.scope.sourceRefs = [ref]
    input.job.suggestions.suggestions[0]!.sourceRefs = [ref]
    return input
  }
  for (const input of [clip('🧪 原件已收。转述：抄自 S2，', '。'), clip('整理自 S2，', '。'),
    clip('转述：\n', '。'), clip('', '（转述）。'), clip('', '（转述自 S2）。')]) {
    const [row] = previewReview(input)
    expect(row).toMatchObject({ state: 'uncertain', batchEligible: false,
      evidence: { refs: input.job.scope.sourceRefs, rootCount: 0 } })
    expect(() => decideReview(input, accept)).toThrow('REVIEW_REQUIRED')
    input.records = [owner([potential], current)]
    expect(() => decideReview(input, flag)).toThrow('REVIEW_REQUIRED')
  }
  const direct = clip('上次转述：待确认。🧪 原始日志读数 ', '。转述：另一段。')
  expect(previewReview(direct)[0]).toMatchObject({ state: 'new', batchEligible: true, evidence: { rootCount: 1 } })
  expect(decideReview(direct, accept).changes).toHaveLength(1)
  expect(previewReview(clip('非转述：仪器实测 ', '。'))[0]).toMatchObject({ state: 'new', batchEligible: true })
})

test('AC24 · 整理文字不含标记也仅作引用，不把未选的父来源自动加入任务', () => {
  const input = review(s4, null)
  const child = input.sources[1]!.detail.source
  if (child.kind !== 'text') throw new Error('Expected a text source')
  child.derivedFrom = { sourceId: s2.ref.sourceId, version: s2.ref.version,
    locator: { kind: 'text', start: 0, end: 5 } }
  input.sources = [input.sources[1]!]
  const [row] = previewReview(input)
  expect(row).toMatchObject({ state: 'uncertain', batchEligible: false,
    evidence: { refs: [s4.ref], links: [], rootCount: 0 } })
  expect(() => decideReview(input, accept)).toThrow('REVIEW_REQUIRED')
})

test('AC24 · 多级转述保留链，重复支持只记一次，原始小数精度不被建议改写', () => {
  const first = source(18, '-1.4 V')
  const copy = source(19, '-1.4 V')
  first.row.derivedFrom = s2.ref
  copy.row.derivedFrom = first.ref
  const input = review(copy)
  input.sources = [...input.sources, first.row]
  const row = previewReview(input)[0]!
  expect(row.state).toBe('same')
  expect(row.evidence.links).toHaveLength(2)
  expect(row.evidence.rootCount).toBe(1)
  const change = decideReview(input, accept).changes[0]!
  expect(change.after.value).toEqual(current.value)
  expect(change.after.evidence).toEqual([s2.ref, copy.ref, first.ref])
  expect(change.evidence.rootCount).toBe(1)
  first.row.derivedFrom = copy.ref
  expect(() => decideReview(input, accept)).toThrow('INVALID_INPUT')
})

test('AC22 · 取消、迟到、源头改版、目标修订或版本错位、越权一律拒绝', () => {
  const cases: [(input: ReviewInput) => void, string][] = [
    [input => { input.job.receipt.status = 'cancelled' }, 'STALE_PREVIEW'],
    [input => { input.job.spaceId = id(999) }, 'NOT_FOUND'],
    [input => { input.sources[1]!.spaceId = id(999) }, 'NOT_FOUND'],
    [input => { input.records[0]!.spaceId = id(999) }, 'NOT_FOUND'],
    [input => { input.sources[1]!.detail.version++ }, 'STALE_PREVIEW'],
    [input => { input.sources[0]!.detail.version++ }, 'STALE_PREVIEW'],
    [input => { input.sources[1]!.detail.source = { kind: 'text', text: '短' } }, 'STALE_PREVIEW'],
    [input => { input.records[0]!.record.version++ }, 'STALE_PREVIEW'],
    [input => { input.records[0]!.record.mergedInto = id(999) }, 'STALE_PREVIEW'],
    [input => { input.alignments[0]!.target = { ...target, runId: id(998) } }, 'STALE_PREVIEW'],
    [input => { input.alignments[0]!.target = { ...target, revisionId: id(998) } }, 'STALE_PREVIEW'],
    [input => { input.alignments[0]!.field = { ...potential, version: 2 } }, 'STALE_PREVIEW'],
    [input => { input.job.suggestions.suggestions[0]!.sourceRefs = [s5.ref] }, 'INVALID_INPUT'],
  ]
  for (const [mutate, expected] of cases) {
    const input = review()
    mutate(input)
    expect(() => decideReview(input, flag)).toThrow(expected)
  }
  expect(() => decideReview(review(), { ...flag, jobId: id(999) })).toThrow('STALE_PREVIEW')
  expect(() => decideReview(review(), {
    ...flag, choices: [{ ...choose, fieldVersionId: id(999) }],
  })).toThrow('STALE_PREVIEW')
})

test('AC23 · 只选一条仍复查全组，冲突、已争议、异上下文和未归属均不批量', () => {
  const input = review(s4, null)
  input.job.scope.sourceRefs.push(s2.ref)
  input.job.suggestions.suggestions.push(suggestion(s2, 2))
  input.alignments = [...input.alignments, { ...input.alignments[0]!, suggestionId: id(402) }]
  expect(previewReview(input).map(r => r.state)).toEqual(['conflict', 'conflict'])
  expect(() => decideReview(input, accept)).toThrow('REVIEW_REQUIRED')
  const disputed = review(s4, { ...current, disputed: true })
  expect(previewReview(disputed)[0]!.batchEligible).toBe(false)
  expect(() => decideReview(disputed, accept)).toThrow('REVIEW_REQUIRED')
  const noReference = review()
  delete noReference.alignments[0]!.field.definition.reference
  delete noReference.records[0]!.fields.bindings!.fields[0]!.entry!.reference
  const uncertain = review()
  uncertain.job.suggestions.suggestions[0]!.uncertain = true
  const ungrounded = review()
  ungrounded.job.suggestions.suggestions[0]!.value = '−1.48 V'
  for (const candidate of [noReference, uncertain, ungrounded, { ...input, alignments: [] },
    ...[{ reference: 'SCE' }, { timepoint: '另一时点' }, { semantic: 'plan' as const }]
      .map(change => ({ ...review(), alignments: [{ ...input.alignments[0]!, ...change }] }))]) {
    expect(previewReview(candidate)[0]!.batchEligible).toBe(false)
    expect(() => decideReview(candidate, accept)).toThrow('REVIEW_REQUIRED')
  }
  for (const action of ['reject', 'defer'] as const) {
    const result = decideReview(uncertain, { action, jobId: receipt.jobId, reason: '未核实', suggestionIds: [id(401)] })
    expect(result.changes).toEqual([])
    expect(result.decisions[0]!.evidence.refs).toEqual([s4.ref])
  }
})

test('批中有一项未核实则整批拒绝，同一目标同值折叠且不改写原提议', () => {
  const input = review(s4, null)
  const copy = source(24, s4.text)
  copy.row.derivedFrom = s4.ref
  input.sources = [...input.sources, copy.row]
  input.job.scope.sourceRefs.push(copy.ref)
  const second = suggestion(copy, 2)
  input.job.suggestions.suggestions.push(second)
  input.alignments = [...input.alignments, { ...input.alignments[0]!, suggestionId: second.id }]
  const batch = { ...accept, choices: [choose, { ...choose, suggestionId: second.id }] }
  const preview = previewReview(input)
  expect(preview[0]!.proposed?.status).toBe('pending')
  const plan = decideReview(input, batch)
  expect(plan.changes).toHaveLength(1)
  expect(plan.changes[0]!.evidence.rootCount).toBe(1)
  expect(plan.changes[0]!.after.evidence).toEqual([s4.ref, copy.ref])
  expect(plan.decisions).toHaveLength(2)
  expect(previewReview(input)).toEqual(preview)
  second.uncertain = true
  expect(() => decideReview(input, batch)).toThrow('REVIEW_REQUIRED')
  expect(decideReview(input, accept).changes[0]!.after.evidence).toEqual([s4.ref])
})
