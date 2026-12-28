import { expect, test } from 'vitest'
import { exampleBlankStarterTemplate, exampleStarterTemplate } from './record-template-fixture.ts'
import { isTemplateVersion, isWriteTemplate } from './template-version.ts'

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const templateId = id(1)
const content = exampleStarterTemplate()
const pins = content.modules.flatMap(section => section.fields).map(({ key }, i) => ({
  key, fieldId: id(10 + i), fieldVersionId: id(30 + i), version: 1,
}))

test('both blank and seven-kind starters require complete pins in displayed order, including hidden slots', () => {
  const blank = { content: exampleBlankStarterTemplate(), pins: [] }
  for (const layout of [blank, { content, pins }]) {
    expect(isWriteTemplate({ action: 'create', ...layout })).toBe(true)
    expect(isWriteTemplate({ action: 'revise', templateId, baseVersion: 1, ...layout })).toBe(true)
    expect(isTemplateVersion({ templateId, version: 1, removed: false, ...layout })).toBe(true)
  }
  const hidden = structuredClone(content)
  Object.assign(hidden.modules[0]!, { hidden: true })
  const create = { action: 'create', content: hidden, pins }
  expect(isWriteTemplate(create)).toBe(true)
  for (const incomplete of [[], pins.slice(1), pins.toReversed(), [...pins, pins[0]],
    [{ ...pins[0], fieldId: pins[1]!.fieldId }, ...pins.slice(1)],
    [{ ...pins[0], fieldVersionId: pins[1]!.fieldVersionId }, ...pins.slice(1)],
    [{ ...pins[0], version: 0 }, ...pins.slice(1)]]) {
    expect(isWriteTemplate({ ...create, pins: incomplete })).toBe(false)
  }
})

test('removal takes only the last known revision, never replacement content or untrusted history', () => {
  const remove = { action: 'remove', templateId, baseVersion: 2 }
  expect(isWriteTemplate(remove)).toBe(true)
  for (const patch of [{ pins }, { content }, { removed: true }, { authorId: id(2) }, { baseVersion: 0 }]) {
    expect(isWriteTemplate({ ...remove, ...patch })).toBe(false)
  }
  const removed = { templateId, version: 3, removed: true, content, pins }
  expect(isTemplateVersion(removed)).toBe(true)
  expect(isTemplateVersion({ ...removed, version: 1 })).toBe(false)
  expect(isTemplateVersion({ ...removed, samples: [] })).toBe(false)
})
