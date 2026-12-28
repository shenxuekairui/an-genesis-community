import type {
  ActiveReferenceItem,
  ActiveReferenceKind,
  BackupJobStatus,
  DeleteActionKind,
  DeleteImpactPreview,
  LocalUnsyncedItemKind,
  RecoveryJobState,
  RestoreJobResult,
  RestorePackageCounts,
  RestoreValidationResult,
  TrashItem,
  TrashItemKind,
} from './types.ts'

export const SUPPORTED_BACKUP_FORMATS: ReadonlySet<string> = new Set(['eln-backup/1'])

export const DEFAULT_BACKUP_INCLUDED_CATEGORIES: readonly string[] = [
  '记录正文、结构化字段定义、模板版本与完整修订链',
  '原件来源版本、托管附件原始字节与完整性校验清单',
  '工作流执行历史、普通目录与跨条目关联关系',
  '外部文件位置引用清单（仅登记位置与状态元数据，不含外部原文件字节）',
]

export const DEFAULT_BACKUP_EXCLUDED_CATEGORIES: readonly string[] = [
  '账号登录凭据、口令哈希与重置令牌',
  '一次性邀请链接与未领取邀请令牌',
  '活跃设备会话与防伪令牌',
  '临时下载令牌与短时签名链接',
  '部署方模型服务密钥与运维凭据',
  '待运行后台任务队列与本机离线缓存',
]

export const PERMANENT_PURGE_BOUNDARY_NOTICE =
  '已导出的离线文件与历史备份不会因本次永久删除而自动销毁。'

export const PERMANENT_PURGE_CONFIRM_LABEL =
  '我已了解永久删除无法恢复，且不影响已生成的历史备份与导出文件'

export const HANDOFF_REJECTED_MESSAGE =
  '交接包（eln-handoff）不可作为空间恢复包导入，请选择私有备份包（eln-backup/1）。'

export const RESTORE_UNCHANGED_NOTICE = '校验未通过，目标空间数据保持不变。'

export const RESTORE_SECURITY_BOUNDARY_NOTICE =
  '旧账号会话、邀请与凭据不会被恢复；全部外链将在恢复后标为待复核。'

export const LOCAL_UNSYNCED_GAP_WARNING =
  '以下本机未传项不会包含在本次云端备份中，如需一并备份请先完成同步。'

const SAFE_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/
const SAFE_FORMAT_VERSION_RE = /^[a-z0-9][a-z0-9._-]{0,31}\/[0-9]{1,6}$/i
const HANDOFF_FORMAT_RE = /^eln-handoff(?:\/|$)/i
const METHOD_FORMAT_RE = /^eln-method(?:\/|$)/i

export type RecoveryErrorCode =
  | 'TARGET_NOT_EMPTY'
  | 'BACKUP_INVALID'
  | 'FORMAT_UNSUPPORTED'
  | 'HANDOFF_PACKAGE_REJECTED'
  | 'METHOD_PACKAGE_REJECTED'
  | 'ZIP_PACKAGE_REJECTED'
  | 'ATTACHMENT_MISSING'
  | 'ACTIVE_REFERENCES_BLOCKED'
  | 'FORBIDDEN'
  | 'SESSION_EXPIRED'
  | 'STALE_SESSION'
  | 'NOT_FOUND'
  | 'INVALID_INPUT'
  | 'OPERATION_REUSED'
  | 'QUOTA_EXCEEDED'
  | 'FILE_TOO_LARGE'
  | 'RATE_LIMITED'
  | 'NETWORK_INTERRUPTED'
  | 'TEMPORARY_FAILURE'
  | 'UNKNOWN_FAILURE'

