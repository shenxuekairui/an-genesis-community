import { Ajv, type ErrorObject } from 'ajv'
import { deviceSnapshot, type DeviceSnapshot } from '../../../contracts/device-snapshot.ts'

export type ValidationIssueCode =
  | 'FILE_READ_ERROR'
  | 'FILE_TOO_LARGE'
  | 'INVALID_UTF8'
  | 'JSON_PARSE_ERROR'
  | 'DUPLICATE_JSON_KEY'
  | 'UNKNOWN_FORMAT'
  | 'SCHEMA_INVALID'
  | 'UNSAFE_INTEGER'
  | 'DUPLICATE_DRAFT_ID'
  | 'DUPLICATE_SLOT_ID'
  | 'DUPLICATE_PENDING_KEY'

export type ValidationIssue = {
  side: 'before' | 'after'
  code: ValidationIssueCode
  path: string
  message: string
}

export type UpgradeDiffCode =
  | 'PACKAGE_MISMATCH'
  | 'PARTITION_MISMATCH'
  | 'CERTIFICATE_MISMATCH'
  | 'VERSION_NOT_INCREMENTED'
  | 'DRAFT_MISSING'
  | 'DRAFT_UNEXPECTED'
  | 'DRAFT_REVISION_MISMATCH'
  | 'DRAFT_TEXT_MISMATCH'
  | 'SLOT_MISSING'
  | 'SLOT_UNEXPECTED'
  | 'SLOT_ORDER_CHANGED'
  | 'SLOT_BYTES_MISMATCH'
  | 'SLOT_DIGEST_MISMATCH'
  | 'PENDING_KEY_DROPPED_OFFLINE'
  | 'PENDING_KEY_UNEXPECTED'

export type UpgradeDiff = {
  code: UpgradeDiffCode
  path: string
  message: string
  before?: unknown
  after?: unknown
}

export type UpgradeComparisonSummary = {
  partitionAlias: string
  beforePartitionAlias: string
  afterPartitionAlias: string
  beforeVersionCode: number
  afterVersionCode: number
  beforeDraftCount: number
  afterDraftCount: number
  beforeSlotCount: number
  afterSlotCount: number
  beforePendingKeyCount: number
  afterPendingKeyCount: number
}

export type UpgradeCheckReport =
  | {
      status: 'invalid'
      ok: false
      exitCode: 2
      validationIssues: readonly ValidationIssue[]
      diffs: readonly []
    }
  | {
      status: 'pass' | 'diff'
      ok: boolean
      exitCode: 0 | 1
      validationIssues: readonly []
      summary: UpgradeComparisonSummary
      diffs: readonly UpgradeDiff[]
    }

const MAX_JSON_DEPTH = 32
const MAX_REPORT_LINES = 50
const MAX_SLOT_ORDER_PREVIEW = 12
const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER)
const MAX_SAFE_INTEGER_DIGITS = 16
const MAX_EXPONENT_DIGITS = 10
const JSON_NUMBER_LEXEME_RE = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/

const KNOWN_SNAPSHOT_KEYS = new Set<string>([
  'format',
  'packageName',
  'versionCode',
  'certificateSha256',
  'partitionAlias',
  'drafts',
  'id',
  'revision',
  'textSha256',
  'slots',
  'pendingKeys',
  'localFileId',
  'bytes',
  'sha256',
])

const ajv = new Ajv({ allErrors: true })
const validateSchema = ajv.compile<DeviceSnapshot>(deviceSnapshot)

