import { parseOptions } from '@node-rs/argon2'
import { expect, test } from 'vitest'
import {
  csrfToken, digest, hashPassword, issueToken, matchesCsrf, validToken, verifyPassword,
} from '../../server/src/identity/secrets.ts'

test('password storage uses fresh salts and preserves exact Unicode and whitespace', async () => {
  const password = ' 合成示例 🧪 ±2 '
  const first = await hashPassword(password)
  const second = await hashPassword(password)
  expect(first !== second).toBe(true)
  expect(first.startsWith('$argon2id$v=19$')).toBe(true)
  expect(parseOptions(first)).toMatchObject({
    memoryCost: 19456, timeCost: 2, parallelism: 1, saltLen: 16, outputLen: 32,
  })
  expect(await verifyPassword(first, password)).toBe(true)
  expect(await verifyPassword(second, password)).toBe(true)
  expect(await verifyPassword(first, password.trim())).toBe(false)
})

test('unknown accounts and corrupted or unrecognized stored values fail closed', async () => {
  const password = 'synthetic password'
  const encoded = await hashPassword(password)
  for (const invalid of [null, '', 'invalid', encoded.slice(0, -2), encoded.replace('t=2', 't=1')]) {
    expect(await verifyPassword(invalid, password)).toBe(false)
  }
})

test('tokens are distinct canonical encodings of 32 random bytes', () => {
  const tokens = Array.from({ length: 32 }, issueToken)
  expect(new Set(tokens).size).toBe(tokens.length)
  for (const token of tokens) {
    expect(validToken(token)).toBe(true)
    expect(Buffer.from(token, 'base64url').length).toBe(32)
  }
  for (const invalid of [undefined, null, {}, tokens, 0, '', 'A'.repeat(43) + '=', '+'.repeat(43),
    'B'.repeat(43), 'A'.repeat(42) + ' ']) {
    expect(validToken(invalid)).toBe(false)
  }
  expect(digest('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
})

test('CSRF tokens are bound to one valid session and independent of its lookup digest', () => {
  const session = issueToken()
  const header = csrfToken(session)
  expect(matchesCsrf(session, header)).toBe(true)
  expect(matchesCsrf(issueToken(), header)).toBe(false)
  expect(matchesCsrf('', csrfToken(''))).toBe(false)
  for (const invalid of [undefined, null, [header], '', session, digest(session), header + ' ', issueToken()]) {
    expect(matchesCsrf(session, invalid)).toBe(false)
  }
})
