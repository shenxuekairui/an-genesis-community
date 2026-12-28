import { isRestoreEvidence } from '../../../contracts/restore-snapshot.ts'
import type {
  RestoreEntityKind,
  SnapshotCounts,
  ValidatedRestoreEntity,
  ValidatedRestoreEvidence,
  ValidatedRestoreSnapshot,
  ValidationIssue,
  ValidationIssueCode,
} from './types.ts'

export const EXPECTED_EVIDENCE_FORMAT = 'restore-evidence/1'
export const MAX_VALIDATION_ISSUES = 200

type SnapshotEntity = ValidatedRestoreEntity
type EntityKind = RestoreEntityKind
type SnapshotVersion = SnapshotEntity['versions'][number]
type SnapshotFile = ValidatedRestoreSnapshot['files'][number]
type SnapshotLink = ValidatedRestoreSnapshot['links'][number]
type LinkRelation = SnapshotLink['relation']
type SnapshotEndpoint = SnapshotLink['from']
type SnapshotExternal = ValidatedRestoreSnapshot['external'][number]
type MappingEntry = ValidatedRestoreEvidence['mapping'][number]

const MAX_JSON_DEPTH = 32
const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER)
const MAX_SAFE_INTEGER_DIGITS = 16
const MAX_EXPONENT_DIGITS = 10
const MAX_VERSION_INTEGER = 2_147_483_647

const JSON_NUMBER_LEXEME_RE = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/
const REF_RE = /^ref-[1-9][0-9]{0,11}$/
const ALIAS_RE = /^obj-[1-9][0-9]{0,11}$/
const SHA256_RE = /^[0-9a-f]{64}$/

const FORBIDDEN_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype'])

const KNOWN_EVIDENCE_KEYS = new Set<string>([
  'format',
  'before',
  'after',
  'mapping',
  'counts',
  'objects',
  'versions',
  'files',
  'links',
  'external',
  'ref',
  'alias',
  'kind',
  'current',
  'version',
  'sha256',
  'bytes',
  'from',
  'to',
  'position',
  'relation',
  'source',
  'needsReview',
])

const ALLOWED_ROOT_KEYS = new Set<string>(['format', 'before', 'after', 'mapping'])
const ALLOWED_SNAPSHOT_KEYS = new Set<string>(['counts', 'objects', 'files', 'links', 'external'])
const ALLOWED_COUNTS_KEYS = new Set<string>(['objects', 'versions', 'files', 'links', 'external'])
const ALLOWED_ENTITY_KEYS = new Set<string>(['ref', 'alias', 'kind', 'current', 'versions'])
const ALLOWED_VERSION_KEYS = new Set<string>(['version', 'sha256'])
const ALLOWED_FILE_KEYS = new Set<string>(['ref', 'alias', 'bytes', 'sha256'])
const ALLOWED_LINK_KEYS = new Set<string>(['from', 'to', 'position', 'relation'])
const ALLOWED_ENDPOINT_KEYS = new Set<string>(['alias', 'version'])
const ALLOWED_EXTERNAL_KEYS = new Set<string>(['source', 'needsReview'])
const ALLOWED_MAPPING_KEYS = new Set<string>(['ref', 'before', 'after'])

const ALLOWED_ENTITY_KINDS = new Set<string>([
  'record',
  'run',
  'source',
  'workflow',
  'folder',
  'revision',
  'actor',
  'field',
  'template',
  'sample',
  'measurement',
  'analysis',
  'report',
])

const EXTENDED_ENTITY_KIND_LIST = [
  'field',
  'template',
  'sample',
  'measurement',
  'analysis',
  'report',
] as const

type ExtendedEntityKind = (typeof EXTENDED_ENTITY_KIND_LIST)[number]

// Plain boolean wrapper isolates TypeScript type-predicate narrowing so `materialized`
// is never narrowed to `never` when the current contract already supports every kind.
function matchesContractRestoreEvidence(value: unknown): boolean {
  return isRestoreEvidence(value)
}

function buildKindProbe(kind: 'record' | ExtendedEntityKind): ValidatedRestoreEvidence {
  const digest = '0'.repeat(64)
  const snapshot: ValidatedRestoreSnapshot = {
    counts: { objects: 1, versions: 1, files: 0, links: 0, external: 0 },
    objects: [
      {
        ref: 'ref-1',
        alias: 'obj-1',
        kind,
        current: 1,
        versions: [{ version: 1, sha256: digest }],
      },
    ],
    files: [],
    links: [],
    external: [],
  }
  return {
    format: EXPECTED_EVIDENCE_FORMAT,
    before: snapshot,
    after: snapshot,
    mapping: [{ ref: 'ref-1', before: 'obj-1', after: 'obj-1' }],
  }
}

function computeContractUnsupportedExtendedKinds(
  contractCheck: (value: unknown) => boolean,
): ReadonlySet<RestoreEntityKind> {
  const unsupported = new Set<RestoreEntityKind>()
  if (!contractCheck(buildKindProbe('record'))) {
    return unsupported
  }
  for (const kind of EXTENDED_ENTITY_KIND_LIST) {
    if (!contractCheck(buildKindProbe(kind))) {
      unsupported.add(kind)
    }
  }
  return unsupported
}

const DEFAULT_CONTRACT_UNSUPPORTED_EXTENDED_KINDS: ReadonlySet<RestoreEntityKind> =
  computeContractUnsupportedExtendedKinds(matchesContractRestoreEvidence)

