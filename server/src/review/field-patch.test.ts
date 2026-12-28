import { Check } from '@sinclair/typebox/value'
import { expect, test } from 'vitest'
import type { FieldVersion } from '../../../contracts/field-definition.ts'
import { confirmedQuantity, type FieldValue } from '../../../contracts/field-value.ts'
import { modelExample } from '../../../contracts/model-fixture.ts'
import type { SelectedSource } from '../../../contracts/model-preview.ts'
import { patchWithBindings, type RecordBindings } from '../../../contracts/record-bindings.ts'
import type { RecordDetail, RecordReceipt, SourceRef } from '../../../contracts/records.ts'
import { inverseBindings } from '../fields/bindings.ts'
import { prepareInventory, type Inventory } from '../recovery/recovery-inventory.ts'
import type { BackupRevision } from '../recovery/restore-records.ts'
import { upholdConfirmed, type ReviewInput, type ReviewRecord, type ReviewSource } from './adjudication.ts'
import { prepareFieldPatch } from './field-patch.ts'

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const spaceId = id(10)
const receipt = { jobId: id(11), elapsedMs: 12, modelId: 'synthetic-text', status: 'succeeded', failure: null } as const
const target = { recordId: id(1), version: 3, revisionId: id(12), runId: id(13) }
const stamp = (i: number) => '2026-12-23T12:00:0' + i + '.000'
const accept = { jobId: receipt.jobId, reason: '逐项核对', action: 'accept' } as const

function source(n: number, text: string, version = 1): ReviewSource {
  return { spaceId, detail: {
    sourceId: id(n), version, source: { kind: 'text', text }, parentVersion: version === 1 ? null : version - 1,
    files: [], createdAt: stamp(0) + '001Z', note: null,
  } }
}

function owner(pin: RecordReceipt, sourceRefs: SourceRef[], definitions: FieldVersion[]): ReviewRecord {
  const { recordId, version, revisionId } = pin
  const record: RecordDetail = {
    ...pin, kind: 'experiment', execution: 'ended', filing: 'partial', body: '合成记录', sections: {}, sourceRefs,
    occurred: { localDate: null, precision: 'unknown' }, events: [], relatedIds: [], mergedIds: [], mergedInto: null,
    createdAt: stamp(1) + 'Z', modifiedAt: stamp(version) + 'Z',
  }
  const bindings = { fields: definitions.map(({ fieldVersionId }) => ({ fieldVersionId })) }
  return { spaceId, record, fields: { recordId, version, revisionId, definitions, bindings } }
}

function times() {
  const { request, result } = modelExample()
  const fields = ['读数时点', '实际时长', '计划时长'].map((label, i): FieldVersion => ({
    fieldId: id(20 + i), fieldVersionId: id(30 + i), version: 1,
    definition: { label, meaning: label, subject: 'B 组', method: '计时', role: i === 2 ? 'planned' : 'actual',
      input: { kind: 'quantity', unit: '分钟' } },
  }))
  const row = owner(target, structuredClone(request.sourceRefs), fields)
  const group = row.fields.bindings!
  group.template = { templateId: id(40), version: 2 }
  group.fields[1]!.entry = {
    fieldVersionId: id(31), role: 'actual', runId: target.runId, status: 'confirmed', disputed: false,
    value: { kind: 'quantity', raw: '25.00', unit: '分钟' }, evidence: [request.sourceRefs[1]!],
  }
  const alignments = result.suggestions.map(({ id: suggestionId, role }, i) =>
    ({ suggestionId, target: { ...target }, field: fields[i]!, semantic: role }))
  const choices = alignments.map(({ suggestionId, field }) =>
    ({ suggestionId, target: { ...target }, fieldVersionId: field.fieldVersionId }))
  const input: ReviewInput = {
    spaceId, records: [row], sources: [source(2, result.transcript, 2)], alignments,
    job: { spaceId, receipt: { ...receipt }, scope: request, suggestions: result },
  }
  return { input, row, group, choices }
}

test('K3 一条字段编辑只含完整绑定、基线和理由，保留模板、槽位和未选精度', () => {
  const { input, group, choices } = times()
  const original = structuredClone(input)
  const prepared = prepareFieldPatch(input, { ...accept, choices: [choices[2]!, choices[0]!] })
  const { patch, review } = prepared
  expect(prepared.target).toEqual(target)
  expect(Check(patchWithBindings, patch)).toBe(true)
  expect(patch).toStrictEqual({
    baseVersion: target.version, reason: accept.reason, bindings: {
      template: group.template,
      fields: [
        { fieldVersionId: id(30), entry: review.changes[1]!.after },
        group.fields[1],
        { fieldVersionId: id(32), entry: review.changes[0]!.after },
      ],
    },
  })
  expect(patch!.bindings.fields[0]!.entry).toMatchObject({
    status: 'confirmed', role: 'actual', runId: target.runId, value: { raw: '10' }, evidence: [input.job.scope.sourceRefs[0]],
  })
  const plan = patch!.bindings.fields[2]!.entry!
  expect(plan).toMatchObject({ status: 'confirmed', role: 'planned', value: { raw: '30' } })
  expect(plan).not.toHaveProperty('runId')
  expect(review.decisions.map(row => row.suggestionId)).toEqual([id(5), id(3)])
  plan.evidence.length = 0
  patch!.bindings.fields[1]!.entry!.status = 'pending'
  expect(review.changes[0]!.after.evidence).toHaveLength(1)
  expect(input).toStrictEqual(original)
})

