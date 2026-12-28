import { Check } from '@sinclair/typebox/value'
import {
  isPreviewRequest,
  renderedInputs as renderedInputsSchema,
  type PreviewRequest,
  type RenderedInputs,
} from '../../../../contracts/model-preview.ts'
import {
  isModelSuggestions,
  type ModelSuggestions,
} from '../../../../contracts/model-suggestions.ts'
import {
  CandidateNormalizationError,
  type CandidateErrorCode,
  type NormalizeCandidatesOptions,
  type SortMode,
  type TargetRefPolicy,
} from './types.ts'

const MAX_DEPTH = 12
// Accommodates contract-valid 256 suggestions x 16 region sourceRefs (~45k nodes) cleanly.
const MAX_NODES = 65536
const MAX_ARRAY_LENGTH = 512
const MAX_JSON_BYTES = 1024 * 1024
const MAX_TRANSCRIPT_LENGTH = 131072
const MAX_SUGGESTIONS_COUNT = 256
const MAX_VALUE_LENGTH = 4096
const MAX_REASON_LENGTH = 1024

const NULL_OR_SURROGATE_RE = /[\u0000\p{Cs}]/u

export const INVISIBLE_AND_CONTROL_RE =
  /[\u0001-\u0008\u000E-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u2800\u3164\uFE00-\uFE0F\uFEFF\uFFA0\p{Cf}\u{E0100}-\u{E01EF}]/gu

const ALLOWED_INPUT_KEYS: ReadonlySet<string> = new Set([
  'scope',
  'renderedInputs',
  'response',
  'options',
])

const ALLOWED_OPTIONS_KEYS: ReadonlySet<string> = new Set([
  'targetRefPolicy',
  'sortMode',
])

const ALLOWED_RESPONSE_KEYS: ReadonlySet<string> = new Set([
  'transcript',
  'suggestions',
])

const ALLOWED_SUGGESTION_KEYS: ReadonlySet<string> = new Set([
  'id',
  'targetRef',
  'inputIndices',
  'sourceRefs',
  'role',
  'value',
  'reason',
  'uncertain',
  'derivedFromIndex',
  'derivedFrom',
])

const ALLOWED_TARGET_REF_KEYS: ReadonlySet<string> = new Set([
  'recordId',
  'version',
])

const ALLOWED_SOURCE_REF_KEYS: ReadonlySet<string> = new Set([
  'sourceId',
  'version',
  'locator',
])

const FORBIDDEN_ACTION_KEYS_NORMALIZED: ReadonlySet<string> = new Set([
  'action',
  'actions',
  'command',
  'commands',
  'tool',
  'tools',
  'toolcalls',
  'toolcall',
  'write',
  'writes',
  'patch',
  'delete',
  'execute',
  'mutation',
  'destination',
  'confirmexecution',
  'confirmcompensation',
  'autoaccept',
  'autoadopt',
  'apply',
  'replaceconfirmed',
  'sql',
  'url',
  'endpoint',
  'headers',
  'token',
])

const FORBIDDEN_COMMAND_ROLES: ReadonlySet<string> = new Set([
  'delete',
  'write',
  'execute',
  'exec',
  'command',
  'patch',
  'mutate',
  'apply',
  'drop',
  'overwrite',
  'auto_adopt',
  'autoadopt',
  'auto_accept',
  'autoaccept',
  'confirm_execution',
  'confirmexecution',
  'confirm_compensation',
  'confirmcompensation',
  'replace_confirmed',
  'replaceconfirmed',
  'tool_call',
  'toolcall',
  'write_record',
  'writerecord',
])

interface SnapshotState {
  nodes: number
  readonly ancestors: Set<object>
}

export interface SnapshottedRawSuggestion {
  readonly id: string | null
  readonly targetRef: Record<string, unknown> | null
  readonly hasInputIndices: boolean
  readonly inputIndices: readonly unknown[] | null
  readonly hasSourceRefs: boolean
  readonly sourceRefs: readonly unknown[] | null
  readonly role: string | null
  readonly value: string | null
  readonly reason: string | null
  readonly uncertain: boolean | null
  readonly derivedFromIndex: unknown
  readonly hasDerivedFromIndex: boolean
  readonly derivedFrom: Record<string, unknown> | null
}

