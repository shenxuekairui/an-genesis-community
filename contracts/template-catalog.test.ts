import { Check } from '@sinclair/typebox/value'
import { expect, test } from 'vitest'
import { isTemplatePage, templateQuery } from './template-catalog.ts'

const a = { templateId: '00000000-0000-4000-8000-000000000001', version: 1, title: '合成', removed: false }
const b = { templateId: '00000000-0000-4000-8000-000000000002', version: 3, title: '合成', removed: true }

test('template cursor points to the last distinct template, never to a title or revision', () => {
  expect(isTemplatePage({ items: [], next: null })).toBe(true)
  expect(isTemplatePage({ items: [a, b], next: b.templateId })).toBe(true)
  expect(isTemplatePage({ items: [a, b], next: a.templateId })).toBe(false)
  expect(isTemplatePage({ items: [], next: b.templateId })).toBe(false)
  for (const items of [[b, a], [a, a], [{ ...b, version: 1 }], [{ ...a, pins: [] }], [{ ...a, title: ' ' }]]) {
    expect(isTemplatePage({ items, next: null })).toBe(false)
  }
})

test('removed templates require an explicit query and cannot change the account or paging bounds', () => {
  for (const query of [{}, { includeRemoved: 'false' }, { after: b.templateId, limit: '100', includeRemoved: 'true' }]) {
    expect(Check(templateQuery, query)).toBe(true)
  }
  for (const query of [{ spaceId: a.templateId }, { includeRemoved: 'yes' }, { limit: '101' }, { after: b.title }]) {
    expect(Check(templateQuery, query)).toBe(false)
  }
})