function projectSnapshotForLegacyContract(
  snapshot: ValidatedRestoreSnapshot,
  unsupportedKinds: ReadonlySet<RestoreEntityKind>,
): ValidatedRestoreSnapshot {
  return {
    counts: snapshot.counts,
    objects: snapshot.objects.map((obj) =>
      unsupportedKinds.has(obj.kind) ? { ...obj, kind: 'record' } : obj,
    ),
    files: snapshot.files,
    links: snapshot.links,
    external: snapshot.external,
  }
}

// Independent defense-in-depth contract shape verification (without ajv.compile).
// With full contract support, DEFAULT_CONTRACT_UNSUPPORTED_EXTENDED_KINDS is empty so a failed
// contract check NEVER falls back to downgrading entities to 'record'. Under the legacy 7-kind
// contract, ONLY already-whitelisted extended kinds absent from the contract are projected to
// 'record' to verify all remaining structural constraints.
export function verifyEvidenceContractShape(
  materialized: ValidatedRestoreEvidence,
  contractCheck: (value: unknown) => boolean = matchesContractRestoreEvidence,
): boolean {
  if (contractCheck(materialized)) {
    return true
  }
  const unsupportedKinds =
    contractCheck === matchesContractRestoreEvidence
      ? DEFAULT_CONTRACT_UNSUPPORTED_EXTENDED_KINDS
      : computeContractUnsupportedExtendedKinds(contractCheck)
  if (unsupportedKinds.size === 0) {
    return false
  }
  const usesUnsupportedExtendedKind =
    materialized.before.objects.some((obj) => unsupportedKinds.has(obj.kind)) ||
    materialized.after.objects.some((obj) => unsupportedKinds.has(obj.kind))
  if (!usesUnsupportedExtendedKind) {
    return false
  }
  return contractCheck({
    format: materialized.format,
    before: projectSnapshotForLegacyContract(materialized.before, unsupportedKinds),
    after: projectSnapshotForLegacyContract(materialized.after, unsupportedKinds),
    mapping: materialized.mapping,
  })
}

const ALLOWED_LINK_RELATIONS = new Set<string>([
  'attachment',
  'evidence',
  'derived',
  'related',
  'member',
  'execution',
  'revision',
  'author',
  'step',
  'dependency',
  'restore',
  'undo',
  'merge',
])

function formatSafeKeySegment(key: string): string {
  return KNOWN_EVIDENCE_KEYS.has(key) ? `.${key}` : '.<unknown>'
}

function isEntityKind(value: unknown): value is EntityKind {
  return typeof value === 'string' && ALLOWED_ENTITY_KINDS.has(value)
}

function isLinkRelation(value: unknown): value is LinkRelation {
  return typeof value === 'string' && ALLOWED_LINK_RELATIONS.has(value)
}

function hasReachedIssueLimit(issues: readonly ValidationIssue[]): boolean {
  return issues.length >= MAX_VALIDATION_ISSUES
}

function pushIssue(issues: ValidationIssue[], issue: ValidationIssue): void {
  if (issues.length < MAX_VALIDATION_ISSUES) {
    issues.push(issue)
  }
}

export function decodeStrictUtf8(
  bytes: Uint8Array,
): { ok: true, text: string } | { ok: false, issues: readonly ValidationIssue[] } {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    return { ok: true, text }
  } catch {
    return {
      ok: false,
      issues: [
        {
          code: 'INVALID_UTF8',
          path: '$',
          message: '对账输入包含非法 UTF-8 字节序列，已拒绝。',
        },
      ],
    }
  }
}

export function parseExactSafeIntegerLexeme(
  raw: string,
): { ok: true, value: number } | { ok: false, reason: string } {
  const match = JSON_NUMBER_LEXEME_RE.exec(raw)
  if (!match) {
    return { ok: false, reason: '数字格式不符合 JSON 规范。' }
  }

  const signStr = match[1] ?? ''
  const intPart = match[2] ?? ''
  const fracPart = match[3] ?? ''
  const expPart = match[4]

  const rawDigits = intPart + fracPart
  let firstNonZero = 0
  while (firstNonZero < rawDigits.length && rawDigits.charCodeAt(firstNonZero) === 0x30) {
    firstNonZero += 1
  }

  if (firstNonZero === rawDigits.length) {
    return { ok: true, value: 0 }
  }

  let lastNonZero = rawDigits.length - 1
  while (lastNonZero > firstNonZero && rawDigits.charCodeAt(lastNonZero) === 0x30) {
    lastNonZero -= 1
  }

  const sigDigits = rawDigits.slice(firstNonZero, lastNonZero + 1)
  const trailingZeros = rawDigits.length - 1 - lastNonZero

  let exp = 0
  if (expPart !== undefined) {
    let expSign = 1
    let expBody = expPart
    if (expBody.charCodeAt(0) === 0x2d) {
      expSign = -1
      expBody = expBody.slice(1)
    } else if (expBody.charCodeAt(0) === 0x2b) {
      expBody = expBody.slice(1)
    }

    let expFirstNonZero = 0
    while (expFirstNonZero < expBody.length && expBody.charCodeAt(expFirstNonZero) === 0x30) {
      expFirstNonZero += 1
    }
    const expDigits = expBody.slice(expFirstNonZero)
    if (expDigits.length > MAX_EXPONENT_DIGITS) {
      return expSign < 0
        ? { ok: false, reason: '数值包含非零小数部分或发生指数下溢，不是精确整数。' }
        : { ok: false, reason: '数值超出安全整数范围（±(2^53 - 1)）。' }
    }
    if (expDigits.length > 0) {
      exp = expSign * Number(expDigits)
    }
  }

  const effectiveExp = exp - fracPart.length + trailingZeros
  if (effectiveExp < 0) {
    return { ok: false, reason: '数值包含非零小数部分或发生指数下溢，不是精确整数。' }
  }

  if (sigDigits.length + effectiveExp > MAX_SAFE_INTEGER_DIGITS) {
    return { ok: false, reason: '数值超出安全整数范围（±(2^53 - 1)）。' }
  }

  const absBig = BigInt(`${sigDigits}${'0'.repeat(effectiveExp)}`)
  if (absBig > MAX_SAFE_INTEGER_BIGINT) {
    return { ok: false, reason: '数值超出安全整数范围（±(2^53 - 1)）。' }
  }

  const absNum = Number(absBig)
  return { ok: true, value: signStr === '-' ? -absNum : absNum }
}

