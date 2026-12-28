import { Equal } from '@sinclair/typebox/value'
import type { PlanView } from './plan-client.ts'
import { canEditValue, type EditableSlot } from './record-field-client.ts'

export function fieldSlots(view: PlanView): EditableSlot[] {
  return view.detail.definitions.map((field, i) => {
    const entry = view.detail.bindings!.fields[i]!.entry
    return entry ? { field, entry } : { field }
  })
}

export type Difference = {
  base?: EditableSlot | undefined, current?: EditableSlot | undefined, local?: EditableSlot | undefined,
  field: EditableSlot['field'], resolution: 'choose' | 'current' | 'local' | 'same',
}

// Changing the meaning, evidence or owner is not equivalent to editing a value.
// Only the current issued definitions may be used in a new PATCH.
function context(slot: EditableSlot) {
  const { fieldVersionId, definition: { role, timepoint, reference } } = slot.field
  return slot.entry ? { ...slot.entry, value: undefined } : {
    fieldVersionId, role, status: 'confirmed', disputed: false, evidence: [], value: undefined,
    ...(timepoint && { timepoint }), ...(reference && { reference }),
  }
}

export function compareFields(base: PlanView, draft: readonly EditableSlot[], latest: PlanView) {
  const { record } = latest
  if (base.record.recordId !== record.recordId || record.version <= base.record.version || record.mergedInto ||
      base.record.kind !== record.kind || base.record.runId !== record.runId ||
      !Equal(base.record.sourceRefs, record.sourceRefs) || !Equal(base.template, latest.template)) return
  const index = (slots: readonly EditableSlot[]) => new Map(slots.map(s => [s.field.fieldId, s]))
  const start = index(fieldSlots(base))
  const current = fieldSlots(latest)
  const remote = index(current)
  const mine = index(draft)
  if (draft.length !== mine.size || [...start.keys()].some(id => !remote.has(id) || !mine.has(id))) return

  const merged = [...current, ...draft.filter(s => !remote.has(s.field.fieldId))]
  if (merged.length > 256) return
  const differences: Difference[] = []
  for (const { field } of merged) {
    const id = field.fieldId
    const before = start.get(id)
    const local = mine.get(id)
    const now = remote.get(id)
    if ([before, local].some(s => s && !Equal(field, s.field))) return
    const own = !Equal(local, before)
    const theirs = !Equal(now, before)
    if (!own && !theirs) continue
    const resolution = Equal(local, now) ? 'same' : !own ? 'current' : !theirs ? 'local' : 'choose'
    if (own && resolution !== 'same' && now && (!canEditValue(record, field, now.entry) ||
        !Equal(context(local!), context(now)))) return
    differences.push({ field, base: before, local, current: now, resolution })
  }
  return {
    differences,
    resolve(choices: ReadonlyMap<string, 'current' | 'local'>) {
      const result = merged.slice()
      for (const diff of differences) {
        const id = diff.field.fieldId
        const use = diff.resolution === 'choose' ? choices.get(id) : diff.resolution
        if (!use) return
        if (use !== 'local') continue
        const position = result.findIndex(slot => slot.field.fieldId === id)
        result[position] = { ...diff.local!, field: diff.field }
      }
      return { slots: result, changed: !Equal(result, current) }
    },
  }
}
export type FieldComparison = NonNullable<ReturnType<typeof compareFields>>