test('同值同依据无修订，重识别不改人工精度，同槽两条相同候选只改一次', () => {
  const { input, choices } = times()
  const repeated = prepareFieldPatch(input, { ...accept, choices: [choices[1]!] })
  expect(repeated.patch).toBeNull()
  expect(repeated.review.changes[0]!.after.value).toMatchObject({ raw: '25.00' })
  const suggestionId = id(41)
  input.job.suggestions.suggestions.push({ ...input.job.suggestions.suggestions[0]!, id: suggestionId })
  input.alignments = [...input.alignments, { ...input.alignments[0]!, suggestionId }]
  const selection = [choices[0]!, { ...choices[0]!, suggestionId }]
  const result = prepareFieldPatch(input, { ...accept, choices: selection })
  expect(result.review.decisions).toHaveLength(2)
  expect(result.review.changes).toHaveLength(1)
  expect(result.patch!.bindings.fields[0]!.entry!.evidence).toHaveLength(1)
})

test('仅收 accept 或 flag 的明确选择，拒绝 UI 值、重复选择与多目标预览', () => {
  const { input, choices } = times()
  const choice = choices[0]!
  for (const action of ['reject', 'defer'] as const) {
    expect(() => prepareFieldPatch(input, { ...accept, action, suggestionIds: [choice.suggestionId] })).toThrow('INVALID_INPUT')
  }
  for (const decision of [
    { ...accept, choices, value: '伪造值' }, { ...accept, choices: [{ ...choice, value: '10' }] },
    { ...accept, choices: [choice, choice] }, { ...accept, choices: [] }, { ...accept, choices, reason: ' ' },
  ]) expect(() => prepareFieldPatch(input, decision)).toThrow('INVALID_INPUT')
  const another = { ...target, recordId: id(45), revisionId: id(46), runId: id(47) }
  input.job.scope.targetVersions.push({ recordId: another.recordId, version: another.version })
  input.records = [...input.records, owner(another, [], [])]
  expect(() => prepareFieldPatch(input, { ...accept, choices })).toThrow(
    expect.objectContaining({ reason: 'SINGLE_TARGET_REQUIRED' }))
})

test('同批夹带冲突、已争议或未核实项时拒绝全部变更，旧修订和跨号输入不能重放', () => {
  const cases: [(fixture: ReturnType<typeof times>) => void, string][] = [
    [f => { f.group.fields[1]!.entry!.value = { kind: 'quantity', unit: '分钟', raw: '26' } }, 'REVIEW_REQUIRED'],
    [f => { f.group.fields[1]!.entry!.disputed = true }, 'REVIEW_REQUIRED'],
    [f => { f.input.job.suggestions.suggestions[1]!.uncertain = true }, 'REVIEW_REQUIRED'],
    [f => { f.row.record.version++ }, 'STALE_PREVIEW'],
    [f => { f.row.fields.revisionId = id(60) }, 'STALE_PREVIEW'],
    [f => { f.choices[1]!.target.runId = id(61) }, 'STALE_PREVIEW'],
    [f => { f.choices[1]!.fieldVersionId = id(62) }, 'STALE_PREVIEW'],
    [f => { f.input.sources[0]!.detail.version++ }, 'STALE_PREVIEW'],
    [f => { f.row.spaceId = id(63) }, 'NOT_FOUND'],
  ]
  for (const [mutate, code] of cases) {
    const f = times()
    mutate(f)
    const original = structuredClone(f.input)
    expect(() => prepareFieldPatch(f.input, { ...accept, choices: f.choices })).toThrow(code)
    expect(f.input).toStrictEqual(original)
  }
})

