import type { EditPreferences, Preferences } from '../../../../contracts/identity.ts'

export type HomeViewId = Preferences['home']
export type ModelCapability = 'text' | 'vision'

export type ModelOption = {
  id: string
  label: string
  capability: ModelCapability
  providerLabel?: string | undefined
}

export type PinCatalogItem = {
  id: string
  label: string
  description?: string | undefined
}

export type PreferencesDraft = {
  home: HomeViewId
  pins: readonly string[]
  aiEnabled: boolean
  textModelId: string | null
  visionModelId: string | null
}

export type SettingsDraft = PreferencesDraft

export type EditablePreferenceField = 'home' | 'pins' | 'aiEnabled' | 'textModelId' | 'visionModelId'

export type PreferencesValidationField = EditablePreferenceField | 'baseVersion' | 'general'

export type PreferencesValidationIssue = {
  field: PreferencesValidationField
  code: string
  message: string
}

export type PreferencesPatchResult =
  | {
      ok: true
      patch: EditPreferences | null
      changedFields: readonly EditablePreferenceField[]
    }
  | {
      ok: false
      patch: null
      issues: readonly PreferencesValidationIssue[]
    }

export type PreferencesConflictState = {
  baseVersion: number
  currentVersion?: number | null | undefined
  current?: Preferences | null | undefined
}

export type PreferencesDiffItem = {
  field: EditablePreferenceField
  label: string
  localSummary: string
  serverSummary: string
}

export type AddPinResult =
  | { ok: true, pins: string[] }
  | { ok: false, reason: 'invalid' | 'duplicate' | 'limit', message: string }

export const MAX_PINS = 12
export const MIN_PIN_LENGTH = 1
export const MAX_PIN_LENGTH = 64
export const MAX_MODEL_ID_LENGTH = 128

export const VALID_HOME_VIEWS: readonly HomeViewId[] = ['workbench', 'library', 'find']

export const HOME_VIEW_OPTIONS: readonly {
  id: HomeViewId
  label: string
  description: string
}[] = [
  {
    id: 'workbench',
    label: '工作台',
    description: '快速录入、最近记录与待处理',
  },
  {
    id: 'library',
    label: '实验库',
    description: '结构化表格与实验记录列表',
  },
  {
    id: 'find',
    label: '全局查找',
    description: '按编号、原文、文件名与日期检索',
  },
]

export const DEFAULT_PIN_CATALOG: readonly PinCatalogItem[] = [
  {
    id: 'daily',
    label: '每日记录',
    description: '按日期快速浏览与补录实验流水',
  },
  {
    id: 'workflow',
    label: '工作流',
    description: '按步骤推进常用实验流程',
  },
  {
    id: 'files',
    label: '样品与文件',
    description: '查看托管原件与外部位置登记',
  },
  {
    id: 'inbox',
    label: '待整理',
    description: '集中处理尚未归档的快速记录',
  },
]

const SAFE_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/
const FORBIDDEN_UNICODE_RE = /[\u0000\uD800-\uDFFF]/

const PREFERENCES_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  VERSION_CONFLICT: '设置已在其他设备或窗口更新，本地未提交修改已保留，请先核对差异后再处理。',
  OPERATION_REUSED: '该保存请求标识已被复用，请重新点击保存以提交最新更改。',
  INVALID_INPUT: '提交的设置参数不符合要求或包含未受管配置，请检查后重试。',
  INVALID_RESPONSE: '服务器返回异常响应，请稍后重试。',
  NOT_FOUND: '未找到当前账号的偏好设置，请刷新或重新登录。',
  SESSION_EXPIRED: '当前会话已失效，请重新登录原账号后再保存设置。',
  FORBIDDEN: '当前账号无权修改此空间的设置，请确认已登录正确账号。',
  RATE_LIMITED: '操作过于频繁，请稍后重试。',
  TEMPORARY_FAILURE: '服务暂不可用，本地未提交修改已保留，请稍后重试。',
  NETWORK_INTERRUPTED: '网络连接中断，本地未提交修改已保留，恢复联网后可重试。',
  SESSION_BUSY: '账号会话正在切换或同步中，请稍候完成后再保存。',
  SESSION_LOCKED: '当前会话已锁定，请先前往账号与会话管理解锁后再试。',
  STALE_SESSION: '当前会话状态已过期，请刷新或前往账号页面确认会话后重试。',
}

