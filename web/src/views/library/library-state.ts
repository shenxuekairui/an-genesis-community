import { Check } from '@sinclair/typebox/value'
import {
  folder as folderSchema,
  folderCommand,
  type Folder,
  type FolderCommand,
} from '../../../../contracts/catalog.ts'
import type { Execution, Occurred, RecordKind } from '../../../../contracts/records.ts'
import type {
  FilingState,
  FolderKind,
  LibraryFolderItem,
  LibraryRecordItem,
  RecentLocationKind,
  RecordKindFilter,
} from './types.ts'

export const MAX_FOLDER_LABEL_CODE_POINTS = 255

export const FOLDER_KIND_ORDER: readonly FolderKind[] = ['project', 'series', 'folder', 'tag']

export const FOLDER_KIND_LABELS: Readonly<Record<FolderKind, string>> = {
  project: '课题',
  series: '系列',
  folder: '普通文件夹',
  tag: '标签',
}

export const RECORD_KIND_OPTIONS: readonly { value: RecordKindFilter; label: string }[] = [
  { value: 'all', label: '全部类型' },
  { value: 'experiment', label: '实验' },
  { value: 'observation', label: '观察' },
  { value: 'measurement', label: '测定' },
  { value: 'discussion', label: '讨论' },
  { value: 'plan', label: '计划' },
  { value: 'todo', label: '待办' },
  { value: 'note', label: '笔记' },
  { value: 'reservation', label: '预约' },
]

export const RECORD_KIND_LABELS: Readonly<Record<RecordKind, string>> = {
  experiment: '实验',
  observation: '观察',
  measurement: '测定',
  discussion: '讨论',
  plan: '计划',
  todo: '待办',
  note: '笔记',
  reservation: '预约',
}

export const EXECUTION_LABELS: Readonly<Record<Execution, string>> = {
  draft: '草稿',
  planned: '计划中',
  running: '进行中',
  ended: '已结束',
  aborted: '已中止',
  cancelled: '已取消',
}

export const FILING_LABELS: Readonly<Record<FilingState, string>> = {
  unfiled: '未整理',
  partial: '部分确认',
  archived: '已归档',
}

export const RECENT_LOCATION_KIND_LABELS: Readonly<Record<RecentLocationKind, string>> = {
  record: '记录',
  folder: '目录',
  calendar: '每日页',
  find: '查找',
}

export const ALLOWED_LIBRARY_ERROR_CODES = [
  'VERSION_CONFLICT',
  'STALE_PREVIEW',
  'INVALID_RECEIPT',
  'NOT_FOUND',
  'FORBIDDEN',
  'SESSION_EXPIRED',
  'INVALID_INPUT',
  'NETWORK_INTERRUPTED',
  'TEMPORARY_FAILURE',
  'UNKNOWN_FAILURE',
] as const

export type LibraryErrorCode = (typeof ALLOWED_LIBRARY_ERROR_CODES)[number]

export const LIBRARY_ERROR_MESSAGES: Readonly<Record<LibraryErrorCode, string>> = {
  VERSION_CONFLICT: '目录版本已在其他位置更新，请刷新目录列表后重新确认操作。',
  STALE_PREVIEW: '目录成员列表已发生变化，请刷新目录后重新确认操作。',
  INVALID_RECEIPT: '目录操作返回结果与预期目标、版本或状态不一致，未确认生效，请刷新目录列表核对。',
  NOT_FOUND: '未找到对应的目录或记录，可能已被移除，请刷新后查看。',
  FORBIDDEN: '当前账号无权修改该目录，请确认已登录正确空间。',
  SESSION_EXPIRED: '当前登录会话已失效，请重新登录后再执行目录操作。',
  INVALID_INPUT: '目录参数不符合要求，请检查目录名称或成员选择后重试。',
  NETWORK_INTERRUPTED: '网络连接中断，目录变更尚未提交，恢复连接后可重试。',
  TEMPORARY_FAILURE: '目录服务暂时不可用，请稍后重试。',
  UNKNOWN_FAILURE: '目录操作未完成，请稍后重试；现有实验记录不会受到影响。',
}

