import { Ajv } from 'ajv'
import { expect, test } from 'vitest'
import { deviceSnapshot, exampleSnapshot } from './device-snapshot.ts'

test('upgrade evidence has a closed versioned shape with no private content', () => {
  const validate = new Ajv().compile(deviceSnapshot)
  expect(validate(exampleSnapshot)).toBe(true)
  for (const changed of [
    { token: 'forbidden' }, { format: 'device-snapshot/2' }, { certificateSha256: 'short' },
    { drafts: [{ ...exampleSnapshot.drafts[0], text: 'private' }] },
    { drafts: [{ ...exampleSnapshot.drafts[0], pendingKeys: ['op', 'op'] }] },
  ]) expect(validate({ ...exampleSnapshot, ...changed })).toBe(false)
})
