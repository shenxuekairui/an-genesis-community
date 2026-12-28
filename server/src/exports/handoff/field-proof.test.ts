import { createHash } from 'node:crypto'
import type { PoolClient } from 'pg'
import { expect, test } from 'vitest'
import type { FieldVersion } from '../../../../contracts/field-definition.ts'
import type { RecordBindings } from '../../../../contracts/record-bindings.ts'
import type { RecordDetail } from '../../../../contracts/records.ts'
import type { WorkflowDetail } from '../../../../contracts/workflows.ts'
import { readHandoffFieldEvidence, selectedFields } from './field-proof.ts'
import { readHandoffScope } from './scope.ts'

const id = (n: number) => '00000000-0000-4000-a000-' + String(n).padStart(12, '0')
const actor = { id: id(1), spaceId: id(2) }
const target = { workflowId: id(3), version: 2 }
const asOf = '2026-03-02T00:00:00.123456Z'
const created = '2026-03-01T00:00:00.000Z'
const receipt = (version: number) => ({ recordId: id(30), revisionId: id(100 + version), runId: id(31), version })
const ref = (n: number) => ({ sourceId: id(40 + n), version: 1, locator: { kind: 'text' as const, start: 0, end: 2 } })
const s2 = ref(2), s4 = ref(4), s5 = ref(5)
const whole = { sourceId: s5.sourceId, version: 1 }
const fieldVersionId = id(50)
const field: FieldVersion = {
  fieldId: id(51), fieldVersionId, version: 1, definition: {
    label: '私密电位', subject: '私密对象', meaning: '电位', method: '核对', input: { kind: 'quantity', unit: 'V' },
    reference: 'Ag/AgCl', role: 'actual',
  },
}

function record(version: number): RecordDetail {
  return {
    ...receipt(version), kind: 'experiment', body: version === 8 ? '后来改写的正文' : '私密原文',
    sourceRefs: [s2, s4, whole, s5], sections: {}, occurred: { precision: 'unknown', localDate: null },
    execution: 'ended', filing: 'unfiled', relatedIds: [], mergedIds: [], mergedInto: null,
    events: [], createdAt: created, modifiedAt: created,
  }
}

function bindings(version: number): RecordBindings {
  return { fields: [{ fieldVersionId, entry: {
    fieldVersionId, runId: id(31), role: 'actual', status: 'confirmed', disputed: version !== 5,
    value: { kind: 'quantity', unit: 'V', raw: '−1.40' }, reference: 'Ag/AgCl',
    evidence: version === 5 ? [s2, s4, s5] : [s2, s4],
  } }] }
}

function review(version: number) {
  const reason = '私密核准理由 ' + id(999)
  return {
    revisionId: receipt(version).revisionId, action: version === 5 ? 'edit' : version === 6 ? 'undo' : 'compensate',
    undoes: version === 5 ? null : receipt(5).revisionId, operationId: id(60), reason,
    edit: record(5), before: record(4), route: 'POST /api/v1/review/uphold',
    payload: { target: receipt(4), fieldVersionId, evidence: [s5],
      reasonHash: createHash('sha256').update(reason).digest('hex') },
    result: { record: receipt(5), childOperationId: id(60) },
    childValid: true, undoValid: version !== 5,
  }
}

