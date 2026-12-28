import type { CreateSource, Session } from '../../../../contracts/core.ts'
import {
  assertNotAborted,
  DEFAULT_CHUNK_BYTES,
  sha256Blob,
  type SliceableBlob,
} from './sha256.ts'

export const DEFAULT_PROMPT_BYTES = 26_214_400 // 25 MiB
export const DEFAULT_MAX_FILE_BYTES = 104_857_600 // 100 MiB
export const MAX_NAME_LENGTH = 255
export const MAX_LOCATOR_LENGTH = 4096
export const FALLBACK_MEDIA_TYPE = 'application/octet-stream'

const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export type BlobLikeFile = SliceableBlob & {
  readonly name: string
  readonly type: string
}

export type ManagedIntakeInput = {
  kind: 'managed'
  file: BlobLikeFile
  localFileId?: string | undefined
}

export type ExternalIntakeInput = {
  kind: 'external'
  locator: string
  device?: string | undefined
  title?: string | undefined
}

export type IntakeItemInput = ManagedIntakeInput | ExternalIntakeInput

export type IntakeLimits = Pick<Session, 'promptBytes' | 'maxFileBytes'> & {
  maxBatchFiles?: number | undefined
  maxBatchBytes?: number | undefined
}

export type ManagedLimitStatus = 'within_limit' | 'over_prompt_threshold' | 'over_hard_limit'

export type SlotIssueCode =
  | 'INVALID_FILE_NAME'
  | 'INVALID_LOCAL_FILE_ID'
  | 'DUPLICATE_LOCAL_FILE_ID'
  | 'INVALID_FILE_SIZE'
  | 'ZERO_BYTE_FILE'
  | 'OVER_PROMPT_THRESHOLD'
  | 'OVER_HARD_LIMIT'
  | 'INVALID_LOCATOR'
  | 'LOCATOR_TOO_LONG'
  | 'INVALID_DEVICE'
  | 'INVALID_TITLE'
  | 'BATCH_FILE_COUNT_EXCEEDED'
  | 'BATCH_TOTAL_BYTES_EXCEEDED'

export type SlotIssue = {
  code: SlotIssueCode
  severity: 'error' | 'warning'
  message: string
}

export type ManagedSlotDescriptor = {
  kind: 'managed'
  position: number
  localFileId: string
  name: string
  bytes: number
  mediaType: string
  mediaTypeInferred: boolean
  sha256: string | null
  zeroByte: boolean
  limitStatus: ManagedLimitStatus
  duplicateNamePositions: readonly number[]
  duplicateDigestPositions: readonly number[]
  issues: readonly SlotIssue[]
  readyForManagedUpload: boolean
}

export type ExternalSlotDescriptor = {
  kind: 'external'
  position: number
  locator: string
  device?: string | undefined
  title?: string | undefined
  bytesRead: 0
  issues: readonly SlotIssue[]
  readyForExternalCreate: boolean
}

export type IntakeSlotDescriptor = ManagedSlotDescriptor | ExternalSlotDescriptor

export type IntakeManifest = {
  slots: readonly IntakeSlotDescriptor[]
  managedCount: number
  externalCount: number
  totalManagedBytes: number
  hasPromptThresholdExceeded: boolean
  hasHardLimitExceeded: boolean
  hasBatchDuplicates: boolean
  batchIssues: readonly SlotIssue[]
  serverVerificationRequired: true
  crossAccountDedupPerformed: false
}

export type IntakeProgress = {
  slotIndex: number
  totalSlots: number
  slotBytesRead: number
  slotTotalBytes: number
}

export type BuildIntakeManifestOptions = {
  signal?: AbortSignal | undefined
  chunkBytes?: number | undefined
  hashOversized?: boolean | undefined
  onProgress?: ((progress: IntakeProgress) => void) | undefined
  createId?: (() => string) | undefined
}

export type ManagedCreateSource = Extract<CreateSource, { kind: 'managed' }>
export type ExternalCreateSource = Extract<CreateSource, { kind: 'external' }>

