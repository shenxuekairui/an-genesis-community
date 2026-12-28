import { Ajv } from 'ajv'
import { expect, test } from 'vitest'
import { credentials, claim, editPreferences, invitation } from './identity.ts'
import { draftInput, validDraft } from './drafts.ts'
import { exampleSources } from './examples.ts'

const ajv = new Ajv()

test('credential, invitation and preference commands reject ownership and malformed input', () => {
  const input = { login: 'synth-a', password: '合成示例-测试-123456🧪' }
  expect(ajv.validate(credentials, input)).toBe(true)
  expect(ajv.validate(credentials, { ...input, password: input.password + '\ud800' })).toBe(false)
  expect(ajv.validate(claim, { ...input, token: 'A'.repeat(43), canInvite: true })).toBe(false)
  expect(ajv.validate(invitation, { expiresInDays: 0 })).toBe(false)
  expect(ajv.validate(editPreferences, { baseVersion: 1, home: 'library' })).toBe(true)
  expect(ajv.validate(editPreferences, { baseVersion: 1, spaceId: 'foreign' })).toBe(false)
})

test('draft manifests keep slot order and reject empty, duplicate and foreign drafts', () => {
  const source = exampleSources.find(source => source.kind === 'managed')!
  const draft = {
    draftId: '00000000-0000-4000-a000-000000000001', expectedVersion: 0,
    text: '合成文字', files: source.files, external: [],
  }
  expect(ajv.validate(draftInput, draft) && validDraft(draft)).toBe(true)
  expect(ajv.validate(draftInput, { ...draft, spaceId: draft.draftId })).toBe(false)
  expect(validDraft({ ...draft, files: [...source.files, ...source.files] })).toBe(false)
  expect(validDraft({ ...draft, text: ' ', files: [] })).toBe(false)
})