// Real scope cut, K3 binding validation and public projection. This double
// supplies the selected SQL rows only, not a simulated head or a proof DTO.
async function fixture(versions = [5, 6], cut = false) {
  const discussion: RecordDetail = {
    recordId: id(10), revisionId: id(11), version: 1, kind: 'discussion', body: '讨论',
    execution: 'draft', filing: 'unfiled', occurred: { precision: 'unknown', localDate: null },
    sourceRefs: [], sections: {}, events: [], relatedIds: [], mergedIds: [], mergedInto: null,
    createdAt: created, modifiedAt: created,
  }
  const ignored = { ...discussion, recordId: id(20), revisionId: id(21), kind: 'note' as const }
  const rows = [discussion, ignored, ...versions.map(record)]
  const flow: WorkflowDetail = {
    ...target, code: 'WF-12', title: '选段', question: '核对', gaps: [], todos: [],
    steps: rows.map(({ recordId, version }, i) => ({
      id: id(70 + i), order: i + 1, state: 'done', action: '核对', recordRefs: [{ recordId, version }],
    })),
  }
  const steps = flow.steps.map(s => s.order).filter(order => order !== 2)
  const pinned: { revisionId: string, snapshot: RecordDetail | null }[] =
    versions.map(version => ({ revisionId: receipt(version).revisionId, snapshot: record(version) }))
  const parents = versions.map(review)
  const reads: string[] = []
  const db = { async query(sql: string, args: unknown[]) {
    if (sql.includes('jsonb_to_recordset')) {
      expect(sql).toContain("current_user='eln_app'")
      expect(sql).toContain("NOT is_trashed('record',r.record_id)")
      expect(sql).toContain('w.step_order=ANY')
      expect(sql).toContain('r.space_id=current_space()')
      expect(JSON.parse(String(args[0]))).toEqual(versions.map(version => ({
        record_id: id(30), revision_id: receipt(version).revisionId, version,
      })))
      expect(args.slice(3)).toEqual([target.workflowId, target.version, steps, asOf])
      return { rows: args[1] === actor.spaceId && args[2] === actor.id ? structuredClone(pinned) : [] }
    }
    if (sql.includes('JOIN operations o')) {
      expect(sql).toContain('p.space_id=current_space()')
      expect(sql).toContain('coalesce(p.undoes,p.id)')
      expect(sql).toContain("c.route='PATCH /api/v1/records/'")
      expect(sql).toContain("u.route='POST /api/v1/revisions/'")
      expect(args).toEqual([versions.map(v => receipt(v).revisionId), actor.id])
      return { rows: structuredClone(parents).reverse() }
    }
    if (sql.includes('SELECT field_bindings AS data')) {
      expect(sql).toContain('space_id=current_space()')
      reads.push(String(args[0]))
      const version = [4, ...versions, 5].find(v => receipt(v).revisionId === args[0])
      if (!version) throw new Error('Out-of-scope binding read')
      return { rows: [{ data: bindings(version) }] }
    }
    if (sql.includes('FROM field_versions')) {
      expect(args).toEqual([[fieldVersionId]])
      return { rows: [structuredClone(field)] }
    }
    if (sql.includes('FROM space_authors')) return { rows: [{ asOf }] }
    if (sql.includes('FROM workflow_versions')) return { rows: [{ version: target.version, committedAt: asOf, snapshot: flow }] }
    if (sql.includes('FROM workflow_pins')) return { rows: rows.map((snapshot, i) => ({
      recordId: snapshot.recordId, revisionId: snapshot.revisionId, version: snapshot.version, positions: [[i + 1, 1]], snapshot,
    })) }
    if (sql.includes('FROM sources s JOIN source_versions')) return { rows: [{
      version: 1, source: { kind: 'text', text: '摘录' + String(args[0]).slice(-1) },
      parent_version: null, created_at: new Date(created), note: '私密说明',
    }] }
    if (sql.includes('FROM source_files sf')) return { rows: [] }
    throw new Error('Unexpected query')
  } } as unknown as PoolClient
  const ctx = { db, actor }
  const scope = await readHandoffScope(ctx, { ...target, steps, excludeRefs: [],
    ...(cut && { excludeSources: [{ code: 'S-03', version: 1 }] }) })
  const grants = new Map([[receipt(5).revisionId, fieldVersionId]])
  return { ctx, scope, parents, pinned, reads, grants, read: () => readHandoffFieldEvidence(ctx, scope, grants) }
}

const pair = [{ code: 'S-01', version: 1, position: 1 }, { code: 'S-02', version: 1, position: 2 }]
const base = { role: 'actual', unit: 'V' }
const approved = { ...base, record: 'R-02', version: 5, status: 'confirmed',
  sources: [...pair, { code: 'S-03', version: 1, position: 4 }] }
const reversed = { ...base, record: 'R-03', version: 6, status: 'disputed', sources: pair }

