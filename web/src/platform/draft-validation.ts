import type { Static, TSchema } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { draftInput, validDraft, type DraftInput } from '../../../contracts/drafts.ts'
import { validDirectory } from '../../../contracts/directory.ts'

// TypeBox counts UTF-16 units. Count each supplementary character once for the
// schema check only. The native bridge and callers always receive the original.
function shape(value: unknown): unknown {
  if (typeof value === 'string') {
    if (/[\0\ud800-\udfff]/u.test(value)) throw new Error('INVALID_DRAFT')
    return value.replace(/[\u{10000}-\u{10ffff}]/gu, '\ufffd')
  }
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value
  if (typeof value === 'boolean') return value
  if (Array.isArray(value)) {
    // Only the dense, enumerable data entries and the built-in length are
    // allowed. Iterating the untrusted array directly would invoke getters.
    if (Reflect.ownKeys(value).length !== value.length + 1) throw new Error('INVALID_DRAFT')
    return Array.from({ length: value.length }, (_, index) => {
      const field = Object.getOwnPropertyDescriptor(value, index)
      if (!field?.enumerable || !('value' in field)) throw new Error('INVALID_DRAFT')
      return shape(field.value)
    })
  }
  if (!value || Object.prototype.toString.call(value) !== '[object Object]') throw new Error('INVALID_DRAFT')
  const descriptors = Object.entries(Object.getOwnPropertyDescriptors(value))
  if (descriptors.some(([, field]) => !field.enumerable || !('value' in field))) throw new Error('INVALID_DRAFT')
  return Object.fromEntries(descriptors.map(([key, field]) => [key, shape(field.value)]))
}

export function matches<S extends TSchema>(schema: S, value: unknown): value is Static<S> {
  try { return Check(schema, shape(value)) } catch { return false }
}

export function isDraft(input: unknown): input is DraftInput {
  if (!matches(draftInput, input)) return false
  return input.expectedVersion < Number.MAX_SAFE_INTEGER && validDraft(input) && validDirectory(input.files) &&
    input.files.every(f => f.name.trim() && f.mediaType.trim()) &&
    input.external.every(({ locator, title, device, details }) => {
      if ([locator, title, device, details?.device, details?.filename].some(s => s !== undefined && !s.trim())) return false
      if (device && details?.device && device !== details.device) return false
      const at = details?.checkedAt
      if (!at) return true
      const local = at.slice(0, 19)
      return Number.isFinite(Date.parse(at)) && new Date(local + 'Z').toISOString().slice(0, 19) === local
    })
}
