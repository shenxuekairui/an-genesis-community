// Mandatory independent B01/A13 gate. Run with node tests/core/field-audit.ts.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { defineField } from '../../server/src/fields/versions.ts'
import { defineTemplate } from '../../server/src/templates/versions.ts'
import { prepareInventory, type Inventory } from '../../server/src/recovery/recovery-inventory.ts'
import { buildRestoreEvidence } from '../../server/src/recovery/restore-evidence.ts'
import { reconcileRestoreEvidence } from '../inspect/restore/index.ts'

const first = defineField(null, 0, {
  label: '合成量', meaning: '温度', subject: '合成对象', method: '探头',
  role: 'actual', timepoint: '结束时', input: { kind: 'quantity', unit: '°C' },
})
const second = defineField(first, 1, { ...first.definition, label: '新名称', input: { kind: 'quantity', unit: 'K' } })
const authorId = randomUUID()
const input: Inventory = {
  sources: { heads: [], versions: [], files: [] }, records: { heads: [], revisions: [] },
  folders: [], workflows: [], fields: [first, second].map(snapshot => ({
    snapshot, operationId: randomUUID(), authorId, committedAt: '2026-12-24T11:59:29.001234Z',
  })),
}
const { mapped, plan } = prepareInventory(input, new Map())
function audit(after: Inventory) {
  return reconcileRestoreEvidence(buildRestoreEvidence(plan, input, after, []))
}
const intact = audit(mapped)
assert.equal(intact.ok, true, JSON.stringify(intact.validationIssues))
for (const change of ['unit', 'stamp', 'operation', 'versionId']) {
  const altered = structuredClone(mapped)
  const a = altered.fields![0]!, b = altered.fields![1]!
  if (change === 'unit') a.snapshot.definition.input = b.snapshot.definition.input
  if (change === 'stamp') a.committedAt = '2026-12-24T11:59:29.001235Z'
  if (change === 'operation') a.operationId = b.operationId
  if (change === 'versionId') a.snapshot.fieldVersionId = b.snapshot.fieldVersionId
  const result = audit(altered)
  assert.equal(result.ok, false, change)
  assert.equal(result.status, 'discrepancy', change)
  assert.ok(result.discrepancies.some(item => item.code === 'OBJECT_VERSION_DIGEST_MISMATCH' &&
    item.path.endsWith('.versions[0].sha256')), change)
}
const fields = new Map([first, second].map(field => [field.fieldVersionId, field]))
const { fieldId, fieldVersionId, version, definition } = first
const template = defineTemplate(null, {
  action: 'create', pins: [{ key: 'temperature', fieldId, fieldVersionId, version }],
  content: { key: 'audit', title: '独立核验', modules: [{
    key: 'module', label: '合成模块', hidden: false, fields: [
      { key: 'temperature', definition, hidden: true, compare: false, archivePrompt: true },
    ],
  }] },
}, fields)
const removed = defineTemplate(template, { action: 'remove', templateId: template.templateId, baseVersion: 1 }, fields)
const combined = { ...input, templates: [template, removed].map(snapshot => ({
  snapshot, operationId: randomUUID(), authorId, committedAt: '2026-12-24T11:59:30.001234Z',
})) }
const tables = prepareInventory(combined, new Map())
function auditTemplate(after: Inventory) {
  return reconcileRestoreEvidence(buildRestoreEvidence(tables.plan, combined, after, []))
}
const correct = auditTemplate(tables.mapped)
assert.equal(correct.ok, true, JSON.stringify(correct.validationIssues))
for (const change of ['title', 'hidden', 'pin', 'removed']) {
  const copy = structuredClone(tables.mapped)
  const last = copy.templates![1]!.snapshot
  if (change === 'title') last.content.title = '变更'
  if (change === 'hidden') last.content.modules[0]!.fields[0]!.hidden = false
  if (change === 'pin') last.pins[0]!.fieldVersionId = copy.fields![1]!.snapshot.fieldVersionId
  if (change === 'removed') last.removed = false
  const result = auditTemplate(copy)
  assert.equal(result.ok, false, change)
  assert.equal(result.status, 'discrepancy', change)
  assert.ok(result.discrepancies.some(item => item.code === 'OBJECT_VERSION_DIGEST_MISMATCH' &&
    item.path.endsWith('.versions[1].sha256')), change)
}
console.log('B01/A13 fields and templates passed, including eight independent mutations')