const RECOVERY_ERROR_MESSAGES: Readonly<Record<RecoveryErrorCode, string>> = {
  TARGET_NOT_EMPTY:
    '目标空间并非空空间，恢复仅允许在已认证的空空间执行，目标空间数据保持不变。',
  BACKUP_INVALID:
    '备份包校验失败或文件已损坏，已阻止写入，目标空间数据保持不变。',
  FORMAT_UNSUPPORTED:
    '当前备份包格式版本不受支持（仅支持 eln-backup/1），已阻止恢复，目标空间数据保持不变。',
  HANDOFF_PACKAGE_REJECTED: HANDOFF_REJECTED_MESSAGE,
  METHOD_PACKAGE_REJECTED: '方法模板包不能用于恢复空间。请选择私有备份包。',
  ZIP_PACKAGE_REJECTED: '无法从 ZIP 压缩包恢复空间。请选择私有备份包。',
  ATTACHMENT_MISSING:
    '存在缺失或无法读取的托管附件，请先核对缺失清单后再重试。',
  ACTIVE_REFERENCES_BLOCKED:
    '目标条目仍存在活动引用，必须先解除相关引用后再移入回收站或永久删除。',
  FORBIDDEN:
    '当前账号无权在此空间执行该操作，请确认已登录所属私有空间账号。',
  SESSION_EXPIRED:
    '当前登录会话已失效，操作已暂停，请重新登录原账号后再试。',
  STALE_SESSION:
    '当前会话状态已过期或账号空间已切换，请刷新确认当前空间后再重试。',
  NOT_FOUND:
    '未找到对应的回收站条目、备份任务或恢复预检记录，可能已被处理或已过期。',
  INVALID_INPUT:
    '提交的参数或文件不符合校验要求，请核对后重试。',
  OPERATION_REUSED:
    '该操作标识已被先前请求使用，请重新发起操作以获取新请求状态。',
  QUOTA_EXCEEDED:
    '目标空间或服务端存储余量不足，操作未能完成，原有数据保持不变。',
  FILE_TOO_LARGE:
    '所选备份包超出允许大小限制，请确认文件完整后重试。',
  RATE_LIMITED:
    '当前操作过于频繁，请稍候片刻后再试。',
  NETWORK_INTERRUPTED:
    '网络连接中断，操作结果未知；原有数据未被覆盖，恢复联网后请核实状态再重试。',
  TEMPORARY_FAILURE:
    '服务端暂时不可用，操作未能完成，请稍后重试。',
  UNKNOWN_FAILURE:
    '操作未能完成，未确认写入任何变更，请稍后重试。',
}

const VALIDATION_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  ...RECOVERY_ERROR_MESSAGES,
  CHECKSUM_MISMATCH: '备份包内文件完整性摘要（SHA-256）不匹配，疑似损坏或传输不完整。',
  PATH_TRAVERSAL: '备份包包含非法相对路径，已出于安全原因拒绝导入。',
  DUPLICATE_ENTRY: '备份包内存在重名冲突条目，无法安全恢复。',
  BROKEN_REFERENCE: '备份包内对象与附件引用关系不闭合，无法保持数据一致。',
  MANIFEST_MISSING: '备份包缺少有效清单文件（manifest），无法验证完整性。',
  INVALID_ARCHIVE: '所选文件不是有效的压缩备份包格式或无法完整解压。',
  SIZE_LIMIT_EXCEEDED: '备份包解压总量超出安全限制，已中止预检。',
}

const VALIDATION_WARNING_MESSAGES: Readonly<Record<string, string>> = {
  EXTERNAL_FILES_NEED_REVIEW: '备份包包含外部位置引用，恢复完成后全部外链将标记为“待复核”。',
  OPERATOR_REMAPPED: '备份中的历史操作者标识将映射为目标空间内的历史归属记录，不会恢复旧账号会话。',
  INDEX_REBUILD_REQUIRED: '恢复提交后将自动重建目标空间搜索索引与关联视图。',
  UNSYNCED_ITEMS_NOT_INCLUDED: '仅还原备份时已同步至云端的数据，其他设备未同步草稿不会出现在备份包中。',
}

const GENERIC_VALIDATION_ERROR_MESSAGE =
  '备份包完整性、路径或引用关系未通过校验，已阻止恢复，目标空间数据保持不变。'

const GENERIC_VALIDATION_WARNING_MESSAGE =
  '预检提示：恢复完成后请核对导入数量统计及待复核外部文件清单。'

export type RestorePreflightEvaluation = {
  canRestore: boolean
  blockingReasons: readonly string[]
  isHandoffPackage: boolean
  isUnsupportedFormat: boolean
  isTargetNotEmpty: boolean
  isInvalidBackup: boolean
  sanitizedErrors: readonly string[]
  sanitizedWarnings: readonly string[]
}

export type RestorePackageMatchResult = {
  matches: boolean
  nameMismatch: boolean
  sizeMismatch: boolean
  reasons: readonly string[]
}

