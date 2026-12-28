import { expect, test } from 'vitest'
import { isStarterTemplate } from './record-template.ts'
import { exampleBlankStarterTemplate, exampleStarterTemplate } from './record-template-fixture.ts'

test('blank content carries no row intent, fields, values or implicit subject', () => {
  const blank = exampleBlankStarterTemplate()
  expect(isStarterTemplate(blank)).toBe(true)
  expect(Object.keys(blank).sort()).toEqual(['key', 'modules', 'title'])
  expect(blank.modules).toEqual([])
  for (const rowKind of ['run', 'sample', 'reading']) {
    expect(isStarterTemplate({ ...blank, rowKind })).toBe(true)
  }
  expect(isStarterTemplate({ ...blank, rowKind: 'auto' })).toBe(false)
})

test('the read-only example round-trips as seven input definitions with no history or object links', () => {
  const example = exampleStarterTemplate()
  const serialized = JSON.stringify(example)
  expect(isStarterTemplate(JSON.parse(serialized))).toBe(true)
  expect(serialized).not.toMatch(/"(?:\w*Id|\w*Ids|value|values|default|files|attachments|rows|samples)":/i)
  expect(serialized).not.toMatch(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i)
  const fields = example.modules.flatMap(section => section.fields)
  expect(fields.map(field => field.definition.input.kind).sort()).toEqual([
    'datetime', 'multiple', 'quantity', 'reference', 'single', 'table', 'text',
  ])
  const reference = fields.find(field => field.definition.input.kind === 'reference')!
  expect(reference.hidden).toBe(true)
  expect(reference.definition.input).toEqual({ kind: 'reference' })
  const actual = fields.find(field => field.definition.role === 'actual')!
  expect(actual.definition.input).toEqual({ kind: 'quantity', unit: 's' })
  expect(actual.definition.timepoint).toBe('结束时')
})

test('mutating a consumer copy cannot seed subsequent fixtures with stored data', () => {
  const copy = exampleStarterTemplate()
  const group = copy.modules[0]!.fields.find(field => field.key === 'group')!
  const input = group.definition.input
  if (input.kind !== 'single') throw new Error('Expected a single-choice example')
  Object.assign(input.options, { 0: '乙组' })
  expect(isStarterTemplate(copy)).toBe(false)
  const fresh = exampleStarterTemplate()
  expect(isStarterTemplate(fresh)).toBe(true)
  expect(fresh.modules[0]!.fields.find(field => field.key === 'group')!.definition.input)
    .toEqual({ kind: 'single', options: ['甲组', '乙组'] })
})

test('the closed content shape rejects stored values, attachments and identities even in hidden fields and columns', () => {
  const id = '00000000-0000-4000-b000-000000000001'
  const example = exampleStarterTemplate()
  const section = example.modules[1]!
  const hidden = section.fields.find(field => field.hidden)!
  const quantity = section.fields.find(field => field.definition.role === 'actual')!
  const table = section.fields.find(field => field.key === 'summary')!.definition.input
  if (table.kind !== 'table') throw new Error('Expected a table example')
  for (const [node, payload] of [
    [example, { recordId: id }], [example, { sampleIds: [id] }], [section, { attachments: [{ fileId: id }] }],
    [quantity, { value: 0 }], [quantity.definition, { default: 0 }], [hidden.definition.input, { sourceId: id }],
    [table, { rows: [['合成', 0]] }], [table.columns[0]!.input, { value: '合成' }],
  ] as const) {
    expect(isStarterTemplate(example)).toBe(true)
    Object.assign(node, payload)
    expect(isStarterTemplate(example)).toBe(false)
    Reflect.deleteProperty(node, Object.keys(payload)[0]!)
  }
})

test('module and field keys remain unique across the form, column keys inside each table', () => {
  const template = exampleStarterTemplate()
  const setup = template.modules[0]!
  const observations = template.modules[1]!
  expect(isStarterTemplate({ ...template, modules: [setup, { ...observations, key: setup.key }] })).toBe(false)
  const duplicate = { ...observations.fields[0]!, key: setup.fields[0]!.key }
  expect(isStarterTemplate({ ...template, modules: [setup, { ...observations, fields: [duplicate] }] })).toBe(false)
  const other = { ...observations, fields: [{ ...duplicate, key: 'independent' }] }
  expect(isStarterTemplate({ ...template, modules: [setup, other] })).toBe(true)
  const table = observations.fields.find(field => field.key === 'summary')!.definition.input
  if (table.kind !== 'table') throw new Error('Expected a table example')
  Object.assign(table.columns[1]!, { key: table.columns[0]!.key })
  expect(isStarterTemplate(template)).toBe(false)
})

test.each([
  { kind: 'quantity' },
  { kind: 'quantity', unit: '   ' },
  { kind: 'text', unit: 's' },
  { kind: 'datetime', options: ['甲'] },
  { kind: 'single', options: [] },
  { kind: 'multiple', options: ['甲', ' 甲 '] },
  { kind: 'table', columns: [{ key: 'cell', label: '单元', input: { kind: 'single', options: ['é', 'e\u0301'] } }] },
  { kind: 'table', columns: [{ key: 'cell', label: '单元', input: { kind: 'table', columns: [
    { key: 'nested', label: '嵌套', input: { kind: 'text' } },
  ] } }] },
])('rejects incompatible content input %o', input => {
  const template = exampleStarterTemplate()
  Object.assign(template.modules[0]!.fields[0]!.definition, { input })
  expect(isStarterTemplate(template)).toBe(false)
})