function formatSafeKeySegment(key: string): string {
  return KNOWN_SNAPSHOT_KEYS.has(key) ? `.${key}` : '.<unknown>'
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

function normalizeAjvPath(instancePath: string): string {
  if (!instancePath) return '$'
  const segments = instancePath.split('/').slice(1)
  let out = '$'
  for (const seg of segments) {
    const unescaped = seg.replace(/~1/g, '/').replace(/~0/g, '~')
    if (/^\d+$/.test(unescaped)) {
      out += `[${unescaped}]`
    } else {
      out += formatSafeKeySegment(unescaped)
    }
  }
  return out
}

function formatAjvError(err: ErrorObject): string {
  switch (err.keyword) {
    case 'additionalProperties':
      return '包含协议未允许的额外字段。'
    case 'required':
      return '缺少必填字段。'
    case 'const':
      return '字段取值不符合协议约定。'
    case 'enum':
      return '字段取值不在协议允许集合内。'
    case 'type':
      return '字段类型不符合协议要求。'
    case 'pattern':
      return '字段格式不符合协议正则约束。'
    case 'minimum':
      return '数值低于协议允许下限。'
    case 'maximum':
      return '数值高于协议允许上限。'
    case 'uniqueItems':
      return '数组包含重复项。'
    case 'minItems':
    case 'maxItems':
      return '数组长度不符合协议要求。'
    case 'minLength':
    case 'maxLength':
      return '字符串长度不符合协议要求。'
    default:
      return '字段不符合快照协议校验。'
  }
}

// Strict RFC 8259 JSON parser that rejects duplicate object member keys (including escaped forms),
// leading BOM, raw NUL characters, and excessive nesting depth, without touching Object.prototype.
export function parseSnapshotJson(
  rawText: string,
  side: 'before' | 'after',
): { ok: true, value: unknown } | { ok: false, issues: readonly ValidationIssue[] } {
  if (rawText.charCodeAt(0) === 0xfeff) {
    return {
      ok: false,
      issues: [
        {
          side,
          code: 'JSON_PARSE_ERROR',
          path: '$',
          message: '拒绝带 UTF-8 BOM 的快照文件，请使用无 BOM UTF-8 JSON。',
        },
      ],
    }
  }
  if (rawText.includes('\u0000')) {
    return {
      ok: false,
      issues: [
        {
          side,
          code: 'JSON_PARSE_ERROR',
          path: '$',
          message: '快照 JSON 文本包含空字符（U+0000），已拒绝。',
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
    err.issue = { side, code, path, message }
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
      // Object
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
      // Array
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
            side,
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
          side,
          code: 'JSON_PARSE_ERROR',
          path: '$',
          message: 'JSON 解析失败。',
        },
      ],
    }
  }
}

export function validateSnapshot(
  raw: unknown,
  side: 'before' | 'after',
): { ok: true, snapshot: DeviceSnapshot } | { ok: false, issues: readonly ValidationIssue[] } {
  const issues: ValidationIssue[] = []

  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {
      ok: false,
      issues: [
        {
          side,
          code: 'SCHEMA_INVALID',
          path: '$',
          message: '快照根节点必须为 JSON 对象。',
        },
      ],
    }
  }

  const record = raw as Record<string, unknown>
  if (typeof record.format === 'string' && record.format !== 'device-snapshot/1') {
    issues.push({
      side,
      code: 'UNKNOWN_FORMAT',
      path: '$.format',
      message: '不支持的快照格式，仅接受 "device-snapshot/1"。',
    })
  }

  const valid = validateSchema(raw)
  if (!valid) {
    for (const err of validateSchema.errors ?? []) {
      const path = normalizeAjvPath(err.instancePath)
      if (
        err.instancePath === '/format' &&
        issues.some((existing) => existing.code === 'UNKNOWN_FORMAT')
      ) {
        continue
      }
      issues.push({
        side,
        code: 'SCHEMA_INVALID',
        path,
        message: formatAjvError(err),
      })
    }
    return { ok: false, issues }
  }

  const snapshot = raw as DeviceSnapshot

  if (!Number.isSafeInteger(snapshot.versionCode)) {
    issues.push({
      side,
      code: 'UNSAFE_INTEGER',
      path: '$.versionCode',
      message: 'versionCode 超出安全整数范围。',
    })
  }

  const seenDraftIds = new Set<string>()
  const seenSlotIdsGlobal = new Set<string>()
  const seenPendingKeysGlobal = new Set<string>()

  snapshot.drafts.forEach((draft, draftIndex) => {
    if (!Number.isSafeInteger(draft.revision)) {
      issues.push({
        side,
        code: 'UNSAFE_INTEGER',
        path: `$.drafts[${draftIndex}].revision`,
        message: '草稿 revision 超出安全整数范围。',
      })
    }

    if (seenDraftIds.has(draft.id)) {
      issues.push({
        side,
        code: 'DUPLICATE_DRAFT_ID',
        path: `$.drafts[${draftIndex}].id`,
        message: '同一快照中存在重复草稿 ID。',
      })
    } else {
      seenDraftIds.add(draft.id)
    }

    const seenSlotsInDraft = new Set<string>()
    draft.slots.forEach((slot, slotIndex) => {
      if (!Number.isSafeInteger(slot.bytes)) {
        issues.push({
          side,
          code: 'UNSAFE_INTEGER',
          path: `$.drafts[${draftIndex}].slots[${slotIndex}].bytes`,
          message: '原件槽 bytes 超出安全整数范围。',
        })
      }

      if (seenSlotsInDraft.has(slot.localFileId)) {
        issues.push({
          side,
          code: 'DUPLICATE_SLOT_ID',
          path: `$.drafts[${draftIndex}].slots[${slotIndex}].localFileId`,
          message: '同一草稿中存在重复原件槽 ID。',
        })
      } else {
        seenSlotsInDraft.add(slot.localFileId)
        if (seenSlotIdsGlobal.has(slot.localFileId)) {
          issues.push({
            side,
            code: 'DUPLICATE_SLOT_ID',
            path: `$.drafts[${draftIndex}].slots[${slotIndex}].localFileId`,
            message: '跨草稿存在重复原件槽 ID。',
          })
        } else {
          seenSlotIdsGlobal.add(slot.localFileId)
        }
      }
    })

    // Explicitly verify pendingKeys uniqueness with Set (guards against Ajv uniqueItems "__proto__" bug).
    const seenKeysInDraft = new Set<string>()
    draft.pendingKeys.forEach((key, keyIndex) => {
      if (seenKeysInDraft.has(key)) {
        issues.push({
          side,
          code: 'DUPLICATE_PENDING_KEY',
          path: `$.drafts[${draftIndex}].pendingKeys[${keyIndex}]`,
          message: '同一草稿中存在重复待发操作键。',
        })
      } else {
        seenKeysInDraft.add(key)
        if (seenPendingKeysGlobal.has(key)) {
          issues.push({
            side,
            code: 'DUPLICATE_PENDING_KEY',
            path: `$.drafts[${draftIndex}].pendingKeys[${keyIndex}]`,
            message: '跨草稿存在重复待发操作键。',
          })
        } else {
          seenPendingKeysGlobal.add(key)
        }
      }
    })
  })

  if (issues.length > 0) {
    return { ok: false, issues }
  }

  return { ok: true, snapshot }
}