export function evaluateRestorePackageMatch(
  validation: RestoreValidationResult | null | undefined,
  selectedFile: { readonly name: string, readonly size: number } | null | undefined,
): RestorePackageMatchResult {
  if (!validation || typeof validation !== 'object' || !selectedFile) {
    return { matches: true, nameMismatch: false, sizeMismatch: false, reasons: [] }
  }

  const reasons: string[] = []
  let nameMismatch = false
  let sizeMismatch = false

  if (validation.packageName !== undefined) {
    if (typeof validation.packageName !== 'string' || validation.packageName !== selectedFile.name) {
      nameMismatch = true
      reasons.push(
        '预检回执中的备份包名称与当前所选文件不一致，已阻止恢复，请重新对当前文件执行预检校验。',
      )
    }
  }

  if (validation.packageBytes !== undefined) {
    if (
      typeof validation.packageBytes !== 'number' ||
      !Number.isSafeInteger(validation.packageBytes) ||
      validation.packageBytes < 0 ||
      validation.packageBytes !== selectedFile.size
    ) {
      sizeMismatch = true
      reasons.push(
        '预检回执中的备份包字节大小与当前所选文件不一致，已阻止恢复，请重新对当前文件执行预检校验。',
      )
    }
  }

  return {
    matches: !nameMismatch && !sizeMismatch,
    nameMismatch,
    sizeMismatch,
    reasons,
  }
}

export function buildRecoveryIdentity(recoveryKey: string | number | undefined): string {
  return JSON.stringify([
    typeof recoveryKey,
    Object.is(recoveryKey, -0) ? '-0' : String(recoveryKey),
  ])
}

function serializeSignatureValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === undefined) return { $undef: true }
  if (value === null) return null
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return { $num: 'NaN' }
    if (Object.is(value, -0)) return { $num: '-0' }
    if (!Number.isFinite(value)) return { $num: value > 0 ? 'Infinity' : '-Infinity' }
    return value
  }
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value !== 'object') return { $other: typeof value }
  if (seen.has(value)) return { $cycle: true }
  seen.add(value)
  if (Array.isArray(value)) {
    return value.map((entry) => serializeSignatureValue(entry, seen))
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).sort()
  const out: Record<string, unknown> = {}
  for (const key of keys) {
    out[key] = serializeSignatureValue(obj[key], seen)
  }
  return out
}

function serializeActiveReferences(
  refs: readonly ActiveReferenceItem[] | undefined,
): unknown {
  if (!Array.isArray(refs)) return serializeSignatureValue(refs)
  return refs.map((ref) =>
    ref && typeof ref === 'object'
      ? [
          serializeSignatureValue(ref.id),
          serializeSignatureValue(ref.kind),
          serializeSignatureValue(ref.label),
          serializeSignatureValue(ref.code),
          serializeSignatureValue(ref.relation),
        ]
      : serializeSignatureValue(ref),
  )
}

export function buildTrashPurgeBindingSignature(item: TrashItem): string {
  return JSON.stringify([
    serializeSignatureValue(item.id),
    serializeSignatureValue(item.kind),
    serializeSignatureValue(item.label),
    serializeSignatureValue(item.code),
    serializeSignatureValue(item.deletedAt),
    serializeSignatureValue(item.expiresAt),
    serializeSignatureValue(item.preservedLinkCount),
    serializeSignatureValue(item.preservedLinksSummary),
    serializeSignatureValue(item.activeReferenceCount),
    serializeActiveReferences(item.activeReferences),
    serializeSignatureValue(item.canRestore),
    serializeSignatureValue(item.canPurge),
  ])
}

export function buildDeleteImpactBindingSignature(impact: DeleteImpactPreview): string {
  return JSON.stringify([
    serializeSignatureValue(impact.targetId),
    serializeSignatureValue(impact.targetKind),
    serializeSignatureValue(impact.targetLabel),
    serializeSignatureValue(impact.targetCode),
    serializeSignatureValue(impact.proposedAction),
    serializeSignatureValue(impact.affectedRecordsCount),
    serializeSignatureValue(impact.activeReferenceCount),
    serializeActiveReferences(impact.activeReferences),
    serializeSignatureValue(impact.preservedInLibrary),
    serializeSignatureValue(impact.summary),
  ])
}

