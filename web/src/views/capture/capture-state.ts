import { captureTimestamp } from './capture-time.ts'
import type {
  CaptureDraftState,
  CaptureEntryOrigin,
  CaptureExternalItem,
  CaptureFileItem,
  CaptureItem,
  CaptureLimits,
  CaptureLimitStatus,
  CaptureSubmissionPayload,
  CaptureUploadDecision,
  ExternalSubmissionEntry,
  ManagedSubmissionEntry,
} from './types.ts'

export const DEFAULT_CAPTURE_LIMITS: CaptureLimits = {
  promptBytes: 26_214_400, // 25 MiB
  maxFileBytes: 104_857_600, // 100 MiB
}

export const MAX_EXTERNAL_LOCATOR_LENGTH = 4096
export const MAX_EXTERNAL_NOTE_LENGTH = 4096
export const MAX_DEVICE_LENGTH = 255
export const FALLBACK_MEDIA_TYPE = 'application/octet-stream'

let fallbackSeq = 0

export function createItemId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID()
  }
  fallbackSeq += 1
  return `capture-item-${Date.now()}-${fallbackSeq}`
}

// JSON Schema / K2 string limits count Unicode code points, not UTF-16 code units.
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

export function validateCaptureLimits(limits: CaptureLimits): CaptureLimits {
  if (!Number.isSafeInteger(limits.promptBytes) || limits.promptBytes < 0) {
    throw new RangeError('promptBytes must be a non-negative safe integer')
  }
  if (!Number.isSafeInteger(limits.maxFileBytes) || limits.maxFileBytes < 1) {
    throw new RangeError('maxFileBytes must be a positive safe integer')
  }
  if (limits.promptBytes > limits.maxFileBytes) {
    throw new RangeError('promptBytes must not exceed maxFileBytes')
  }
  return limits
}

export function classifyFileSize(bytes: number, limits: CaptureLimits): CaptureLimitStatus {
  const checked = validateCaptureLimits(limits)
  if (!Number.isSafeInteger(bytes) || bytes < 0) return 'over_hard_limit'
  if (bytes > checked.maxFileBytes) return 'over_hard_limit'
  if (bytes > checked.promptBytes) return 'over_prompt_threshold'
  return 'within_limit'
}