// Strict RFC 8259 JSON parser that rejects BOM, raw NUL characters, duplicate keys (including
// Unicode-escaped equivalents), prototype-pollution keys, non-exact/unsafe integers before
// IEEE-754 rounding, and excessive nesting depth. Never echoes raw untrusted keys or values.
export function parseEvidenceJson(
  rawText: string,
): { ok: true, value: unknown } | { ok: false, issues: readonly ValidationIssue[] } {
  if (rawText.charCodeAt(0) === 0xfeff) {
    return {
      ok: false,
      issues: [
        {
          code: 'JSON_PARSE_ERROR',
          path: '$',
          message: '拒绝带 UTF-8 BOM 的对账文件，请使用无 BOM UTF-8 JSON。',
        },
      ],
    }
  }
  if (rawText.includes('\u0000')) {
    return {
      ok: false,
      issues: [
        {
          code: 'JSON_PARSE_ERROR',
          path: '$',
          message: '对账 JSON 文本包含空字符（U+0000），已拒绝。',
        },
      ],
    }
  }

  let pos = 0
  const len = rawText.length

  function skipWs(): void {
    while (pos < len) {
      const ch = rawText.charCodeAt(pos)
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
        pos += 1
      } else {
        break
      }
    }
  }

  function fail(code: ValidationIssueCode, path: string, message: string): never {
    const err = new Error(message) as Error & { issue: ValidationIssue }
    err.issue = { code, path, message }
    throw err
  }

  function parseString(path: string): string {
    const start = pos
    if (rawText.charCodeAt(pos) !== 0x22) {
      fail('JSON_PARSE_ERROR', path, `位置 ${pos} 处期望字符串起始引号。`)
    }
    pos += 1
    while (pos < len) {
      const ch = rawText.charCodeAt(pos)
      if (ch === 0x22) {
        pos += 1
        const token = rawText.slice(start, pos)
        try {
          return JSON.parse(token) as string
        } catch {
          fail('JSON_PARSE_ERROR', path, '字符串包含无效的 JSON 转义序列。')
        }
      }
      if (ch === 0x5c) {
        pos += 2
        continue
      }
      if (ch < 0x20) {
        fail('JSON_PARSE_ERROR', path, `位置 ${pos} 处字符串含未转义控制字符。`)
      }
      pos += 1
    }
    fail('JSON_PARSE_ERROR', path, '字符串未闭合。')
  }

  function parseNumber(path: string): number {
    const start = pos
    if (rawText.charCodeAt(pos) === 0x2d) pos += 1
    if (pos >= len) fail('JSON_PARSE_ERROR', path, '数字格式无效。')
    if (rawText.charCodeAt(pos) === 0x30) {
      pos += 1
    } else if (rawText.charCodeAt(pos) >= 0x31 && rawText.charCodeAt(pos) <= 0x39) {
      while (pos < len && rawText.charCodeAt(pos) >= 0x30 && rawText.charCodeAt(pos) <= 0x39) {
        pos += 1
      }
    } else {
      fail('JSON_PARSE_ERROR', path, `位置 ${pos} 处数字格式无效。`)
    }
    if (pos < len && rawText.charCodeAt(pos) === 0x2e) {
      pos += 1
      const fracStart = pos
      while (pos < len && rawText.charCodeAt(pos) >= 0x30 && rawText.charCodeAt(pos) <= 0x39) {
        pos += 1
      }
      if (pos === fracStart) fail('JSON_PARSE_ERROR', path, '小数点后缺少数字。')
    }
    if (pos < len && (rawText.charCodeAt(pos) === 0x65 || rawText.charCodeAt(pos) === 0x45)) {
      pos += 1
      if (pos < len && (rawText.charCodeAt(pos) === 0x2b || rawText.charCodeAt(pos) === 0x2d)) {
        pos += 1
      }
      const expStart = pos
      while (pos < len && rawText.charCodeAt(pos) >= 0x30 && rawText.charCodeAt(pos) <= 0x39) {
        pos += 1
      }
      if (pos === expStart) fail('JSON_PARSE_ERROR', path, '指数部分缺少数字。')
    }
    const token = rawText.slice(start, pos)
    const parsed = parseExactSafeIntegerLexeme(token)
    if (!parsed.ok) {
      fail('UNSAFE_INTEGER', path, parsed.reason)
    }
    return parsed.value
  }

  function parseValue(path: string, depth: number): unknown {
    if (depth > MAX_JSON_DEPTH) {
      fail('JSON_PARSE_ERROR', path, `JSON 嵌套深度超过上限（${MAX_JSON_DEPTH}）。`)
    }
    skipWs()
    if (pos >= len) fail('JSON_PARSE_ERROR', path, '意外的 JSON 结尾。')

    const ch = rawText.charCodeAt(pos)
    if (ch === 0x7b) {
      pos += 1
      skipWs()
      const obj: Record<string, unknown> = Object.create(null) as Record<string, unknown>
      const seenKeys = new Set<string>()
      if (pos < len && rawText.charCodeAt(pos) === 0x7d) {
        pos += 1
        return obj
      }
      while (true) {
        skipWs()
        const key = parseString(path)
        const childPath = `${path}${formatSafeKeySegment(key)}`
        if (seenKeys.has(key)) {
          fail('DUPLICATE_JSON_KEY', childPath, 'JSON 对象中存在重复键，已拒绝。')
        }
        if (FORBIDDEN_KEYS.has(key)) {
          fail('FORBIDDEN_KEY', childPath, 'JSON 对象包含被禁止的原型链保留键，已拒绝。')
        }
        seenKeys.add(key)
        skipWs()
        if (pos >= len || rawText.charCodeAt(pos) !== 0x3a) {
          fail('JSON_PARSE_ERROR', path, '对象键后缺少冒号。')
        }
        pos += 1
        const value = parseValue(childPath, depth + 1)
        Object.defineProperty(obj, key, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        })
        skipWs()
        if (pos < len && rawText.charCodeAt(pos) === 0x2c) {
          pos += 1
          continue
        }
        if (pos < len && rawText.charCodeAt(pos) === 0x7d) {
          pos += 1
          return obj
        }
        fail('JSON_PARSE_ERROR', path, `位置 ${pos} 处期望 "," 或 "}"。`)
      }
    }

    if (ch === 0x5b) {
      pos += 1
      skipWs()
      const arr: unknown[] = []
      if (pos < len && rawText.charCodeAt(pos) === 0x5d) {
        pos += 1
        return arr
      }
      let idx = 0
      while (true) {
        arr.push(parseValue(`${path}[${idx}]`, depth + 1))
        idx += 1
        skipWs()
        if (pos < len && rawText.charCodeAt(pos) === 0x2c) {
          pos += 1
          continue
        }
        if (pos < len && rawText.charCodeAt(pos) === 0x5d) {
          pos += 1
          return arr
        }
        fail('JSON_PARSE_ERROR', path, `位置 ${pos} 处期望 "," 或 "]"。`)
      }
    }

    if (ch === 0x22) return parseString(path)
    if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) return parseNumber(path)

    if (rawText.startsWith('true', pos)) {
      pos += 4
      return true
    }
    if (rawText.startsWith('false', pos)) {
      pos += 5
      return false
    }
    if (rawText.startsWith('null', pos)) {
      pos += 4
      return null
    }

    fail('JSON_PARSE_ERROR', path, `位置 ${pos} 处遇到无法识别的 JSON 标记。`)
  }

  try {
    const value = parseValue('$', 0)
    skipWs()
    if (pos !== len) {
      return {
        ok: false,
        issues: [
          {
            code: 'JSON_PARSE_ERROR',
            path: '$',
            message: `JSON 结束后存在多余字符（位置 ${pos}）。`,
          },
        ],
      }
    }
    return { ok: true, value }
  } catch (error) {
    if (error && typeof error === 'object' && 'issue' in error) {
      return { ok: false, issues: [(error as { issue: ValidationIssue }).issue] }
    }
    return {
      ok: false,
      issues: [
        {
          code: 'JSON_PARSE_ERROR',
          path: '$',
          message: 'JSON 解析失败。',
        },
      ],
    }
  }
}