export function buildRestoreValidationSignature(
  validation: RestoreValidationResult | null | undefined,
): string {
  if (validation === null || validation === undefined) return 'null'
  if (typeof validation !== 'object') {
    return JSON.stringify({ $invalid: serializeSignatureValue(validation) })
  }
  const counts =
    validation.counts && typeof validation.counts === 'object' && !Array.isArray(validation.counts)
      ? [
          serializeSignatureValue(validation.counts.objects),
          serializeSignatureValue(validation.counts.versions),
          serializeSignatureValue(validation.counts.files),
          serializeSignatureValue(validation.counts.links),
          serializeSignatureValue(validation.counts.external),
        ]
      : serializeSignatureValue(validation.counts)

  return JSON.stringify([
    serializeSignatureValue(validation.validationId),
    serializeSignatureValue(validation.packageName),
    serializeSignatureValue(validation.packageBytes),
    serializeSignatureValue(validation.formatVersion),
    serializeSignatureValue(validation.valid),
    serializeSignatureValue(validation.supportedFormat),
    serializeSignatureValue(validation.isHandoffPackage),
    serializeSignatureValue(validation.targetSpaceEmpty),
    serializeSignatureValue(validation.targetExistingCount),
    counts,
    serializeSignatureValue(validation.externalCount),
    serializeSignatureValue(validation.warnings),
    serializeSignatureValue(validation.errors),
  ])
}

export function buildRestoreJobSignature(job: RestoreJobResult | null | undefined): string {
  if (job === null || job === undefined) return 'null'
  if (typeof job !== 'object') {
    return JSON.stringify({ $invalid: serializeSignatureValue(job) })
  }
  return JSON.stringify([
    serializeSignatureValue(job.jobId),
    serializeSignatureValue(job.state),
    serializeSignatureValue(job.stage),
    serializeSignatureValue(job.progress),
    serializeSignatureValue(job.counts),
    serializeSignatureValue(job.remapped),
    serializeSignatureValue(job.verifiedFiles),
    serializeSignatureValue(job.externalToCheck),
    serializeSignatureValue(job.externalToCheckItems),
    serializeSignatureValue(job.failureCode),
    serializeSignatureValue(job.completedAt),
  ])
}

export function buildBackupJobSignature(job: BackupJobStatus | null | undefined): string {
  if (job === null || job === undefined) return 'null'
  if (typeof job !== 'object') {
    return JSON.stringify({ $invalid: serializeSignatureValue(job) })
  }
  return JSON.stringify([
    serializeSignatureValue(job.jobId),
    serializeSignatureValue(job.state),
    serializeSignatureValue(job.stage),
    serializeSignatureValue(job.progress),
    serializeSignatureValue(job.createdAt),
    serializeSignatureValue(job.completedAt),
    serializeSignatureValue(job.bytes),
    serializeSignatureValue(job.downloadReady),
    serializeSignatureValue(job.failureCode),
  ])
}

export function extractRecoveryErrorCode(error: unknown): string | null {
  if (typeof error === 'string') {
    const trimmed = error.trim()
    return SAFE_ERROR_CODE_RE.test(trimmed) ? trimmed : null
  }
  if (!error || typeof error !== 'object') return null

  const candidate = error as {
    code?: unknown
    message?: unknown
    error?: { code?: unknown } | undefined
  }

  if (typeof candidate.code === 'string' && SAFE_ERROR_CODE_RE.test(candidate.code)) {
    return candidate.code
  }
  if (
    candidate.error &&
    typeof candidate.error === 'object' &&
    typeof candidate.error.code === 'string' &&
    SAFE_ERROR_CODE_RE.test(candidate.error.code)
  ) {
    return candidate.error.code
  }
  if (
    error instanceof Error &&
    typeof error.message === 'string' &&
    SAFE_ERROR_CODE_RE.test(error.message)
  ) {
    return error.message
  }
  return null
}

export function mapRecoveryError(error: unknown): { code: RecoveryErrorCode, message: string } {
  const code = extractRecoveryErrorCode(error)
  if (code && Object.prototype.hasOwnProperty.call(RECOVERY_ERROR_MESSAGES, code)) {
    const typedCode = code as RecoveryErrorCode
    return { code: typedCode, message: RECOVERY_ERROR_MESSAGES[typedCode] }
  }
  return { code: 'UNKNOWN_FAILURE', message: RECOVERY_ERROR_MESSAGES.UNKNOWN_FAILURE }
}