const FALLBACK_ERROR_MESSAGE = '保存设置未完成，本地未提交修改已保留，请稍后重试。'

export function preferencesToDraft(prefs: Preferences): PreferencesDraft {
  return {
    home: prefs.home,
    pins: [...prefs.pins],
    aiEnabled: prefs.aiEnabled,
    textModelId: prefs.textModelId,
    visionModelId: prefs.visionModelId,
  }
}

export function areStringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

export function getChangedFields(
  committed: PreferencesDraft,
  draft: PreferencesDraft,
): readonly EditablePreferenceField[] {
  const changed: EditablePreferenceField[] = []
  if (draft.home !== committed.home) changed.push('home')
  if (!areStringArraysEqual(draft.pins, committed.pins)) changed.push('pins')
  if (draft.aiEnabled !== committed.aiEnabled) changed.push('aiEnabled')
  if (draft.textModelId !== committed.textModelId) changed.push('textModelId')
  if (draft.visionModelId !== committed.visionModelId) changed.push('visionModelId')
  return changed
}

export function isDraftDirty(committed: PreferencesDraft, draft: PreferencesDraft): boolean {
  return getChangedFields(committed, draft).length > 0
}

export function rebaseDraftOntoServer(
  originBase: PreferencesDraft,
  localDraft: PreferencesDraft,
  serverCurrent: Preferences,
): PreferencesDraft {
  return {
    home: localDraft.home !== originBase.home ? localDraft.home : serverCurrent.home,
    pins: !areStringArraysEqual(localDraft.pins, originBase.pins)
      ? [...localDraft.pins]
      : [...serverCurrent.pins],
    aiEnabled:
      localDraft.aiEnabled !== originBase.aiEnabled
        ? localDraft.aiEnabled
        : serverCurrent.aiEnabled,
    textModelId:
      localDraft.textModelId !== originBase.textModelId
        ? localDraft.textModelId
        : serverCurrent.textModelId,
    visionModelId:
      localDraft.visionModelId !== originBase.visionModelId
        ? localDraft.visionModelId
        : serverCurrent.visionModelId,
  }
}

export function isValidHomeView(value: unknown): value is HomeViewId {
  return value === 'workbench' || value === 'library' || value === 'find'
}

export function isValidPinId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= MIN_PIN_LENGTH &&
    value.length <= MAX_PIN_LENGTH &&
    value.trim().length > 0 &&
    !FORBIDDEN_UNICODE_RE.test(value)
  )
}

export function isValidModelIdString(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= MAX_MODEL_ID_LENGTH &&
    value.trim().length > 0 &&
    !FORBIDDEN_UNICODE_RE.test(value)
  )
}

export function filterModelsByCapability(
  availableModels: readonly ModelOption[],
  capability: ModelCapability,
): readonly ModelOption[] {
  const seen = new Set<string>()
  const result: ModelOption[] = []
  for (const model of availableModels) {
    if (model.capability !== capability) continue
    if (!isValidModelIdString(model.id)) continue
    if (seen.has(model.id)) continue
    seen.add(model.id)
    result.push(model)
  }
  return result
}

export function mergePinCatalog(
  extraCatalog?: readonly PinCatalogItem[] | undefined,
): readonly PinCatalogItem[] {
  const merged: PinCatalogItem[] = []
  const indexById = new Map<string, number>()

  for (const item of DEFAULT_PIN_CATALOG) {
    indexById.set(item.id, merged.length)
    merged.push(item)
  }

  if (extraCatalog) {
    for (const item of extraCatalog) {
      if (!isValidPinId(item.id)) continue
      const existingIndex = indexById.get(item.id)
      if (existingIndex !== undefined) {
        merged[existingIndex] = item
      } else {
        indexById.set(item.id, merged.length)
        merged.push(item)
      }
    }
  }

  return merged
}