export function initialDecisionForStatus(status: CaptureLimitStatus): CaptureUploadDecision {
  switch (status) {
    case 'within_limit':
      return 'managed'
    case 'over_prompt_threshold':
      return 'awaiting_prompt_confirmation'
    case 'over_hard_limit':
      return 'blocked_hard_limit'
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${Math.trunc(bytes)} B`
  const kib = bytes / 1024
  if (kib < 1024) return `${kib.toFixed(1)} KiB`
  const mib = kib / 1024
  if (mib < 1024) return `${mib.toFixed(2)} MiB`
  return `${(mib / 1024).toFixed(2)} GiB`
}

export function formatBytesWithExact(bytes: number): string {
  const human = formatBytes(bytes)
  if (!Number.isFinite(bytes) || bytes < 1024) return human
  return `${human}（${Math.trunc(bytes).toLocaleString('en-US')} 字节）`
}

export function createFileItem(
  file: File,
  origin: CaptureEntryOrigin,
  limits: CaptureLimits,
  idFactory: () => string = createItemId,
): CaptureFileItem {
  const limitStatus = classifyFileSize(file.size, limits)
  return {
    id: idFactory(),
    kind: 'file',
    file,
    name: file.name,
    bytes: file.size,
    mediaType: file.type.trim() || FALLBACK_MEDIA_TYPE,
    origin,
    limitStatus,
    uploadDecision: initialDecisionForStatus(limitStatus),
    externalFallbackLocator: limitStatus === 'within_limit' ? undefined : file.name,
  }
}

export function appendFileItems(
  items: readonly CaptureItem[],
  files: readonly File[],
  origin: CaptureEntryOrigin,
  limits: CaptureLimits,
  idFactory: () => string = createItemId,
): CaptureItem[] {
  if (files.length === 0) return [...items]
  const added = files.map((file) => createFileItem(file, origin, limits, idFactory))
  return [...items, ...added]
}

export function reorderItems(
  items: readonly CaptureItem[],
  fromIndex: number,
  toIndex: number,
): CaptureItem[] {
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= items.length ||
    toIndex >= items.length ||
    fromIndex === toIndex
  ) {
    return [...items]
  }
  const next = [...items]
  const [moved] = next.splice(fromIndex, 1)
  if (!moved) return [...items]
  next.splice(toIndex, 0, moved)
  return next
}

export function replaceFileItem(
  items: readonly CaptureItem[],
  targetId: string,
  replacement: File | null | undefined,
  origin: CaptureEntryOrigin,
  limits: CaptureLimits,
): CaptureItem[] {
  if (!replacement) return [...items]
  return items.map((item) => {
    if (item.id !== targetId || item.kind !== 'file') return item
    const limitStatus = classifyFileSize(replacement.size, limits)
    return {
      ...item,
      file: replacement,
      captureTime: undefined,
      name: replacement.name,
      bytes: replacement.size,
      mediaType: replacement.type.trim() || FALLBACK_MEDIA_TYPE,
      origin,
      limitStatus,
      uploadDecision: initialDecisionForStatus(limitStatus),
      externalFallbackLocator: limitStatus === 'within_limit' ? undefined : replacement.name,
    }
  })
}

export function removeCaptureItem(items: readonly CaptureItem[], targetId: string): CaptureItem[] {
  return items.filter((item) => item.id !== targetId)
}

export function updateFileDecision(
  items: readonly CaptureItem[],
  targetId: string,
  decision: CaptureUploadDecision,
  fallbackLocator?: string | undefined,
  confirmedPromptBytes?: number | undefined,
): CaptureItem[] {
  return items.map((item) => {
    if (item.id !== targetId || item.kind !== 'file') return item
    if (decision === 'switch_to_external' && item.captureTime !== undefined) return item
    if (item.limitStatus === 'over_hard_limit' && decision === 'managed') {
      return item
    }
    return {
      ...item,
      uploadDecision: decision,
      confirmedPromptBytes:
        decision === 'managed' && confirmedPromptBytes !== undefined
          ? confirmedPromptBytes
          : decision === 'managed'
            ? item.confirmedPromptBytes
            : undefined,
      externalFallbackLocator:
        fallbackLocator !== undefined ? fallbackLocator : item.externalFallbackLocator,
    }
  })
}

// Re-evaluates existing items dynamically whenever limits tighten or change,
// preserving exact File references, order, and user fallback locators.
export function reconcileItemsWithLimits(
  items: readonly CaptureItem[],
  limits: CaptureLimits,
): CaptureItem[] {
  const checked = validateCaptureLimits(limits)
  return items.map((item) => {
    if (item.kind !== 'file') return item
    const currentBytes =
      Number.isFinite(item.bytes) && item.bytes >= 0
        ? Math.max(item.bytes, item.file.size)
        : item.file.size
    const currentStatus = classifyFileSize(currentBytes, checked)
    let nextDecision: CaptureUploadDecision = item.uploadDecision
    let nextConfirmed = item.confirmedPromptBytes

    if (item.uploadDecision === 'switch_to_external') {
      nextDecision = 'switch_to_external'
      nextConfirmed = undefined
    } else if (currentStatus === 'over_hard_limit') {
      nextDecision = 'blocked_hard_limit'
      nextConfirmed = undefined
    } else if (currentStatus === 'over_prompt_threshold') {
      const stillConfirmed =
        item.uploadDecision === 'managed' &&
        item.limitStatus === 'over_prompt_threshold' &&
        (item.confirmedPromptBytes === undefined ||
          item.confirmedPromptBytes <= checked.promptBytes)
      nextDecision = stillConfirmed ? 'managed' : 'awaiting_prompt_confirmation'
      if (!stillConfirmed) nextConfirmed = undefined
    } else {
      nextDecision = 'managed'
      nextConfirmed = undefined
    }

    const fallbackLocator =
      item.externalFallbackLocator !== undefined
        ? item.externalFallbackLocator
        : currentStatus === 'within_limit'
          ? undefined
          : item.name

    return {
      ...item,
      bytes: currentBytes,
      limitStatus: currentStatus,
      uploadDecision: nextDecision,
      confirmedPromptBytes: nextConfirmed,
      externalFallbackLocator: fallbackLocator,
    }
  })
}

export type ExternalValidationResult =
  | { ok: true, locator: string, device?: string | undefined, note?: string | undefined }
  | { ok: false, field: 'locator' | 'device' | 'note', error: string }

export function validateExternalInput(input: {
  locator: string
  device?: string | undefined
  note?: string | undefined
}): ExternalValidationResult {
  const rawLocator = input.locator
  if (rawLocator.trim().length === 0) {
    return { ok: false, field: 'locator', error: '请填写外部文件位置（例如目录或文件名），不能留空。' }
  }
  const locatorBadChar = findForbiddenUnicode(rawLocator)
  if (locatorBadChar !== null) {
    return {
      ok: false,
      field: 'locator',
      error:
        locatorBadChar === 'nul'
          ? '外部位置不能包含空字符（U+0000）。'
          : '外部位置包含无效的孤立代理码元，无法安全序列化。',
    }
  }
  const locatorCodePoints = countCodePoints(rawLocator)
  if (locatorCodePoints > MAX_EXTERNAL_LOCATOR_LENGTH) {
    return {
      ok: false,
      field: 'locator',
      error: `位置长度为 ${locatorCodePoints} 个字符，超过上限 ${MAX_EXTERNAL_LOCATOR_LENGTH} 字符；系统不会自动截断，请精简后再登记。`,
    }
  }

  let preservedDevice: string | undefined
  if (input.device !== undefined && input.device.trim().length > 0) {
    const deviceBadChar = findForbiddenUnicode(input.device)
    if (deviceBadChar !== null) {
      return {
        ok: false,
        field: 'device',
        error:
          deviceBadChar === 'nul'
            ? '设备名称不能包含空字符（U+0000）。'
            : '设备名称包含无效的孤立代理码元。',
      }
    }
    if (countCodePoints(input.device) > MAX_DEVICE_LENGTH) {
      return {
        ok: false,
        field: 'device',
        error: `设备名称不能超过 ${MAX_DEVICE_LENGTH} 个字符。`,
      }
    }
    preservedDevice = input.device
  }

  let preservedNote: string | undefined
  if (input.note !== undefined && input.note.trim().length > 0) {
    const noteBadChar = findForbiddenUnicode(input.note)
    if (noteBadChar !== null) {
      return {
        ok: false,
        field: 'note',
        error:
          noteBadChar === 'nul'
            ? '补充说明不能包含空字符（U+0000）。'
            : '补充说明包含无效的孤立代理码元。',
      }
    }
    const noteCodePoints = countCodePoints(input.note)
    if (noteCodePoints > MAX_EXTERNAL_NOTE_LENGTH) {
      return {
        ok: false,
        field: 'note',
        error: `补充说明长度为 ${noteCodePoints} 个字符，超过上限 ${MAX_EXTERNAL_NOTE_LENGTH} 字符；系统不会自动截断。`,
      }
    }
    preservedNote = input.note
  }

  // Only trim to check empty; preserve exact locator string without altering intentional whitespace.
  return {
    ok: true,
    locator: rawLocator,
    ...(preservedDevice !== undefined ? { device: preservedDevice } : {}),
    ...(preservedNote !== undefined ? { note: preservedNote } : {}),
  }
}

export function appendExternalItem(
  items: readonly CaptureItem[],
  input: { locator: string, device?: string | undefined, note?: string | undefined },
  idFactory: () => string = createItemId,
):
  | { ok: true, items: CaptureItem[], added: CaptureExternalItem }
  | { ok: false, field: 'locator' | 'device' | 'note', error: string } {
  const checked = validateExternalInput(input)
  if (!checked.ok) return checked
  const added: CaptureExternalItem = {
    id: idFactory(),
    kind: 'external',
    locator: checked.locator,
    ...(checked.device !== undefined ? { device: checked.device } : {}),
    ...(checked.note !== undefined ? { note: checked.note } : {}),
  }
  return { ok: true, items: [...items, added], added }
}

export function countDuplicateFileNames(items: readonly CaptureItem[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const item of items) {
    if (item.kind !== 'file') continue
    counts.set(item.name, (counts.get(item.name) ?? 0) + 1)
  }
  return counts
}

export function buildSubmissionPayload(
  draft: CaptureDraftState,
  limits?: CaptureLimits | undefined,
): CaptureSubmissionPayload {
  const managedFiles: ManagedSubmissionEntry[] = []
  const externalRefs: ExternalSubmissionEntry[] = []
  const awaitingPromptIds: string[] = []
  const blockedHardLimitIds: string[] = []
  const invalidExternalFallbackIds: string[] = []
  const invalidTextReason = findForbiddenUnicode(draft.text)

  const effectiveItems = limits ? reconcileItemsWithLimits(draft.items, limits) : draft.items

  effectiveItems.forEach((item, position) => {
    if (item.kind === 'external') {
      const checked = validateExternalInput({
        locator: item.locator,
        device: item.device,
        note: item.note,
      })
      if (checked.ok) {
        externalRefs.push({
          id: item.id,
          position,
          locator: checked.locator,
          ...(checked.device !== undefined ? { device: checked.device } : {}),
          ...(checked.note !== undefined ? { note: checked.note } : {}),
          fromOversizedFile: false,
        })
      } else {
        invalidExternalFallbackIds.push(item.id)
      }
      return
    }

    if (item.uploadDecision === 'switch_to_external') {
      const rawFallback = item.externalFallbackLocator ?? ''
      const checked = validateExternalInput({ locator: rawFallback })
      if (checked.ok) {
        externalRefs.push({
          id: item.id,
          position,
          locator: checked.locator,
          fromOversizedFile: true,
        })
      } else {
        invalidExternalFallbackIds.push(item.id)
      }
      return
    }

    if (item.limitStatus === 'over_hard_limit' || item.uploadDecision === 'blocked_hard_limit') {
      blockedHardLimitIds.push(item.id)
      return
    }

    if (item.uploadDecision === 'awaiting_prompt_confirmation') {
      awaitingPromptIds.push(item.id)
      return
    }

    if (
      item.name.trim().length === 0 ||
      countCodePoints(item.name) > MAX_DEVICE_LENGTH ||
      findForbiddenUnicode(item.name) !== null
    ) {
      blockedHardLimitIds.push(item.id)
      return
    }

    const capturedAt = captureTimestamp(item.captureTime)
    managedFiles.push({
      id: item.id,
      position,
      file: item.file,
      name: item.name,
      bytes: item.bytes,
      mediaType: item.mediaType,
      ...(capturedAt !== undefined && { capturedAt }),
      origin: item.origin,
    })
  })

  return {
    text: draft.text,
    managedFiles,
    externalRefs,
    awaitingPromptIds,
    blockedHardLimitIds,
    invalidExternalFallbackIds,
    invalidTextReason,
  }
}
