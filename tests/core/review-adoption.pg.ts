import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { FieldVersion } from '../../contracts/field-definition.ts'
import type { FieldValue } from '../../contracts/field-value.ts'
import type { SelectedSource } from '../../contracts/model-preview.ts'
import type { BindingDetail, RecordBindings } from '../../contracts/record-bindings.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { StructuredPage } from '../../contracts/structured-search.ts'
import { prepareInventory } from '../../server/src/recovery/recovery-inventory.ts'
import { decideReview, upholdConfirmed } from '../../server/src/review/adjudication.ts'
import { prepareFieldPatch } from '../../server/src/review/field-patch.ts'
import { adoptionFixture } from './review-adoption-fixture.ts'

let fx: Awaited<ReturnType<typeof adoptionFixture>>
beforeAll(async () => { fx = await adoptionFixture() })
afterAll(async () => { await fx?.close() })

async function material(text: string) {
  const { sourceId, version } = (await fx.send('POST', '/sources', 201, {
    payload: { kind: 'text', text },
  })).json<SourceReceipt>()
  return (excerpt: string): SelectedSource => {
    const offset = text.indexOf(excerpt)
    if (offset < 0 || text.lastIndexOf(excerpt) !== offset) throw new Error('Ambiguous synthetic excerpt')
    const start = Array.from(text.slice(0, offset)).length
    return { sourceId, version, locator: { kind: 'text', start, end: start + Array.from(excerpt).length } }
  }
}

async function seed() {
  const paper = await material('S2 🧪 B 组纸本，3 h，−1.40 V，Ag/AgCl。')
  const discussion = await material('S4 B 组讨论摘要，−1.50 V。下次计划调整搅拌条件。')
  const log = await material('S5 人工复核。核对原始日志，B 组维持 −1.40 V。')
  const s2 = paper('−1.40 V'), s4 = discussion('−1.50 V'), s5 = log('核对原始日志，B 组维持 −1.40 V')
  const stirring = '下次计划调整搅拌条件'
  const plan = discussion(stirring)
  const common = { subject: 'B 组', method: '纸本与日志核对' }
  const define = async (definition: FieldVersion['definition']) =>
    (await fx.send('POST', '/field-definitions', 201, { payload: { definition } })).json<FieldVersion>()
  const potential = await define({ ...common, label: '电位', meaning: '电位', role: 'actual',
    input: { kind: 'quantity', unit: 'V' }, reference: 'Ag/AgCl' })
  const planned = await define({ ...common, label: '搅拌', meaning: '搅拌条件', role: 'planned', input: { kind: 'text' } })
  const { fieldVersionId } = potential
  const bindings: RecordBindings = { fields: [
    { fieldVersionId },
    { fieldVersionId: planned.fieldVersionId, entry: {
      fieldVersionId: planned.fieldVersionId, role: 'planned', status: 'confirmed', disputed: false,
      evidence: [plan], value: { kind: 'text', raw: stirring },
    } },
  ] }
  // A whole-source link for S2 and another selection from S4 cannot stand in for either reading.
  const record = { kind: 'experiment', execution: 'ended', confirmExecution: true, body: 'B 组合成试验',
    sourceRefs: [{ sourceId: s2.sourceId, version: s2.version }, plan] }
  const first = (await fx.send('POST', '/records', 201, { payload: { record, bindings } })).json<RecordReceipt>()
  expect(first.runId).toBeTruthy()
  return { first, s2, s4, s5, plan, bindings, fieldVersionId }
}

async function checkSearch(target: RecordReceipt, state: 'confirmed' | 'disputed' | 'empty') {
  async function search(mode: 'confirmed' | 'original', actor = fx.peer, raw = '-1.4') {
    const field = { label: '电位', min: raw, max: raw, unit: 'V' }
    return (await fx.send('POST', '/search/structured', 200, {
      actor, payload: { mode, criteria: { field } },
    })).json<StructuredPage>()
  }
  const empty = { items: [], totalMatched: 0, distinctRunCount: 0 }
  const present = { totalMatched: 1, distinctRunCount: 1, items: [{
    recordId: target.recordId, runId: target.runId, version: target.version,
    value: { raw: '−1.40', unit: 'V', reference: 'Ag/AgCl', status: state },
  }] }
  expect(await search('confirmed')).toMatchObject(state === 'confirmed' ? present : empty)
  expect(await search('original')).toMatchObject(state === 'empty' ? empty : present)
  expect(await search('confirmed', fx.alpha, '-1.50')).toMatchObject(empty)
  expect(await search('original', fx.beta)).toMatchObject(empty)
}

