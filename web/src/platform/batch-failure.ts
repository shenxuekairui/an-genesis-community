import { SessionRequestError } from './request-error.ts'

// Compatibility for injected pre-K1 ports. Parse a fixed set of old envelopes.
// Anything outside those shapes stays unknown. No walking arbitrary exception trees.
const beforeWrite = new Set(['INVALID_INPUT', 'ROW_INVALID', 'EXECUTION_CONFIRM_REQUIRED',
  'FORBIDDEN', 'READ_ONLY', 'SESSION_EXPIRED', 'STALE_SESSION', 'VERSION_CONFLICT', 'NOT_FOUND'])
const statusKeys = ['status', 'statusCode', 'httpStatus', 'httpStatusCode', 'status_code']
const baseKeys = [...statusKeys, 'code', 'message', 'ok', 'retryable']
const unknown = () => new SessionRequestError('UNKNOWN_FAILURE', 0, true)
type Fields = Record<string, unknown>
function read(value: unknown, allowed: string[]): Fields {
  if (!value || typeof value !== 'object') throw unknown()
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) throw unknown()
  const fields: Fields = Object.create(null)
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowed.includes(key)) throw unknown()
    const prop = Object.getOwnPropertyDescriptor(value, key)
    if (!prop || !('value' in prop)) throw unknown()
    fields[key] = prop.value
  }
  return fields
}
function verify(fields: Fields, code: string) {
  if (('code' in fields && fields.code !== code) || ('retryable' in fields && fields.retryable !== false) ||
      ('ok' in fields && fields.ok !== false)) throw unknown()
  for (const key of statusKeys) {
    if (key in fields && ![400, 401, 403, 404, 409, 422].includes(fields[key] as number)) throw unknown()
  }
}
function data(value: unknown, code: string) {
  if (typeof value === 'string') return false
  const payload = read(value, ['message', 'code', 'row', 'field'])
  verify(payload, code)
  return payload.code === code
}
function signal(value: unknown) {
  if (value instanceof SyntaxError) throw new SessionRequestError('RECEIPT_PARSE_ERROR', 0, true)
  if (value && typeof value === 'object' && 'name' in value &&
      (value.name === 'TimeoutError' || value.name === 'AbortError')) {
    throw new SessionRequestError('TIMEOUT', 0, true)
  }
}

export function batchFailure(value: unknown): SessionRequestError {
  try {
    if (value instanceof SessionRequestError) return value
    signal(value)
    const root = read(value, [...baseKeys, 'error', 'innerError', 'data', 'response', 'res'])
    const nested = root.error ?? root.innerError
    signal(nested)
    const inner = nested === undefined ? undefined : read(nested, baseKeys)
    const code = root.code ?? (root.error ? inner?.code : undefined)
    if (typeof code !== 'string' || !/^[A-Z][A-Z0-9_]{1,63}$/.test(code)) return unknown()
    if (!beforeWrite.has(code)) return new SessionRequestError(code)
    verify(root, code)
    if (inner) {
      if (inner.code !== code) return unknown()
      verify(inner, code)
    }
    if ('data' in root) data(root.data, code)
    for (const key of ['response', 'res']) {
      if (!(key in root)) continue
      const response = root[key]
      const meta = response instanceof Response ? { status: response.status, ok: response.ok }
        : read(response, [...baseKeys, 'data'])
      verify(meta, code)
      signal(meta.data)
      const documented = 'data' in meta && data(meta.data, code)
      if (!documented && !statusKeys.some(field => field in meta)) return unknown()
    }
    return new SessionRequestError(code, 0, false, undefined, 0, false)
  } catch (error) {
    return error instanceof SessionRequestError ? error : unknown()
  }
}