test('不允许缺失、乱序、重复定义、未关联或类型不符的未选字段随修订写回', () => {
  const cases: ((fixture: ReturnType<typeof times>) => void)[] = [
    f => { f.row.fields.bindings = null },
    f => { f.row.fields.definitions.pop() },
    f => { f.row.fields.definitions.reverse() },
    f => { f.row.fields.definitions[1]!.fieldId = id(22) },
    f => { f.group.fields[1]!.entry!.value = { kind: 'text', raw: '25' } },
    f => { f.group.fields[1]!.entry!.evidence = [{ sourceId: id(2), version: 2 }] },
    f => { f.group.fields[1]!.entry!.subjectRef = { kind: 'record', id: id(80), version: 1 } },
  ]
  for (const mutate of cases) {
    const f = times()
    mutate(f)
    expect(() => prepareFieldPatch(f.input, { ...accept, choices: [f.choices[0]!] })).toThrow(
      expect.objectContaining({ reason: 'INCOMPLETE_BINDINGS' }))
  }
})

test('同一来源和版本的别处文字或整份来源都不能代替候选定位', () => {
  const { input, row, choices } = times()
  for (const pin of [undefined, { sourceId: id(2), version: 2 }, { sourceId: id(2), version: 2,
    locator: { kind: 'text' as const, start: 1, end: 3 } }]) {
    row.record.sourceRefs = [...input.job.scope.sourceRefs.slice(1), ...(pin ? [pin] : [])]
    expect(() => prepareFieldPatch(input, { ...accept, choices: [choices[0]!] })).toThrow(
      expect.objectContaining({ reason: 'LINK_EVIDENCE_FIRST' }))
  }
})

function potentialReview() {
  const pin = { ...target, revisionId: id(101), version: 1 }
  const fieldVersionId = id(51)
  const field: FieldVersion = {
    fieldId: id(50), fieldVersionId, version: 1, definition: {
      label: '电位', meaning: '电位', subject: 'B 组', method: '人工核对', role: 'actual', reference: 'Ag/AgCl',
      input: { kind: 'quantity', unit: 'V' },
    },
  }
  const sources = [source(52, '−1.40 V'), source(54, '−1.50 V'), source(55, '已核对原始日志，维持纸本电位')]
  const refs = sources.map<SelectedSource>(({ detail: { sourceId, version, source } }) => {
    if (source.kind !== 'text') throw new Error('Expected text')
    return { sourceId, version, locator: { kind: 'text', start: 0, end: Array.from(source.text).length } }
  })
  const row = owner(pin, [...refs], [field])
  const group = row.fields.bindings!
  const current: FieldValue = {
    fieldVersionId, role: 'actual', status: 'confirmed', disputed: false, runId: pin.runId, reference: 'Ag/AgCl',
    value: { kind: 'quantity', raw: '−1.40', unit: 'V' }, evidence: [refs[0]!],
  }
  group.fields[0]!.entry = current
  const choice = { target: pin, suggestionId: id(56), fieldVersionId }
  const input: ReviewInput = {
    spaceId, records: [row], sources, alignments: [{ target: pin, field, semantic: 'operation', suggestionId: choice.suggestionId }],
    job: { spaceId, receipt, scope: {
      modelId: receipt.modelId, targetVersions: [{ recordId: pin.recordId, version: pin.version }],
      context: '', sourceRefs: [refs[1]!],
    }, suggestions: { transcript: '−1.50 V', suggestions: [{
      id: choice.suggestionId, value: '−1.50 V', role: 'operation', reason: '讨论记录', uncertain: false, sourceRefs: [refs[1]!],
    }] } },
  }
  const flag = { ...accept, action: 'flag', choices: [choice], reason: '讨论与纸本冲突' } as const
  return { input, row, group, current, pin, field, refs, flag, sources }
}

test('只选同值建议也不能绕过同槽冲突，标记争议须单独处理', () => {
  const { input, flag, refs } = potentialReview()
  const suggestionId = id(57)
  const paper = refs[0]!
  input.job.scope.sourceRefs.push(paper)
  input.job.suggestions.suggestions.push({
    id: suggestionId, role: 'operation', reason: '纸本记录', uncertain: false, value: '−1.40 V', sourceRefs: [paper],
  })
  input.alignments = [...input.alignments, { ...input.alignments[0]!, suggestionId }]
  const choice = { ...flag.choices[0], suggestionId }
  expect(() => prepareFieldPatch(input, { ...accept, choices: [choice] })).toThrow('REVIEW_REQUIRED')
  expect(() => prepareFieldPatch(input, { ...flag, choices: [...flag.choices, choice] })).toThrow('REVIEW_REQUIRED')
})