export function generateLocalFileId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    const candidate = globalThis.crypto.randomUUID().toLowerCase()
    if (UUID_V4_PATTERN.test(candidate)) {
      return candidate
    }
  }
  const bytes = new Uint8Array(16)
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes)
  } else {
    throw new Error('Secure random source unavailable for UUID v4 generation')
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export function isValidLocalFileId(value: string): boolean {
  return UUID_V4_PATTERN.test(value)
}

function validateLimits(limits: IntakeLimits): void {
  if (!Number.isSafeInteger(limits.promptBytes) || limits.promptBytes < 0) {
    throw new RangeError('promptBytes must be a non-negative safe integer')
  }
  if (!Number.isSafeInteger(limits.maxFileBytes) || limits.maxFileBytes < 1) {
    throw new RangeError('maxFileBytes must be a positive safe integer')
  }
  if (limits.promptBytes > limits.maxFileBytes) {
    throw new RangeError('promptBytes must not exceed maxFileBytes')
  }
  if (limits.maxBatchFiles !== undefined) {
    if (!Number.isSafeInteger(limits.maxBatchFiles) || limits.maxBatchFiles < 1) {
      throw new RangeError('maxBatchFiles must be a positive safe integer')
    }
  }
  if (limits.maxBatchBytes !== undefined) {
    if (!Number.isSafeInteger(limits.maxBatchBytes) || limits.maxBatchBytes < 0) {
      throw new RangeError('maxBatchBytes must be a non-negative safe integer')
    }
  }
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

// JSON Schema / K2 string length bounds count Unicode code points, not UTF-16 code units.
export function countCodePoints(value: string): number {
  let count = 0
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1
      }
    }
    count += 1
  }
  return count
}

// Reject NUL (U+0000) and unpaired UTF-16 surrogates, which PostgreSQL JSONB rejects.
export function findForbiddenUnicode(value: string): 'nul' | 'lone_surrogate' | null {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code === 0x0000) return 'nul'
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0
      if (next < 0xdc00 || next > 0xdfff) return 'lone_surrogate'
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return 'lone_surrogate'
    }
  }
  return null
}

function describeForbiddenUnicode(fieldLabel: string, kind: 'nul' | 'lone_surrogate'): string {
  return kind === 'nul'
    ? `${fieldLabel}不能包含空字符（U+0000），原值未改写。`
    : `${fieldLabel}包含无效的孤立代理码元，原值未改写。`
}

function resolveMediaType(rawType: string): { mediaType: string, inferred: boolean } {
  if (hasControlChars(rawType) || findForbiddenUnicode(rawType) !== null) {
    return { mediaType: FALLBACK_MEDIA_TYPE, inferred: true }
  }
  const trimmed = rawType.trim()
  const cpLen = countCodePoints(trimmed)
  if (cpLen >= 1 && cpLen <= MAX_NAME_LENGTH) {
    return { mediaType: trimmed, inferred: false }
  }
  return { mediaType: FALLBACK_MEDIA_TYPE, inferred: true }
}

