import { expect, test } from 'vitest'
import { Check } from '@sinclair/typebox/value'
import { confirmation, isModelList, isPreviewRequest } from './model-preview.ts'
import { modelExample } from './model-fixture.ts'
import { isModelSuggestions } from './model-suggestions.ts'

test('K6 options expose only public labels and capabilities. Confirmation cannot change context or sources', () => {
  const item = { modelId: 'local-1', service: '本地', name: '测试', text: true, vision: false }
  expect(isModelList({ items: [] })).toBe(true)
  expect(isModelList({ items: [item] })).toBe(true)
  for (const items of [[item, item], [{ ...item, url: 'ASSET' }], [{ ...item, text: false }],
    [{ ...item, token: 'PRIVATE' }], [{ ...item, modelId: 'https://invalid.example' }]]) {
    expect(isModelList({ items })).toBe(false)
  }
  const input = { previewId: modelExample().result.suggestions[0]!.id, scopeDigest: '0'.repeat(64) }
  expect(Check(confirmation, input)).toBe(true)
  for (const edit of [{ context: 'new' }, { sourceRefs: [] }, { modelId: 'new' }, { scopeDigest: '0' }]) {
    expect(Check(confirmation, { ...input, ...edit })).toBe(false)
  }
})

test('K6 validates each label and suggestion string as independent Unicode text', () => {
  const model = { modelId: 'local-1', name: '记录🧪', service: '本地🔬', text: true, vision: false }
  expect(isModelList({ items: [model] })).toBe(true)
  expect(isModelList({ items: [{ ...model, name: '记录\ud83e', service: '\uddea本地' }] })).toBe(false)
  const { request, result } = modelExample()
  const check = (reason: string, value: string) => isModelSuggestions({
    ...result, suggestions: [{ ...result.suggestions[0]!, reason, value }],
  }, request)
  expect(check('原文🧪', '🔬观察')).toBe(true)
  expect(check('原文\ud83e', '\uddea观察')).toBe(false)
})

test('explicit, non-empty selections and unambiguous target pins only', () => {
  const { request } = modelExample()
  expect(isPreviewRequest(request)).toBe(true)
  const { sourceId, version } = request.sourceRefs[0]!
  const choose = (locator: unknown) => isPreviewRequest({ ...request, sourceRefs: [{ sourceId, version, locator }] })
  expect(choose({ kind: 'page', page: 2 })).toBe(true)
  const region = { kind: 'region', page: 1, x: 0.1, w: 0.9, y: 0, h: 1 }
  expect(choose(region)).toBe(true)
  for (const locator of [null, { kind: 'text', start: 1, end: 1 }, { ...region, w: 0.9000000000000001 },
    { ...region, w: 0 }, { kind: 'cell', sheet: 'A', row: 1, column: 1 }]) expect(choose(locator)).toBe(false)
  for (const edit of [{ sourceRefs: [] }, { sourceRefs: [{ sourceId, version }] },
    { sourceRefs: [...request.sourceRefs, request.sourceRefs[0]] },
    { targetVersions: [...request.targetVersions, { ...request.targetVersions[0], version: 1 }] },
    { context: '\u0000' }, { sourceUrl: 'PRIVATE' }]) expect(isPreviewRequest({ ...request, ...edit })).toBe(false)
})

test('K6 candidates preserve timepoint, elapsed time and plan as separate suggestions with exact evidence', () => {
  const { request, result } = modelExample()
  const [first, second, third] = result.suggestions
  for (const suggestions of [[first, second, third], [first, third, second], [second, first, third],
    [second, third, first], [third, first, second], [third, second, first]]) {
    expect(isModelSuggestions({ ...result, suggestions }, request)).toBe(true)
  }
  const { value: _, ...blank } = first!
  const check = (item: unknown) => isModelSuggestions({ ...result, suggestions: [item] }, request)
  expect(check(blank)).toBe(false)
  expect(check({ ...blank, uncertain: true })).toBe(true)
  const source = request.sourceRefs[0]!
  for (const edit of [
    { action: 'delete' }, { role: 'unknown' }, { reason: '' }, { value: 0 },
    { targetRef: { ...first!.targetRef, version: 4 } }, { sourceRefs: [] }, { sourceRefs: [source, source] },
    { sourceRefs: [{ ...source, version: 1 }] }, { sourceRefs: [{ ...source, locator: { kind: 'page', page: 1 } }] },
    { sourceRefs: [{ ...source, locator: { kind: 'text', start: 0, end: 100 } }] },
  ]) expect(check({ ...first, ...edit })).toBe(false)
  expect(isModelSuggestions({ ...result, suggestions: [first, first] }, request)).toBe(false)
  expect(isModelSuggestions({ ...result, tools: [] }, request)).toBe(false)
})
