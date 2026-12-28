import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { hash, parseOptions, verify, type Options } from '@node-rs/argon2'

const policy = {
  // @node-rs/argon2's ambient const enums cannot be imported under verbatimModuleSyntax.
  algorithm: 2, // Algorithm.Argon2id
  version: 1, // Version.V0x13
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
  outputLen: 32,
} satisfies Options

export async function hashPassword(password: string): Promise<string> {
  return hash(password, { ...policy, salt: randomBytes(16) })
}

export async function verifyPassword(encoded: string | null, password: string): Promise<boolean> {
  if (encoded === null) {
    // Unknown logins still incur one full Argon2 operation.
    await hashPassword(password)
    return false
  }
  try {
    // Permit only deployed profiles. Never use arbitrary resource parameters from stored data.
    const options = parseOptions(encoded)
    if (options.algorithm !== policy.algorithm || options.version !== policy.version ||
        options.memoryCost !== policy.memoryCost || options.timeCost !== policy.timeCost ||
        options.parallelism !== policy.parallelism || options.outputLen !== policy.outputLen ||
        options.saltLen !== 16) return false
    return await verify(encoded, password)
  } catch {
    return false
  }
}

export function issueToken(): string {
  return randomBytes(32).toString('base64url')
}

export function validToken(token: unknown): token is string {
  return typeof token === 'string' && token.length === 43 &&
    Buffer.from(token, 'base64url').toString('base64url') === token
}

export function digest(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export function csrfToken(sessionToken: string): string {
  return createHmac('sha256', sessionToken).update('an-genesis/csrf/v1').digest('base64url')
}

export function matchesCsrf(sessionToken: string, header: unknown): boolean {
  return validToken(sessionToken) && validToken(header) &&
    timingSafeEqual(Buffer.from(csrfToken(sessionToken)), Buffer.from(header))
}