async function fields(target: RecordReceipt, historical = false) {
  const path = '/records/' + target.recordId + '/fields' + (historical ? '?version=' + target.version : '')
  const result = (await fx.send('GET', path, 200, { actor: fx.peer })).json<BindingDetail>()
  expect(result).toMatchObject({ recordId: target.recordId, version: target.version, revisionId: target.revisionId })
  return result.bindings
}

const revision = (target: RecordReceipt) => '/revisions/' + target.revisionId
async function undo(target: RecordReceipt, latest: RecordReceipt, compensate: boolean) {
  const path = revision(target)
  const impact = (await fx.send('GET', path + '/impact', 200)).json()
  expect(impact).toMatchObject({ blocked: null, compensationRequired: compensate,
    targets: [{ id: latest.recordId, baseVersion: latest.version }] })
  const key = randomUUID()
  const base = { baseVersion: latest.version, preview: impact.preview, reason: '撤销本次核对' }
  if (compensate) {
    const denied = await fx.send('POST', path + '/undo', 409, { key, payload: base })
    expect(denied.json().error.code).toBe('STALE_PREVIEW')
  }
  const payload = { ...base, ...(compensate && { confirmCompensation: true }) }
  const result = (await fx.send('POST', path + '/undo', 200, { key, payload })).json<{ items: RecordReceipt[] }>()
  expect(result.items).toMatchObject([{ recordId: latest.recordId, version: latest.version + 1 }])
  expect((await fx.send('POST', path + '/undo', 200, { key, payload, actor: fx.peer })).json()).toEqual(result)
  expect((await fx.send('GET', path + '/impact', 200)).json().blocked).toBe('ALREADY_REVERSED')
  return result.items[0]!
}

async function restore(target: RecordReceipt, latest: RecordReceipt) {
  const payload = { baseVersion: latest.version, reason: '按已核对的修订恢复' }
  return (await fx.send('POST', revision(target) + '/restore', 200, { payload })).json<RecordReceipt>()
}