export function parseEvidenceBytes(
  bytes: Uint8Array,
): { ok: true, value: unknown } | { ok: false, issues: readonly ValidationIssue[] } {
  const decoded = decodeStrictUtf8(bytes)
  if (!decoded.ok) return decoded
  return parseEvidenceJson(decoded.text)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false
  try {
    if (Array.isArray(value)) return false
    const proto = Object.getPrototypeOf(value)
    return proto === Object.prototype || proto === null
  } catch {
    return false
  }
}

function readSafeOwnArray(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): unknown[] | null {
  if (hasReachedIssueLimit(issues)) return null
  let len: number
  let ownNames: string[]
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
      pushIssue(issues, {
        code: 'SCHEMA_INVALID',
        path,
        message: '字段类型不符合协议要求，期望数组。',
      })
      return null
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      pushIssue(issues, {
        code: 'SCHEMA_INVALID',
        path: `${path}.<unknown>`,
        message: '数组包含非法的 Symbol 键，已拒绝。',
      })
      return null
    }
    const lenDesc = Object.getOwnPropertyDescriptor(value, 'length')
    if (
      !lenDesc ||
      !('value' in lenDesc) ||
      typeof lenDesc.value !== 'number' ||
      !Number.isSafeInteger(lenDesc.value) ||
      lenDesc.value < 0
    ) {
      pushIssue(issues, {
        code: 'SCHEMA_INVALID',
        path,
        message: '数组长度无效，已拒绝。',
      })
      return null
    }
    len = lenDesc.value
    ownNames = Object.getOwnPropertyNames(value)
  } catch {
    pushIssue(issues, {
      code: 'SCHEMA_INVALID',
      path,
      message: '数组属性访问失败，已拒绝。',
    })
    return null
  }

  // O(1) sparse-array rejection before allocating or iterating elements
  if (ownNames.length < len + 1) {
    pushIssue(issues, {
      code: 'SCHEMA_INVALID',
      path,
      message: '数组包含稀疏空洞，已拒绝。',
    })
    return null
  }

  const items = new Array<unknown>(len)
  let seenIndices = 0
  for (const name of ownNames) {
    if (name === 'length') continue
    if (FORBIDDEN_KEYS.has(name)) {
      pushIssue(issues, {
        code: 'FORBIDDEN_KEY',
        path: `${path}.<unknown>`,
        message: '数组包含被禁止的原型链保留键，已拒绝。',
      })
      return null
    }
    const idx = Number(name)
    if (!Number.isInteger(idx) || idx < 0 || idx >= len || String(idx) !== name) {
      pushIssue(issues, {
        code: 'SCHEMA_INVALID',
        path: `${path}.<unknown>`,
        message: '数组包含非法的额外属性，已拒绝。',
      })
      return null
    }
    let desc: PropertyDescriptor | undefined
    try {
      desc = Object.getOwnPropertyDescriptor(value, name)
    } catch {
      pushIssue(issues, {
        code: 'SCHEMA_INVALID',
        path: `${path}[${idx}]`,
        message: '数组元素属性访问失败，已拒绝。',
      })
      return null
    }
    if (!desc || !desc.enumerable || !('value' in desc)) {
      pushIssue(issues, {
        code: 'SCHEMA_INVALID',
        path: `${path}[${idx}]`,
        message: '数组元素必须为可枚举的静态数据属性，拒绝访问器或隐藏属性。',
      })
      return null
    }
    items[idx] = desc.value
    seenIndices += 1
  }

  if (seenIndices !== len) {
    pushIssue(issues, {
      code: 'SCHEMA_INVALID',
      path,
      message: '数组包含稀疏空洞，已拒绝。',
    })
    return null
  }

  return items
}

