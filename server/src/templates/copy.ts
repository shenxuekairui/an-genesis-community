import type { PlanSelection, RecordBindings } from '../../../contracts/record-bindings.ts'
import { bindingDetails } from '../fields/revisions.ts'
import { create, invalid, read, stale, type Context } from '../records/store.ts'
import { preparePlan } from './plan.ts'

export async function copyPlan(ctx: Context, selection: PlanSelection) {
  const source = await read(ctx.db, selection.recordId, selection.version)
  if (source.revisionId !== selection.revisionId) throw stale()
  const { bindings, definitions } = await bindingDetails(ctx.db, source)
  const history = definitions.map((version, index) => {
    const entry = bindings!.fields[index]!.entry
    return entry ? { version, entry } : { version }
  })
  let plan: ReturnType<typeof preparePlan>
  try { plan = preparePlan(source, history, selection) } catch (error) {
    if (error instanceof Error && ['UNSAFE_PROPOSAL', 'INVALID_SELECTION', 'INVALID_PLAN'].includes(error.message)) {
      throw invalid()
    }
    throw error
  }
  const fields: RecordBindings['fields'] = plan.fields.map(slot => {
    const { fieldVersionId } = slot
    if (!('proposed' in slot) || !slot.proposed) return { fieldVersionId }
    const { timepoint, reference } = definitions.find(f => f.fieldVersionId === fieldVersionId)!.definition
    return { fieldVersionId, entry: {
      fieldVersionId, role: 'planned', status: 'confirmed', disputed: false, value: slot.proposed, evidence: [],
      ...(timepoint !== undefined ? { timepoint } : {}), ...(reference !== undefined ? { reference } : {}),
    } }
  })
  return create(ctx, plan.record, 'create', undefined, fields.length ? { fields } : null)
}