function summarizeIdList(ids: readonly string[]): string {
  if (ids.length <= MAX_SLOT_ORDER_PREVIEW) return `[${ids.join(', ')}]`
  const head = ids.slice(0, MAX_SLOT_ORDER_PREVIEW).join(', ')
  return `[${head}, …共 ${ids.length} 项]`
}

export function compareUpgradeSnapshots(
  beforeRaw: unknown,
  afterRaw: unknown,
): UpgradeCheckReport {
  const beforeCheck = validateSnapshot(beforeRaw, 'before')
  const afterCheck = validateSnapshot(afterRaw, 'after')

  if (!beforeCheck.ok || !afterCheck.ok) {
    return {
      status: 'invalid',
      ok: false,
      exitCode: 2,
      validationIssues: [
        ...(beforeCheck.ok ? [] : beforeCheck.issues),
        ...(afterCheck.ok ? [] : afterCheck.issues),
      ],
      diffs: [],
    }
  }

  const before = beforeCheck.snapshot
  const after = afterCheck.snapshot
  const diffs: UpgradeDiff[] = []

  if (before.packageName !== after.packageName) {
    diffs.push({
      code: 'PACKAGE_MISMATCH',
      path: '$.packageName',
      message: `包名不一致：升级前 ${before.packageName}，升级后 ${after.packageName}。`,
      before: before.packageName,
      after: after.packageName,
    })
  }

  if (before.partitionAlias !== after.partitionAlias) {
    diffs.push({
      code: 'PARTITION_MISMATCH',
      path: '$.partitionAlias',
      message: `分区别名不一致：升级前 "${before.partitionAlias}"，升级后 "${after.partitionAlias}"（仅允许对同一分区逐份核对）。`,
      before: before.partitionAlias,
      after: after.partitionAlias,
    })
  }

  if (before.certificateSha256 !== after.certificateSha256) {
    diffs.push({
      code: 'CERTIFICATE_MISMATCH',
      path: '$.certificateSha256',
      message: '签名证书 SHA-256 发生变化，禁止以不同签名覆盖安装。',
      before: before.certificateSha256,
      after: after.certificateSha256,
    })
  }

  if (after.versionCode <= before.versionCode) {
    diffs.push({
      code: 'VERSION_NOT_INCREMENTED',
      path: '$.versionCode',
      message: `版本号未严格递增：升级前 versionCode=${before.versionCode}，升级后 versionCode=${after.versionCode}。`,
      before: before.versionCode,
      after: after.versionCode,
    })
  }

  const beforeDrafts = new Map(before.drafts.map((d) => [d.id, d]))
  const afterDrafts = new Map(after.drafts.map((d) => [d.id, d]))

  for (const [draftId, beforeDraft] of beforeDrafts.entries()) {
    const afterDraft = afterDrafts.get(draftId)
    const draftPath = `$.drafts[${draftId}]`

    if (!afterDraft) {
      diffs.push({
        code: 'DRAFT_MISSING',
        path: draftPath,
        message: `升级后丢失草稿 "${draftId}"。`,
        before: { revision: beforeDraft.revision, slots: beforeDraft.slots.length },
      })
      continue
    }

    if (beforeDraft.revision !== afterDraft.revision) {
      diffs.push({
        code: 'DRAFT_REVISION_MISMATCH',
        path: `${draftPath}.revision`,
        message: `草稿 "${draftId}" 修订版本变化：升级前 ${beforeDraft.revision}，升级后 ${afterDraft.revision}。`,
        before: beforeDraft.revision,
        after: afterDraft.revision,
      })
    }

    if (beforeDraft.textSha256 !== afterDraft.textSha256) {
      diffs.push({
        code: 'DRAFT_TEXT_MISMATCH',
        path: `${draftPath}.textSha256`,
        message: `草稿 "${draftId}" 正文摘要变化（内容疑似被篡改或截断）。`,
        before: beforeDraft.textSha256,
        after: afterDraft.textSha256,
      })
    }

    const beforeSlotMap = new Map(beforeDraft.slots.map((s, idx) => [s.localFileId, { slot: s, idx }]))
    const afterSlotMap = new Map(afterDraft.slots.map((s, idx) => [s.localFileId, { slot: s, idx }]))

    for (const [slotId, entry] of beforeSlotMap.entries()) {
      const afterEntry = afterSlotMap.get(slotId)
      if (!afterEntry) {
        diffs.push({
          code: 'SLOT_MISSING',
          path: `${draftPath}.slots[${entry.idx}]`,
          message: `草稿 "${draftId}" 丢失原件槽 "${slotId}"（原位置 ${entry.idx}）。`,
          before: { ...entry.slot },
        })
        continue
      }

      if (entry.slot.bytes !== afterEntry.slot.bytes) {
        diffs.push({
          code: 'SLOT_BYTES_MISMATCH',
          path: `${draftPath}.slots[${afterEntry.idx}].bytes`,
          message: `草稿 "${draftId}" 槽 "${slotId}" 字节数变化：${entry.slot.bytes} → ${afterEntry.slot.bytes}。`,
          before: entry.slot.bytes,
          after: afterEntry.slot.bytes,
        })
      }

      if (entry.slot.sha256 !== afterEntry.slot.sha256) {
        diffs.push({
          code: 'SLOT_DIGEST_MISMATCH',
          path: `${draftPath}.slots[${afterEntry.idx}].sha256`,
          message: `草稿 "${draftId}" 槽 "${slotId}" SHA-256 摘要变化（原件字节不一致）。`,
          before: entry.slot.sha256,
          after: afterEntry.slot.sha256,
        })
      }
    }

    for (const [slotId, afterEntry] of afterSlotMap.entries()) {
      if (!beforeSlotMap.has(slotId)) {
        diffs.push({
          code: 'SLOT_UNEXPECTED',
          path: `${draftPath}.slots[${afterEntry.idx}]`,
          message: `草稿 "${draftId}" 升级后出现未预期的新增槽 "${slotId}"（位置 ${afterEntry.idx}）。`,
          after: { ...afterEntry.slot },
        })
      }
    }

    const beforeSharedOrder = beforeDraft.slots
      .map((s) => s.localFileId)
      .filter((id) => afterSlotMap.has(id))
    const afterSharedOrder = afterDraft.slots
      .map((s) => s.localFileId)
      .filter((id) => beforeSlotMap.has(id))

    const orderChanged =
      beforeSharedOrder.length === afterSharedOrder.length &&
      beforeSharedOrder.some((id, idx) => id !== afterSharedOrder[idx])

    if (orderChanged) {
      diffs.push({
        code: 'SLOT_ORDER_CHANGED',
        path: `${draftPath}.slots`,
        message: `草稿 "${draftId}" 原件槽顺序发生改变：${summarizeIdList(beforeSharedOrder)} → ${summarizeIdList(afterSharedOrder)}。`,
        before: beforeSharedOrder,
        after: afterSharedOrder,
      })
    }

    const beforeKeySet = new Set(beforeDraft.pendingKeys)
    const afterKeySet = new Set(afterDraft.pendingKeys)

    for (const key of beforeKeySet) {
      if (!afterKeySet.has(key)) {
        diffs.push({
          code: 'PENDING_KEY_DROPPED_OFFLINE',
          path: `${draftPath}.pendingKeys`,
          message: `离线升级中草稿 "${draftId}" 的待发操作键 "${key}" 消失（疑似未传项被误标为已传或丢失队列）。`,
          before: key,
        })
      }
    }

    for (const key of afterKeySet) {
      if (!beforeKeySet.has(key)) {
        diffs.push({
          code: 'PENDING_KEY_UNEXPECTED',
          path: `${draftPath}.pendingKeys`,
          message: `离线升级后草稿 "${draftId}" 出现额外待发操作键 "${key}"。`,
          after: key,
        })
      }
    }
  }

  for (const [draftId, afterDraft] of afterDrafts.entries()) {
    if (!beforeDrafts.has(draftId)) {
      diffs.push({
        code: 'DRAFT_UNEXPECTED',
        path: `$.drafts[${draftId}]`,
        message: `离线升级后出现未预期的草稿 "${draftId}"。`,
        after: { revision: afterDraft.revision, slots: afterDraft.slots.length },
      })
    }
  }

  const countSlots = (s: DeviceSnapshot) => s.drafts.reduce((sum, d) => sum + d.slots.length, 0)
  const countKeys = (s: DeviceSnapshot) => s.drafts.reduce((sum, d) => sum + d.pendingKeys.length, 0)

  const summary: UpgradeComparisonSummary = {
    partitionAlias: before.partitionAlias,
    beforePartitionAlias: before.partitionAlias,
    afterPartitionAlias: after.partitionAlias,
    beforeVersionCode: before.versionCode,
    afterVersionCode: after.versionCode,
    beforeDraftCount: before.drafts.length,
    afterDraftCount: after.drafts.length,
    beforeSlotCount: countSlots(before),
    afterSlotCount: countSlots(after),
    beforePendingKeyCount: countKeys(before),
    afterPendingKeyCount: countKeys(after),
  }

  return {
    status: diffs.length === 0 ? 'pass' : 'diff',
    ok: diffs.length === 0,
    exitCode: diffs.length === 0 ? 0 : 1,
    validationIssues: [],
    summary,
    diffs,
  }
}