function readSafeOwnObject(
  value: unknown,
  path: string,
  allowedKeys: ReadonlySet<string>,
  requiredKeys: readonly string[],
  issues: ValidationIssue[],
): Map<string, unknown> | null {
  if (hasReachedIssueLimit(issues)) return null
  if (!isPlainObject(value)) {
    pushIssue(issues, {
      code: 'SCHEMA_INVALID',
      path,
      message: '字段必须为普通 JSON 对象。',
    })
    return null
  }

  let symbols: symbol[]
  let ownNames: string[]
  try {
    symbols = Object.getOwnPropertySymbols(value)
    ownNames = Object.getOwnPropertyNames(value)
  } catch {
    pushIssue(issues, {
      code: 'SCHEMA_INVALID',
      path,
      message: '对象属性访问失败，已拒绝。',
    })
    return null
  }

  if (symbols.length > 0) {
    pushIssue(issues, {
      code: 'SCHEMA_INVALID',
      path: `${path}.<unknown>`,
      message: '对象包含非法的 Symbol 键，已拒绝。',
    })
    if (hasReachedIssueLimit(issues)) return null
  }

  const fields = new Map<string, unknown>()
  for (const key of ownNames) {
    if (hasReachedIssueLimit(issues)) break
    const childPath = `${path}${formatSafeKeySegment(key)}`
    if (FORBIDDEN_KEYS.has(key)) {
      pushIssue(issues, {
        code: 'FORBIDDEN_KEY',
        path: childPath,
        message: '对象包含被禁止的原型链保留键，已拒绝。',
      })
      continue
    }
    if (!allowedKeys.has(key)) {
      pushIssue(issues, {
        code: 'SCHEMA_INVALID',
        path: childPath,
        message: '包含协议未允许的额外字段。',
      })
      continue
    }
    let desc: PropertyDescriptor | undefined
    try {
      desc = Object.getOwnPropertyDescriptor(value, key)
    } catch {
      pushIssue(issues, {
        code: 'SCHEMA_INVALID',
        path: childPath,
        message: '字段属性访问失败，已拒绝。',
      })
      continue
    }
    if (!desc || !desc.enumerable || !('value' in desc)) {
      pushIssue(issues, {
        code: 'SCHEMA_INVALID',
        path: childPath,
        message: '字段必须为可枚举的静态数据属性，拒绝访问器或隐藏属性。',
      })
      continue
    }
    fields.set(key, desc.value)
  }

  for (const req of requiredKeys) {
    if (hasReachedIssueLimit(issues)) break
    if (!fields.has(req)) {
      pushIssue(issues, {
        code: 'SCHEMA_INVALID',
        path: `${path}${formatSafeKeySegment(req)}`,
        message: '缺少协议必填字段。',
      })
    }
  }

  return fields
}

function validatePatternString(
  value: unknown,
  re: RegExp,
  path: string,
  issues: ValidationIssue[],
): string | null {
  if (hasReachedIssueLimit(issues)) return null
  if (typeof value !== 'string') {
    pushIssue(issues, {
      code: 'SCHEMA_INVALID',
      path,
      message: '字段类型不符合协议要求，期望字符串。',
    })
    return null
  }
  if (!re.test(value)) {
    pushIssue(issues, {
      code: 'SCHEMA_INVALID',
      path,
      message: '字段格式不符合协议正则约束。',
    })
    return null
  }
  return value
}

function validateBoundedInteger(
  value: unknown,
  min: number,
  max: number,
  path: string,
  issues: ValidationIssue[],
): number | null {
  if (hasReachedIssueLimit(issues)) return null
  if (typeof value !== 'number') {
    pushIssue(issues, {
      code: 'SCHEMA_INVALID',
      path,
      message: '字段类型不符合协议要求，期望整数。',
    })
    return null
  }
  if (!Number.isSafeInteger(value)) {
    pushIssue(issues, {
      code: 'UNSAFE_INTEGER',
      path,
      message: '数值不是精确安全整数（含非整数、NaN、无穷大或超出 ±(2^53 - 1)）。',
    })
    return null
  }
  if (value < min || value > max) {
    pushIssue(issues, {
      code: 'SCHEMA_INVALID',
      path,
      message: `数值超出协议允许范围（${min}..${max}）。`,
    })
    return null
  }
  return value + 0
}