export function addPin(pins: readonly string[], pinId: string): AddPinResult {
  if (!isValidPinId(pinId)) {
    return {
      ok: false,
      reason: 'invalid',
      message: '快捷入口标识无效，长度须在 1 至 64 个字符之间。',
    }
  }
  if (pins.includes(pinId)) {
    return {
      ok: false,
      reason: 'duplicate',
      message: '该入口已在固定列表中，不可重复固定。',
    }
  }
  if (pins.length >= MAX_PINS) {
    return {
      ok: false,
      reason: 'limit',
      message: `最多固定 ${MAX_PINS} 个快捷入口，请先移除已有入口后再添加。`,
    }
  }
  return { ok: true, pins: [...pins, pinId] }
}

export function removePin(pins: readonly string[], pinId: string): string[] {
  return pins.filter((entry) => entry !== pinId)
}

export function movePin(pins: readonly string[], index: number, delta: -1 | 1): string[] {
  const targetIndex = index + delta
  if (index < 0 || index >= pins.length || targetIndex < 0 || targetIndex >= pins.length) {
    return [...pins]
  }
  const next = [...pins]
  const current = next[index]
  const target = next[targetIndex]
  if (current === undefined || target === undefined) {
    return next
  }
  next[index] = target
  next[targetIndex] = current
  return next
}

export function buildEditPreferencesPatch(
  committed: Preferences,
  draft: PreferencesDraft,
  availableModels: readonly ModelOption[] = [],
  baseVersionOverride?: number | undefined,
): PreferencesPatchResult {
  const issues: PreferencesValidationIssue[] = []
  const baseVersion = baseVersionOverride ?? committed.version

  if (!Number.isSafeInteger(baseVersion) || baseVersion < 1) {
    issues.push({
      field: 'baseVersion',
      code: 'INVALID_BASE_VERSION',
      message: '当前设置基线版本无效，请重新载入设置后再保存。',
    })
  }

  if (!isValidHomeView(draft.home)) {
    issues.push({
      field: 'home',
      code: 'INVALID_HOME',
      message: '默认首页仅支持工作台、实验库或全局查找。',
    })
  }

  if (draft.pins.length > MAX_PINS) {
    issues.push({
      field: 'pins',
      code: 'PINS_LIMIT_EXCEEDED',
      message: `固定入口最多支持 ${MAX_PINS} 项，请先移除多余入口。`,
    })
  }

  const seenPins = new Set<string>()
  let hasInvalidPin = false
  let hasDuplicatePin = false
  for (const pin of draft.pins) {
    if (typeof pin !== 'string' || pin.length < MIN_PIN_LENGTH || pin.length > MAX_PIN_LENGTH || FORBIDDEN_UNICODE_RE.test(pin)) {
      hasInvalidPin = true
    } else if (seenPins.has(pin)) {
      hasDuplicatePin = true
    } else {
      seenPins.add(pin)
    }
  }
  if (hasInvalidPin) {
    issues.push({
      field: 'pins',
      code: 'PIN_INVALID_LENGTH',
      message: '固定入口标识长度需在 1 至 64 个有效字符之间。',
    })
  }
  if (hasDuplicatePin) {
    issues.push({
      field: 'pins',
      code: 'PINS_DUPLICATE',
      message: '固定入口存在重复项，请移除重复入口后再保存。',
    })
  }

  const textModels = filterModelsByCapability(availableModels, 'text')
  const visionModels = filterModelsByCapability(availableModels, 'vision')
  const hasAnyConfiguredModels = textModels.length > 0 || visionModels.length > 0

  if (!hasAnyConfiguredModels) {
    if (draft.aiEnabled) {
      issues.push({
        field: 'aiEnabled',
        code: 'AI_MODELS_UNCONFIGURED',
        message: '当前部署尚未配置受管 AI 模型，禁止启用 AI。',
      })
    }
    if (draft.textModelId !== null) {
      issues.push({
        field: 'textModelId',
        code: 'TEXT_MODEL_UNCONFIGURED',
        message: '当前部署尚未配置受管文本模型，不可选择文本模型。',
      })
    }
    if (draft.visionModelId !== null) {
      issues.push({
        field: 'visionModelId',
        code: 'VISION_MODEL_UNCONFIGURED',
        message: '当前部署尚未配置受管视觉模型，不可选择视觉模型。',
      })
    }
  } else {
    if (draft.textModelId !== null) {
      const allowed = textModels.some((model) => model.id === draft.textModelId)
      if (!allowed) {
        issues.push({
          field: 'textModelId',
          code: 'TEXT_MODEL_NOT_WHITELISTED',
          message: '所选文本模型不在当前部署受管白名单内，请重新选择或清空。',
        })
      }
    }
    if (draft.visionModelId !== null) {
      const allowed = visionModels.some((model) => model.id === draft.visionModelId)
      if (!allowed) {
        issues.push({
          field: 'visionModelId',
          code: 'VISION_MODEL_NOT_WHITELISTED',
          message: '所选视觉模型不在当前部署受管白名单内，请重新选择或清空。',
        })
      }
    }
    if (draft.aiEnabled && draft.textModelId === null && draft.visionModelId === null) {
      issues.push({
        field: 'aiEnabled',
        code: 'AI_MODEL_REQUIRED',
        message: '启用 AI 前请至少选择一个受管文本模型或视觉模型。',
      })
    }
  }

  if (issues.length > 0) {
    return { ok: false, patch: null, issues }
  }

  const changedFields = getChangedFields(committed, draft)
  if (changedFields.length === 0) {
    return { ok: true, patch: null, changedFields }
  }

  const patch: EditPreferences = {
    baseVersion,
    ...(draft.home !== committed.home ? { home: draft.home } : {}),
    ...(!areStringArraysEqual(draft.pins, committed.pins) ? { pins: [...draft.pins] } : {}),
    ...(draft.aiEnabled !== committed.aiEnabled ? { aiEnabled: draft.aiEnabled } : {}),
    ...(draft.textModelId !== committed.textModelId ? { textModelId: draft.textModelId } : {}),
    ...(draft.visionModelId !== committed.visionModelId ? { visionModelId: draft.visionModelId } : {}),
  }

  return { ok: true, patch, changedFields }
}