export function formatDiffReport(report: UpgradeCheckReport): string {
  if (report.status === 'invalid') {
    const shown = report.validationIssues.slice(0, MAX_REPORT_LINES)
    const lines = [
      `N13 升级快照校验失败（共 ${report.validationIssues.length} 项错误，拒绝未知格式或非法快照，退出码 2）`,
      ...shown.map(
        (issue) => `  - [${issue.side}] ${issue.code} @ ${issue.path}: ${issue.message}`,
      ),
    ]
    if (report.validationIssues.length > MAX_REPORT_LINES) {
      lines.push(`  … 另有 ${report.validationIssues.length - MAX_REPORT_LINES} 项校验错误未展开`)
    }
    return lines.join('\n')
  }

  const { summary } = report
  const partitionLabel =
    summary.beforePartitionAlias === summary.afterPartitionAlias
      ? summary.partitionAlias
      : `${summary.beforePartitionAlias} -> ${summary.afterPartitionAlias}`
  const header =
    `N13 升级快照核对结果：${report.ok ? '通过（无差异）' : `发现 ${report.diffs.length} 项差异`}\n` +
    `  分区：${partitionLabel} | versionCode：${summary.beforeVersionCode} -> ${summary.afterVersionCode}\n` +
    `  草稿：${summary.beforeDraftCount} -> ${summary.afterDraftCount} | 原件槽：${summary.beforeSlotCount} -> ${summary.afterSlotCount} | 待发键：${summary.beforePendingKeyCount} -> ${summary.afterPendingKeyCount}`

  if (report.ok) {
    return header
  }

  const shown = report.diffs.slice(0, MAX_REPORT_LINES)
  const lines = [
    header,
    ...shown.map((diff) => `  - ${diff.code} @ ${diff.path}: ${diff.message}`),
  ]
  if (report.diffs.length > MAX_REPORT_LINES) {
    lines.push(`  … 另有 ${report.diffs.length - MAX_REPORT_LINES} 项差异未展开`)
  }
  return lines.join('\n')
}