function validateEndpoint(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): SnapshotEndpoint | null {
  if (hasReachedIssueLimit(issues)) return null
  const fields = readSafeOwnObject(
    value,
    path,
    ALLOWED_ENDPOINT_KEYS,
    ['alias', 'version'],
    issues,
  )
  if (!fields) return null
  const alias = fields.has('alias')
    ? validatePatternString(fields.get('alias'), ALIAS_RE, `${path}.alias`, issues)
    : null
  const version = fields.has('version')
    ? validateBoundedInteger(
        fields.get('version'),
        1,
        MAX_VERSION_INTEGER,
        `${path}.version`,
        issues,
      )
    : null
  if (alias === null || version === null) return null
  return { alias, version }
}

function validateSnapshot(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): ValidatedRestoreSnapshot | null {
  if (hasReachedIssueLimit(issues)) return null
  const startIssues = issues.length
  const fields = readSafeOwnObject(
    value,
    path,
    ALLOWED_SNAPSHOT_KEYS,
    ['counts', 'objects', 'files', 'links', 'external'],
    issues,
  )
  if (!fields || hasReachedIssueLimit(issues)) return null

  let counts: SnapshotCounts | null = null
  if (fields.has('counts')) {
    const countsFields = readSafeOwnObject(
      fields.get('counts'),
      `${path}.counts`,
      ALLOWED_COUNTS_KEYS,
      ['objects', 'versions', 'files', 'links', 'external'],
      issues,
    )
    if (countsFields && !hasReachedIssueLimit(issues)) {
      const objectsCount = countsFields.has('objects')
        ? validateBoundedInteger(
            countsFields.get('objects'),
            0,
            Number.MAX_SAFE_INTEGER,
            `${path}.counts.objects`,
            issues,
          )
        : null
      const versionsCount = countsFields.has('versions')
        ? validateBoundedInteger(
            countsFields.get('versions'),
            0,
            Number.MAX_SAFE_INTEGER,
            `${path}.counts.versions`,
            issues,
          )
        : null
      const filesCount = countsFields.has('files')
        ? validateBoundedInteger(
            countsFields.get('files'),
            0,
            Number.MAX_SAFE_INTEGER,
            `${path}.counts.files`,
            issues,
          )
        : null
      const linksCount = countsFields.has('links')
        ? validateBoundedInteger(
            countsFields.get('links'),
            0,
            Number.MAX_SAFE_INTEGER,
            `${path}.counts.links`,
            issues,
          )
        : null
      const externalCount = countsFields.has('external')
        ? validateBoundedInteger(
            countsFields.get('external'),
            0,
            Number.MAX_SAFE_INTEGER,
            `${path}.counts.external`,
            issues,
          )
        : null
      if (
        objectsCount !== null &&
        versionsCount !== null &&
        filesCount !== null &&
        linksCount !== null &&
        externalCount !== null
      ) {
        counts = {
          objects: objectsCount,
          versions: versionsCount,
          files: filesCount,
          links: linksCount,
          external: externalCount,
        }
      }
    }
  }

  let objects: SnapshotEntity[] | null = null
  if (!hasReachedIssueLimit(issues) && fields.has('objects')) {
    const objectsVal = readSafeOwnArray(fields.get('objects'), `${path}.objects`, issues)
    if (objectsVal !== null) {
      const materializedObjects: SnapshotEntity[] = []
      for (let i = 0; i < objectsVal.length; i += 1) {
        if (hasReachedIssueLimit(issues)) break
        const objPath = `${path}.objects[${i}]`
        const objFields = readSafeOwnObject(
          objectsVal[i],
          objPath,
          ALLOWED_ENTITY_KEYS,
          ['ref', 'alias', 'kind', 'current', 'versions'],
          issues,
        )
        if (!objFields || hasReachedIssueLimit(issues)) continue
        const ref = objFields.has('ref')
          ? validatePatternString(objFields.get('ref'), REF_RE, `${objPath}.ref`, issues)
          : null
        const alias = objFields.has('alias')
          ? validatePatternString(objFields.get('alias'), ALIAS_RE, `${objPath}.alias`, issues)
          : null
        let kind: EntityKind | null = null
        if (!hasReachedIssueLimit(issues) && objFields.has('kind')) {
          const kindVal = objFields.get('kind')
          if (isEntityKind(kindVal)) {
            kind = kindVal
          } else {
            pushIssue(issues, {
              code: 'SCHEMA_INVALID',
              path: `${objPath}.kind`,
              message: '对象类型不在协议允许集合内。',
            })
          }
        }
        const current = objFields.has('current')
          ? validateBoundedInteger(
              objFields.get('current'),
              1,
              MAX_VERSION_INTEGER,
              `${objPath}.current`,
              issues,
            )
          : null
        let versions: SnapshotVersion[] | null = null
        if (!hasReachedIssueLimit(issues) && objFields.has('versions')) {
          const versionsVal = readSafeOwnArray(
            objFields.get('versions'),
            `${objPath}.versions`,
            issues,
          )
          if (versionsVal !== null) {
            if (versionsVal.length === 0) {
              pushIssue(issues, {
                code: 'SCHEMA_INVALID',
                path: `${objPath}.versions`,
                message: '对象版本列表不能为空。',
              })
            } else {
              const materializedVersions: SnapshotVersion[] = []
              for (let j = 0; j < versionsVal.length; j += 1) {
                if (hasReachedIssueLimit(issues)) break
                const verPath = `${objPath}.versions[${j}]`
                const verFields = readSafeOwnObject(
                  versionsVal[j],
                  verPath,
                  ALLOWED_VERSION_KEYS,
                  ['version', 'sha256'],
                  issues,
                )
                if (!verFields || hasReachedIssueLimit(issues)) continue
                const version = verFields.has('version')
                  ? validateBoundedInteger(
                      verFields.get('version'),
                      1,
                      MAX_VERSION_INTEGER,
                      `${verPath}.version`,
                      issues,
                    )
                  : null
                const sha256 = verFields.has('sha256')
                  ? validatePatternString(
                      verFields.get('sha256'),
                      SHA256_RE,
                      `${verPath}.sha256`,
                      issues,
                    )
                  : null
                if (version !== null && sha256 !== null) {
                  materializedVersions.push({ version, sha256 })
                }
              }
              if (materializedVersions.length === versionsVal.length) {
                versions = materializedVersions
              }
            }
          }
        }
        if (
          ref !== null &&
          alias !== null &&
          kind !== null &&
          current !== null &&
          versions !== null
        ) {
          materializedObjects.push({ ref, alias, kind, current, versions })
        }
      }
      if (materializedObjects.length === objectsVal.length) {
        objects = materializedObjects
      }
    }
  }

  let files: SnapshotFile[] | null = null
  if (!hasReachedIssueLimit(issues) && fields.has('files')) {
    const filesVal = readSafeOwnArray(fields.get('files'), `${path}.files`, issues)
    if (filesVal !== null) {
      const materializedFiles: SnapshotFile[] = []
      for (let i = 0; i < filesVal.length; i += 1) {
        if (hasReachedIssueLimit(issues)) break
        const filePath = `${path}.files[${i}]`
        const fileFields = readSafeOwnObject(
          filesVal[i],
          filePath,
          ALLOWED_FILE_KEYS,
          ['ref', 'alias', 'bytes', 'sha256'],
          issues,
        )
        if (!fileFields || hasReachedIssueLimit(issues)) continue
        const ref = fileFields.has('ref')
          ? validatePatternString(fileFields.get('ref'), REF_RE, `${filePath}.ref`, issues)
          : null
        const alias = fileFields.has('alias')
          ? validatePatternString(fileFields.get('alias'), ALIAS_RE, `${filePath}.alias`, issues)
          : null
        const bytes = fileFields.has('bytes')
          ? validateBoundedInteger(
              fileFields.get('bytes'),
              0,
              Number.MAX_SAFE_INTEGER,
              `${filePath}.bytes`,
              issues,
            )
          : null
        const sha256 = fileFields.has('sha256')
          ? validatePatternString(fileFields.get('sha256'), SHA256_RE, `${filePath}.sha256`, issues)
          : null
        if (ref !== null && alias !== null && bytes !== null && sha256 !== null) {
          materializedFiles.push({ ref, alias, bytes, sha256 })
        }
      }
      if (materializedFiles.length === filesVal.length) {
        files = materializedFiles
      }
    }
  }

  let links: SnapshotLink[] | null = null
  if (!hasReachedIssueLimit(issues) && fields.has('links')) {
    const linksVal = readSafeOwnArray(fields.get('links'), `${path}.links`, issues)
    if (linksVal !== null) {
      const materializedLinks: SnapshotLink[] = []
      for (let i = 0; i < linksVal.length; i += 1) {
        if (hasReachedIssueLimit(issues)) break
        const linkPath = `${path}.links[${i}]`
        const linkFields = readSafeOwnObject(
          linksVal[i],
          linkPath,
          ALLOWED_LINK_KEYS,
          ['from', 'to', 'position', 'relation'],
          issues,
        )
        if (!linkFields || hasReachedIssueLimit(issues)) continue
        const from = linkFields.has('from')
          ? validateEndpoint(linkFields.get('from'), `${linkPath}.from`, issues)
          : null
        const to = linkFields.has('to')
          ? validateEndpoint(linkFields.get('to'), `${linkPath}.to`, issues)
          : null
        const position = linkFields.has('position')
          ? validateBoundedInteger(
              linkFields.get('position'),
              0,
              Number.MAX_SAFE_INTEGER,
              `${linkPath}.position`,
              issues,
            )
          : null
        let relation: LinkRelation | null = null
        if (!hasReachedIssueLimit(issues) && linkFields.has('relation')) {
          const relVal = linkFields.get('relation')
          if (isLinkRelation(relVal)) {
            relation = relVal
          } else {
            pushIssue(issues, {
              code: 'SCHEMA_INVALID',
              path: `${linkPath}.relation`,
              message: '关系类型不在协议允许集合内。',
            })
          }
        }
        if (from !== null && to !== null && position !== null && relation !== null) {
          materializedLinks.push({ from, to, position, relation })
        }
      }
      if (materializedLinks.length === linksVal.length) {
        links = materializedLinks
      }
    }
  }

  let external: SnapshotExternal[] | null = null
  if (!hasReachedIssueLimit(issues) && fields.has('external')) {
    const externalVal = readSafeOwnArray(fields.get('external'), `${path}.external`, issues)
    if (externalVal !== null) {
      const materializedExternal: SnapshotExternal[] = []
      for (let i = 0; i < externalVal.length; i += 1) {
        if (hasReachedIssueLimit(issues)) break
        const extPath = `${path}.external[${i}]`
        const extFields = readSafeOwnObject(
          externalVal[i],
          extPath,
          ALLOWED_EXTERNAL_KEYS,
          ['source', 'needsReview'],
          issues,
        )
        if (!extFields || hasReachedIssueLimit(issues)) continue
        const source = extFields.has('source')
          ? validateEndpoint(extFields.get('source'), `${extPath}.source`, issues)
          : null
        let needsReview: boolean | null = null
        if (!hasReachedIssueLimit(issues) && extFields.has('needsReview')) {
          const reviewVal = extFields.get('needsReview')
          if (typeof reviewVal === 'boolean') {
            needsReview = reviewVal
          } else {
            pushIssue(issues, {
              code: 'SCHEMA_INVALID',
              path: `${extPath}.needsReview`,
              message: '字段类型不符合协议要求，期望布尔值。',
            })
          }
        }
        if (source !== null && needsReview !== null) {
          materializedExternal.push({ source, needsReview })
        }
      }
      if (materializedExternal.length === externalVal.length) {
        external = materializedExternal
      }
    }
  }

  if (
    issues.length > startIssues ||
    counts === null ||
    objects === null ||
    files === null ||
    links === null ||
    external === null
  ) {
    return null
  }

  return { counts, objects, files, links, external }
}

