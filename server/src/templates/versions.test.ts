import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import type { FieldVersion } from '../../../contracts/field-definition.ts'
import { exampleBlankStarterTemplate } from '../../../contracts/record-template-fixture.ts'
import { defineField } from '../fields/versions.ts'
import { defineTemplate, isTemplateHistory, resolveTemplate } from './versions.ts'

function setup() {
  const c = defineField(null, 0, {
    label: '温度', meaning: '温度', method: '合成探头', subject: '合成浴槽', role: 'planned',
    input: { kind: 'quantity', unit: '°C' },
  })
  const k = defineField(c, 1, { ...c.definition, input: { kind: 'quantity', unit: 'K' } })
  const fields = new Map([c, k].map(row => [row.fieldVersionId, row]))
  function layout({ fieldId, fieldVersionId, version, definition }: FieldVersion) {
    const key = 'temp'
    return {
      pins: [{ key, fieldId, fieldVersionId, version }],
      content: { key: 'setup', title: '合成条件', modules: [{
        key: 'preparation', label: '准备', hidden: false, fields: [
          { key, definition: structuredClone(definition), hidden: false, archivePrompt: true, compare: true },
        ],
      }] },
    }
  }
  const create = { action: 'create', ...layout(c) }
  const one = defineTemplate(null, create, fields)
  const { templateId } = one
  const revise = { action: 'revise', templateId, baseVersion: 1, ...layout(k) }
  const two = defineTemplate(one, revise, fields)
  const remove = { action: 'remove', templateId, baseVersion: 2 }
  const three = defineTemplate(two, remove, fields)
  return { c, k, fields, one, two, three, create, revise, remove, history: [one, two, three] }
}

test('after revision and removal old records retain their own definitions but previews cannot start new records', () => {
  const { c, k, fields, one, two, three, history, create, revise } = setup()
  create.content.title = '外部修改'
  revise.pins.length = 0
  expect(one.content.title).toBe('合成条件')
  expect(isTemplateHistory(history, fields)).toBe(true)
  expect(three).toEqual({ ...two, removed: true, version: 3 })
  expect(three.content).not.toBe(two.content)
  expect(resolveTemplate([one], fields, one, 'create').fields).toEqual([c])
  expect(() => resolveTemplate([one, two], fields, one, 'create')).toThrow('STALE_PREVIEW')
  expect(resolveTemplate([one, two], fields, two, 'create').fields).toEqual([k])
  for (const row of [one, two]) expect(() => resolveTemplate(history, fields, row, 'create')).toThrow('STALE_PREVIEW')
  const old = resolveTemplate(history, fields, one, 'historical')
  expect(old.fields[0]!.definition.input).toEqual({ kind: 'quantity', unit: '°C' })
  old.fields[0]!.definition.label = '调用方修改'
  expect(resolveTemplate(history, fields, one, 'historical').fields[0]!.definition.label).toBe('温度')
  expect(resolveTemplate(history, fields, two, 'historical').fields).toEqual([k])
  for (const mode of ['historical', 'create'] as const) {
    expect(() => resolveTemplate(history, fields, three, mode)).toThrow('INVALID_TEMPLATE_PIN')
  }
})

test('no fallback on a missing or substituted definition, stale baseline or removed head', () => {
  const { c, k, one, two, three, fields, create, revise, remove } = setup()
  expect(() => defineTemplate(null, create, new Map())).toThrow('INVALID_TEMPLATE')
  expect(() => defineTemplate(null, create, new Map([[c.fieldVersionId, k]]))).toThrow('INVALID_TEMPLATE')
  expect(() => defineTemplate(null, { ...create, content: revise.content }, fields)).toThrow('INVALID_TEMPLATE')
  const other = defineField(null, 0, { ...c.definition, subject: '同名不同对象' })
  fields.set(other.fieldVersionId, other)
  const pins = [{ ...create.pins[0], fieldId: other.fieldId, fieldVersionId: other.fieldVersionId }]
  expect(() => defineTemplate(null, { ...create, pins }, fields)).toThrow('INVALID_TEMPLATE')
  expect(() => defineTemplate(one, remove, fields)).toThrow('VERSION_CONFLICT')
  expect(() => defineTemplate(two, revise, fields)).toThrow('VERSION_CONFLICT')
  expect(() => defineTemplate(null, revise, fields)).toThrow('VERSION_CONFLICT')
  expect(() => defineTemplate(three, { ...revise, baseVersion: 3 }, fields)).toThrow('TEMPLATE_REMOVED')
  expect(() => defineTemplate(two, { ...remove, content: one.content }, fields)).toThrow('INVALID_TEMPLATE')
})

test('restore requires exact tombstone, same owner-scoped template and uninterrupted version chain', () => {
  const { one, two, three, history, fields } = setup()
  for (const rows of [[], [two], [one, three], [one, one], [one, { ...two, templateId: randomUUID() }],
    [one, two, { ...three, content: one.content, pins: one.pins }],
    [...history, { ...two, version: 4 }]]) {
    expect(isTemplateHistory(rows, fields)).toBe(false)
  }
  expect(isTemplateHistory(history, new Map())).toBe(false)
  const empty = defineTemplate(null, { action: 'create', content: exampleBlankStarterTemplate(), pins: [] }, new Map())
  expect(resolveTemplate([empty], new Map(), empty, 'create').fields).toEqual([])
})
