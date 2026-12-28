import { expect } from 'vitest'
import type { HandoffField } from '../../contracts/handoff-input.ts'
import { readHandoffFieldEvidence } from '../../server/src/exports/handoff/field-proof.ts'
import { readHandoffScope } from '../../server/src/exports/handoff/scope.ts'
import type { Inventory } from '../../server/src/recovery/recovery-inventory.ts'
import { business, type Fixture } from './batch-fixture.ts'

const pair = [{ code: 'S-01', version: 1, position: 1 }, { code: 'S-02', version: 1, position: 2 }]
const log = { code: 'S-03', version: 1, position: 5 }
const fifth: HandoffField = { record: 'R-01', version: 5, role: 'actual', status: 'confirmed', unit: 'V', sources: [...pair, log] }
const sixth: HandoffField = { record: 'R-02', version: 6, role: 'actual', status: 'disputed', unit: 'V', sources: pair }
const quantity = { raw: '−1.40', reference: 'Ag/AgCl' }

// Independent expectations from the two fixture writes, never a projection
// read back from the menu, preview or exported archive.
export function expectedReviewFields(mode: 'live' | 'restored') {
  const resolved: HandoffField = mode === 'live' ? { ...fifth, judgment: 'uphold' } : fifth
  const undone: HandoffField = mode === 'live' ? { ...sixth, judgment: 'undo-uphold' } : sixth
  return { resolved, undone, granted: mode === 'live' ? { ...resolved, quantity } : resolved, cut: sixth }
}

// Use the real K3 history in this space. The private restore remaps the
// workflow, record, revision, field and source IDs, but not the citations.
export async function checkHandoffFieldProof(
  fx: Fixture, state: Inventory, mode: 'live' | 'restored', signal: AbortSignal,
) {
  signal.throwIfAborted()
  const { workflowId, version, steps } = state.workflows[0]!.snapshot
  const target = { workflowId, version }
  const approved = state.records.revisions[4]!, reversed = state.records.revisions[5]!
  const { recordId, revisionId, runId } = approved.snapshot
  expect(steps.map(step => step.recordRefs)).toStrictEqual([[{ recordId, version: 5 }], [{ recordId, version: 6 }]])
  expect(reversed.undoes).toBe(revisionId)
  const field = state.fields!.find(row => row.snapshot.definition.label === '电位')!.snapshot
  const actual = approved.bindings!.fields.find(slot => slot.fieldVersionId === field.fieldVersionId)!.entry!
  const s5 = actual.evidence[2]!
  expect(s5.locator?.kind).toBe('text')
  expect(approved.snapshot.sourceRefs[4]).toStrictEqual(s5)
  // Give v6 the same explicit grant to prove that revocation still wins.
  const grants = new Map([[revisionId, field.fieldVersionId], [reversed.snapshot.revisionId, field.fieldVersionId]])
  const live = mode === 'live'
  const { resolved, undone } = expectedReviewFields(mode)

  const ownerScope = await business(fx, fx.alpha, async ctx => {
    const scope = await readHandoffScope(ctx, target)
    const pins = scope.bindings()
    const receipts = await ctx.db.query(`SELECT 1 FROM operations
      WHERE space_id=current_space() AND route='POST /api/v1/review/uphold'`)
    expect(receipts.rowCount).toBe(live ? 1 : 0)
    expect(pins.records).toMatchObject([
      { code: 'R-01', recordId, runId, revisionId, version: 5 },
      { code: 'R-02', recordId, runId, revisionId: reversed.snapshot.revisionId, version: 6 },
    ])
    expect(scope.projection.process.distinctRunCount).toBe(1)
    expect(scope.projection.process.steps).toStrictEqual([
      { state: 'done', action: '维持原值', records: ['R-01'] },
      { state: 'done', action: '撤销核准', records: ['R-02'] },
    ])
    // Both record revisions retain the plan and the whole S5 link. Neither
    // one may substitute for the precise field-level review citation.
    for (const row of scope.projection.process.records) {
      expect(row.evidence.map(ref => [ref.code, ref.version, ref.excerpt])).toStrictEqual([
        ['S-01', 1, '−1.40 V'], ['S-02', 1, '−1.50 V'], ['S-02', 1, '下次计划调整搅拌条件'],
        ['S-03', 1, undefined], ['S-03', 1, '核对原始日志，B 组维持 −1.40 V'],
      ])
    }
    expect(await readHandoffFieldEvidence(ctx, scope)).toStrictEqual([resolved, undone])
    const onlySix = new Map([[reversed.snapshot.revisionId, field.fieldVersionId]])
    expect(await readHandoffFieldEvidence(ctx, scope, onlySix)).toStrictEqual([resolved, undone])
    const granted = await readHandoffFieldEvidence(ctx, scope, grants)
    expect(granted).toStrictEqual([live ? { ...resolved, quantity } : resolved, undone])
    expect(JSON.stringify(granted)).not.toMatch(/纸本|搅拌|核对|日志|S5|[a-f\d]{8}-[a-f\d]{4}-/i)

    signal.throwIfAborted()
    const source = pins.sources.find(s => s.sourceId === s5.sourceId && s.version === s5.version)!
    expect(source.code).toBe(log.code)
    const cut = await readHandoffScope(ctx, { ...target,
      excludeSources: [{ code: source.selectionCode, version: source.version }],
    })
    expect(cut.bindings().sources.map(s => s.sourceId)).not.toContain(s5.sourceId)
    expect(cut.projection.process.records.map(r => r.evidence.length)).toEqual([3, 3])
    expect(cut.projection.process.steps).toStrictEqual([
      { state: 'done', action: '仅展示所选记录', records: ['R-01'] },
      { state: 'done', action: '仅展示所选记录', records: ['R-02'] },
    ])
    for (const row of cut.projection.process.records) {
      expect(row.evidence.map(ref => [ref.code, ref.version, ref.excerpt])).toStrictEqual([
        ['S-01', 1, '−1.40 V'], ['S-02', 1, '−1.50 V'], ['S-02', 1, '下次计划调整搅拌条件'],
      ])
    }
    expect(JSON.stringify(cut.projection)).not.toMatch(/维持原值|撤销核准|核对原始日志/)
    // v5 requires all three citations. v6 retains the disputed S2/S4 pair
    // but the review label would disclose the excluded S5 decision.
    expect(await readHandoffFieldEvidence(ctx, cut, grants)).toStrictEqual([sixth])

    const last = await readHandoffScope(ctx, { ...target, steps: [2] })
    expect(last.bindings().records.map(r => r.revisionId)).toEqual([reversed.snapshot.revisionId])
    expect(last.projection.process.steps).toStrictEqual([
      { state: 'done', action: '撤销核准', records: ['R-01'] },
    ])
    expect(await readHandoffFieldEvidence(ctx, last, grants)).toStrictEqual([{ ...undone, record: 'R-01' }])
    return scope
  })

  // Reject both a foreign selection and the reuse of a previously resolved
  // private scope in another account's real business transaction.
  signal.throwIfAborted()
  const denied = { status: 404, message: 'NOT_FOUND' }
  await expect(business(fx, fx.beta, ctx => readHandoffScope(ctx, target))).rejects.toMatchObject(denied)
  await expect(business(fx, fx.beta, ctx => readHandoffFieldEvidence(ctx, ownerScope, grants)))
    .rejects.toMatchObject(denied)
}