export function sanitizeValidationError(rawError: string): string {
  const trimmed = rawError.trim()
  if (SAFE_ERROR_CODE_RE.test(trimmed) && VALIDATION_ERROR_MESSAGES[trimmed]) {
    return VALIDATION_ERROR_MESSAGES[trimmed]
  }
  return GENERIC_VALIDATION_ERROR_MESSAGE
}

export function sanitizeValidationWarning(rawWarning: string): string {
  const trimmed = rawWarning.trim()
  if (SAFE_ERROR_CODE_RE.test(trimmed) && VALIDATION_WARNING_MESSAGES[trimmed]) {
    return VALIDATION_WARNING_MESSAGES[trimmed]
  }
  return GENERIC_VALIDATION_WARNING_MESSAGE
}

export function formatSafeFormatVersion(formatVersion: string | null | undefined): string {
  if (typeof formatVersion !== 'string') return '未知格式版本'
  const trimmed = formatVersion.trim()
  if (SAFE_FORMAT_VERSION_RE.test(trimmed)) return trimmed
  return '未知格式版本'
}

export function hasInvalidActiveReferenceCount(target: {
  activeReferenceCount: number
}): boolean {
  return !Number.isSafeInteger(target.activeReferenceCount) || target.activeReferenceCount < 0
}

export function getEffectiveActiveReferenceCount(target: {
  activeReferenceCount: number
  activeReferences?: readonly ActiveReferenceItem[] | undefined
}): number {
  const numericCount =
    Number.isSafeInteger(target.activeReferenceCount) && target.activeReferenceCount > 0
      ? target.activeReferenceCount
      : 0
  const listCount = Array.isArray(target.activeReferences) ? target.activeReferences.length : 0
  return Math.max(numericCount, listCount)
}

export function hasBlockingDeleteImpact(impact: DeleteImpactPreview | null | undefined): boolean {
  if (!impact) return false
  if (impact.proposedAction === 'unlink_reference' || impact.proposedAction === 'remove_from_folder') {
    return false
  }
  if (hasInvalidActiveReferenceCount(impact)) return true
  return getEffectiveActiveReferenceCount(impact) > 0
}

export function canRestoreTrashItem(item: TrashItem): boolean {
  return item.canRestore !== false
}

export function canPurgeTrashItem(item: TrashItem): boolean {
  if (item.canPurge === false) return false
  if (hasInvalidActiveReferenceCount(item)) return false
  return getEffectiveActiveReferenceCount(item) === 0
}

function isValidRestoreCountsObject(value: unknown): value is RestorePackageCounts {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const obj = value as Record<string, unknown>
  return (
    typeof obj.objects === 'number' &&
    Number.isSafeInteger(obj.objects) &&
    obj.objects >= 0 &&
    typeof obj.versions === 'number' &&
    Number.isSafeInteger(obj.versions) &&
    obj.versions >= 0 &&
    typeof obj.files === 'number' &&
    Number.isSafeInteger(obj.files) &&
    obj.files >= 0 &&
    typeof obj.links === 'number' &&
    Number.isSafeInteger(obj.links) &&
    obj.links >= 0 &&
    typeof obj.external === 'number' &&
    Number.isSafeInteger(obj.external) &&
    obj.external >= 0
  )
}