export type ForbiddenUnicodeKind = 'nul' | 'lone_surrogate'

export type FolderCommandValidationCode =
  | 'INVALID_KIND'
  | 'EMPTY_LABEL'
  | 'LABEL_TOO_LONG'
  | 'FORBIDDEN_NUL'
  | 'FORBIDDEN_SURROGATE'
  | 'INVALID_FOLDER_ID'
  | 'INVALID_BASE_VERSION'
  | 'FOLDER_REMOVED'
  | 'EMPTY_RECORD_IDS'
  | 'INVALID_RECORD_ID'
  | 'CONTRACT_INVALID'

export type FolderLabelValidationResult =
  | { ok: true; label: string; codePoints: number }
  | { ok: false; code: FolderCommandValidationCode; message: string }

export type FolderCommandBuildResult =
  | { ok: true; command: FolderCommand }
  | { ok: false; code: FolderCommandValidationCode; message: string }

export type FolderMutationReceiptBaseline = {
  kind?: FolderKind | undefined
  label?: string | undefined
  recordIds?: readonly string[] | undefined
  existingFolderIds?: readonly string[] | ReadonlySet<string> | undefined
}

export type FolderMutationReceiptValidationResult =
  | { ok: true; folder: Folder | null }
  | { ok: false; code: 'INVALID_RECEIPT'; message: string }

export type ImeKeyEventLike = {
  key: string
  isComposing?: boolean | undefined
  keyCode?: number | undefined
  timeStamp?: number | undefined
}

export type ResolvedRecordFolder = {
  id: string
  label: string
  kind: FolderKind
}

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const VALID_FOLDER_KINDS: ReadonlySet<string> = new Set<FolderKind>(FOLDER_KIND_ORDER)

export function buildLibraryIdentity(libraryKey: string | number | null | undefined): string {
  return JSON.stringify([
    typeof libraryKey,
    Object.is(libraryKey, -0) ? '-0' : String(libraryKey),
  ])
}

export function isUuidV4(value: unknown): value is string {
  return typeof value === 'string' && UUID_V4_RE.test(value)
}

export function countCodePoints(value: string): number {
  return Array.from(value).length
}

