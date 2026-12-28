import { workflowSupplement } from '../workflows/workflow-supplement.ts'
import { createHash } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import { Type as T, type Static } from '@sinclair/typebox'
import { id } from '../../../contracts/identity.ts'
import { restoreSnapshot, type RestoreSnapshot } from '../../../contracts/restore-snapshot.ts'
import { isWorkflowDetail, type WorkflowDetail } from '../../../contracts/workflows.ts'

const entity = restoreSnapshot.properties.objects.items
const { ref, alias, current } = entity.properties
const identitySchema = T.Object({ workflowId: id, ref, alias, current }, { additionalProperties: false })
type Entity = RestoreSnapshot['objects'][number]
type Identity = Static<typeof identitySchema>

function invalid(): never { throw new Error('INVALID_WORKFLOW_EVIDENCE') }

// Generate only the workflow contribution for one already authorized side.
// A08 supplies the same comparison refs on both sides, but unrelated local
// IDs and aliases. A13 checks the complete pair separately.
export function workflowEvidence(
  identity: Identity, history: readonly WorkflowDetail[], records: ReadonlyMap<string, Entity>,
  templateRef?: (id: string) => string,
): { object: Entity, links: RestoreSnapshot['links'] } {
  if (!Check(identitySchema, identity) || !Array.isArray(history) || history.length !== identity.current) invalid()
  const refs = new Set([identity.ref])
  const aliases = new Set([identity.alias])
  for (const [recordId, record] of records) {
    if (!Check(id, recordId) || !Check(entity, record) || record.kind !== 'record' ||
        refs.has(record.ref) || aliases.has(record.alias) || record.versions.length !== record.current) invalid()
    const versions = new Set(record.versions.map(item => item.version))
    if (versions.size !== record.current || record.versions.some(item => item.version > record.current)) invalid()
    refs.add(record.ref)
    aliases.add(record.alias)
  }

  const ordered = new Map<number, WorkflowDetail>()
  for (const row of history) {
    if (!isWorkflowDetail(row) || row.workflowId !== identity.workflowId ||
        row.version > identity.current || ordered.has(row.version)) invalid()
    ordered.set(row.version, row)
  }

  const object: Entity = {
    ref: identity.ref, alias: identity.alias, kind: 'workflow', current: identity.current, versions: [],
  }
  const links: RestoreSnapshot['links'] = []
  const used = new Set<string>()
  const stepIds = new Map<string, number>()
  for (let version = 1; version <= identity.current; version++) {
    const row = ordered.get(version)
    if (!row || row.code !== ordered.get(1)?.code) invalid()
    let position = 0
    const steps = row.steps.map(step => {
      // Stable through reordering, even if the restore changed every UUID.
      if (!stepIds.has(step.id)) stepIds.set(step.id, stepIds.size + 1)
      const pins = step.recordRefs.map(pin => {
        const target = records.get(pin.recordId)
        if (!target || pin.version > target.current) invalid()
        used.add(pin.recordId)
        links.push({
          from: { alias: identity.alias, version }, to: { alias: target.alias, version: pin.version },
          relation: 'step', position: position++,
        })
        return [target.ref, pin.version]
      })
      return [
        stepIds.get(step.id), step.action, step.state, step.input ?? null, step.parameters ?? null,
        step.output ?? null, step.decision ?? null, step.reason ?? null, step.next ?? null, pins,
      ]
    })
    // Fixed tuple order avoids binding the hash to JSON object key order.
    // Retain empty steps, repeated pins, exact text and per-step boundaries.
    const payload = ['workflow/1', identity.ref, version, row.code, row.title, row.question, row.gaps, row.todos, steps,
      ...workflowSupplement(row, templateRef)]
    const sha256 = createHash('sha256').update(JSON.stringify(payload)).digest('hex')
    object.versions.push({ version, sha256 })
  }
  if (used.size !== records.size) invalid()
  return { object, links }
}