export function evaluateRestorePreflight(
  validation: RestoreValidationResult | null | undefined,
): RestorePreflightEvaluation {
  if (validation === null || validation === undefined) {
    return {
      canRestore: false,
      blockingReasons: [],
      isHandoffPackage: false,
      isUnsupportedFormat: false,
      isTargetNotEmpty: false,
      isInvalidBackup: false,
      sanitizedErrors: [],
      sanitizedWarnings: [],
    }
  }

  if (typeof validation !== 'object') {
    return {
      canRestore: false,
      blockingReasons: [RECOVERY_ERROR_MESSAGES.BACKUP_INVALID],
      isHandoffPackage: false,
      isUnsupportedFormat: false,
      isTargetNotEmpty: false,
      isInvalidBackup: true,
      sanitizedErrors: [RECOVERY_ERROR_MESSAGES.BACKUP_INVALID],
      sanitizedWarnings: [],
    }
  }

  const errorsIsArray = Array.isArray(validation.errors)
  let hasMalformedErrors = !errorsIsArray
  const rawErrors: string[] = []
  if (errorsIsArray) {
    for (const entry of validation.errors) {
      if (typeof entry === 'string') {
        rawErrors.push(entry)
      } else {
        hasMalformedErrors = true
      }
    }
  }

  const warningsIsArray = Array.isArray(validation.warnings)
  let hasMalformedWarnings = !warningsIsArray
  const rawWarnings: string[] = []
  if (warningsIsArray) {
    for (const entry of validation.warnings) {
      if (typeof entry === 'string') {
        rawWarnings.push(entry)
      } else {
        hasMalformedWarnings = true
      }
    }
  }

  const hasMalformedCounts = !isValidRestoreCountsObject(validation.counts)
  const hasInvalidTargetExistingCount =
    validation.targetExistingCount !== undefined &&
    (typeof validation.targetExistingCount !== 'number' ||
      !Number.isSafeInteger(validation.targetExistingCount) ||
      validation.targetExistingCount < 0)
  const hasInvalidExternalCount =
    typeof validation.externalCount !== 'number' ||
    !Number.isSafeInteger(validation.externalCount) ||
    validation.externalCount < 0
  const hasInvalidPackageBytes =
    validation.packageBytes !== undefined &&
    (typeof validation.packageBytes !== 'number' ||
      !Number.isSafeInteger(validation.packageBytes) ||
      validation.packageBytes < 0)
  const hasInvalidBooleanFlags =
    typeof validation.valid !== 'boolean' ||
    typeof validation.supportedFormat !== 'boolean' ||
    typeof validation.targetSpaceEmpty !== 'boolean' ||
    (validation.isHandoffPackage !== undefined && typeof validation.isHandoffPackage !== 'boolean')

  const hasMalformedShape =
    hasMalformedErrors ||
    hasMalformedWarnings ||
    hasMalformedCounts ||
    hasInvalidTargetExistingCount ||
    hasInvalidExternalCount ||
    hasInvalidPackageBytes ||
    hasInvalidBooleanFlags

  const normalizedErrorCodes = new Set(rawErrors.map((code) => code.trim()))
  const hasTargetNotEmptyError = normalizedErrorCodes.has('TARGET_NOT_EMPTY')
  const hasUnsupportedFormatError = normalizedErrorCodes.has('FORMAT_UNSUPPORTED')
  const hasHandoffRejectedError = normalizedErrorCodes.has('HANDOFF_PACKAGE_REJECTED')

  const trimmedFormat =
    typeof validation.formatVersion === 'string' ? validation.formatVersion.trim() : ''
  const isHandoffPackage =
    validation.isHandoffPackage === true ||
    HANDOFF_FORMAT_RE.test(trimmedFormat) ||
    hasHandoffRejectedError
  const isMethodPackage = METHOD_FORMAT_RE.test(trimmedFormat)
  const isSupportedFormatByList = SUPPORTED_BACKUP_FORMATS.has(trimmedFormat)
  const isUnsupportedFormat =
    !isHandoffPackage &&
    (validation.supportedFormat !== true || !isSupportedFormatByList || hasUnsupportedFormatError)

  const existingCount =
    typeof validation.targetExistingCount === 'number' &&
    Number.isSafeInteger(validation.targetExistingCount) &&
    validation.targetExistingCount > 0
      ? validation.targetExistingCount
      : 0
  const isTargetNotEmpty =
    validation.targetSpaceEmpty !== true || existingCount > 0 || hasTargetNotEmptyError

  const sanitizedErrors: string[] = []
  const seenErrors = new Set<string>()
  for (const raw of rawErrors) {
    const mapped = sanitizeValidationError(raw)
    if (!seenErrors.has(mapped)) {
      seenErrors.add(mapped)
      sanitizedErrors.push(mapped)
    }
  }

  const sanitizedWarnings: string[] = []
  const seenWarnings = new Set<string>()
  for (const raw of rawWarnings) {
    const mapped = sanitizeValidationWarning(raw)
    if (!seenWarnings.has(mapped)) {
      seenWarnings.add(mapped)
      sanitizedWarnings.push(mapped)
    }
  }

  const hasNonGateErrors = rawErrors.some((code) => {
    const normalized = code.trim()
    return (
      normalized !== 'TARGET_NOT_EMPTY' &&
      normalized !== 'FORMAT_UNSUPPORTED' &&
      normalized !== 'HANDOFF_PACKAGE_REJECTED'
    )
  })
  const hasMissingValidationId =
    typeof validation.validationId !== 'string' || validation.validationId.trim().length === 0
  const isInvalidBackup =
    hasMalformedShape ||
    hasNonGateErrors ||
    hasMissingValidationId ||
    (validation.valid !== true && !isHandoffPackage && !isUnsupportedFormat && !isTargetNotEmpty)

  const blockingReasons: string[] = []
  const pushReason = (reason: string) => {
    if (!blockingReasons.includes(reason)) {
      blockingReasons.push(reason)
    }
  }

  if (isHandoffPackage) {
    pushReason(HANDOFF_REJECTED_MESSAGE)
  }

  if (isUnsupportedFormat) {
    const safeVersion = formatSafeFormatVersion(validation.formatVersion)
    if (isMethodPackage) {
      pushReason(
        `方法模板包（${safeVersion}）不可作为空间恢复包导入，请选择私有备份包（eln-backup/1）。`,
      )
    } else if (isSupportedFormatByList) {
      pushReason(RECOVERY_ERROR_MESSAGES.FORMAT_UNSUPPORTED)
    } else {
      pushReason(
        `备份包格式版本「${safeVersion}」不受当前版本支持（仅支持 eln-backup/1），已阻止恢复且不会执行部分导入。`,
      )
    }
  }

  if (isTargetNotEmpty) {
    pushReason(
      existingCount > 0
        ? `目标空间并非空空间（当前已有 ${existingCount} 项数据），恢复仅允许在已认证的空空间执行。`
        : '目标空间并非空空间，恢复仅允许在已认证的空空间执行。',
    )
  }

  if (isInvalidBackup) {
    if (sanitizedErrors.length > 0) {
      for (const msg of sanitizedErrors) {
        pushReason(msg)
      }
    } else {
      pushReason(RECOVERY_ERROR_MESSAGES.BACKUP_INVALID)
    }
  }

  const canRestore =
    !isHandoffPackage &&
    !isUnsupportedFormat &&
    !isTargetNotEmpty &&
    !isInvalidBackup &&
    !hasMalformedShape &&
    validation.valid === true &&
    validation.supportedFormat === true &&
    validation.targetSpaceEmpty === true &&
    rawErrors.length === 0 &&
    !hasMissingValidationId

  if (!canRestore && blockingReasons.length === 0) {
    pushReason(RECOVERY_ERROR_MESSAGES.BACKUP_INVALID)
  }

  return {
    canRestore,
    blockingReasons,
    isHandoffPackage,
    isUnsupportedFormat,
    isTargetNotEmpty,
    isInvalidBackup,
    sanitizedErrors,
    sanitizedWarnings,
  }
}

