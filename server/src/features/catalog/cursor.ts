import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { CatalogFeatureError } from './types.ts'

const CURSOR_VERSION = 1
const MAX_CURSOR_LENGTH = 1024
const CURSOR_FORMAT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/

export type SignedCursorPayload = {
  readonly v: 1
  readonly op: 'records' | 'search'
  readonly f: string
  readonly k: string
  readonly i: string
}

export type ScopedCursorCodec = {
  encode(op: 'records' | 'search', criteriaFingerprint: string, sortKey: string, lastId: string): string
  decode(
    token: string,
    expectedOp: 'records' | 'search',
    expectedCriteriaFingerprint: string,
  ): { readonly sortKey: string, readonly lastId: string }
}

export function stableCanonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableCanonicalJson).join(',')}]`
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableCanonicalJson(v)}`).join(',')}}`
}

export function createCriteriaFingerprint(
  secret: Uint8Array,
  scopeBinding: string,
  op: 'records' | 'search',
  criteria: unknown,
): string {
  return createHmac('sha256', secret)
    .update(stableCanonicalJson([scopeBinding, op, criteria]))
    .digest('base64url')
    .slice(0, 24)
}

export function createScopedCursorCodec(
  scopeBinding: string,
  providedSecret?: Uint8Array | undefined,
): ScopedCursorCodec {
  const secret =
    providedSecret && providedSecret.byteLength >= 16
      ? Buffer.from(providedSecret)
      : randomBytes(32)

  function sign(bodyB64: string): string {
    return createHmac('sha256', secret)
      .update(scopeBinding)
      .update('\0')
      .update(bodyB64)
      .digest('base64url')
  }

  return {
    encode(op, criteriaFingerprint, sortKey, lastId) {
      const payload: SignedCursorPayload = {
        v: CURSOR_VERSION,
        op,
        f: criteriaFingerprint,
        k: sortKey,
        i: lastId,
      }
      const bodyB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
      const sig = sign(bodyB64)
      const token = `${bodyB64}.${sig}`
      if (token.length > MAX_CURSOR_LENGTH) {
        throw new CatalogFeatureError(500, 'TEMPORARY_FAILURE')
      }
      return token
    },

    decode(token, expectedOp, expectedCriteriaFingerprint) {
      if (
        typeof token !== 'string' ||
        token.length === 0 ||
        token.length > MAX_CURSOR_LENGTH ||
        !CURSOR_FORMAT_RE.test(token)
      ) {
        throw new CatalogFeatureError(400, 'INVALID_INPUT')
      }
      const dotIdx = token.lastIndexOf('.')
      if (dotIdx <= 0) {
        throw new CatalogFeatureError(400, 'INVALID_INPUT')
      }
      const bodyB64 = token.slice(0, dotIdx)
      const providedSig = token.slice(dotIdx + 1)
      const expectedSig = sign(bodyB64)
      const actualBuf = Buffer.from(providedSig, 'utf8')
      const expectedBuf = Buffer.from(expectedSig, 'utf8')
      if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
        throw new CatalogFeatureError(400, 'INVALID_INPUT')
      }

      let parsed: unknown
      try {
        parsed = JSON.parse(Buffer.from(bodyB64, 'base64url').toString('utf8'))
      } catch {
        throw new CatalogFeatureError(400, 'INVALID_INPUT')
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new CatalogFeatureError(400, 'INVALID_INPUT')
      }
      const obj = parsed as Record<string, unknown>
      if (
        obj.v !== CURSOR_VERSION ||
        obj.op !== expectedOp ||
        obj.f !== expectedCriteriaFingerprint ||
        typeof obj.k !== 'string' ||
        typeof obj.i !== 'string' ||
        obj.i.length === 0
      ) {
        throw new CatalogFeatureError(400, 'INVALID_INPUT')
      }
      return { sortKey: obj.k, lastId: obj.i }
    },
  }
}
