import { Ajv } from 'ajv'
import { expect, test } from 'vitest'
import { createSource, session, sourceReceipt } from './core.ts'
import { exampleSession, exampleSources, partialReceipt } from './examples.ts'

const ajv = new Ajv()
const validate = ajv.compile(createSource)
test('session and partial file receipt match K1/K2', () => {
  expect(ajv.validate(session, exampleSession)).toBe(true)
  expect(ajv.validate(sourceReceipt, partialReceipt)).toBe(true)
})
test('the three capture shapes are distinct', () => {
  for (const input of exampleSources) expect(validate(input)).toBe(true)
  expect(validate({ kind: 'text', text: '' })).toBe(false)
  expect(validate({ kind: 'managed', files: [] })).toBe(false)
  expect(validate({ kind: 'external', locator: 'fid', text: 'unwanted' })).toBe(false)
  expect(validate({ kind: 'external', locator: 'dir/'.repeat(100) + 'fid' })).toBe(true)
  expect(validate({ kind: 'external', locator: 'a'.repeat(4097) })).toBe(false)
})
test('client cannot inject server ownership or verification flags', () => {
  for (const extra of [{ spaceId: exampleSession.spaceId }, { state: 'verified' }]) {
    expect(validate({ ...exampleSources[0], ...extra })).toBe(false)
  }
})