export function findForbiddenUnicode(value: string): ForbiddenUnicodeKind | null {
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

export function isImeProtectedKeyEvent(
  event: ImeKeyEventLike,
  lastCompositionEndAt: number | null,
  windowMs = 50,
): boolean {
  if (event.isComposing === true) return true
  if (event.keyCode === 229) return true
  if (event.key === 'Process') return true
  if (
    lastCompositionEndAt !== null &&
    Number.isFinite(lastCompositionEndAt) &&
    lastCompositionEndAt > 0 &&
    typeof event.timeStamp === 'number' &&
    Number.isFinite(event.timeStamp) &&
    event.timeStamp > 0 &&
    Number.isFinite(windowMs) &&
    windowMs > 0 &&
    Math.abs(event.timeStamp - lastCompositionEndAt) < windowMs
  ) {
    return true
  }
  return false
}

export function isValidFolderCommand(candidate: unknown): candidate is FolderCommand {
  return Check(folderCommand, candidate)
}

export function cloneFolderCommand(command: FolderCommand): FolderCommand {
  if (command.action === 'create') {
    return {
      action: 'create',
      kind: command.kind,
      label: command.label,
    }
  }
  return {
    action: command.action,
    id: command.id,
    baseVersion: command.baseVersion,
    recordIds: [...command.recordIds],
  }
}

export function haveSameStringSet(a: readonly string[], b: readonly string[]): boolean {
  const setA = new Set(a)
  const setB = new Set(b)
  if (setA.size !== setB.size) return false
  for (const item of setA) {
    if (!setB.has(item)) return false
  }
  return true
}

export function isSameRemainingFoldersSnapshot(
  baseline: readonly ResolvedRecordFolder[],
  live: readonly Pick<Folder, 'id' | 'label' | 'kind'>[],
): boolean {
  if (baseline.length !== live.length) return false
  const liveById = new Map<string, Pick<Folder, 'id' | 'label' | 'kind'>>()
  for (const entry of live) {
    if (liveById.has(entry.id)) return false
    liveById.set(entry.id, entry)
  }
  for (const entry of baseline) {
    const matched = liveById.get(entry.id)
    if (!matched || matched.label !== entry.label || matched.kind !== entry.kind) {
      return false
    }
  }
  return true
}

function failInvalidReceipt(): FolderMutationReceiptValidationResult {
  return {
    ok: false,
    code: 'INVALID_RECEIPT',
    message: LIBRARY_ERROR_MESSAGES.INVALID_RECEIPT,
  }
}

const ALLOWED_FOLDER_RECEIPT_KEYS = new Set([
  'id',
  'kind',
  'label',
  'version',
  'recordIds',
  'removed',
  'pinned',
])

export function validateFolderMutationResult(
  command: FolderCommand,
  result: unknown,
  baseline?: FolderMutationReceiptBaseline,
): FolderMutationReceiptValidationResult {
  if (result === undefined) {
    return { ok: true, folder: null }
  }

  try {
    if (typeof result !== 'object' || result === null || Array.isArray(result)) {
      return failInvalidReceipt()
    }
    const proto = Object.getPrototypeOf(result)
    if (proto !== Object.prototype && proto !== null) {
      return failInvalidReceipt()
    }

    const rawRecord = result as Record<string, unknown>
    if (Object.getOwnPropertySymbols(rawRecord).length > 0) {
      return failInvalidReceipt()
    }
    const ownNames = Object.getOwnPropertyNames(rawRecord)
    for (const key of ownNames) {
      if (!ALLOWED_FOLDER_RECEIPT_KEYS.has(key)) {
        return failInvalidReceipt()
      }
    }

    if (Object.prototype.hasOwnProperty.call(rawRecord, 'pinned')) {
      const pinnedVal = rawRecord.pinned
      if (pinnedVal !== undefined && typeof pinnedVal !== 'boolean') {
        return failInvalidReceipt()
      }
    }

    const requiredKeys = ['id', 'kind', 'label', 'version', 'recordIds', 'removed'] as const
    for (const reqKey of requiredKeys) {
      if (!Object.prototype.hasOwnProperty.call(rawRecord, reqKey)) {
        return failInvalidReceipt()
      }
    }

    const rawId = rawRecord.id
    const rawKind = rawRecord.kind
    const rawLabel = rawRecord.label
    const rawVersion = rawRecord.version
    const rawRecordIds = rawRecord.recordIds
    const rawRemoved = rawRecord.removed

    if (!Array.isArray(rawRecordIds) || Object.getPrototypeOf(rawRecordIds) !== Array.prototype) {
      return failInvalidReceipt()
    }
    const copiedRecordIds: string[] = []
    for (let i = 0; i < rawRecordIds.length; i += 1) {
      if (!Object.prototype.hasOwnProperty.call(rawRecordIds, i)) {
        return failInvalidReceipt()
      }
      const item = rawRecordIds[i]
      if (typeof item !== 'string') {
        return failInvalidReceipt()
      }
      copiedRecordIds.push(item)
    }

    const candidate = {
      id: rawId,
      kind: rawKind,
      label: rawLabel,
      version: rawVersion,
      recordIds: copiedRecordIds,
      removed: rawRemoved,
    }

    if (!Check(folderSchema, candidate)) {
      return failInvalidReceipt()
    }
    const folder: Folder = candidate
    if (
      !Number.isSafeInteger(folder.version) ||
      findForbiddenUnicode(folder.label) !== null ||
      folder.label.trim().length === 0
    ) {
      return failInvalidReceipt()
    }

    if (command.action === 'create') {
      if (
        folder.kind !== command.kind ||
        folder.label !== command.label ||
        folder.version !== 1 ||
        folder.removed !== false ||
        folder.recordIds.length !== 0
      ) {
        return failInvalidReceipt()
      }
      if (baseline?.existingFolderIds !== undefined) {
        const normalizedFolderId = folder.id.toLowerCase()
        for (const existingId of baseline.existingFolderIds) {
          if (typeof existingId === 'string' && existingId.toLowerCase() === normalizedFolderId) {
            return failInvalidReceipt()
          }
        }
      }
      return { ok: true, folder }
    }

    const expectedVersion = command.baseVersion + 1
    if (
      !Number.isSafeInteger(expectedVersion) ||
      folder.id !== command.id ||
      folder.version !== expectedVersion
    ) {
      return failInvalidReceipt()
    }
    if (baseline?.kind !== undefined && folder.kind !== baseline.kind) {
      return failInvalidReceipt()
    }
    if (baseline?.label !== undefined && folder.label !== baseline.label) {
      return failInvalidReceipt()
    }

    if (command.action === 'remove') {
      if (folder.removed !== true || folder.recordIds.length !== 0) {
        return failInvalidReceipt()
      }
      return { ok: true, folder }
    }

    if (folder.removed !== false) {
      return failInvalidReceipt()
    }

    const resultRecordSet = new Set(folder.recordIds)
    if (command.action === 'link') {
      for (const rid of command.recordIds) {
        if (!resultRecordSet.has(rid)) return failInvalidReceipt()
      }
      if (
        baseline?.recordIds !== undefined &&
        !haveSameStringSet(folder.recordIds, [...baseline.recordIds, ...command.recordIds])
      ) {
        return failInvalidReceipt()
      }
      return { ok: true, folder }
    }

    // command.action === 'unlink'
    const unlinkedSet = new Set(command.recordIds)
    for (const rid of command.recordIds) {
      if (resultRecordSet.has(rid)) return failInvalidReceipt()
    }
    if (baseline?.recordIds !== undefined) {
      const expectedRemaining = baseline.recordIds.filter((rid) => !unlinkedSet.has(rid))
      if (!haveSameStringSet(folder.recordIds, expectedRemaining)) {
        return failInvalidReceipt()
      }
    }
    return { ok: true, folder }
  } catch {
    return failInvalidReceipt()
  }
}

export function validateFolderLabel(rawLabel: string): FolderLabelValidationResult {
  const forbidden = findForbiddenUnicode(rawLabel)
  if (forbidden === 'nul') {
    return {
      ok: false,
      code: 'FORBIDDEN_NUL',
      message: '目录名称不能包含空字符（U+0000），请修正后再试。',
    }
  }
  if (forbidden === 'lone_surrogate') {
    return {
      ok: false,
      code: 'FORBIDDEN_SURROGATE',
      message: '目录名称包含无效的孤立代理字符，请修正后再试。',
    }
  }

  const trimmed = rawLabel.trim()
  if (trimmed.length === 0) {
    return {
      ok: false,
      code: 'EMPTY_LABEL',
      message: '请输入目录名称，不能仅包含空白字符。',
    }
  }

  const codePoints = countCodePoints(trimmed)
  if (codePoints > MAX_FOLDER_LABEL_CODE_POINTS) {
    return {
      ok: false,
      code: 'LABEL_TOO_LONG',
      message: `目录名称不能超过 ${MAX_FOLDER_LABEL_CODE_POINTS} 个字符（当前 ${codePoints} 个）。`,
    }
  }

  if (trimmed.length > MAX_FOLDER_LABEL_CODE_POINTS) {
    return {
      ok: false,
      code: 'LABEL_TOO_LONG',
      message: `目录名称编码长度超过 ${MAX_FOLDER_LABEL_CODE_POINTS} 字符上限，请精简后再试。`,
    }
  }

  return { ok: true, label: trimmed, codePoints }
}

function normalizeUniqueRecordIds(
  recordIds: readonly string[],
  allowEmpty: boolean,
): { ok: true; recordIds: string[] } | { ok: false; code: FolderCommandValidationCode; message: string } {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const rawId of recordIds) {
    if (!isUuidV4(rawId)) {
      return {
        ok: false,
        code: 'INVALID_RECORD_ID',
        message: '记录标识格式无效，无法提交目录操作。',
      }
    }
    if (!seen.has(rawId)) {
      seen.add(rawId)
      unique.push(rawId)
    }
  }

  if (!allowEmpty && unique.length === 0) {
    return {
      ok: false,
      code: 'EMPTY_RECORD_IDS',
      message: '请至少选择一条有效记录后再执行目录关联变更。',
    }
  }

  return { ok: true, recordIds: unique }
}

