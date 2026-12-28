import { expect, test, vi } from 'vitest'
import { isDraft } from './draft-validation.ts'

const file = {
  localFileId: crypto.randomUUID(), name: '合成图.png', mediaType: 'image/png', bytes: 4, sha256: 'a'.repeat(64),
}
const draft = {
  draftId: crypto.randomUUID(), expectedVersion: 0, text: '', files: [file],
  external: [{ kind: 'external', locator: 'synthetic' }],
}

test.each(['files', 'external'] as const)('rejects accessor-backed %s without reading the getter', key => {
  expect(isDraft(draft)).toBe(true)
  const get = vi.fn(() => draft[key][0])
  const values = Object.defineProperty([], 0, { enumerable: true, get })
  expect(isDraft({ ...draft, [key]: values })).toBe(false)
  expect(get).not.toHaveBeenCalled()
})

test('only dense arrays with enumerable items and no extra fields are accepted', () => {
  expect(isDraft({ ...draft, files: Object.freeze([file]) })).toBe(true)
  expect(isDraft({ ...draft, files: new Array(1) })).toBe(false)
  expect(isDraft({ ...draft, files: Object.defineProperty([], 0, { value: file }) })).toBe(false)
  expect(isDraft({ ...draft, files: Object.assign([file], { extra: true }) })).toBe(false)
})
