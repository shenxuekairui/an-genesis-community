import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { defineField } from '../fields/versions.ts'
import { defineTemplate } from '../templates/versions.ts'
import { prepareInventory, type Inventory } from './recovery-inventory.ts'
import { buildRestoreEvidence } from './restore-evidence.ts'

function fixture() {
  const authorId = randomUUID()
  const row = <T>(snapshot: T) => ({ snapshot, authorId, operationId: randomUUID(), committedAt: '2026-12-24T00:00:00.100001Z' })
  const first = defineField(null, 0, {
    label: 'PRIVATE', meaning: '温度', subject: '合成', method: '探头', role: 'planned',
    input: { kind: 'quantity', unit: '°C' },
  })
  const next = defineField(first, 1, { ...first.definition, input: { kind: 'quantity', unit: 'K' } })
  const fields = new Map([first, next].map(f => [f.fieldVersionId, f]))
  const { fieldId, fieldVersionId, version, definition } = first
  const template = defineTemplate(null, {
    action: 'create', pins: [{ key: 'temp', fieldId, fieldVersionId, version }],
    content: { key: 'test', title: 'PRIVATE_TEMPLATE', modules: [{
      key: 'mod', label: '模块', hidden: false, fields: [
        { key: 'temp', definition, hidden: true, compare: false, archivePrompt: true },
      ],
    }] },
  }, fields)
  const removed = defineTemplate(template, { action: 'remove', templateId: template.templateId, baseVersion: 1 }, fields)
  return {
    sources: { heads: [], versions: [], files: [] }, records: { heads: [], revisions: [] },
    folders: [], workflows: [], fields: [row(first), row(next)], templates: [row(template), row(removed)],
  } satisfies Inventory
}

test('preflight checks the complete template chain, exact field bindings and private keys', () => {
  const input = fixture()
  const { templates: [one, two], ...rest } = input
  const a = one!, b = two!, field = input.fields[1]!.snapshot
  const pin = a.snapshot.pins[0]!
  for (const templates of [[], null, [b], [b, a], [a, a], [a, { ...b, operationId: a.operationId }],
    [{ ...a, operationId: input.fields[0]!.operationId }],
    [{ ...a, committedAt: '2026-02-30T00:00:00.100001Z' }], [{ ...a, credentials: 'private' }],
    [{ ...a, snapshot: { ...a.snapshot, pins: [{ ...pin, fieldVersionId: randomUUID() }] } }],
    [{ ...a, snapshot: { ...a.snapshot, pins: [{ ...pin, fieldVersionId: field.fieldVersionId, version: 2 }] } }],
    [a, { ...b, snapshot: { ...b.snapshot, content: { ...b.snapshot.content, title: 'changed' } } }],
  ]) {
    expect(() => prepareInventory({ ...rest, templates } as Inventory, new Map())).toThrow('INVALID_RECOVERY_INVENTORY')
  }
  expect(() => prepareInventory({ ...input, fields: input.fields.slice(1) }, new Map())).toThrow()
})

test('template evidence retains historical membership and binds the removal, layout and pin without leaking labels', () => {
  const before = fixture()
  const { plan, mapped } = prepareInventory(before, new Map())
  const original = before.templates[0]!.snapshot
  const evidence = buildRestoreEvidence(plan, before, mapped, [])
  expect(evidence.after.counts).toEqual({ objects: 3, versions: 5, links: 6, files: 0, external: 0 })
  for (const secret of ['PRIVATE', original.templateId, original.pins[0]!.fieldVersionId]) {
    expect(JSON.stringify(evidence)).not.toContain(secret)
  }
  const template = (side: typeof evidence.after) => side.objects.find(item => item.kind === 'template')!
  expect(template(evidence.after).versions).toEqual(template(evidence.before).versions)
  for (const side of [evidence.before, evidence.after]) {
    const target = side.objects.find(item => item.kind === 'field')!
    expect(side.links.filter(link => link.relation === 'member')).toEqual([1, 2].map(version => ({
      from: { alias: template(side).alias, version }, to: { alias: target.alias, version: 1 },
      relation: 'member', position: 0,
    })))
  }
  for (const mutation of ['title', 'removed', 'version']) {
    const altered = structuredClone(mapped)
    const last = altered.templates![1]!.snapshot
    if (mutation === 'title') last.content.title = 'new'
    if (mutation === 'removed') last.removed = false
    if (mutation === 'version') last.pins[0]!.fieldVersionId = altered.fields![1]!.snapshot.fieldVersionId
    const changed = buildRestoreEvidence(plan, before, altered, [])
    expect(template(changed.after).versions[1]).not.toEqual(template(evidence.after).versions[1])
  }
})