function validateTargetFolder(
  target: Pick<Folder, 'id' | 'version' | 'removed'>,
): { ok: true } | { ok: false; code: FolderCommandValidationCode; message: string } {
  if (target.removed) {
    return {
      ok: false,
      code: 'FOLDER_REMOVED',
      message: '该目录已被删除，请刷新目录列表后再操作。',
    }
  }
  if (!isUuidV4(target.id)) {
    return {
      ok: false,
      code: 'INVALID_FOLDER_ID',
      message: '目录标识格式无效，无法提交目录变更。',
    }
  }
  if (!Number.isSafeInteger(target.version) || target.version < 1) {
    return {
      ok: false,
      code: 'INVALID_BASE_VERSION',
      message: '目录基线版本无效，请刷新目录列表后重试。',
    }
  }
  return { ok: true }
}

export function buildCreateFolderCommand(
  kind: FolderKind,
  rawLabel: string,
): FolderCommandBuildResult {
  if (!VALID_FOLDER_KINDS.has(kind)) {
    return {
      ok: false,
      code: 'INVALID_KIND',
      message: '目录类型仅支持课题、系列、普通文件夹或标签。',
    }
  }

  const labelRes = validateFolderLabel(rawLabel)
  if (!labelRes.ok) {
    return labelRes
  }

  const command: FolderCommand = {
    action: 'create',
    kind,
    label: labelRes.label,
  }

  if (!Check(folderCommand, command)) {
    return {
      ok: false,
      code: 'CONTRACT_INVALID',
      message: '新建目录命令未通过契约校验，请检查输入后重试。',
    }
  }

  return { ok: true, command }
}