export function isJobActive(state: RecoveryJobState | null | undefined): boolean {
  return state === 'queued' || state === 'running'
}

export function isRestoreBlockedByJob(job: RestoreJobResult | null | undefined): boolean {
  if (!job) return false
  return isJobActive(job.state) || job.state === 'succeeded'
}

export function isBackupDownloadAvailable(job: BackupJobStatus | null | undefined): boolean {
  return job !== null && job !== undefined && job.state === 'succeeded' && job.downloadReady === true
}

export function isValidBackupJobStatus(value: unknown): value is BackupJobStatus {
  if (!value || typeof value !== 'object') return false
  const obj = value as Record<string, unknown>
  return (
    typeof obj.jobId === 'string' &&
    obj.jobId.trim().length > 0 &&
    (obj.state === 'queued' ||
      obj.state === 'running' ||
      obj.state === 'succeeded' ||
      obj.state === 'failed' ||
      obj.state === 'cancelled')
  )
}

export function isValidRestoreValidationResult(value: unknown): value is RestoreValidationResult {
  if (!value || typeof value !== 'object') return false
  const obj = value as Record<string, unknown>
  return (
    typeof obj.validationId === 'string' &&
    typeof obj.formatVersion === 'string' &&
    typeof obj.valid === 'boolean' &&
    typeof obj.supportedFormat === 'boolean' &&
    typeof obj.targetSpaceEmpty === 'boolean' &&
    (obj.isHandoffPackage === undefined || typeof obj.isHandoffPackage === 'boolean') &&
    Array.isArray(obj.warnings) &&
    obj.warnings.every((entry) => typeof entry === 'string') &&
    Array.isArray(obj.errors) &&
    obj.errors.every((entry) => typeof entry === 'string') &&
    isValidRestoreCountsObject(obj.counts) &&
    typeof obj.externalCount === 'number' &&
    Number.isSafeInteger(obj.externalCount) &&
    obj.externalCount >= 0 &&
    (obj.packageBytes === undefined ||
      (typeof obj.packageBytes === 'number' &&
        Number.isSafeInteger(obj.packageBytes) &&
        obj.packageBytes >= 0)) &&
    (obj.targetExistingCount === undefined ||
      (typeof obj.targetExistingCount === 'number' &&
        Number.isSafeInteger(obj.targetExistingCount) &&
        obj.targetExistingCount >= 0))
  )
}