export function isValidPreferencesObject(value: unknown): value is Preferences {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  if (!Number.isSafeInteger(record.version) || (record.version as number) < 1) return false
  if (!isValidHomeView(record.home)) return false
  if (!Array.isArray(record.pins) || record.pins.length > MAX_PINS) return false
  const seen = new Set<string>()
  for (const pin of record.pins) {
    if (typeof pin !== 'string' || pin.length < MIN_PIN_LENGTH || pin.length > MAX_PIN_LENGTH) {
      return false
    }
    if (seen.has(pin)) return false
    seen.add(pin)
  }
  if (typeof record.aiEnabled !== 'boolean') return false
  if (record.textModelId !== null && !isValidModelIdString(record.textModelId)) return false
  if (record.visionModelId !== null && !isValidModelIdString(record.visionModelId)) return false
  return true
}

export function sanitizePreferences(value: unknown): Preferences | null {
  if (!isValidPreferencesObject(value)) return null
  return {
    version: value.version,
    home: value.home,
    pins: [...value.pins],
    aiEnabled: value.aiEnabled,
    textModelId: value.textModelId,
    visionModelId: value.visionModelId,
  }
}

export function extractErrorCode(error: unknown): string | null {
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

export function mapPreferencesError(error: unknown): { code: string, message: string } {
  const code = extractErrorCode(error)
  if (code && PREFERENCES_ERROR_MESSAGES[code]) {
    return { code, message: PREFERENCES_ERROR_MESSAGES[code] }
  }
  return { code: 'UNKNOWN_ERROR', message: FALLBACK_ERROR_MESSAGE }
}

export function extractConflictFromError(
  error: unknown,
  fallbackBaseVersion: number,
): PreferencesConflictState | null {
  if (extractErrorCode(error) !== 'VERSION_CONFLICT') return null
  if (!error || typeof error !== 'object') {
    return {
      baseVersion: fallbackBaseVersion,
      currentVersion: null,
    }
  }

  const raw = error as {
    details?: unknown
    error?: { details?: unknown } | undefined
  }
  const detailsObj =
    raw.details && typeof raw.details === 'object'
      ? (raw.details as Record<string, unknown>)
      : raw.error && typeof raw.error === 'object' && raw.error.details && typeof raw.error.details === 'object'
        ? (raw.error.details as Record<string, unknown>)
        : null

  const current = detailsObj ? sanitizePreferences(detailsObj.current) : null
  const rawBase = detailsObj?.baseVersion
  const rawCurrent = detailsObj?.currentVersion

  const baseVersion =
    typeof rawBase === 'number' && Number.isSafeInteger(rawBase) && rawBase >= 1
      ? rawBase
      : fallbackBaseVersion

  const currentVersion =
    typeof rawCurrent === 'number' && Number.isSafeInteger(rawCurrent) && rawCurrent >= 1
      ? rawCurrent
      : current?.version ?? null

  return {
    baseVersion,
    currentVersion,
    ...(current ? { current } : {}),
  }
}

export function describeHomeView(home: HomeViewId): string {
  const match = HOME_VIEW_OPTIONS.find((item) => item.id === home)
  return match ? match.label : home
}

export function resolvePinLabel(pinId: string, catalog: readonly PinCatalogItem[]): string {
  const match = catalog.find((item) => item.id === pinId)
  return match ? match.label : pinId
}

export function resolveModelLabel(
  modelId: string | null,
  availableModels: readonly ModelOption[],
): string {
  if (modelId === null) return '未选择'
  const match = availableModels.find((item) => item.id === modelId)
  return match ? match.label : '未受管模型'
}

export function computePreferencesDiff(
  draft: PreferencesDraft,
  serverCurrent: Preferences,
  pinCatalog: readonly PinCatalogItem[],
  availableModels: readonly ModelOption[],
): readonly PreferencesDiffItem[] {
  const diffs: PreferencesDiffItem[] = []

  if (draft.home !== serverCurrent.home) {
    diffs.push({
      field: 'home',
      label: '默认首页',
      localSummary: describeHomeView(draft.home),
      serverSummary: describeHomeView(serverCurrent.home),
    })
  }

  if (!areStringArraysEqual(draft.pins, serverCurrent.pins)) {
    const formatPins = (list: readonly string[]) =>
      list.length === 0
        ? '未固定任何入口'
        : list.map((id) => resolvePinLabel(id, pinCatalog)).join('、')
    diffs.push({
      field: 'pins',
      label: '固定入口',
      localSummary: formatPins(draft.pins),
      serverSummary: formatPins(serverCurrent.pins),
    })
  }

  if (draft.aiEnabled !== serverCurrent.aiEnabled) {
    diffs.push({
      field: 'aiEnabled',
      label: 'AI 开关',
      localSummary: draft.aiEnabled ? '已启用' : '已关闭',
      serverSummary: serverCurrent.aiEnabled ? '已启用' : '已关闭',
    })
  }

  if (draft.textModelId !== serverCurrent.textModelId) {
    diffs.push({
      field: 'textModelId',
      label: '文本模型',
      localSummary: resolveModelLabel(draft.textModelId, availableModels),
      serverSummary: resolveModelLabel(serverCurrent.textModelId, availableModels),
    })
  }

  if (draft.visionModelId !== serverCurrent.visionModelId) {
    diffs.push({
      field: 'visionModelId',
      label: '视觉模型',
      localSummary: resolveModelLabel(draft.visionModelId, availableModels),
      serverSummary: resolveModelLabel(serverCurrent.visionModelId, availableModels),
    })
  }

  return diffs
}