test('owner grants use original menu codes, fixed revisions and slots even after a step cut', async () => {
  const { ctx, scope } = await fixture()
  const first = { record: 'R-03', version: 5, slot: 1, quantity: true }
  const last = { record: 'R-04', version: 6, slot: 1, quantity: false }
  expect(await selectedFields(ctx, scope, [last, first])).toStrictEqual([
    { ...approved, judgment: 'uphold', quantity: { raw: '−1.40', reference: 'Ag/AgCl' } },
    { ...reversed, judgment: 'undo-uphold' },
  ])
  expect(await selectedFields(ctx, scope, [last, { ...first, quantity: false }])).toStrictEqual([
    { ...approved, judgment: 'uphold' }, { ...reversed, judgment: 'undo-uphold' },
  ])
  for (const alternate of [{ ...first, record: 'R-02' }, { ...first, version: 6 }, { ...first, slot: 2 },
    { ...last, quantity: true }, { ...first, quantity: false }]) {
    await expect(selectedFields(ctx, scope, [first, last, alternate])).rejects.toMatchObject({ status: 400 })
  }
})

test('reads v5 and v6 in package order, with exact child, before and undo pins, without exposing proof data', async () => {
  const fx = await fixture()
  const content = await fx.read()
  expect(content).toStrictEqual([
    { ...approved, judgment: 'uphold', quantity: { raw: '−1.40', reference: 'Ag/AgCl' } },
    { ...reversed, judgment: 'undo-uphold' },
  ])
  expect(JSON.stringify(content)).not.toMatch(/00000000-|私密|摘录|reason|childOperation|payload|snapshot/)
  expect(fx.reads).toEqual([5, 4, 6].map(v => receipt(v).revisionId))
  expect(await readHandoffFieldEvidence(fx.ctx, fx.scope)).toStrictEqual([
    { ...approved, judgment: 'uphold' }, { ...reversed, judgment: 'undo-uphold' },
  ])
})

test('K7 without operations keeps the exact status and field-level evidence only', async () => {
  const fx = await fixture()
  fx.parents.length = 0
  expect(await fx.read()).toStrictEqual([approved, reversed])
  expect(fx.reads).toEqual([receipt(5).revisionId, receipt(6).revisionId])
})

test('no field binding avoids review lookups and a stale source manifest cannot authorize a field', async () => {
  const unbound = await fixture([5])
  unbound.pinned[0]!.snapshot = null
  expect(await unbound.read()).toStrictEqual([])
  expect(unbound.reads).toEqual([])
  const stale = await fixture([5])
  stale.scope.projection.sources.pop()
  await expect(stale.read()).rejects.toThrow('NOT_FOUND')
  expect(stale.reads).toEqual([])
})

test('cuts S5 on both revisions, withholding the v5 field and v6 judgment, even with the private receipt', async () => {
  const fx = await fixture([5, 6], true)
  expect(await fx.read()).toStrictEqual([reversed])
})

test('follows a compensation back to v5, never the intervening prose edit', async () => {
  const fx = await fixture([8])
  expect(await fx.read()).toStrictEqual([{ ...reversed, version: 8, record: 'R-02', judgment: 'undo-uphold' }])
  expect(fx.reads).toEqual([8, 4, 5].map(v => receipt(v).revisionId))
})

test('rejects foreign accounts, invisible records, head substitution and duplicate parents', async () => {
  const fx = await fixture()
  for (const other of [{ ...actor, id: id(81) }, { ...actor, spaceId: id(82) }]) {
    await expect(readHandoffFieldEvidence({ ...fx.ctx, actor: other }, fx.scope)).rejects.toThrow('NOT_FOUND')
  }
  expect(fx.reads).toEqual([])
  fx.parents.push(review(5))
  await expect(fx.read()).rejects.toThrow('NOT_FOUND')
  fx.parents.pop()
  fx.pinned[0]!.snapshot = record(6)
  await expect(fx.read()).rejects.toThrow('NOT_FOUND')
  fx.pinned.shift()
  await expect(fx.read()).rejects.toThrow('NOT_FOUND')
  expect(fx.reads).toEqual([])
})

test('no downgrade to an imported review for inconsistent parent, child, reason or reversal', async () => {
  const fx = await fixture([6])
  for (const changed of [
    { childValid: false }, { undoValid: false }, { undoes: id(666) }, { operationId: id(668) },
    { reason: '调换理由' }, { before: record(3) }, { route: 'PATCH /api/v1/records/' + id(30) },
    { result: { ...review(6).result, record: receipt(6) } },
    { payload: { ...review(6).payload, evidence: [s4] } },
  ]) {
    fx.parents[0] = { ...review(6), ...changed }
    await expect(fx.read()).rejects.toThrow(/NOT_FOUND|INVALID_HANDOFF_FIELD_EVIDENCE/)
  }
})