// A C02/K3 integration test. The fixture explicitly supplies manual alignment
// and delivers a normal field command. No G22 write route is assumed here.
test('AC23 · B 组采纳、争议和核准各走一条 K3 修订，旧回复不覆盖，撤销与备份可追溯', async () => {
  const { send, candidate, alpha, peer, beta } = fx
  const { first, s2, s4, s5, plan, bindings, fieldVersionId } = await seed()
  const { recordId } = first
  const path = '/records/' + recordId
  const refs = [s2, s4, s5]
  const unlinked = await candidate(first, s2, fieldVersionId)
  const proposed = decideReview(unlinked.input, unlinked.decision).changes[0]!
  expect(proposed.after.evidence).toEqual([s2])
  expect(() => prepareFieldPatch(unlinked.input, unlinked.decision)).toThrow(
    expect.objectContaining({ reason: 'LINK_EVIDENCE_FIRST' }))
  // Even trying to bypass the pure bridge must fail the independent K3 pin check.
  const invalid = structuredClone(bindings)
  invalid.fields[0]!.entry = proposed.after
  await send('PATCH', path, 400, { payload: { baseVersion: first.version, reason: '缺精确定位', bindings: invalid } })
  expect(await fields(first)).toEqual(bindings)

  const linked = (await send('POST', '/record-commands', 200, { payload: {
    action: 'reference', targets: [{ id: recordId, baseVersion: first.version }], sourceRefs: refs,
  } })).json<{ items: RecordReceipt[] }>().items[0]!
  expect(linked.version).toBe(2)
  await send('POST', unlinked.path + '/review', 409, { payload: unlinked.scope })
  const fresh = await fx.heads(recordId)
  expect(() => prepareFieldPatch({ ...unlinked.input, ...fresh }, unlinked.decision)).toThrow('STALE_PREVIEW')
  const paper = await candidate(linked, s2, fieldVersionId)
  const adoption = prepareFieldPatch(paper.input, paper.decision)
  expect(adoption.review.changes).toHaveLength(1)
  const payload = adoption.patch!
  const attempts = [alpha, peer].map(actor => ({ actor, payload, key: randomUUID() }))
  const replies = await Promise.all(attempts.map(options => send('PATCH', path, [200, 409], options)))
  expect(replies.map(r => r.statusCode).sort()).toEqual([200, 409])
  const index = replies.findIndex(r => r.statusCode === 200)
  const winner = attempts[index]!
  const adopted = replies[index]!.json<RecordReceipt>()
  expect(adopted.version).toBe(3)
  expect(replies[1 - index]!.json().error.code).toBe('VERSION_CONFLICT')
  const replay = { ...winner, actor: attempts[1 - index]!.actor }
  expect((await send('PATCH', path, 200, replay)).json()).toEqual(adopted)
  expect((await send('PATCH', path, 409, { ...replay, payload: { ...payload, reason: '换理由' } })).json().error.code)
    .toBe('OPERATION_REUSED')
  await send('PATCH', path, 404, { ...winner, actor: beta })
  await send('GET', path + '/fields?version=3', 404, { actor: beta })
  await send('POST', paper.path + '/review', 404, { payload: paper.scope, actor: beta })
  await send('POST', paper.path + '/review', 409, { payload: paper.scope })
  const original: FieldValue = {
    fieldVersionId, status: 'confirmed', role: 'actual', disputed: false, runId: first.runId!,
    reference: 'Ag/AgCl', value: { kind: 'quantity', raw: '−1.40', unit: 'V' }, evidence: [s2],
  }
  expect(await fields(adopted)).toEqual({ fields: [{ fieldVersionId, entry: original }, bindings.fields[1]] })
  await checkSearch(adopted, 'confirmed')
  const repeat = await candidate(adopted, s2, fieldVersionId)
  expect(prepareFieldPatch(repeat.input, repeat.decision).patch).toBeNull()

  const reverted = await undo(adopted, adopted, false)
  expect((await send('PATCH', path, 200, replay)).json()).toEqual(adopted)
  expect(await fields(reverted)).toEqual(bindings)
  await checkSearch(reverted, 'empty')
  const restored = await restore(adopted, reverted)
  expect(await fields(restored)).toEqual(payload.bindings)
  await send('POST', repeat.path + '/review', 409, { payload: repeat.scope })

  const discussion = await candidate(restored, s4, fieldVersionId)
  expect(() => prepareFieldPatch(discussion.input, discussion.decision)).toThrow('REVIEW_REQUIRED')
  const flagged = prepareFieldPatch(discussion.input, {
    ...discussion.decision, action: 'flag', reason: 'S4 与纸本电位不符',
  })
  const disputed = (await send('PATCH', path, 200, { payload: flagged.patch! })).json<RecordReceipt>()
  expect(disputed.version).toBe(6)
  expect(await fields(disputed)).toEqual({ fields: [
    { fieldVersionId, entry: { ...original, disputed: true, evidence: [s2, s4] } }, bindings.fields[1],
  ] })
  await checkSearch(disputed, 'disputed')
  await send('POST', discussion.path + '/review', 409, { payload: discussion.scope })
  await send('PATCH', path, 409, { payload: flagged.patch! })

  // S5 is a separate human decision against the disputed head, never another
  // model suggestion. K3 still validates the entire retained field group.
  const world = await fx.heads(recordId)
  const uphold = { fieldVersionId, target: disputed, evidence: [s5], reason: 'S5 核对日志后维持纸本' }
  expect(() => upholdConfirmed(world, { ...uphold, target: restored })).toThrow('STALE_PREVIEW')
  const resolved = upholdConfirmed(world, uphold)
  expect(resolved.after).toEqual({ ...original, evidence: refs })
  expect(resolved.evidence.rootCount).toBe(3)
  const amended = structuredClone(world.records[0]!.fields.bindings!)
  amended.fields[0]!.entry = resolved.after
  const human = { baseVersion: disputed.version, reason: resolved.reason, bindings: amended }
  const upheld = (await send('PATCH', path, 200, { payload: human, actor: peer })).json<RecordReceipt>()
  expect(await fields(upheld)).toEqual(amended)
  await checkSearch(upheld, 'confirmed')
  const reread = await candidate(upheld, s4, fieldVersionId)
  expect(() => prepareFieldPatch(reread.input, reread.decision)).toThrow('REVIEW_REQUIRED')
  expect(await fields(upheld)).toEqual(amended)
  await send('GET', revision(upheld) + '/impact', 404, { actor: beta })
  const impact = (await send('GET', revision(disputed) + '/impact', 200)).json()
  expect(impact.blocked).toBe('FIELD_CHANGED')
  await send('POST', revision(disputed) + '/undo', 409, { payload: {
    baseVersion: upheld.version, preview: impact.preview, confirmCompensation: true, reason: '不得覆盖核准值',
  } })
  const body = 'B 组补记，保留此段'
  const note = (await send('PATCH', path, 200, {
    payload: { baseVersion: upheld.version, changes: { body } },
  })).json<RecordReceipt>()
  const compensated = await undo(upheld, note, true)
  expect((await send('GET', path, 200)).json()).toMatchObject({ body, version: compensated.version })
  expect(await fields(compensated)).toEqual(flagged.patch!.bindings)
  expect(await fields(upheld, true)).toEqual(amended)
  await checkSearch(compensated, 'disputed')
  const final = await restore(note, compensated)
  expect(final.version).toBe(10)
  expect(await fields(final)).toEqual(amended)
  await checkSearch(final, 'confirmed')

  const inventory = await fx.inventory()
  const history = inventory.records.revisions
  expect(history.map(r => r.action)).toEqual([
    'create', 'reference', 'edit', 'undo', 'restore', 'edit', 'edit', 'edit', 'compensate', 'restore',
  ])
  expect(history[2]).toMatchObject({ operationId: winner.key, reason: payload.reason, bindings: payload.bindings })
  expect(history[3]!.undoes).toBe(adopted.revisionId)
  expect(history[5]).toMatchObject({ reason: flagged.patch!.reason, bindings: flagged.patch!.bindings })
  expect(history[6]).toMatchObject({ reason: resolved.reason, bindings: amended })
  expect(history[8]!.undoes).toBe(upheld.revisionId)
  expect(history.every(r => !r.evidence.length)).toBe(true)
  const other = await fx.inventory(beta)
  expect(other.records.revisions).toEqual([])
  expect(other.sources.versions).toEqual([])
  expect(other.fields).toBeUndefined()

  const { mapped, plan: ids } = prepareInventory(inventory, new Map())
  const remap = (ref: SelectedSource) => ({ ...ref, sourceId: ids.remap('source', ref.sourceId) })
  for (const [i, row] of mapped.records.revisions.entries()) {
    const [potential, stirring] = row.bindings!.fields
    const expected = [0, 0, 1, 0, 1, 2, 3, 3, 2, 3][i]!
    if (expected === 0) expect(potential!.entry).toBeUndefined()
    else expect(potential!.entry).toMatchObject({
      disputed: expected === 2, value: original.value, runId: ids.remap('run', first.runId!),
      evidence: refs.slice(0, expected).map(remap),
    })
    expect(stirring!.entry).toMatchObject({ role: 'planned', evidence: [remap(plan)], value: bindings.fields[1]!.entry!.value })
  }
  const restoredRefs = mapped.records.revisions.at(-1)!.bindings!.fields[0]!.entry!.evidence
  const excerpts = restoredRefs.map(({ sourceId, version, locator }) => {
    const row = mapped.sources.versions.find(s => s.detail.sourceId === sourceId && s.detail.version === version)
    if (row?.detail.source.kind !== 'text' || locator?.kind !== 'text') throw new Error('Lost K7 text location')
    return Array.from(row.detail.source.text).slice(locator.start, locator.end).join('')
  })
  expect(excerpts).toEqual(['−1.40 V', '−1.50 V', '核对原始日志，B 组维持 −1.40 V'])
})