export function validateRestoreEvidence(
  raw: unknown,
): { ok: true, evidence: ValidatedRestoreEvidence } | { ok: false, issues: readonly ValidationIssue[] } {
  const issues: ValidationIssue[] = []
  const rootFields = readSafeOwnObject(
    raw,
    '$',
    ALLOWED_ROOT_KEYS,
    ['format', 'before', 'after', 'mapping'],
    issues,
  )
  if (!rootFields) {
    return { ok: false, issues }
  }

  let formatOk = false
  if (!hasReachedIssueLimit(issues) && rootFields.has('format')) {
    const formatVal = rootFields.get('format')
    if (typeof formatVal === 'string') {
      if (formatVal === EXPECTED_EVIDENCE_FORMAT) {
        formatOk = true
      } else {
        pushIssue(issues, {
          code: 'UNKNOWN_FORMAT',
          path: '$.format',
          message: `不支持的对账格式版本，仅接受 "${EXPECTED_EVIDENCE_FORMAT}"。`,
        })
      }
    } else {
      pushIssue(issues, {
        code: 'SCHEMA_INVALID',
        path: '$.format',
        message: '字段类型不符合协议要求，期望格式版本字符串。',
      })
    }
  }

  const before =
    !hasReachedIssueLimit(issues) && rootFields.has('before')
      ? validateSnapshot(rootFields.get('before'), '$.before', issues)
      : null
  const after =
    !hasReachedIssueLimit(issues) && rootFields.has('after')
      ? validateSnapshot(rootFields.get('after'), '$.after', issues)
      : null

  let mapping: MappingEntry[] | null = null
  if (!hasReachedIssueLimit(issues) && rootFields.has('mapping')) {
    const mappingVal = readSafeOwnArray(rootFields.get('mapping'), '$.mapping', issues)
    if (mappingVal !== null) {
      const materializedMapping: MappingEntry[] = []
      for (let i = 0; i < mappingVal.length; i += 1) {
        if (hasReachedIssueLimit(issues)) break
        const mapPath = `$.mapping[${i}]`
        const mapFields = readSafeOwnObject(
          mappingVal[i],
          mapPath,
          ALLOWED_MAPPING_KEYS,
          ['ref', 'before', 'after'],
          issues,
        )
        if (!mapFields || hasReachedIssueLimit(issues)) continue
        const ref = mapFields.has('ref')
          ? validatePatternString(mapFields.get('ref'), REF_RE, `${mapPath}.ref`, issues)
          : null
        const beforeAlias = mapFields.has('before')
          ? validatePatternString(mapFields.get('before'), ALIAS_RE, `${mapPath}.before`, issues)
          : null
        const afterAlias = mapFields.has('after')
          ? validatePatternString(mapFields.get('after'), ALIAS_RE, `${mapPath}.after`, issues)
          : null
        if (ref !== null && beforeAlias !== null && afterAlias !== null) {
          materializedMapping.push({ ref, before: beforeAlias, after: afterAlias })
        }
      }
      if (materializedMapping.length === mappingVal.length) {
        mapping = materializedMapping
      }
    }
  }

  if (issues.length > 0 || !formatOk || before === null || after === null || mapping === null) {
    return {
      ok: false,
      issues:
        issues.length > 0
          ? issues
          : [
              {
                code: 'SCHEMA_INVALID',
                path: '$',
                message: '输入未通过 restore-evidence/1 契约形状校验。',
              },
            ],
    }
  }

  // Materialize a clean, plain ValidatedRestoreEvidence copy (every property read strictly once,
  // -0 normalized to +0) so neither isRestoreEvidence nor reconciliation can experience
  // Proxy TOCTOU secret leaks.
  const materialized: ValidatedRestoreEvidence = {
    format: EXPECTED_EVIDENCE_FORMAT,
    before,
    after,
    mapping,
  }

  const passesContractShapeCheck = verifyEvidenceContractShape(materialized)

  if (!passesContractShapeCheck) {
    return {
      ok: false,
      issues: [
        {
          code: 'SCHEMA_INVALID',
          path: '$',
          message: '输入未通过 restore-evidence/1 契约形状校验。',
        },
      ],
    }
  }

  return { ok: true, evidence: materialized }
}