// External location registration strictly reads zero file bytes, never truncates, and preserves intentional whitespace.
export function buildExternalSource(
  input: Omit<ExternalIntakeInput, 'kind'>,
): { ok: true, source: ExternalCreateSource } | { ok: false, issues: readonly SlotIssue[] } {
  const issues: SlotIssue[] = []
  const locator = input.locator

  if (locator.trim().length === 0) {
    issues.push({
      code: 'INVALID_LOCATOR',
      severity: 'error',
      message: '外部位置不能为空，请填写目录、文件名或位置说明。',
    })
  } else {
    const locatorForbidden = findForbiddenUnicode(locator)
    const locatorCodePoints = countCodePoints(locator)
    if (locatorForbidden !== null) {
      issues.push({
        code: 'INVALID_LOCATOR',
        severity: 'error',
        message: describeForbiddenUnicode('外部位置', locatorForbidden),
      })
    }
    if (locatorCodePoints > MAX_LOCATOR_LENGTH) {
      issues.push({
        code: 'LOCATOR_TOO_LONG',
        severity: 'error',
        message: `外部位置长度为 ${locatorCodePoints} 个 Unicode 码点，超过上限 ${MAX_LOCATOR_LENGTH}；系统不会自动截断。`,
      })
    }
  }

  let preservedDevice: string | undefined
  if (input.device !== undefined) {
    const deviceForbidden = findForbiddenUnicode(input.device)
    const deviceCodePoints = countCodePoints(input.device)
    if (input.device.trim().length === 0 || deviceCodePoints > MAX_NAME_LENGTH) {
      issues.push({
        code: 'INVALID_DEVICE',
        severity: 'error',
        message: `设备标识需为 1 至 ${MAX_NAME_LENGTH} 个非空 Unicode 字符。`,
      })
    } else if (deviceForbidden !== null) {
      issues.push({
        code: 'INVALID_DEVICE',
        severity: 'error',
        message: describeForbiddenUnicode('设备标识', deviceForbidden),
      })
    } else {
      preservedDevice = input.device
    }
  }

  let preservedTitle: string | undefined
  if (input.title !== undefined) {
    const titleForbidden = findForbiddenUnicode(input.title)
    const titleCodePoints = countCodePoints(input.title)
    if (input.title.trim().length === 0 || titleCodePoints > MAX_NAME_LENGTH) {
      issues.push({
        code: 'INVALID_TITLE',
        severity: 'error',
        message: `标题需为 1 至 ${MAX_NAME_LENGTH} 个非空 Unicode 字符。`,
      })
    } else if (titleForbidden !== null) {
      issues.push({
        code: 'INVALID_TITLE',
        severity: 'error',
        message: describeForbiddenUnicode('标题', titleForbidden),
      })
    } else {
      preservedTitle = input.title
    }
  }

  if (issues.length > 0) {
    return { ok: false, issues }
  }

  const source: ExternalCreateSource = {
    kind: 'external',
    locator,
    ...(preservedDevice !== undefined ? { device: preservedDevice } : {}),
    ...(preservedTitle !== undefined ? { title: preservedTitle } : {}),
  }
  return { ok: true, source }
}