export function buildLinkCommand(
  target: Pick<Folder, 'id' | 'version' | 'removed'>,
  recordIds: readonly string[],
): FolderCommandBuildResult {
  const folderCheck = validateTargetFolder(target)
  if (!folderCheck.ok) return folderCheck

  const idsCheck = normalizeUniqueRecordIds(recordIds, false)
  if (!idsCheck.ok) return idsCheck

  const command: FolderCommand = {
    action: 'link',
    id: target.id,
    baseVersion: target.version,
    recordIds: idsCheck.recordIds,
  }

  if (!Check(folderCommand, command)) {
    return {
      ok: false,
      code: 'CONTRACT_INVALID',
      message: '添加记录至目录命令未通过契约校验，请刷新后重试。',
    }
  }

  return { ok: true, command }
}

export function buildUnlinkCommand(
  target: Pick<Folder, 'id' | 'version' | 'removed'>,
  recordIds: readonly string[],
): FolderCommandBuildResult {
  const folderCheck = validateTargetFolder(target)
  if (!folderCheck.ok) return folderCheck

  const idsCheck = normalizeUniqueRecordIds(recordIds, false)
  if (!idsCheck.ok) return idsCheck

  const command: FolderCommand = {
    action: 'unlink',
    id: target.id,
    baseVersion: target.version,
    recordIds: idsCheck.recordIds,
  }

  if (!Check(folderCommand, command)) {
    return {
      ok: false,
      code: 'CONTRACT_INVALID',
      message: '移出目录命令未通过契约校验，请刷新后重试。',
    }
  }

  return { ok: true, command }
}