export interface SnapshottedNormalizeInput {
  readonly scope: PreviewRequest
  readonly renderedInputs: RenderedInputs | undefined
  readonly transcript: string
  readonly suggestions: readonly SnapshottedRawSuggestion[]
  readonly options: NormalizeCandidatesOptions
}

export function hasNullOrLoneSurrogate(text: string): boolean {
  return NULL_OR_SURROGATE_RE.test(text)
}

export function stripInvisibleAndControlChars(text: string): string {
  return text.replace(INVISIBLE_AND_CONTROL_RE, '')
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value) as unknown
  return proto === Object.prototype || proto === null
}

function normalizeKeyToken(key: string): string {
  return key
    .normalize('NFKC')
    .replace(INVISIBLE_AND_CONTROL_RE, '')
    .trim()
    .toLowerCase()
    .replace(/[_-]/g, '')
}

export function isForbiddenActionKey(key: string): boolean {
  return FORBIDDEN_ACTION_KEYS_NORMALIZED.has(normalizeKeyToken(key))
}

export function assertNoForbiddenActionKeys(
  record: Record<string, unknown>,
  context: string,
): void {
  for (const key of Object.keys(record)) {
    if (isForbiddenActionKey(key)) {
      throw new CandidateNormalizationError(
        'FORBIDDEN_ACTION_PAYLOAD',
        `Forbidden action or command key "${key}" detected in ${context}`,
      )
    }
  }
}