export async function buildIntakeManifest(
  items: readonly IntakeItemInput[],
  limits: IntakeLimits = { promptBytes: DEFAULT_PROMPT_BYTES, maxFileBytes: DEFAULT_MAX_FILE_BYTES },
  options: BuildIntakeManifestOptions = {},
): Promise<IntakeManifest> {
  validateLimits(limits)
  assertNotAborted(options.signal)

  const createId = options.createId ?? generateLocalFileId
  const chunkBytes = options.chunkBytes ?? DEFAULT_CHUNK_BYTES
  const hashOversized = options.hashOversized ?? false

  const mutableSlots: IntakeSlotDescriptor[] = []
  const seenIds = new Set<string>()
  const nameToPositions = new Map<string, number[]>()
  const digestToPositions = new Map<string, number[]>()

  let managedCount = 0
  let externalCount = 0
  let totalManagedBytes = 0
  let eligibleManagedCount = 0
  let eligibleManagedBytes = 0
  let hasPromptThresholdExceeded = false
  let hasHardLimitExceeded = false

  for (let position = 0; position < items.length; position += 1) {
    assertNotAborted(options.signal)
    const entry = items[position]
    if (!entry) continue

    if (entry.kind === 'external') {
      // Strictly never touches any File or byte stream for external location entries.
      const check = buildExternalSource({
        locator: entry.locator,
        device: entry.device,
        title: entry.title,
      })
      externalCount += 1
      mutableSlots.push({
        kind: 'external',
        position,
        locator: entry.locator,
        device: entry.device,
        title: entry.title,
        bytesRead: 0,
        issues: check.ok ? [] : check.issues,
        readyForExternalCreate: check.ok,
      })
      options.onProgress?.({
        slotIndex: position,
        totalSlots: items.length,
        slotBytesRead: 0,
        slotTotalBytes: 0,
      })
      continue
    }

    managedCount += 1
    const file = entry.file
    const issues: SlotIssue[] = []
    const localFileId = entry.localFileId ?? createId()

    if (!isValidLocalFileId(localFileId)) {
      issues.push({
        code: 'INVALID_LOCAL_FILE_ID',
        severity: 'error',
        message: '本地文件槽标识必须为标准 UUID v4。',
      })
    } else if (seenIds.has(localFileId)) {
      issues.push({
        code: 'DUPLICATE_LOCAL_FILE_ID',
        severity: 'error',
        message: '同一批次中存在重复的本地文件槽标识。',
      })
    } else {
      seenIds.add(localFileId)
    }

    const name = file.name
    const nameForbidden = findForbiddenUnicode(name)
    const nameCodePoints = countCodePoints(name)
    if (name.trim().length === 0 || nameCodePoints > MAX_NAME_LENGTH) {
      issues.push({
        code: 'INVALID_FILE_NAME',
        severity: 'error',
        message: `文件名需为 1 至 ${MAX_NAME_LENGTH} 个非空 Unicode 字符。`,
      })
    }
    if (nameForbidden !== null) {
      issues.push({
        code: 'INVALID_FILE_NAME',
        severity: 'error',
        message: describeForbiddenUnicode('文件名', nameForbidden),
      })
    }

    const bytes = file.size
    const validSize = Number.isSafeInteger(bytes) && bytes >= 0
    if (!validSize) {
      issues.push({
        code: 'INVALID_FILE_SIZE',
        severity: 'error',
        message: '文件字节数无效，无法纳入托管上传。',
      })
    } else if (totalManagedBytes <= Number.MAX_SAFE_INTEGER - bytes) {
      totalManagedBytes += bytes
    } else {
      totalManagedBytes = Number.MAX_SAFE_INTEGER
    }

    const zeroByte = validSize && bytes === 0
    if (zeroByte) {
      issues.push({
        code: 'ZERO_BYTE_FILE',
        severity: 'warning',
        message: '该文件为空文件（0 字节），请确认是否为预期原件。',
      })
    }

    let limitStatus: ManagedLimitStatus = 'within_limit'
    if (validSize && bytes > limits.maxFileBytes) {
      limitStatus = 'over_hard_limit'
      hasHardLimitExceeded = true
      issues.push({
        code: 'OVER_HARD_LIMIT',
        severity: 'error',
        message: `文件大小超过托管上限（${limits.maxFileBytes} 字节），不可托管上传；可改为仅登记外部位置。`,
      })
    } else if (validSize && bytes > limits.promptBytes) {
      limitStatus = 'over_prompt_threshold'
      hasPromptThresholdExceeded = true
      issues.push({
        code: 'OVER_PROMPT_THRESHOLD',
        severity: 'warning',
        message: `文件大小超过自动托管提示阈值（${limits.promptBytes} 字节），请确认继续托管或改为仅登记位置。`,
      })
    }

    const { mediaType, inferred: mediaTypeInferred } = resolveMediaType(file.type)

    let sha256: string | null = null
    if (validSize && (limitStatus !== 'over_hard_limit' || hashOversized)) {
      const result = await sha256Blob(file, {
        chunkBytes,
        signal: options.signal,
        onBytesRead: (slotBytesRead, slotTotalBytes) => {
          options.onProgress?.({
            slotIndex: position,
            totalSlots: items.length,
            slotBytesRead,
            slotTotalBytes,
          })
        },
      })
      sha256 = result.sha256
    } else {
      options.onProgress?.({
        slotIndex: position,
        totalSlots: items.length,
        slotBytesRead: 0,
        slotTotalBytes: validSize ? bytes : 0,
      })
    }

    if (name.length > 0) {
      const list = nameToPositions.get(name) ?? []
      list.push(position)
      nameToPositions.set(name, list)
    }

    if (sha256 !== null) {
      const list = digestToPositions.get(sha256) ?? []
      list.push(position)
      digestToPositions.set(sha256, list)
    }

    const hasBlockingError = issues.some((issue) => issue.severity === 'error')
    const readyForManagedUpload = !hasBlockingError && sha256 !== null
    if (readyForManagedUpload) {
      eligibleManagedCount += 1
      if (eligibleManagedBytes <= Number.MAX_SAFE_INTEGER - bytes) {
        eligibleManagedBytes += bytes
      } else {
        eligibleManagedBytes = Number.MAX_SAFE_INTEGER
      }
    }
    mutableSlots.push({
      kind: 'managed',
      position,
      localFileId,
      name,
      bytes: validSize ? bytes : 0,
      mediaType,
      mediaTypeInferred,
      sha256,
      zeroByte,
      limitStatus,
      duplicateNamePositions: [],
      duplicateDigestPositions: [],
      issues,
      readyForManagedUpload,
    })
  }

  assertNotAborted(options.signal)

  let hasBatchDuplicates = false
  const finalizedSlots: IntakeSlotDescriptor[] = mutableSlots.map((slot) => {
    if (slot.kind !== 'managed') return slot

    const sameName = (nameToPositions.get(slot.name) ?? []).filter((p) => p !== slot.position)
    const sameDigest =
      slot.sha256 !== null
        ? (digestToPositions.get(slot.sha256) ?? []).filter((p) => p !== slot.position)
        : []

    if (sameDigest.length > 0) {
      hasBatchDuplicates = true
    }

    return {
      ...slot,
      duplicateNamePositions: sameName,
      duplicateDigestPositions: sameDigest,
    }
  })

  const batchIssues: SlotIssue[] = []
  if (limits.maxBatchFiles !== undefined && eligibleManagedCount > limits.maxBatchFiles) {
    batchIssues.push({
      code: 'BATCH_FILE_COUNT_EXCEEDED',
      severity: 'error',
      message: `单批可托管文件数（${eligibleManagedCount}）超过上限（${limits.maxBatchFiles}）。`,
    })
  }
  if (limits.maxBatchBytes !== undefined && eligibleManagedBytes > limits.maxBatchBytes) {
    batchIssues.push({
      code: 'BATCH_TOTAL_BYTES_EXCEEDED',
      severity: 'error',
      message: `单批可托管总大小（${eligibleManagedBytes} 字节）超过上限（${limits.maxBatchBytes} 字节）。`,
    })
  }

  return {
    slots: finalizedSlots,
    managedCount,
    externalCount,
    totalManagedBytes,
    hasPromptThresholdExceeded,
    hasHardLimitExceeded,
    hasBatchDuplicates,
    batchIssues,
    serverVerificationRequired: true,
    crossAccountDedupPerformed: false,
  }
}