test('转述的间接定位也须已关联，同值重识别不因遍历顺序改变而另造修订', () => {
  const { input, row, current, refs, sources, flag } = potentialReview()
  const [paper, copy, parent] = [refs[0]!, refs[1]!, refs[2]!]
  sources[1]!.derivedFrom = parent
  sources[1]!.detail.source = { kind: 'text', text: '-1.40 V' }
  input.job.suggestions.transcript = '-1.40 V'
  input.job.suggestions.suggestions[0]!.value = '-1.40 V'
  row.record.sourceRefs = [paper, copy]
  const decision = { ...accept, choices: flag.choices }
  expect(() => prepareFieldPatch(input, decision)).toThrow(expect.objectContaining({ reason: 'LINK_EVIDENCE_FIRST' }))
  row.record.sourceRefs.push(parent)
  const added = prepareFieldPatch(input, decision)
  expect(added.patch!.bindings.fields[0]!.entry).toEqual({ ...current, evidence: [paper, copy, parent] })
  expect(added.review.changes[0]!.evidence).toMatchObject({ links: [{ from: copy, derivedFrom: parent }], rootCount: 2 })
  current.evidence = [copy, paper, parent]
  const repeated = prepareFieldPatch(input, decision)
  expect(repeated.patch).toBeNull()
  expect(repeated.review.changes[0]!.evidence.refs).toEqual(current.evidence)
})

test('S4 只标争议，S5 在下一版人工维持 S2，撤销与 K7 恢复保留三处定位', () => {
  const { input, row, group, current, pin, field, refs, flag, sources } = potentialReview()
  expect(() => prepareFieldPatch(input, { ...accept, choices: flag.choices })).toThrow('REVIEW_REQUIRED')
  const { patch, review } = prepareFieldPatch(input, flag)
  expect(patch!.baseVersion).toBe(pin.version)
  const disputed = patch!.bindings
  expect(review.changes[0]!.before).toStrictEqual(current)
  expect(disputed.fields[0]!.entry).toStrictEqual({ ...current, disputed: true, evidence: refs.slice(0, 2) })
  expect(confirmedQuantity(field, disputed.fields[0]!.entry)).toBeNull()
  const next = { ...pin, version: 2, revisionId: id(102) }
  const newer = owner(next, refs, [field])
  newer.fields.bindings = disputed
  const world = { spaceId, records: [newer], sources }
  expect(() => prepareFieldPatch({ ...input, ...world }, flag)).toThrow('STALE_PREVIEW')

  // S5 is a separate human decision on v2. It cannot be replayed as a model choice.
  const upheld = upholdConfirmed(world, {
    target: next, fieldVersionId: field.fieldVersionId, reason: '核准纸本', evidence: [refs[2]!],
  })
  const resolved: RecordBindings = { fields: [{ fieldVersionId: field.fieldVersionId, entry: upheld.after }] }
  expect(upheld.after).toStrictEqual({ ...current, evidence: refs })
  expect(inverseBindings(resolved, disputed, group)).toBeUndefined()
  expect(inverseBindings(resolved, resolved, disputed)).toEqual(disputed)

  // Feed the normal K7 metadata preflight a synthetic K3 history, without a database.
  const authorId = id(70)
  const revisions = [group, disputed, resolved, disputed, resolved].map<BackupRevision>((bindings, i) => ({
    authorId, operationId: id(200 + i), createdAt: stamp(i + 1) + '001Z', evidence: [], bindings,
    action: ['create', 'edit', 'edit', 'undo', 'restore'][i]!,
    reason: [null, patch!.reason, upheld.reason, '撤销核准', '恢复核准'][i] ?? null,
    undoes: i === 3 ? id(103) : null, restores: i === 4 ? id(103) : null,
    snapshot: { ...row.record, revisionId: id(101 + i), version: i + 1, modifiedAt: stamp(i + 1) + 'Z' },
  }))
  const inventory: Inventory = {
    records: { heads: [revisions[4]!.snapshot], revisions }, workflows: [], folders: [],
    fields: [{ authorId, snapshot: field, operationId: id(71), committedAt: stamp(0) + '001Z' }],
    sources: {
      heads: sources.map(({ detail: { sourceId, version, createdAt } }) => ({ sourceId, version, createdAt })),
      versions: sources.map(({ detail }) => ({ authorId, detail })), files: [],
    },
  }
  const { mapped, plan } = prepareInventory(inventory, new Map())
  const history = mapped.records.revisions
  expect(history[3]!.bindings).toEqual(history[1]!.bindings)
  expect(history[4]!.bindings).toEqual(history[2]!.bindings)
  const restored = history[4]!.bindings!.fields[0]!.entry!
  expect(restored.evidence).toEqual(refs.map(ref => ({ ...ref, sourceId: plan.remap('source', ref.sourceId) })))
  expect(confirmedQuantity(mapped.fields![0]!.snapshot, restored)).toEqual({ raw: '−1.40', unit: 'V' })
  const corrupt = structuredClone(inventory)
  corrupt.records.revisions[1]!.evidence = [refs[1]!]
  expect(() => prepareInventory(corrupt, new Map())).toThrow('INVALID_RECOVERY_INVENTORY')
})