export function isForbiddenCommandRole(role: string): boolean {
  const normalized = role
    .normalize('NFKC')
    .replace(INVISIBLE_AND_CONTROL_RE, '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
  return FORBIDDEN_COMMAND_ROLES.has(normalized)
}

function snapshotValueInternal(
  value: unknown,
  errorCode: CandidateErrorCode,
  state: SnapshotState,
  depth: number,
): unknown {
  if (depth > MAX_DEPTH) {
    throw new CandidateNormalizationError(
      errorCode,
      `Maximum nesting depth (${MAX_DEPTH}) exceeded`,
    )
  }
  state.nodes += 1
  if (state.nodes > MAX_NODES) {
    throw new CandidateNormalizationError(
      errorCode,
      `Maximum node count (${MAX_NODES}) exceeded`,
    )
  }

  if (value === null || value === undefined) {
    return value
  }

  const valueType = typeof value
  if (valueType === 'string' || valueType === 'boolean') {
    return value
  }
  if (valueType === 'number') {
    if (!Number.isFinite(value as number)) {
      throw new CandidateNormalizationError(errorCode, 'Non-finite number is not permitted')
    }
    return Object.is(value, -0) ? 0 : value
  }
  if (valueType !== 'object') {
    throw new CandidateNormalizationError(errorCode, `Unsupported value type "${valueType}"`)
  }

  const obj = value as object

  let isArr: boolean
  let proto: unknown
  try {
    isArr = Array.isArray(obj)
    proto = Object.getPrototypeOf(obj) as unknown
  } catch {
    throw new CandidateNormalizationError(errorCode, 'Failed to inspect object prototype or array tag')
  }

  if (state.ancestors.has(obj)) {
    throw new CandidateNormalizationError(errorCode, 'Cyclic object reference detected')
  }
  state.ancestors.add(obj)

  try {
    if (isArr) {
      if (proto !== Array.prototype) {
        throw new CandidateNormalizationError(errorCode, 'Non-plain array prototype is not permitted')
      }

      let lengthDesc: PropertyDescriptor | undefined
      try {
        lengthDesc = Object.getOwnPropertyDescriptor(obj, 'length')
      } catch {
        throw new CandidateNormalizationError(errorCode, 'Failed to inspect array length descriptor')
      }

      if (
        !lengthDesc ||
        'get' in lengthDesc ||
        'set' in lengthDesc ||
        typeof lengthDesc.value !== 'number' ||
        !Number.isInteger(lengthDesc.value) ||
        lengthDesc.value < 0
      ) {
        throw new CandidateNormalizationError(errorCode, 'Invalid array length descriptor')
      }

      const len = lengthDesc.value
      // O(1) guard before Reflect.ownKeys or iteration to reject huge sparse arrays immediately.
      if (len > MAX_ARRAY_LENGTH) {
        throw new CandidateNormalizationError(
          errorCode,
          `Array length ${len} exceeds maximum allowed length (${MAX_ARRAY_LENGTH})`,
        )
      }

      let keys: (string | symbol)[]
      try {
        keys = Reflect.ownKeys(obj)
      } catch {
        throw new CandidateNormalizationError(errorCode, 'Failed to enumerate array own keys')
      }

      if (keys.length !== len + 1) {
        throw new CandidateNormalizationError(
          errorCode,
          'Sparse array holes or extra array own properties are not permitted',
        )
      }

      const seenArrayKeys = new Set<string>()
      for (const key of keys) {
        if (typeof key === 'symbol') {
          throw new CandidateNormalizationError(errorCode, 'Symbol keys on arrays are not permitted')
        }
        if (seenArrayKeys.has(key)) {
          throw new CandidateNormalizationError(errorCode, 'Duplicate own key detected on array')
        }
        seenArrayKeys.add(key)
        if (key === 'length') {
          continue
        }
        const index = Number(key)
        if (!Number.isInteger(index) || index < 0 || index >= len || String(index) !== key) {
          throw new CandidateNormalizationError(
            errorCode,
            `Unexpected own property "${key}" on array`,
          )
        }
      }

      const out: unknown[] = new Array(len)
      for (let i = 0; i < len; i += 1) {
        const indexKey = String(i)
        let desc: PropertyDescriptor | undefined
        try {
          desc = Object.getOwnPropertyDescriptor(obj, indexKey)
        } catch {
          throw new CandidateNormalizationError(errorCode, 'Failed to read array element descriptor')
        }
        if (!desc || !desc.enumerable || 'get' in desc || 'set' in desc) {
          throw new CandidateNormalizationError(
            errorCode,
            'Array elements must be enumerable own data properties without holes or getters',
          )
        }
        out[i] = snapshotValueInternal(desc.value, errorCode, state, depth + 1)
      }
      return out
    }

    if (proto !== Object.prototype && proto !== null) {
      throw new CandidateNormalizationError(errorCode, 'Non-plain object prototype is not permitted')
    }

    let keys: (string | symbol)[]
    try {
      keys = Reflect.ownKeys(obj)
    } catch {
      throw new CandidateNormalizationError(errorCode, 'Failed to enumerate object own keys')
    }

    if (keys.length > MAX_NODES) {
      throw new CandidateNormalizationError(
        errorCode,
        `Object key count exceeds maximum node limit (${MAX_NODES})`,
      )
    }

    const out: Record<string, unknown> = {}
    const seenKeys = new Set<string>()

    for (const key of keys) {
      if (typeof key === 'symbol') {
        throw new CandidateNormalizationError(errorCode, 'Symbol own keys are not permitted')
      }
      if (key === '__proto__') {
        throw new CandidateNormalizationError(errorCode, '__proto__ own key is not permitted')
      }
      if (seenKeys.has(key)) {
        throw new CandidateNormalizationError(errorCode, `Duplicate own key "${key}" detected`)
      }
      seenKeys.add(key)

      let desc: PropertyDescriptor | undefined
      try {
        desc = Object.getOwnPropertyDescriptor(obj, key)
      } catch {
        throw new CandidateNormalizationError(errorCode, `Failed to read property descriptor for "${key}"`)
      }
      if (!desc || !desc.enumerable || 'get' in desc || 'set' in desc) {
        throw new CandidateNormalizationError(
          errorCode,
          `Property "${key}" must be an enumerable own data property`,
        )
      }

      const snappedVal = snapshotValueInternal(desc.value, errorCode, state, depth + 1)
      Object.defineProperty(out, key, {
        value: snappedVal,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }

    return out
  } finally {
    state.ancestors.delete(obj)
  }
}

export function snapshotPlainValue(value: unknown, errorCode: CandidateErrorCode): unknown {
  return snapshotValueInternal(value, errorCode, { nodes: 0, ancestors: new Set<object>() }, 0)
}

function readTopLevelOwnFields(
  rawInput: unknown,
  allowedKeys: ReadonlySet<string>,
  defaultErrorCode: CandidateErrorCode,
  perKeyErrorCode?: Readonly<Record<string, CandidateErrorCode>>,
): Record<string, unknown> {
  if (typeof rawInput !== 'object' || rawInput === null) {
    throw new CandidateNormalizationError(defaultErrorCode, 'Input must be a plain object')
  }

  let isArr: boolean
  let proto: unknown
  let keys: (string | symbol)[]
  try {
    isArr = Array.isArray(rawInput)
    proto = Object.getPrototypeOf(rawInput) as unknown
    keys = Reflect.ownKeys(rawInput)
  } catch {
    throw new CandidateNormalizationError(defaultErrorCode, 'Failed to inspect top-level input object')
  }

  if (isArr || (proto !== Object.prototype && proto !== null)) {
    throw new CandidateNormalizationError(defaultErrorCode, 'Input must be a plain object')
  }

  const out: Record<string, unknown> = {}
  const seenKeys = new Set<string>()
  for (const key of keys) {
    if (typeof key === 'symbol') {
      throw new CandidateNormalizationError(defaultErrorCode, 'Symbol keys are not permitted on input')
    }
    if (key === '__proto__') {
      throw new CandidateNormalizationError(defaultErrorCode, '__proto__ own key is not permitted')
    }
    if (seenKeys.has(key)) {
      throw new CandidateNormalizationError(defaultErrorCode, `Duplicate key "${key}" on input`)
    }
    seenKeys.add(key)

    const keyErrorCode = perKeyErrorCode?.[key] ?? defaultErrorCode
    if (isForbiddenActionKey(key)) {
      throw new CandidateNormalizationError(
        'FORBIDDEN_ACTION_PAYLOAD',
        `Forbidden action key "${key}" on input`,
      )
    }
    if (!allowedKeys.has(key)) {
      throw new CandidateNormalizationError(
        defaultErrorCode,
        `Unexpected key "${key}" on input`,
      )
    }

    let desc: PropertyDescriptor | undefined
    try {
      desc = Object.getOwnPropertyDescriptor(rawInput, key)
    } catch {
      throw new CandidateNormalizationError(keyErrorCode, `Failed to inspect input property "${key}"`)
    }
    if (!desc || !desc.enumerable || 'get' in desc || 'set' in desc) {
      throw new CandidateNormalizationError(
        keyErrorCode,
        `Input property "${key}" must be an enumerable own data property`,
      )
    }

    Object.defineProperty(out, key, {
      value: desc.value,
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }

  return out
}

function validateScope(rawScope: unknown): PreviewRequest {
  const scopeSnap = snapshotPlainValue(rawScope, 'INVALID_PREVIEW_SCOPE')
  if (!isPreviewRequest(scopeSnap)) {
    throw new CandidateNormalizationError(
      'INVALID_PREVIEW_SCOPE',
      'Preview scope does not satisfy PreviewRequest contract',
    )
  }
  return scopeSnap
}

function validateRenderedInputs(
  rawRenderedInputs: unknown,
  scope: PreviewRequest,
): RenderedInputs {
  const snap = snapshotPlainValue(rawRenderedInputs, 'INVALID_RENDERED_INPUTS')
  if (!Check(renderedInputsSchema, snap)) {
    throw new CandidateNormalizationError(
      'INVALID_RENDERED_INPUTS',
      'Rendered inputs do not satisfy RenderedInputs contract',
    )
  }
  if (snap.context !== scope.context) {
    throw new CandidateNormalizationError(
      'INVALID_RENDERED_INPUTS',
      'Rendered inputs context does not match preview scope context',
    )
  }
  if (snap.items.length !== scope.sourceRefs.length) {
    throw new CandidateNormalizationError(
      'INVALID_RENDERED_INPUTS',
      'Rendered inputs item count does not match preview scope sourceRefs length',
    )
  }
  for (let i = 0; i < scope.sourceRefs.length; i += 1) {
    const ref = scope.sourceRefs[i]!
    const item = snap.items[i]
    const expectedKind = ref.locator.kind === 'text' ? 'text' : 'image'
    if (!item || item.kind !== expectedKind) {
      throw new CandidateNormalizationError(
        'INVALID_RENDERED_INPUTS',
        `Rendered input kind mismatch at index ${i}`,
      )
    }
    if (item.kind === 'text' && ref.locator.kind === 'text') {
      if (hasNullOrLoneSurrogate(item.text)) {
        throw new CandidateNormalizationError(
          'INVALID_RENDERED_INPUTS',
          `Rendered input text at index ${i} contains NUL or lone surrogate`,
        )
      }
      const expectedCodePoints = ref.locator.end - ref.locator.start
      let actualCodePoints = 0
      for (const _cp of item.text) {
        actualCodePoints += 1
      }
      if (actualCodePoints !== expectedCodePoints) {
        throw new CandidateNormalizationError(
          'INVALID_RENDERED_INPUTS',
          `Rendered input text code-point length (${actualCodePoints}) at index ${i} does not match locator span (${expectedCodePoints})`,
        )
      }
    }
  }
  return snap
}

function validateOptions(rawOptions: unknown): NormalizeCandidatesOptions {
  if (rawOptions === undefined) {
    return {}
  }
  const snap = snapshotPlainValue(rawOptions, 'INVALID_MOCK_RESPONSE')
  if (!isPlainRecord(snap)) {
    throw new CandidateNormalizationError('INVALID_MOCK_RESPONSE', 'Options must be a plain object')
  }
  assertNoForbiddenActionKeys(snap, 'options')
  for (const key of Object.keys(snap)) {
    if (!ALLOWED_OPTIONS_KEYS.has(key)) {
      throw new CandidateNormalizationError(
        'INVALID_MOCK_RESPONSE',
        `Unexpected option key "${key}"`,
      )
    }
  }

  let targetRefPolicy: TargetRefPolicy | undefined
  if ('targetRefPolicy' in snap && snap.targetRefPolicy !== undefined) {
    if (
      snap.targetRefPolicy !== 'preserve_in_scope' &&
      snap.targetRefPolicy !== 'reject_untrusted' &&
      snap.targetRefPolicy !== 'omit'
    ) {
      throw new CandidateNormalizationError(
        'INVALID_MOCK_RESPONSE',
        'Invalid targetRefPolicy option value',
      )
    }
    targetRefPolicy = snap.targetRefPolicy
  }

  let sortMode: SortMode | undefined
  if ('sortMode' in snap && snap.sortMode !== undefined) {
    if (snap.sortMode !== 'canonical' && snap.sortMode !== 'source_order') {
      throw new CandidateNormalizationError(
        'INVALID_MOCK_RESPONSE',
        'Invalid sortMode option value',
      )
    }
    sortMode = snap.sortMode
  }

  return {
    ...(targetRefPolicy !== undefined ? { targetRefPolicy } : {}),
    ...(sortMode !== undefined ? { sortMode } : {}),
  }
}

function validateTargetRefObject(value: unknown, context: string): Record<string, unknown> | null {
  if (value === undefined || value === null) {
    return null
  }
  if (!isPlainRecord(value)) {
    throw new CandidateNormalizationError('INVALID_MOCK_RESPONSE', `${context} must be a plain object`)
  }
  assertNoForbiddenActionKeys(value, context)
  for (const key of Object.keys(value)) {
    if (!ALLOWED_TARGET_REF_KEYS.has(key)) {
      throw new CandidateNormalizationError(
        'INVALID_MOCK_RESPONSE',
        `Unexpected key "${key}" in ${context}`,
      )
    }
  }
  return value
}

function validateSourceRefObject(value: unknown, context: string): Record<string, unknown> {
  if (!isPlainRecord(value)) {
    throw new CandidateNormalizationError('INVALID_MOCK_RESPONSE', `${context} must be a plain object`)
  }
  assertNoForbiddenActionKeys(value, context)
  for (const key of Object.keys(value)) {
    if (!ALLOWED_SOURCE_REF_KEYS.has(key)) {
      throw new CandidateNormalizationError(
        'INVALID_MOCK_RESPONSE',
        `Unexpected key "${key}" in ${context}`,
      )
    }
  }
  if ('locator' in value && isPlainRecord(value.locator)) {
    assertNoForbiddenActionKeys(value.locator, `${context}.locator`)
  }
  return value
}

function validateOptionalStringField(
  raw: unknown,
  fieldName: string,
  maxLength: number,
  index: number,
): string | null {
  if (raw === undefined || raw === null) {
    return null
  }
  if (typeof raw !== 'string') {
    throw new CandidateNormalizationError(
      'INVALID_MOCK_RESPONSE',
      `Suggestion[${index}].${fieldName} must be a string or null`,
    )
  }
  // O(1) length check BEFORE scanning string characters.
  if (raw.length > maxLength) {
    throw new CandidateNormalizationError(
      'INVALID_MOCK_RESPONSE',
      `Suggestion[${index}].${fieldName} exceeds maximum length (${maxLength})`,
    )
  }
  if (hasNullOrLoneSurrogate(raw)) {
    throw new CandidateNormalizationError(
      'INVALID_MOCK_RESPONSE',
      `Suggestion[${index}].${fieldName} contains NUL or lone UTF-16 surrogate`,
    )
  }
  return raw
}

function parseRawResponse(rawResponse: unknown): {
  readonly transcript: string
  readonly suggestions: readonly SnapshottedRawSuggestion[]
} {
  let rootSnap: unknown
  if (typeof rawResponse === 'string') {
    if (Buffer.byteLength(rawResponse, 'utf8') > MAX_JSON_BYTES) {
      throw new CandidateNormalizationError(
        'INVALID_MOCK_RESPONSE',
        'JSON response exceeds 1 MiB UTF-8 byte limit',
      )
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(rawResponse) as unknown
    } catch {
      throw new CandidateNormalizationError('INVALID_MOCK_RESPONSE', 'Malformed JSON response')
    }
    rootSnap = snapshotPlainValue(parsed, 'INVALID_MOCK_RESPONSE')
  } else {
    rootSnap = snapshotPlainValue(rawResponse, 'INVALID_MOCK_RESPONSE')
  }

  if (!isPlainRecord(rootSnap)) {
    throw new CandidateNormalizationError(
      'INVALID_MOCK_RESPONSE',
      'Mock candidate response root must be a plain object',
    )
  }

  assertNoForbiddenActionKeys(rootSnap, 'response')
  for (const key of Object.keys(rootSnap)) {
    if (!ALLOWED_RESPONSE_KEYS.has(key)) {
      throw new CandidateNormalizationError(
        'INVALID_MOCK_RESPONSE',
        `Unexpected top-level response key "${key}"`,
      )
    }
  }

  let transcript = ''
  if ('transcript' in rootSnap && rootSnap.transcript !== undefined && rootSnap.transcript !== null) {
    if (typeof rootSnap.transcript !== 'string') {
      throw new CandidateNormalizationError(
        'INVALID_MOCK_RESPONSE',
        'Response transcript must be a string or null',
      )
    }
    // O(1) length check BEFORE scanning transcript characters.
    if (rootSnap.transcript.length > MAX_TRANSCRIPT_LENGTH) {
      throw new CandidateNormalizationError(
        'INVALID_MOCK_RESPONSE',
        `Response transcript exceeds maximum length (${MAX_TRANSCRIPT_LENGTH})`,
      )
    }
    if (hasNullOrLoneSurrogate(rootSnap.transcript)) {
      throw new CandidateNormalizationError(
        'INVALID_MOCK_RESPONSE',
        'Response transcript contains NUL or lone UTF-16 surrogate',
      )
    }
    transcript = rootSnap.transcript
  }

  let rawSuggestions: readonly unknown[] = []
  if (
    'suggestions' in rootSnap &&
    rootSnap.suggestions !== undefined &&
    rootSnap.suggestions !== null
  ) {
    if (!Array.isArray(rootSnap.suggestions)) {
      throw new CandidateNormalizationError(
        'INVALID_MOCK_RESPONSE',
        'Response suggestions must be an array or null',
      )
    }
    if (rootSnap.suggestions.length > MAX_SUGGESTIONS_COUNT) {
      throw new CandidateNormalizationError(
        'INVALID_MOCK_RESPONSE',
        `Response suggestions count exceeds maximum (${MAX_SUGGESTIONS_COUNT})`,
      )
    }
    rawSuggestions = rootSnap.suggestions
  }

  const parsedSuggestions: SnapshottedRawSuggestion[] = []
  for (let i = 0; i < rawSuggestions.length; i += 1) {
    const rawItem = rawSuggestions[i]
    if (!isPlainRecord(rawItem)) {
      throw new CandidateNormalizationError(
        'INVALID_MOCK_RESPONSE',
        `Suggestion[${i}] must be a plain object`,
      )
    }

    assertNoForbiddenActionKeys(rawItem, `suggestions[${i}]`)
    if (
      typeof rawItem.role === 'string' &&
      rawItem.role.length <= 128 &&
      !hasNullOrLoneSurrogate(rawItem.role) &&
      isForbiddenCommandRole(rawItem.role)
    ) {
      throw new CandidateNormalizationError(
        'FORBIDDEN_ACTION_PAYLOAD',
        `Forbidden command-like role in suggestions[${i}]`,
      )
    }
    for (const key of Object.keys(rawItem)) {
      if (!ALLOWED_SUGGESTION_KEYS.has(key)) {
        throw new CandidateNormalizationError(
          'INVALID_MOCK_RESPONSE',
          `Unexpected key "${key}" in suggestions[${i}]`,
        )
      }
    }

    const id = validateOptionalStringField(rawItem.id, 'id', 128, i)
    const role = validateOptionalStringField(rawItem.role, 'role', 128, i)
    if (role !== null && isForbiddenCommandRole(role)) {
      throw new CandidateNormalizationError(
        'FORBIDDEN_ACTION_PAYLOAD',
        `Forbidden command-like role in suggestions[${i}]`,
      )
    }

    const value = validateOptionalStringField(rawItem.value, 'value', MAX_VALUE_LENGTH, i)
    const reason = validateOptionalStringField(rawItem.reason, 'reason', MAX_REASON_LENGTH, i)

    let uncertain: boolean | null = null
    if ('uncertain' in rawItem && rawItem.uncertain !== undefined && rawItem.uncertain !== null) {
      if (typeof rawItem.uncertain !== 'boolean') {
        throw new CandidateNormalizationError(
          'INVALID_MOCK_RESPONSE',
          `Suggestion[${i}].uncertain must be a boolean or null`,
        )
      }
      uncertain = rawItem.uncertain
    }

    const targetRef = validateTargetRefObject(rawItem.targetRef, `suggestions[${i}].targetRef`)

    const hasInputIndices =
      'inputIndices' in rawItem &&
      rawItem.inputIndices !== undefined &&
      rawItem.inputIndices !== null
    let inputIndices: readonly unknown[] | null = null
    if (hasInputIndices) {
      if (!Array.isArray(rawItem.inputIndices)) {
        throw new CandidateNormalizationError(
          'INVALID_MOCK_RESPONSE',
          `Suggestion[${i}].inputIndices must be an array`,
        )
      }
      inputIndices = rawItem.inputIndices
    }

    const hasSourceRefs =
      'sourceRefs' in rawItem &&
      rawItem.sourceRefs !== undefined &&
      rawItem.sourceRefs !== null
    let sourceRefs: readonly unknown[] | null = null
    if (hasSourceRefs) {
      if (!Array.isArray(rawItem.sourceRefs)) {
        throw new CandidateNormalizationError(
          'INVALID_MOCK_RESPONSE',
          `Suggestion[${i}].sourceRefs must be an array`,
        )
      }
      for (let j = 0; j < rawItem.sourceRefs.length; j += 1) {
        validateSourceRefObject(rawItem.sourceRefs[j], `suggestions[${i}].sourceRefs[${j}]`)
      }
      sourceRefs = rawItem.sourceRefs
    }

    const hasDerivedFromIndex =
      'derivedFromIndex' in rawItem &&
      rawItem.derivedFromIndex !== undefined &&
      rawItem.derivedFromIndex !== null
    const derivedFromIndex = hasDerivedFromIndex ? rawItem.derivedFromIndex : undefined

    let derivedFrom: Record<string, unknown> | null = null
    if (
      'derivedFrom' in rawItem &&
      rawItem.derivedFrom !== undefined &&
      rawItem.derivedFrom !== null
    ) {
      derivedFrom = validateSourceRefObject(rawItem.derivedFrom, `suggestions[${i}].derivedFrom`)
    }

    parsedSuggestions.push({
      id,
      targetRef,
      hasInputIndices,
      inputIndices,
      hasSourceRefs,
      sourceRefs,
      role,
      value,
      reason,
      uncertain,
      derivedFromIndex,
      hasDerivedFromIndex,
      derivedFrom,
    })
  }

  return { transcript, suggestions: parsedSuggestions }
}

export function snapshotNormalizeInput(rawInput: unknown): SnapshottedNormalizeInput {
  const fields = readTopLevelOwnFields(rawInput, ALLOWED_INPUT_KEYS, 'INVALID_MOCK_RESPONSE', {
    scope: 'INVALID_PREVIEW_SCOPE',
    renderedInputs: 'INVALID_RENDERED_INPUTS',
    response: 'INVALID_MOCK_RESPONSE',
    options: 'INVALID_MOCK_RESPONSE',
  })

  if (!('scope' in fields)) {
    throw new CandidateNormalizationError('INVALID_PREVIEW_SCOPE', 'Missing preview scope')
  }
  const scope = validateScope(fields.scope)

  let renderedInputs: RenderedInputs | undefined
  if ('renderedInputs' in fields && fields.renderedInputs !== undefined) {
    renderedInputs = validateRenderedInputs(fields.renderedInputs, scope)
  }

  const options = validateOptions(fields.options)

  if (!('response' in fields)) {
    throw new CandidateNormalizationError('INVALID_MOCK_RESPONSE', 'Missing mock response')
  }
  const { transcript, suggestions } = parseRawResponse(fields.response)

  return {
    scope,
    renderedInputs,
    transcript,
    suggestions,
    options,
  }
}

export function snapshotSignatureInputs(
  rawSuggestions: unknown,
  rawScope: unknown,
  rawRenderedInputs?: unknown,
): {
  readonly suggestions: ModelSuggestions
  readonly scope: PreviewRequest
  readonly renderedInputs: RenderedInputs | undefined
} {
  const scope = validateScope(rawScope)
  const renderedInputs =
    rawRenderedInputs !== undefined ? validateRenderedInputs(rawRenderedInputs, scope) : undefined
  const suggestionsSnap = snapshotPlainValue(rawSuggestions, 'NORMALIZATION_INVARIANT_FAILED')
  if (!isModelSuggestions(suggestionsSnap, scope)) {
    throw new CandidateNormalizationError(
      'NORMALIZATION_INVARIANT_FAILED',
      'Suggestions do not satisfy ModelSuggestions contract for the provided preview scope',
    )
  }
  if (hasNullOrLoneSurrogate(suggestionsSnap.transcript)) {
    throw new CandidateNormalizationError(
      'NORMALIZATION_INVARIANT_FAILED',
      'Suggestions transcript contains NUL or lone UTF-16 surrogate',
    )
  }
  for (let i = 0; i < suggestionsSnap.suggestions.length; i += 1) {
    const item = suggestionsSnap.suggestions[i]!
    if (
      hasNullOrLoneSurrogate(item.reason) ||
      (item.value !== undefined && hasNullOrLoneSurrogate(item.value))
    ) {
      throw new CandidateNormalizationError(
        'NORMALIZATION_INVARIANT_FAILED',
        `Suggestions[${i}] contains NUL or lone UTF-16 surrogate in reason or value`,
      )
    }
  }
  return { suggestions: suggestionsSnap, scope, renderedInputs }
}