export type ToCreateSourcesOptions = {
  title?: string | undefined
  allowPromptedFiles?: boolean | undefined
}

export type CreateSourcesPlan = {
  managed: ManagedCreateSource | null
  externals: ExternalCreateSource[]
  blockedPositions: number[]
  awaitingPromptConfirmationPositions: number[]
}

export function toCreateSources(
  manifest: IntakeManifest,
  options: ToCreateSourcesOptions = {},
): CreateSourcesPlan {
  const allowPromptedFiles = options.allowPromptedFiles ?? false
  const managedFiles: ManagedCreateSource['files'] = []
  const externals: ExternalCreateSource[] = []
  const blockedPositions: number[] = []
  const awaitingPromptConfirmationPositions: number[] = []

  const hasBatchError = manifest.batchIssues.some((issue) => issue.severity === 'error')

  for (const slot of manifest.slots) {
    if (slot.kind === 'external') {
      const built = buildExternalSource({
        locator: slot.locator,
        device: slot.device,
        title: slot.title,
      })
      if (built.ok) {
        externals.push(built.source)
      } else {
        blockedPositions.push(slot.position)
      }
      continue
    }

    if (hasBatchError || !slot.readyForManagedUpload || slot.sha256 === null) {
      blockedPositions.push(slot.position)
      continue
    }

    if (slot.limitStatus === 'over_prompt_threshold' && !allowPromptedFiles) {
      awaitingPromptConfirmationPositions.push(slot.position)
      continue
    }

    managedFiles.push({
      localFileId: slot.localFileId,
      name: slot.name,
      bytes: slot.bytes,
      sha256: slot.sha256,
      mediaType: slot.mediaType,
    })
  }

  let preservedTitle: string | undefined
  if (options.title !== undefined) {
    const titleForbidden = findForbiddenUnicode(options.title)
    const titleCodePoints = countCodePoints(options.title)
    if (options.title.trim().length === 0 || titleCodePoints > MAX_NAME_LENGTH) {
      throw new RangeError(
        `Invalid source title: must be 1..${MAX_NAME_LENGTH} non-empty Unicode code points`,
      )
    }
    if (titleForbidden !== null) {
      throw new RangeError(describeForbiddenUnicode('标题', titleForbidden))
    }
    preservedTitle = options.title
  }

  const managed: ManagedCreateSource | null =
    managedFiles.length > 0
      ? {
          kind: 'managed',
          files: managedFiles,
          ...(preservedTitle !== undefined ? { title: preservedTitle } : {}),
        }
      : null

  return {
    managed,
    externals,
    blockedPositions,
    awaitingPromptConfirmationPositions,
  }
}