export function buildRemoveFolderCommand(
  target: Pick<Folder, 'id' | 'version' | 'recordIds' | 'removed'>,
): FolderCommandBuildResult {
  const folderCheck = validateTargetFolder(target)
  if (!folderCheck.ok) return folderCheck

  const idsCheck = normalizeUniqueRecordIds(target.recordIds, true)
  if (!idsCheck.ok) return idsCheck

  const command: FolderCommand = {
    action: 'remove',
    id: target.id,
    baseVersion: target.version,
    recordIds: idsCheck.recordIds,
  }

  if (!Check(folderCommand, command)) {
    return {
      ok: false,
      code: 'CONTRACT_INVALID',
      message: '删除目录命令未通过契约校验，请刷新后重试。',
    }
  }

  return { ok: true, command }
}

export function getRemainingFoldersAfterUnlink<T extends Pick<Folder, 'id' | 'label' | 'kind' | 'recordIds' | 'removed'>>(
  recordId: string,
  removedFolderId: string,
  folders: readonly T[],
): T[] {
  return folders.filter(
    (entry) =>
      !entry.removed && entry.id !== removedFolderId && entry.recordIds.includes(recordId),
  )
}

export function formatUnlinkImpactMessage(
  removedFolderLabel: string,
  remainingFolders: readonly Pick<Folder, 'label'>[],
): string {
  if (remainingFolders.length === 0) {
    return '移出后该记录不再属于任何目录，但仍保留在全部记录库中，不会被删除。'
  }
  const firstLabel = remainingFolders[0]!.label
  return `移出「${removedFolderLabel}」后，该记录仍保留在实验库及「${firstLabel}」等 ${remainingFolders.length} 个目录中，不会被删除。`
}

export function isCountedRunRecord(record: Pick<LibraryRecordItem, 'kind' | 'execution'>): boolean {
  return (
    (record.kind === 'experiment' || record.kind === 'plan') &&
    (record.execution === 'running' ||
      record.execution === 'ended' ||
      record.execution === 'aborted')
  )
}

export function countDistinctRunsInScope(
  records: readonly Pick<LibraryRecordItem, 'id' | 'kind' | 'execution' | 'runId'>[],
): number {
  const seenRuns = new Set<string>()
  for (const record of records) {
    if (!isCountedRunRecord(record)) continue
    const trimmedRunId = typeof record.runId === 'string' ? record.runId.trim() : ''
    const key = trimmedRunId.length > 0 ? `run:${trimmedRunId}` : `rec:${record.id}`
    seenRuns.add(key)
  }
  return seenRuns.size
}

export function deduplicateRecordsById(
  records: readonly LibraryRecordItem[],
): LibraryRecordItem[] {
  const seen = new Set<string>()
  const unique: LibraryRecordItem[] = []
  for (const record of records) {
    if (seen.has(record.id)) continue
    seen.add(record.id)
    unique.push(record)
  }
  return unique
}

export function getRecordActiveFolders(
  record: Pick<LibraryRecordItem, 'id' | 'folderIds' | 'folderLabels'>,
  folders: readonly LibraryFolderItem[],
): ResolvedRecordFolder[] {
  const resolved: ResolvedRecordFolder[] = []
  const knownFolderIds = new Set<string>()

  for (const entry of folders) {
    knownFolderIds.add(entry.id)
    if (!entry.removed && entry.recordIds.includes(record.id)) {
      resolved.push({
        id: entry.id,
        label: entry.label,
        kind: entry.kind,
      })
    }
  }

  for (let i = 0; i < record.folderIds.length; i += 1) {
    const fid = record.folderIds[i]
    if (!fid || knownFolderIds.has(fid)) continue
    knownFolderIds.add(fid)
    const fallbackLabel = record.folderLabels[i] ?? fid
    resolved.push({
      id: fid,
      label: fallbackLabel,
      kind: 'folder',
    })
  }

  return resolved
}

export function getAvailableLinkTargetFolders(
  recordId: string,
  folders: readonly LibraryFolderItem[],
): LibraryFolderItem[] {
  return folders.filter((entry) => !entry.removed && !entry.recordIds.includes(recordId))
}