export function isValidRestoreJobResult(value: unknown): value is RestoreJobResult {
  if (!value || typeof value !== 'object') return false
  const obj = value as Record<string, unknown>
  return (
    typeof obj.jobId === 'string' &&
    obj.jobId.trim().length > 0 &&
    (obj.state === 'queued' ||
      obj.state === 'running' ||
      obj.state === 'succeeded' ||
      obj.state === 'failed' ||
      obj.state === 'cancelled')
  )
}

export function clampProgress(progress: number | undefined): number | undefined {
  if (typeof progress !== 'number' || !Number.isFinite(progress)) return undefined
  return Math.min(100, Math.max(0, Math.round(progress)))
}

export function formatBytes(bytes: number | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '未知大小'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export function formatDeleteActionMeta(action: DeleteActionKind): {
  label: string
  confirmVerb: string
  impactNote: string
} {
  switch (action) {
    case 'unlink_reference':
      return {
        label: '解除引用',
        confirmVerb: '确认解除引用',
        impactNote: '仅解除当前条目间的引用关系，原记录与原件仍完整保留在空间库中。',
      }
    case 'remove_from_folder':
      return {
        label: '移出目录',
        confirmVerb: '确认移出目录',
        impactNote: '仅将条目移出当前目录，不删除记录本身，也不影响其他目录或工作流中的引用。',
      }
    case 'move_to_trash':
      return {
        label: '移入回收站',
        confirmVerb: '确认移入回收站',
        impactNote: '条目移入回收站后将保留原有关联并支持随时恢复；若存在活动引用须先解除。',
      }
    case 'permanent_purge':
      return {
        label: '永久删除',
        confirmVerb: '永久删除',
        impactNote: `永久删除不可恢复；${PERMANENT_PURGE_BOUNDARY_NOTICE}`,
      }
  }
}

export function formatTrashItemKind(kind: TrashItemKind): string {
  switch (kind) {
    case 'record':
      return '实验记录'
    case 'source':
      return '原件来源'
    case 'folder':
      return '目录'
    case 'workflow':
      return '工作流'
    case 'file':
      return '托管文件'
  }
}

export function formatActiveReferenceKind(kind: ActiveReferenceKind): string {
  switch (kind) {
    case 'record':
      return '记录'
    case 'workflow':
      return '工作流'
    case 'folder':
      return '目录'
    case 'measurement':
      return '测量'
    case 'source':
      return '来源'
  }
}

export function formatLocalUnsyncedKind(kind: LocalUnsyncedItemKind): string {
  switch (kind) {
    case 'draft':
      return '离线草稿'
    case 'source':
      return '待传来源'
    case 'attachment':
      return '待传附件'
    case 'edit':
      return '本地修改'
  }
}

export function formatJobStateLabel(state: RecoveryJobState): string {
  switch (state) {
    case 'queued':
      return '排队中'
    case 'running':
      return '执行中'
    case 'succeeded':
      return '已完成'
    case 'failed':
      return '已失败'
    case 'cancelled':
      return '已取消'
  }
}

export function getSafeNonNegativeInt(value: number | undefined): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}