export function formatOccurredSummary(occurred: Occurred): string {
  if (occurred.precision === 'unknown' || occurred.localDate === null) {
    return '日期待补'
  }
  const datePart = occurred.localDate.trim()
  if (datePart.length === 0) return '日期待补'
  if (occurred.precision === 'day') return datePart
  const timePart = occurred.localTime?.trim() ?? ''
  if (timePart.length === 0) return datePart
  if (occurred.precision === 'minute') {
    const minutePart = timePart.length >= 5 ? timePart.slice(0, 5) : timePart
    return `${datePart} ${minutePart}`
  }
  return `${datePart} ${timePart}`
}

export function filterLibraryRecords(
  records: readonly LibraryRecordItem[],
  folders: readonly LibraryFolderItem[],
  filters: {
    selectedFolderId: string | null
    kindFilter: RecordKindFilter
    searchText: string
  },
): LibraryRecordItem[] {
  const uniqueRecords = deduplicateRecordsById(records)

  let scoped = uniqueRecords
  if (filters.selectedFolderId !== null) {
    const targetFolder = folders.find(
      (entry) => !entry.removed && entry.id === filters.selectedFolderId,
    )
    if (!targetFolder) return []
    const memberSet = new Set(targetFolder.recordIds)
    scoped = uniqueRecords.filter((record) => memberSet.has(record.id))
  }

  if (filters.kindFilter !== 'all') {
    scoped = scoped.filter((record) => record.kind === filters.kindFilter)
  }

  const query = filters.searchText.trim().toLowerCase()
  if (query.length === 0) return scoped

  return scoped.filter((record) => {
    const activeLabels = getRecordActiveFolders(record, folders).map((entry) => entry.label)
    const haystack = [
      record.code ?? '',
      record.title,
      record.summary ?? '',
      record.occurred.precision === 'unknown'
        ? '日期待补'
        : (record.occurred.localDate?.trim() || '日期待补'),
      RECORD_KIND_LABELS[record.kind],
      ...activeLabels,
    ]
      .join(' ')
      .toLowerCase()
    return haystack.includes(query)
  })
}

export function groupActiveFoldersByKind(
  folders: readonly LibraryFolderItem[],
): ReadonlyMap<FolderKind, LibraryFolderItem[]> {
  const groups = new Map<FolderKind, LibraryFolderItem[]>()
  for (const kind of FOLDER_KIND_ORDER) {
    groups.set(kind, [])
  }
  for (const entry of folders) {
    if (entry.removed) continue
    const bucket = groups.get(entry.kind)
    if (bucket) {
      bucket.push(entry)
    }
  }
  return groups
}

function isAllowlistedLibraryErrorCode(candidate: unknown): candidate is LibraryErrorCode {
  return (
    typeof candidate === 'string' &&
    Object.prototype.hasOwnProperty.call(LIBRARY_ERROR_MESSAGES, candidate)
  )
}

export function extractSafeLibraryErrorCode(error: unknown): LibraryErrorCode | null {
  if (!error) return null
  try {
    if (typeof error === 'object') {
      const direct = (error as { code?: unknown }).code
      if (isAllowlistedLibraryErrorCode(direct)) return direct

      const nested = (error as { error?: unknown }).error
      if (nested && typeof nested === 'object') {
        const nestedCode = (nested as { code?: unknown }).code
        if (isAllowlistedLibraryErrorCode(nestedCode)) return nestedCode
      }
    }
    if (error instanceof Error && isAllowlistedLibraryErrorCode(error.message)) {
      return error.message
    }
    return null
  } catch {
    return 'UNKNOWN_FAILURE'
  }
}

export function mapLibraryError(error: unknown): { code: LibraryErrorCode; message: string } {
  const code = extractSafeLibraryErrorCode(error)
  if (code) {
    return { code, message: LIBRARY_ERROR_MESSAGES[code] }
  }
  return { code: 'UNKNOWN_FAILURE', message: LIBRARY_ERROR_MESSAGES.UNKNOWN_FAILURE }
}
