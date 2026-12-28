// @vitest-environment jsdom
import { StrictMode } from 'react'
import { Ajv } from 'ajv'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { SaveState } from '../../../../contracts/core.ts'
import {
  editPreferences as editPreferencesSchema,
  preferences as preferencesSchema,
  type EditPreferences,
  type Preferences,
} from '../../../../contracts/identity.ts'
import {
  MAX_PINS,
  SettingsView,
  addPin,
  buildEditPreferencesPatch,
  extractConflictFromError,
  mapPreferencesError,
  movePin,
  preferencesToDraft,
  rebaseDraftOntoServer,
  removePin,
  type ModelOption,
  type PinCatalogItem,
  type SettingsViewProps,
} from './index.ts'
import { DEFAULT_PREFS, SESSION_A, SESSION_B, mountReady } from './tests/harness-fixtures.ts'

const ajv = new Ajv()
const validateEditPreferences = ajv.compile(editPreferencesSchema)
const validatePreferences = ajv.compile(preferencesSchema)

const MANAGED_MODELS: readonly ModelOption[] = [
  { id: 'managed-text-pro', label: '受管通用文本模型', capability: 'text', providerLabel: '院内托管' },
  { id: 'managed-text-lite', label: '受管轻量文本模型', capability: 'text', providerLabel: '院内托管' },
  { id: 'managed-vision-1', label: '受管手写与图谱视觉模型', capability: 'vision', providerLabel: '院内托管' },
]

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function assertValidEditPatch(patch: EditPreferences | null | undefined): asserts patch is EditPreferences {
  expect(patch).not.toBeNull()
  expect(patch).toBeDefined()
  expect(validateEditPreferences(patch)).toBe(true)
  expect(Object.keys(patch!).length).toBeGreaterThanOrEqual(2)
  expect('spaceId' in patch!).toBe(false)
  expect('userId' in patch!).toBe(false)
  for (const value of Object.values(patch!)) {
    expect(value).not.toBeUndefined()
  }
}

function renderSettings(overrides: Partial<SettingsViewProps> = {}) {
  const user = userEvent.setup()
  const onSavePreferences = vi.fn<SettingsViewProps['onSavePreferences']>(async (patch) => {
    const base = overrides.preferences ?? DEFAULT_PREFS
    return {
      version: Math.max(base.version, patch.baseVersion) + 1,
      home: patch.home ?? base.home,
      pins: patch.pins ? [...patch.pins] : [...base.pins],
      aiEnabled: patch.aiEnabled ?? base.aiEnabled,
      textModelId: patch.textModelId !== undefined ? patch.textModelId : base.textModelId,
      visionModelId: patch.visionModelId !== undefined ? patch.visionModelId : base.visionModelId,
    }
  })

  const props: SettingsViewProps = {
    session: SESSION_A,
    sessionGeneration: 1,
    preferences: DEFAULT_PREFS,
    onSavePreferences,
    ...overrides,
  }

  const utils = render(
    <StrictMode>
      <SettingsView {...props} />
    </StrictMode>,
  )

  return {
    ...utils,
    user,
    onSavePreferences: props.onSavePreferences,
  }
}

describe('settings-validation pure logic & Ajv contract validation', () => {
  test('buildEditPreferencesPatch returns null when unchanged and emits minimal Ajv-valid patches', () => {
    expect(validatePreferences(DEFAULT_PREFS)).toBe(true)

    const cleanResult = buildEditPreferencesPatch(DEFAULT_PREFS, preferencesToDraft(DEFAULT_PREFS))
    expect(cleanResult).toEqual({ ok: true, patch: null, changedFields: [] })

    const homeResult = buildEditPreferencesPatch(DEFAULT_PREFS, {
      ...preferencesToDraft(DEFAULT_PREFS),
      home: 'library',
    })
    expect(homeResult.ok).toBe(true)
    if (homeResult.ok) {
      expect(homeResult.changedFields).toEqual(['home'])
      assertValidEditPatch(homeResult.patch)
      expect(homeResult.patch).toEqual({ baseVersion: 1, home: 'library' })
    }
  })

  test('enforces unconfigured AI privacy lock when availableModels is empty', () => {
    const enableAttempt = buildEditPreferencesPatch(
      DEFAULT_PREFS,
      { ...preferencesToDraft(DEFAULT_PREFS), aiEnabled: true },
      [],
    )
    expect(enableAttempt.ok).toBe(false)
    if (!enableAttempt.ok) {
      expect(enableAttempt.issues.some((i) => i.code === 'AI_MODELS_UNCONFIGURED')).toBe(true)
    }

    const textModelAttempt = buildEditPreferencesPatch(
      DEFAULT_PREFS,
      { ...preferencesToDraft(DEFAULT_PREFS), textModelId: 'https://evil.invalid/v1' },
      [],
    )
    expect(textModelAttempt.ok).toBe(false)
    if (!textModelAttempt.ok) {
      expect(textModelAttempt.issues.some((i) => i.code === 'TEXT_MODEL_UNCONFIGURED')).toBe(true)
    }

    const visionModelAttempt = buildEditPreferencesPatch(
      DEFAULT_PREFS,
      { ...preferencesToDraft(DEFAULT_PREFS), visionModelId: 'vision-rogue' },
      [],
    )
    expect(visionModelAttempt.ok).toBe(false)
    if (!visionModelAttempt.ok) {
      expect(visionModelAttempt.issues.some((i) => i.code === 'VISION_MODEL_UNCONFIGURED')).toBe(true)
    }
  })

  test('enforces managed model whitelist, capability match, and model requirement when AI is enabled', () => {
    // AI enabled without any selected model -> blocked
    const noModel = buildEditPreferencesPatch(
      DEFAULT_PREFS,
      { ...preferencesToDraft(DEFAULT_PREFS), aiEnabled: true },
      MANAGED_MODELS,
    )
    expect(noModel.ok).toBe(false)
    if (!noModel.ok) {
      expect(noModel.issues.some((i) => i.code === 'AI_MODEL_REQUIRED')).toBe(true)
    }

    // Wrong capability (vision model in text slot, text model in vision slot) -> blocked
    const wrongCap = buildEditPreferencesPatch(
      DEFAULT_PREFS,
      {
        ...preferencesToDraft(DEFAULT_PREFS),
        aiEnabled: true,
        textModelId: 'managed-vision-1',
        visionModelId: 'managed-text-pro',
      },
      MANAGED_MODELS,
    )
    expect(wrongCap.ok).toBe(false)
    if (!wrongCap.ok) {
      expect(wrongCap.issues.some((i) => i.code === 'TEXT_MODEL_NOT_WHITELISTED')).toBe(true)
      expect(wrongCap.issues.some((i) => i.code === 'VISION_MODEL_NOT_WHITELISTED')).toBe(true)
    }

    // Valid whitelisted models -> Ajv-valid patch
    const validAi = buildEditPreferencesPatch(
      DEFAULT_PREFS,
      {
        ...preferencesToDraft(DEFAULT_PREFS),
        aiEnabled: true,
        textModelId: 'managed-text-pro',
        visionModelId: 'managed-vision-1',
      },
      MANAGED_MODELS,
    )
    expect(validAi.ok).toBe(true)
    if (validAi.ok) {
      assertValidEditPatch(validAi.patch)
      expect(validAi.patch).toEqual({
        baseVersion: 1,
        aiEnabled: true,
        textModelId: 'managed-text-pro',
        visionModelId: 'managed-vision-1',
      })
    }
  })

  test('validates pins max-12, deduplication, length bounds, and helper mutations', () => {
    const twelve = Array.from({ length: MAX_PINS }, (_, idx) => `pin-${idx + 1}`)
    expect(addPin(twelve, 'pin-13').ok).toBe(false)
    expect(addPin(['daily'], 'daily').ok).toBe(false)
    expect(addPin(['daily'], '   ').ok).toBe(false)
    expect(addPin(['daily'], 'a'.repeat(65)).ok).toBe(false)

    const added = addPin(['daily'], 'inbox')
    expect(added).toEqual({ ok: true, pins: ['daily', 'inbox'] })
    expect(movePin(['daily', 'workflow', 'inbox'], 2, -1)).toEqual(['daily', 'inbox', 'workflow'])
    expect(removePin(['daily', 'workflow'], 'daily')).toEqual(['workflow'])

    const duplicateDraft = buildEditPreferencesPatch(DEFAULT_PREFS, {
      ...preferencesToDraft(DEFAULT_PREFS),
      pins: ['daily', 'daily'],
    })
    expect(duplicateDraft.ok).toBe(false)
    if (!duplicateDraft.ok) {
      expect(duplicateDraft.issues.some((i) => i.code === 'PINS_DUPLICATE')).toBe(true)
    }

    const overflowDraft = buildEditPreferencesPatch(DEFAULT_PREFS, {
      ...preferencesToDraft(DEFAULT_PREFS),
      pins: [...twelve, 'pin-13'],
    })
    expect(overflowDraft.ok).toBe(false)
    if (!overflowDraft.ok) {
      expect(overflowDraft.issues.some((i) => i.code === 'PINS_LIMIT_EXCEEDED')).toBe(true)
    }
  })

  test('maps all required error codes safely with ZERO raw URL/secret/input echo', () => {
    const requiredCodes = [
      'VERSION_CONFLICT',
      'OPERATION_REUSED',
      'INVALID_INPUT',
      'SESSION_EXPIRED',
      'FORBIDDEN',
      'RATE_LIMITED',
      'TEMPORARY_FAILURE',
      'NETWORK_INTERRUPTED',
      'SESSION_BUSY',
      'SESSION_LOCKED',
      'STALE_SESSION',
    ]

    for (const code of requiredCodes) {
      const mapped = mapPreferencesError({ code })
      expect(mapped.code).toBe(code)
      expect(mapped.message.length).toBeGreaterThan(6)
    }

    // Also supports Fastify nested { error: { code } } shape and Error(code)
    expect(mapPreferencesError({ error: { code: 'RATE_LIMITED' } }).code).toBe('RATE_LIMITED')
    expect(mapPreferencesError(new Error('SESSION_EXPIRED')).code).toBe('SESSION_EXPIRED')

    // Never echoes raw secrets, URLs, or arbitrary error text
    const leaked = mapPreferencesError(
      new Error('Failed https://secret.example.com?api_key=sk-live-999999'),
    )
    expect(leaked.code).toBe('UNKNOWN_ERROR')
    expect(leaked.message).not.toContain('secret.example.com')
    expect(leaked.message).not.toContain('sk-live-999999')

    const conflict = extractConflictFromError(
      {
        code: 'VERSION_CONFLICT',
        details: {
          baseVersion: 1,
          currentVersion: 3,
          current: { ...DEFAULT_PREFS, version: 3, home: 'find', spaceId: 'leaked-extra' },
        },
      },
      1,
    )
    expect(conflict).toEqual({
      baseVersion: 1,
      currentVersion: 3,
      current: { ...DEFAULT_PREFS, version: 3, home: 'find' },
    })
  })
})

describe('SettingsView — default home, dirty detection, and minimal save patch', () => {
  test('switches home radio, enables Save, emits Ajv-valid 2-key patch, and resets cleanly', async () => {
    const { user, onSavePreferences } = renderSettings()

    const saveBtn = screen.getByRole('button', { name: '保存设置' }) as HTMLButtonElement
    const resetBtn = screen.getByRole('button', { name: '重置修改' }) as HTMLButtonElement
    expect(saveBtn.disabled).toBe(true)
    expect(resetBtn.disabled).toBe(true)

    const homeFieldset = screen.getByRole('group', { name: '默认首页' })
    const workbenchRadio = within(homeFieldset).getByRole('radio', { name: /工作台/ }) as HTMLInputElement
    const libraryRadio = within(homeFieldset).getByRole('radio', { name: /实验库/ }) as HTMLInputElement
    const findRadio = within(homeFieldset).getByRole('radio', { name: /全局查找/ }) as HTMLInputElement

    expect(workbenchRadio.checked).toBe(true)
    expect(libraryRadio.checked).toBe(false)

    // Switch to 全局查找, then reset -> Save returns to disabled
    await user.click(findRadio)
    expect(findRadio.checked).toBe(true)
    expect(saveBtn.disabled).toBe(false)
    expect(resetBtn.disabled).toBe(false)

    await user.click(resetBtn)
    expect(workbenchRadio.checked).toBe(true)
    expect(saveBtn.disabled).toBe(true)
    expect(onSavePreferences).not.toHaveBeenCalled()

    // Switch to 实验库 and save -> sends ONLY { baseVersion: 1, home: 'library' }
    await user.click(libraryRadio)
    await user.click(saveBtn)

    await waitFor(() => expect(onSavePreferences).toHaveBeenCalledTimes(1))
    const patch = (onSavePreferences as ReturnType<typeof vi.fn>).mock.calls[0]![0] as EditPreferences
    assertValidEditPatch(patch)
    expect(patch).toEqual({ baseVersion: 1, home: 'library' })

    await waitFor(() => expect(screen.getByTestId('settings-version-badge').textContent).toContain('v2'))
    expect(saveBtn.disabled).toBe(true)
    expect(screen.getByTestId('settings-success-banner').textContent).toContain('v2')
  })
})

describe('SettingsView — pinned shortcuts add, reorder, remove, unknown IDs, and max-12 cap', () => {
  test('adds, reorders, removes pins, renders unknown pin IDs cleanly, and saves Ajv-valid patch', async () => {
    const extraCatalog: readonly PinCatalogItem[] = [
      { id: 'protocols', label: '标准规程', description: 'SOP 与方法库' },
    ]

    const { user, onSavePreferences } = renderSettings({
      preferences: {
        ...DEFAULT_PREFS,
        pins: ['daily', 'custom-pin-42'],
      },
      pinCatalog: extraCatalog,
    })

    expect(screen.getByTestId('pins-counter').textContent).toBe('已固定 2 / 12')
    expect(screen.getByText('固定入口与默认首页仅保存在当前账号的私有空间，不影响其他账号。')).toBeTruthy()

    // Unknown pin ID displayed cleanly alongside catalog label
    const pinList = screen.getByRole('list', { name: '已固定快捷入口顺序' })
    let rows = within(pinList).getAllByRole('listitem')
    expect(rows).toHaveLength(2)
    expect(within(rows[0]!).getByText('每日记录')).toBeTruthy()
    expect(within(rows[1]!).getByText('custom-pin-42')).toBeTruthy()
    expect(within(rows[1]!).getByText('自定义入口')).toBeTruthy()

    // Add catalog item '标准规程'
    await user.click(screen.getByRole('button', { name: '固定「标准规程」' }))
    expect(screen.getByTestId('pins-counter').textContent).toBe('已固定 3 / 12')

    // Move '标准规程' up twice to index 0
    await user.click(screen.getByRole('button', { name: '上移「标准规程」' }))
    await user.click(screen.getByRole('button', { name: '上移「标准规程」' }))

    // Remove unknown pin
    await user.click(screen.getByRole('button', { name: '移除「custom-pin-42」' }))
    expect(screen.getByTestId('pins-counter').textContent).toBe('已固定 2 / 12')

    rows = within(screen.getByRole('list', { name: '已固定快捷入口顺序' })).getAllByRole('listitem')
    expect(rows.map((row) => row.getAttribute('data-pin-id'))).toEqual(['protocols', 'daily'])

    // Boundary checks on move buttons
    expect(
      (screen.getByRole('button', { name: '上移「标准规程」' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByRole('button', { name: '下移「每日记录」' }) as HTMLButtonElement).disabled,
    ).toBe(true)

    await user.click(screen.getByRole('button', { name: '保存设置' }))
    await waitFor(() => expect(onSavePreferences).toHaveBeenCalledTimes(1))
    const patch = (onSavePreferences as ReturnType<typeof vi.fn>).mock.calls[0]![0] as EditPreferences
    assertValidEditPatch(patch)
    expect(patch).toEqual({ baseVersion: 1, pins: ['protocols', 'daily'] })
  })

  test('disables add buttons with clear explanation at 12 pinned entries', async () => {
    const twelvePins = Array.from({ length: 12 }, (_, idx) => `saved-view-${idx + 1}`)
    const { user } = renderSettings({
      preferences: {
        ...DEFAULT_PREFS,
        pins: twelvePins,
      },
    })

    expect(screen.getByTestId('pins-counter').textContent).toBe('已固定 12 / 12')
    expect(screen.getByText(/已达到最多 12 项固定入口上限/)).toBeTruthy()

    const addDailyBtn = screen.getByRole('button', { name: '固定「每日记录」' }) as HTMLButtonElement
    expect(addDailyBtn.disabled).toBe(true)

    // Removing one re-enables adding
    await user.click(screen.getByRole('button', { name: '移除「saved-view-12」' }))
    expect(screen.getByTestId('pins-counter').textContent).toBe('已固定 11 / 12')
    expect(addDailyBtn.disabled).toBe(false)
  })
})

describe('SettingsView — AI privacy lock (unconfigured) & managed whitelist (configured)', () => {
  test('locks AI toggle and model selects when availableModels is empty, with ZERO URL/API-key inputs', () => {
    const { container } = renderSettings({ availableModels: [] })

    expect(screen.getByTestId('ai-status-badge').textContent).toBe('AI 已关闭（未配置部署模型）')
    expect(screen.getByTestId('ai-privacy-boundary').textContent).toContain(
      '默认关闭 AI；关闭 AI 不影响手工录入、检索、工作流与导出',
    )
    expect(screen.getByTestId('ai-privacy-boundary').textContent).toContain(
      '不接受自定义外部地址或前端密钥',
    )

    const aiCheckbox = screen.getByRole('checkbox', { name: /启用 AI 辅助整理/ }) as HTMLInputElement
    const textSelect = screen.getByLabelText('受管文本模型') as HTMLSelectElement
    const visionSelect = screen.getByLabelText('受管视觉模型') as HTMLSelectElement

    expect(aiCheckbox.checked).toBe(false)
    expect(aiCheckbox.disabled).toBe(true)
    expect(textSelect.disabled).toBe(true)
    expect(visionSelect.disabled).toBe(true)

    // Strictly zero URL, text, or password inputs for arbitrary endpoints or API keys
    expect(container.querySelectorAll('input[type="url"]')).toHaveLength(0)
    expect(container.querySelectorAll('input[type="text"]')).toHaveLength(0)
    expect(container.querySelectorAll('input[type="password"]')).toHaveLength(0)
  })

  test('enforces whitelist and model selection when availableModels is configured', async () => {
    const { user, onSavePreferences } = renderSettings({
      availableModels: MANAGED_MODELS,
    })

    expect(screen.getByTestId('ai-status-badge').textContent).toBe('AI 已关闭')
    const aiCheckbox = screen.getByRole('checkbox', { name: /启用 AI 辅助整理/ }) as HTMLInputElement
    const textSelect = screen.getByLabelText('受管文本模型') as HTMLSelectElement
    const visionSelect = screen.getByLabelText('受管视觉模型') as HTMLSelectElement

    expect(aiCheckbox.disabled).toBe(false)
    expect(textSelect.disabled).toBe(false)
    expect(visionSelect.disabled).toBe(false)

    // Enabling AI without choosing any model blocks save with validation error
    await user.click(aiCheckbox)
    expect(screen.getByTestId('ai-status-badge').textContent).toBe('AI 已启用')
    await user.click(screen.getByRole('button', { name: '保存设置' }))

    expect(onSavePreferences).not.toHaveBeenCalled()
    expect(screen.getByTestId('settings-validation-summary').textContent).toContain(
      '启用 AI 前请至少选择一个受管文本模型或视觉模型',
    )
    expect(aiCheckbox.getAttribute('aria-invalid')).toBe('true')

    // Select whitelisted text and vision models -> emits Ajv-valid patch
    await user.selectOptions(textSelect, 'managed-text-pro')
    await user.selectOptions(visionSelect, 'managed-vision-1')
    await user.click(screen.getByRole('button', { name: '保存设置' }))

    await waitFor(() => expect(onSavePreferences).toHaveBeenCalledTimes(1))
    const patch = (onSavePreferences as ReturnType<typeof vi.fn>).mock.calls[0]![0] as EditPreferences
    assertValidEditPatch(patch)
    expect(patch).toEqual({
      baseVersion: 1,
      aiEnabled: true,
      textModelId: 'managed-text-pro',
      visionModelId: 'managed-vision-1',
    })

    // Toggle AI OFF cleanly states no outbound requests will occur
    await user.click(aiCheckbox)
    expect(screen.getByText(/不会向任何外部或受管模型发起请求/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '保存设置' }))

    await waitFor(() => expect(onSavePreferences).toHaveBeenCalledTimes(2))
    const offPatch = (onSavePreferences as ReturnType<typeof vi.fn>).mock.calls[1]![0] as EditPreferences
    assertValidEditPatch(offPatch)
    expect(offPatch).toEqual({ baseVersion: 2, aiEnabled: false })
  })

  test('blocks saving a retired/non-whitelisted model ID until replaced or cleared', async () => {
    const { user, onSavePreferences } = renderSettings({
      preferences: {
        ...DEFAULT_PREFS,
        aiEnabled: true,
        textModelId: 'retired-legacy-model',
      },
      availableModels: MANAGED_MODELS,
    })

    const textSelect = screen.getByLabelText('受管文本模型') as HTMLSelectElement
    expect(textSelect.getAttribute('aria-invalid')).toBe('true')

    // Change home while retired model is still selected -> validation blocks save
    await user.click(screen.getByRole('radio', { name: /实验库/ }))
    await user.click(screen.getByRole('button', { name: '保存设置' }))
    expect(onSavePreferences).not.toHaveBeenCalled()
    expect(screen.getByTestId('settings-validation-summary').textContent).toContain(
      '所选文本模型不在当前部署受管白名单内',
    )

    // Replace with whitelisted text model -> saves cleanly with Ajv-valid patch
    await user.selectOptions(textSelect, 'managed-text-lite')
    await user.click(screen.getByRole('button', { name: '保存设置' }))
    await waitFor(() => expect(onSavePreferences).toHaveBeenCalledTimes(1))
    const patch = (onSavePreferences as ReturnType<typeof vi.fn>).mock.calls[0]![0] as EditPreferences
    assertValidEditPatch(patch)
    expect(patch).toEqual({
      baseVersion: 1,
      home: 'library',
      textModelId: 'managed-text-lite',
    })
  })
})

describe('SettingsView — VERSION_CONFLICT preservation and recovery paths', () => {
  test('preserves local edits on VERSION_CONFLICT and recovers via rebase_local -> baseVersion v2', async () => {
    const serverV2: Preferences = {
      version: 2,
      home: 'find',
      pins: ['daily', 'inbox'],
      aiEnabled: false,
      textModelId: null,
      visionModelId: null,
    }

    const onResolveConflict = vi.fn()
    let attempt = 0
    const onSavePreferences = vi.fn<SettingsViewProps['onSavePreferences']>(async (patch) => {
      attempt += 1
      if (attempt === 1) {
        throw {
          code: 'VERSION_CONFLICT',
          details: {
            baseVersion: 1,
            currentVersion: 2,
            current: serverV2,
          },
        }
      }
      return {
        version: patch.baseVersion + 1,
        home: patch.home ?? serverV2.home,
        pins: patch.pins ? [...patch.pins] : [...serverV2.pins],
        aiEnabled: patch.aiEnabled ?? serverV2.aiEnabled,
        textModelId: patch.textModelId !== undefined ? patch.textModelId : serverV2.textModelId,
        visionModelId:
          patch.visionModelId !== undefined ? patch.visionModelId : serverV2.visionModelId,
      }
    })

    const { user } = renderSettings({
      onSavePreferences,
      onResolveConflict,
    })

    const libraryRadio = screen.getByRole('radio', { name: /实验库/ }) as HTMLInputElement
    await user.click(libraryRadio)
    await user.click(screen.getByRole('button', { name: '保存设置' }))

    // Conflict banner shows versions and diffs while local radio stays checked
    const conflictBanner = await screen.findByTestId('settings-conflict-banner')
    expect(conflictBanner.textContent).toContain('当前修改基于 v1，服务器最新为 v2，本地未提交修改已保留')
    expect(conflictBanner.textContent).toContain('本地「实验库」 / 服务器「全局查找」')
    expect(libraryRadio.checked).toBe(true)

    // Save button stays disabled until user explicitly chooses a conflict resolution
    expect((screen.getByRole('button', { name: '保存设置' }) as HTMLButtonElement).disabled).toBe(true)

    // Choose 保留本地修改并基于最新版保存 -> updates baseline to v2, keeps edited home, and adopts unedited server v2 pins
    await user.click(screen.getByRole('button', { name: '保留本地修改并基于最新版保存' }))
    expect(onResolveConflict).toHaveBeenCalledWith('rebase_local', serverV2)
    expect(libraryRadio.checked).toBe(true)
    expect(screen.queryByTestId('settings-conflict-banner')).toBeNull()
    expect(screen.getByTestId('settings-version-badge').textContent).toContain('v2')
    const rebasedPinRows = within(
      screen.getByRole('list', { name: '已固定快捷入口顺序' }),
    ).getAllByRole('listitem')
    expect(rebasedPinRows.map((row) => row.getAttribute('data-pin-id'))).toEqual(['daily', 'inbox'])

    // Re-submit -> sends STRICTLY { baseVersion: 2, home: 'library' } without clobbering server v2 pins
    await user.click(screen.getByRole('button', { name: '保存设置' }))
    await waitFor(() => expect(onSavePreferences).toHaveBeenCalledTimes(2))
    const rebasedPatch = onSavePreferences.mock.calls[1]![0]
    assertValidEditPatch(rebasedPatch)
    expect(rebasedPatch).toEqual({
      baseVersion: 2,
      home: 'library',
    })
  })

  test('recovers from VERSION_CONFLICT via adopt_server and reloads when current is absent', async () => {
    const serverV4: Preferences = {
      version: 4,
      home: 'find',
      pins: ['inbox'],
      aiEnabled: false,
      textModelId: null,
      visionModelId: null,
    }

    // Path 1: adopt_server with current in details
    {
      const onResolveConflict = vi.fn()
      const { user, unmount } = renderSettings({
        onResolveConflict,
        onSavePreferences: vi.fn(async () => {
          throw {
            code: 'VERSION_CONFLICT',
            details: { baseVersion: 1, currentVersion: 4, current: serverV4 },
          }
        }),
      })

      await user.click(screen.getByRole('radio', { name: /实验库/ }))
      await user.click(screen.getByRole('button', { name: '保存设置' }))
      await screen.findByTestId('settings-conflict-banner')

      await user.click(screen.getByRole('button', { name: '采用服务器最新设置' }))
      expect(onResolveConflict).toHaveBeenCalledWith('adopt_server', serverV4)
      expect((screen.getByRole('radio', { name: /全局查找/ }) as HTMLInputElement).checked).toBe(true)
      expect(screen.getByTestId('pins-counter').textContent).toBe('已固定 1 / 12')
      expect((screen.getByRole('button', { name: '保存设置' }) as HTMLButtonElement).disabled).toBe(true)
      unmount()
    }

    // Path 2: rebase_local when error details omit `current` -> calls onReloadPreferences while preserving local edit
    {
      const onReloadPreferences = vi.fn(async () => serverV4)
      const { user } = renderSettings({
        onReloadPreferences,
        onSavePreferences: vi.fn(async () => {
          throw { code: 'VERSION_CONFLICT', details: { baseVersion: 1, currentVersion: 4 } }
        }),
      })

      const libraryRadio = screen.getByRole('radio', { name: /实验库/ }) as HTMLInputElement
      await user.click(libraryRadio)
      await user.click(screen.getByRole('button', { name: '保存设置' }))
      await screen.findByTestId('settings-conflict-banner')

      await user.click(screen.getByRole('button', { name: '保留本地修改并基于最新版保存' }))
      await waitFor(() => expect(onReloadPreferences).toHaveBeenCalledTimes(1))
      expect(libraryRadio.checked).toBe(true)
      expect(screen.getByTestId('settings-version-badge').textContent).toContain('v4')
    }
  })
})

describe('SettingsView — offline guard, SaveStatus, unsynced queue, and account switch isolation', () => {
  test('shows offline banner, keeps preferences readable, disables Save, and wires SaveStatus & links', async () => {
    const onOpenAccount = vi.fn()
    const onOpenSyncQueue = vi.fn()
    const onRetrySync = vi.fn()
    const saveState: SaveState = { state: 'failed', code: 'NETWORK_INTERRUPTED', localCopy: true }

    const { user, onSavePreferences } = renderSettings({
      offline: true,
      unsyncedCount: 3,
      saveState,
      onOpenAccount,
      onOpenSyncQueue,
      onRetrySync,
    })

    expect(screen.getByTestId('settings-offline-banner').textContent).toContain('离线时可浏览已缓存的个人设置')
    expect(screen.getByTestId('settings-unsynced-banner').textContent).toContain('3 项待同步变更')
    expect(screen.getByText('网络连接中断，恢复后可继续。本机副本已保留，可稍后重试。')).toBeTruthy()

    // Even after changing a radio option, Save stays disabled while offline
    await user.click(screen.getByRole('radio', { name: /实验库/ }))
    const saveBtn = screen.getByRole('button', { name: '保存设置' }) as HTMLButtonElement
    expect(saveBtn.disabled).toBe(true)
    expect(onSavePreferences).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: '账号与会话管理' }))
    expect(onOpenAccount).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: '查看同步队列' }))
    expect(onOpenSyncQueue).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: '重试' }))
    expect(onRetrySync).toHaveBeenCalledTimes(1)
  })

  test('synchronously resets draft, errors, notices, and conflict on account switch and handles signed-out guard', async () => {
    const onOpenAccount = vi.fn()
    const onSaveA = vi.fn<SettingsViewProps['onSavePreferences']>(async () => {
      throw { code: 'SESSION_LOCKED' }
    })

    const prefsA: Preferences = {
      version: 2,
      home: 'workbench',
      pins: ['daily'],
      aiEnabled: false,
      textModelId: null,
      visionModelId: null,
    }
    const prefsB: Preferences = {
      version: 5,
      home: 'find',
      pins: ['inbox', 'files'],
      aiEnabled: false,
      textModelId: null,
      visionModelId: null,
    }

    const user = userEvent.setup()
    const { rerender } = render(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={1}
          preferences={prefsA}
          onSavePreferences={onSaveA}
          onOpenAccount={onOpenAccount}
        />
      </StrictMode>,
    )

    // Mutate Account A's draft and trigger an error banner
    await user.click(screen.getByRole('radio', { name: /实验库/ }))
    await user.click(screen.getByRole('button', { name: '固定「工作流」' }))
    await user.click(screen.getByRole('button', { name: '保存设置' }))
    await screen.findByTestId('settings-error-banner')

    // Switch synchronously to Account B
    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_B}
          sessionGeneration={2}
          preferences={prefsB}
          onSavePreferences={onSaveA}
          onOpenAccount={onOpenAccount}
        />
      </StrictMode>,
    )

    // Account B's state appears immediately with ZERO leak of Account A's edits or error banner
    expect(screen.queryByTestId('settings-error-banner')).toBeNull()
    expect(screen.queryByTestId('settings-conflict-banner')).toBeNull()
    expect(screen.getByTestId('settings-version-badge').textContent).toContain('v5')
    expect((screen.getByRole('radio', { name: /全局查找/ }) as HTMLInputElement).checked).toBe(true)
    expect((screen.getByRole('radio', { name: /实验库/ }) as HTMLInputElement).checked).toBe(false)
    expect(screen.getByTestId('pins-counter').textContent).toBe('已固定 2 / 12')
    expect((screen.getByRole('button', { name: '保存设置' }) as HTMLButtonElement).disabled).toBe(true)

    // Switch to signed-out (session === null) -> hides all preferences cleanly
    rerender(
      <StrictMode>
        <SettingsView
          session={null}
          sessionGeneration={3}
          preferences={null}
          onSavePreferences={onSaveA}
          onOpenAccount={onOpenAccount}
        />
      </StrictMode>,
    )

    expect(screen.getByTestId('settings-view').getAttribute('data-settings-state')).toBe('signed-out')
    expect(screen.queryByRole('radio', { name: /全局查找/ })).toBeNull()
    await user.click(screen.getByRole('button', { name: '前往账号登录' }))
    expect(onOpenAccount).toHaveBeenCalledTimes(1)
  })

  test('syncs clean draft when preferences prop version updates, preserves dirty edits, and drops late in-flight saves after account switch', async () => {
    let resolveInFlightA: ((value: Preferences) => void) | null = null
    const onSave = vi.fn<SettingsViewProps['onSavePreferences']>(
      () =>
        new Promise<Preferences>((resolve) => {
          resolveInFlightA = resolve
        }),
    )

    const prefsV1: Preferences = { ...DEFAULT_PREFS, version: 1, home: 'workbench', pins: ['daily'] }
    const prefsV2: Preferences = { ...DEFAULT_PREFS, version: 2, home: 'find', pins: ['daily', 'inbox'] }
    const prefsB: Preferences = { ...DEFAULT_PREFS, version: 3, home: 'library', pins: ['files'] }

    const user = userEvent.setup()
    const { rerender } = render(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={1}
          preferences={prefsV1}
          onSavePreferences={onSave}
        />
      </StrictMode>,
    )

    // Clean state syncs automatically when preferences prop bumps to v2
    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={1}
          preferences={prefsV2}
          onSavePreferences={onSave}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('settings-version-badge').textContent).toContain('v2')
    expect((screen.getByRole('radio', { name: /全局查找/ }) as HTMLInputElement).checked).toBe(true)

    // Start an in-flight save under Account A, then switch to Account B before it settles
    await user.click(screen.getByRole('radio', { name: /工作台/ }))
    await user.click(screen.getByRole('button', { name: '保存设置' }))
    expect(onSave).toHaveBeenCalledTimes(1)

    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_B}
          sessionGeneration={2}
          preferences={prefsB}
          onSavePreferences={onSave}
        />
      </StrictMode>,
    )

    // Resolve Account A's stale in-flight save -> must NOT overwrite Account B or show Account A notice
    await act(async () => {
      resolveInFlightA?.({ ...prefsV2, version: 99, home: 'workbench' })
      await Promise.resolve()
    })

    expect(screen.getByTestId('settings-version-badge').textContent).toContain('v3')
    expect((screen.getByRole('radio', { name: /实验库/ }) as HTMLInputElement).checked).toBe(true)
    expect(screen.queryByTestId('settings-success-banner')).toBeNull()

    // Signed-in with null preferences renders loading/empty guard without leaking stale preferences
    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_B}
          sessionGeneration={3}
          preferences={null}
          loading={true}
          onSavePreferences={onSave}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('settings-view').getAttribute('data-settings-state')).toBe('loading')
    expect(screen.queryByRole('radio', { name: /实验库/ })).toBeNull()
  })
})

describe('mountSettingsViewHarness', () => {
  test('mounts, logs saves, simulates VERSION_CONFLICT, and supports setState without network calls', async () => {
    const user = userEvent.setup()
    const host = document.createElement('div')
    document.body.appendChild(host)

    const harness = await mountReady(host, {
      simulateNextConflict: true,
    })

    try {
      const libraryRadio = await within(host).findByRole('radio', { name: /实验库/ })
      await user.click(libraryRadio)
      await user.click(within(host).getByRole('button', { name: '保存设置' }))

      await within(host).findByTestId('settings-conflict-banner')
      expect(harness.log.saves).toHaveLength(1)
      assertValidEditPatch(harness.log.saves[0])

      await user.click(within(host).getByRole('button', { name: '保留本地修改并基于最新版保存' }))
      await user.click(within(host).getByRole('button', { name: '保存设置' }))

      await waitFor(() => expect(harness.log.saves).toHaveLength(2))
      assertValidEditPatch(harness.log.saves[1])
      expect(harness.log.saves[1]!.baseVersion).toBe(2)

      act(() => {
        harness.setState({ offline: true })
      })
      await within(host).findByTestId('settings-offline-banner')
    } finally {
      act(() => {
        harness.unmount()
      })
      host.remove()
    }
  })
})

describe('SettingsView — adversarial review regression fixes', () => {
  test('P1-3: void onSavePreferences updating preferences prop before resolving does not arm stale adopt to clobber later dirty edits', async () => {
    let resolveSave: (() => void) | null = null
    const onSavePreferences = vi.fn<SettingsViewProps['onSavePreferences']>(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve
        }),
    )

    const prefsV1: Preferences = { ...DEFAULT_PREFS, version: 1, home: 'workbench' }
    const prefsV2: Preferences = { ...DEFAULT_PREFS, version: 2, home: 'library' }
    const prefsV3Background: Preferences = { ...DEFAULT_PREFS, version: 3, home: 'workbench' }

    const user = userEvent.setup()
    const { rerender } = render(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={1}
          preferences={prefsV1}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )

    // User switches home to 实验库 and saves
    await user.click(screen.getByRole('radio', { name: /实验库/ }))
    await user.click(screen.getByRole('button', { name: '保存设置' }))
    expect(onSavePreferences).toHaveBeenCalledTimes(1)

    // Parent updates preferences prop to v2 BEFORE the void save promise resolves
    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={1}
          preferences={prefsV2}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('settings-version-badge').textContent).toContain('v2')

    // Now the save promise resolves void — must NOT arm a stale 'adopt'
    await act(async () => {
      resolveSave?.()
      await Promise.resolve()
    })

    // User makes a new dirty edit to 全局查找
    const findRadio = screen.getByRole('radio', { name: /全局查找/ }) as HTMLInputElement
    await user.click(findRadio)
    expect(findRadio.checked).toBe(true)

    // A later background prop update (v3) arrives — must NOT clobber the dirty edit
    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={1}
          preferences={prefsV3Background}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )

    expect(findRadio.checked).toBe(true)
    expect((screen.getByRole('radio', { name: /工作台/ }) as HTMLInputElement).checked).toBe(false)

    // Also verify: if void save resolves BEFORE prop arrives and user immediately edits,
    // clearFeedbackForEdit disarms pending adopt so a subsequent prop update cannot clobber edits.
    const onSaveImmediateVoid = vi.fn<SettingsViewProps['onSavePreferences']>(async () => undefined)
    const { rerender: rerender2, unmount } = render(
      <StrictMode>
        <SettingsView
          session={SESSION_B}
          sessionGeneration={1}
          preferences={prefsV1}
          onSavePreferences={onSaveImmediateVoid}
        />
      </StrictMode>,
    )

    const views = screen.getAllByTestId('settings-view')
    const secondView = views[views.length - 1]!
    await user.click(within(secondView).getByRole('radio', { name: /实验库/ }))
    await user.click(within(secondView).getByRole('button', { name: '保存设置' }))
    await waitFor(() => expect(onSaveImmediateVoid).toHaveBeenCalledTimes(1))

    // User edits again before any prop update arrives
    const secondFindRadio = within(secondView).getByRole('radio', { name: /全局查找/ }) as HTMLInputElement
    await user.click(secondFindRadio)
    expect(secondFindRadio.checked).toBe(true)

    // Late background prop arrives -> must NOT overwrite 全局查找
    rerender2(
      <StrictMode>
        <SettingsView
          session={SESSION_B}
          sessionGeneration={1}
          preferences={prefsV3Background}
          onSavePreferences={onSaveImmediateVoid}
        />
      </StrictMode>,
    )
    expect(secondFindRadio.checked).toBe(true)
    unmount()
  })

  test('P1-3: blocks canSubmit and reset while reloading during conflict rebase without current, and awaits reload before onResolveConflict', async () => {
    let resolveReload: ((value: Preferences) => void) | null = null
    const onReloadPreferences = vi.fn<NonNullable<SettingsViewProps['onReloadPreferences']>>(
      () =>
        new Promise<Preferences>((resolve) => {
          resolveReload = resolve
        }),
    )
    const onResolveConflict = vi.fn()
    const onSavePreferences = vi.fn<SettingsViewProps['onSavePreferences']>(async () => {
      throw { code: 'VERSION_CONFLICT', details: { baseVersion: 1, currentVersion: 4 } }
    })

    const { user } = renderSettings({
      onSavePreferences,
      onReloadPreferences,
      onResolveConflict,
    })

    await user.click(screen.getByRole('radio', { name: /实验库/ }))
    await user.click(screen.getByRole('button', { name: '保存设置' }))
    await screen.findByTestId('settings-conflict-banner')

    // Click rebase while current is absent -> starts reload
    await user.click(screen.getByRole('button', { name: '保留本地修改并基于最新版保存' }))
    expect(onReloadPreferences).toHaveBeenCalledTimes(1)

    // While reload is in-flight: onResolveConflict has NOT been called, banner remains visible & busy,
    // Save & Reset buttons are disabled
    expect(onResolveConflict).not.toHaveBeenCalled()
    expect(screen.getByTestId('settings-conflict-banner')).toBeTruthy()
    expect((screen.getByRole('button', { name: '保留本地修改并基于最新版保存' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: '采用服务器最新设置' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: '保存设置' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: '重置修改' }) as HTMLButtonElement).disabled).toBe(true)

    const serverV4: Preferences = {
      version: 4,
      home: 'find',
      pins: ['daily', 'workflow'],
      aiEnabled: false,
      textModelId: null,
      visionModelId: null,
    }

    await act(async () => {
      resolveReload?.(serverV4)
      await Promise.resolve()
    })

    await waitFor(() => expect(onResolveConflict).toHaveBeenCalledWith('rebase_local', serverV4))
    expect(screen.queryByTestId('settings-conflict-banner')).toBeNull()
    expect(screen.getByTestId('settings-version-badge').textContent).toContain('v4')
    expect((screen.getByRole('button', { name: '保存设置' }) as HTMLButtonElement).disabled).toBe(false)
  })

  test('P1-5: adding a pin and removing the last pin keep keyboard focus on an in-DOM control (never document.body)', async () => {
    const { user } = renderSettings({
      preferences: {
        ...DEFAULT_PREFS,
        pins: ['daily'],
      },
    })

    // Add '样品与文件' pin -> catalog button unmounts, focus moves to newly added pin's remove button
    await user.click(screen.getByRole('button', { name: '固定「样品与文件」' }))
    await waitFor(() => {
      const filesRemoveBtn = screen.getByRole('button', { name: '移除「样品与文件」' })
      expect(document.activeElement).toBe(filesRemoveBtn)
      expect(document.activeElement).not.toBe(document.body)
      expect(document.activeElement?.isConnected).toBe(true)
    })

    // Remove '样品与文件' -> focus moves to remaining neighbor '每日记录' remove button
    await user.click(screen.getByRole('button', { name: '移除「样品与文件」' }))
    await waitFor(() => {
      const dailyRemoveBtn = screen.getByRole('button', { name: '移除「每日记录」' })
      expect(document.activeElement).toBe(dailyRemoveBtn)
      expect(document.activeElement).not.toBe(document.body)
    })

    // Remove last pin '每日记录' -> focus moves to first available catalog 固定 button (never document.body)
    await user.click(screen.getByRole('button', { name: '移除「每日记录」' }))
    expect(screen.getByTestId('pins-counter').textContent).toBe('已固定 0 / 12')
    await waitFor(() => {
      const firstCatalogBtn = screen.getByRole('button', { name: '固定「每日记录」' })
      expect(document.activeElement).toBe(firstCatalogBtn)
      expect(document.activeElement).not.toBe(document.body)
      expect(document.activeElement?.isConnected).toBe(true)
    })
  })

  test('P2-1: legacy aiEnabled: true and retired models with empty availableModels show non-contradictory pending-off badge and clearing hints', async () => {
    const { user, onSavePreferences } = renderSettings({
      preferences: {
        ...DEFAULT_PREFS,
        aiEnabled: true,
        textModelId: 'legacy-text-v0',
        visionModelId: 'legacy-vision-v0',
      },
      availableModels: [],
    })

    expect(screen.getByTestId('ai-status-badge').textContent).toBe('AI 待关闭（当前部署未配置模型）')
    expect(screen.getByText('当前部署未配置可用模型，请取消勾选并保存以关闭 AI。')).toBeTruthy()
    expect(
      screen.getByText(
        '当前部署未配置可用文本模型，请选择「不使用 / 清除已停用模型」并保存以清除已停用模型。',
      ),
    ).toBeTruthy()
    expect(
      screen.getByText(
        '当前部署未配置可用视觉模型，请选择「不使用 / 清除已停用模型」并保存以清除已停用模型。',
      ),
    ).toBeTruthy()

    const aiCheckbox = screen.getByRole('checkbox', { name: /启用 AI 辅助整理/ }) as HTMLInputElement
    const textSelect = screen.getByLabelText('受管文本模型') as HTMLSelectElement
    const visionSelect = screen.getByLabelText('受管视觉模型') as HTMLSelectElement
    expect(aiCheckbox.disabled).toBe(false)
    expect(textSelect.disabled).toBe(false)
    expect(visionSelect.disabled).toBe(false)

    // User can uncheck AI, clear both retired models, and save cleanly
    await user.click(aiCheckbox)
    await user.selectOptions(textSelect, '')
    await user.selectOptions(visionSelect, '')
    expect(screen.getByTestId('ai-status-badge').textContent).toBe('AI 已关闭（未配置部署模型）')

    await user.click(screen.getByRole('button', { name: '保存设置' }))
    await waitFor(() => expect(onSavePreferences).toHaveBeenCalledTimes(1))
    const patch = (onSavePreferences as ReturnType<typeof vi.fn>).mock.calls[0]![0] as EditPreferences
    assertValidEditPatch(patch)
    expect(patch).toEqual({
      baseVersion: 1,
      aiEnabled: false,
      textModelId: null,
      visionModelId: null,
    })
  })

  test('P2-2: rebase reload matching local draft announces already-in-sync, and adopt without current/reload shows actionable error', async () => {
    // Part A: rebase reload returns server snapshot equal to local draft -> announces already in sync
    {
      const matchingServerV3: Preferences = {
        ...DEFAULT_PREFS,
        version: 3,
        home: 'library',
      }
      const onReloadPreferences = vi.fn(async () => matchingServerV3)
      const { user, unmount } = renderSettings({
        onReloadPreferences,
        onSavePreferences: vi.fn(async () => {
          throw { code: 'VERSION_CONFLICT', details: { baseVersion: 1, currentVersion: 3 } }
        }),
      })

      await user.click(screen.getByRole('radio', { name: /实验库/ }))
      await user.click(screen.getByRole('button', { name: '保存设置' }))
      await screen.findByTestId('settings-conflict-banner')

      await user.click(screen.getByRole('button', { name: '保留本地修改并基于最新版保存' }))
      const successBanner = await screen.findByTestId('settings-success-banner')
      expect(successBanner.textContent).toContain('服务器最新设置已与当前内容一致，无需重复保存。')
      expect(successBanner.textContent).not.toContain('请核对后重新保存')
      expect((screen.getByRole('button', { name: '保存设置' }) as HTMLButtonElement).disabled).toBe(true)
      unmount()
    }

    // Part B: adopt_server when BOTH current and onReloadPreferences are absent -> shows explicit error and keeps conflict visible
    {
      const onResolveConflict = vi.fn()
      const { user } = renderSettings({
        onResolveConflict,
        onSavePreferences: vi.fn(async () => {
          throw { code: 'VERSION_CONFLICT', details: { baseVersion: 1, currentVersion: 3 } }
        }),
      })

      await user.click(screen.getByRole('radio', { name: /实验库/ }))
      await user.click(screen.getByRole('button', { name: '保存设置' }))
      await screen.findByTestId('settings-conflict-banner')

      await user.click(screen.getByRole('button', { name: '采用服务器最新设置' }))
      const errorBanner = await screen.findByTestId('settings-error-banner')
      expect(errorBanner.textContent).toContain('缺少服务器最新设置，请刷新页面后重试。')
      expect(screen.getByTestId('settings-conflict-banner')).toBeTruthy()
      expect(onResolveConflict).not.toHaveBeenCalled()
    }
  })

  test('P2-3 & P2-6b: ignores non-integer/Infinity/NaN unsyncedCount and maps INVALID_RESPONSE & NOT_FOUND without raw echo', () => {
    for (const badCount of [Number.POSITIVE_INFINITY, Number.NaN, 1.5, -3]) {
      const { unmount } = renderSettings({ unsyncedCount: badCount })
      expect(screen.queryByTestId('settings-unsynced-banner')).toBeNull()
      unmount()
    }

    const invalidResp = mapPreferencesError({
      code: 'INVALID_RESPONSE',
      message: 'https://internal.invalid/raw?token=abc',
    })
    expect(invalidResp).toEqual({
      code: 'INVALID_RESPONSE',
      message: '服务器返回异常响应，请稍后重试。',
    })
    expect(invalidResp.message).not.toContain('internal.invalid')

    const notFound = mapPreferencesError({
      error: { code: 'NOT_FOUND', message: 'secret-user-row-missing' },
    })
    expect(notFound).toEqual({
      code: 'NOT_FOUND',
      message: '未找到当前账号的偏好设置，请刷新或重新登录。',
    })
    expect(notFound.message).not.toContain('secret-user-row-missing')
  })
})

describe('SettingsView — Codex REQ-G04-01 adversarial regression probes', () => {
  test('Probe #1a: blocks stale cross-account preferences while loading=true, enforces same-account re-login fence, and discards expired save responses', async () => {
    let resolveStaleSaveA: ((value: Preferences) => void) | null = null
    const onSavePreferences = vi.fn<SettingsViewProps['onSavePreferences']>(
      () =>
        new Promise<Preferences>((resolve) => {
          resolveStaleSaveA = resolve
        }),
    )

    const prefsA: Preferences = {
      version: 1,
      home: 'workbench',
      pins: ['private-A'],
      aiEnabled: false,
      textModelId: null,
      visionModelId: null,
    }
    const prefsB: Preferences = {
      version: 1,
      home: 'find',
      pins: ['private-B'],
      aiEnabled: false,
      textModelId: null,
      visionModelId: null,
    }

    const user = userEvent.setup()
    const { rerender, container } = render(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={1}
          preferences={prefsA}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )

    expect(container.textContent).toContain('private-A')

    // Trigger an in-flight save under Account A before switching
    await user.click(screen.getByRole('radio', { name: /实验库/ }))
    await user.click(screen.getByRole('button', { name: '保存设置' }))
    expect(onSavePreferences).toHaveBeenCalledTimes(1)

    // Switch to Account B with loading=true while parent STILL temporarily passes stale prefsA
    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_B}
          sessionGeneration={2}
          preferences={prefsA}
          loading={true}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )

    expect(screen.getByTestId('settings-view').getAttribute('data-settings-state')).toBe('loading')
    expect(container.textContent).toContain('正在载入设置与隐私')
    expect(container.textContent).not.toContain('private-A')
    expect(screen.queryByRole('radio', { name: /实验库/ })).toBeNull()
    expect(screen.queryByRole('button', { name: '保存设置' })).toBeNull()
    expect(onSavePreferences).toHaveBeenCalledTimes(1)

    // Late save response from Account A resolves while Account B is loading -> 100% discarded
    await act(async () => {
      resolveStaleSaveA?.({ ...prefsA, version: 9, home: 'library' })
      await Promise.resolve()
    })
    expect(screen.getByTestId('settings-view').getAttribute('data-settings-state')).toBe('loading')
    expect(container.textContent).not.toContain('private-A')

    // Account B's fresh preferences arrive with loading=false -> renders B cleanly
    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_B}
          sessionGeneration={2}
          preferences={prefsB}
          loading={false}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('settings-view').getAttribute('data-settings-state')).toBe('ready')
    expect(container.textContent).toContain('private-B')
    expect(container.textContent).not.toContain('private-A')
    expect((screen.getByRole('radio', { name: /全局查找/ }) as HTMLInputElement).checked).toBe(true)
    expect(screen.queryByTestId('settings-success-banner')).toBeNull()

    // Same-account re-login (B:gen2 -> B:gen3 loading=true with stale prefsB -> loading=false with SAME stale prefsB stays blocked!)
    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_B}
          sessionGeneration={3}
          preferences={prefsB}
          loading={true}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('settings-view').getAttribute('data-settings-state')).toBe('loading')
    expect(container.textContent).not.toContain('private-B')

    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_B}
          sessionGeneration={3}
          preferences={prefsB}
          loading={false}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('settings-view').getAttribute('data-settings-state')).toBe('loading')
    expect(container.textContent).not.toContain('private-B')
    expect(screen.queryByRole('button', { name: '保存设置' })).toBeNull()

    // Fresh object (even with identical field values!) unblocks B:gen3 immediately
    const freshPrefsBGen3: Preferences = { ...prefsB, pins: [...prefsB.pins] }
    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_B}
          sessionGeneration={3}
          preferences={freshPrefsBGen3}
          loading={false}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('settings-view').getAttribute('data-settings-state')).toBe('ready')
    expect(container.textContent).toContain('private-B')
  })

  test('Probe #1b: cross-account switch with loading=false but identical stale preferences object blocks leak until fresh object arrives', () => {
    const onSavePreferences = vi.fn<SettingsViewProps['onSavePreferences']>()
    const prefsA: Preferences = {
      version: 2,
      home: 'workbench',
      pins: ['private-A'],
      aiEnabled: false,
      textModelId: null,
      visionModelId: null,
    }
    const prefsB: Preferences = {
      version: 1,
      home: 'library',
      pins: ['private-B'],
      aiEnabled: false,
      textModelId: null,
      visionModelId: null,
    }

    const { rerender, container } = render(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={1}
          preferences={prefsA}
          loading={false}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )
    expect(container.textContent).toContain('private-A')

    // Switch to SESSION_B with loading=false while STILL passing exact same prefsA JS object reference
    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_B}
          sessionGeneration={2}
          preferences={prefsA}
          loading={false}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )

    expect(screen.getByTestId('settings-view').getAttribute('data-settings-state')).toBe('loading')
    expect(container.textContent).not.toContain('private-A')
    expect(screen.queryByRole('button', { name: '保存设置' })).toBeNull()
    expect(onSavePreferences).not.toHaveBeenCalled()

    // Once fresh prefsB arrives, renders B cleanly
    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_B}
          sessionGeneration={2}
          preferences={prefsB}
          loading={false}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('settings-view').getAttribute('data-settings-state')).toBe('ready')
    expect(container.textContent).toContain('private-B')
    expect(container.textContent).not.toContain('private-A')
    expect((screen.getByRole('radio', { name: /实验库/ }) as HTMLInputElement).checked).toBe(true)
  })

  test('Probe #2a: exact Codex VERSION_CONFLICT scenario — editing only home rebases onto v2 and sends STRICTLY { baseVersion: 2, home: "library" }', async () => {
    const models: readonly ModelOption[] = [
      { id: 'managed-text-v1', label: '受管文本 v1', capability: 'text', providerLabel: '院内托管' },
    ]
    const v1: Preferences = {
      version: 1,
      home: 'workbench',
      pins: ['daily', 'workflow'],
      aiEnabled: true,
      textModelId: 'managed-text-v1',
      visionModelId: null,
    }
    const v2: Preferences = {
      version: 2,
      home: 'workbench',
      pins: ['inbox'],
      aiEnabled: false,
      textModelId: null,
      visionModelId: null,
    }

    // Pure helper check
    expect(
      rebaseDraftOntoServer(v1, { ...preferencesToDraft(v1), home: 'library' }, v2),
    ).toEqual({
      home: 'library',
      pins: ['inbox'],
      aiEnabled: false,
      textModelId: null,
      visionModelId: null,
    })

    let attempt = 0
    const onSavePreferences = vi.fn<SettingsViewProps['onSavePreferences']>(async (patch) => {
      attempt += 1
      if (attempt === 1) {
        throw {
          code: 'VERSION_CONFLICT',
          details: { baseVersion: 1, currentVersion: 2, current: v2 },
        }
      }
      return {
        version: 3,
        home: patch.home ?? v2.home,
        pins: patch.pins ? [...patch.pins] : [...v2.pins],
        aiEnabled: patch.aiEnabled ?? v2.aiEnabled,
        textModelId: patch.textModelId !== undefined ? patch.textModelId : v2.textModelId,
        visionModelId: patch.visionModelId !== undefined ? patch.visionModelId : v2.visionModelId,
      }
    })

    const { user } = renderSettings({
      preferences: v1,
      availableModels: models,
      onSavePreferences,
    })

    // User ONLY edits home -> 'library'
    await user.click(screen.getByRole('radio', { name: /实验库/ }))
    await user.click(screen.getByRole('button', { name: '保存设置' }))
    await screen.findByTestId('settings-conflict-banner')

    // Click rebase -> adopts v2's unedited pins/aiEnabled/textModelId while keeping home='library'
    await user.click(screen.getByRole('button', { name: '保留本地修改并基于最新版保存' }))
    expect((screen.getByRole('radio', { name: /实验库/ }) as HTMLInputElement).checked).toBe(true)
    expect((screen.getByRole('checkbox', { name: /启用 AI 辅助整理/ }) as HTMLInputElement).checked).toBe(false)
    expect((screen.getByLabelText('受管文本模型') as HTMLSelectElement).value).toBe('')
    const pinRows = within(
      screen.getByRole('list', { name: '已固定快捷入口顺序' }),
    ).getAllByRole('listitem')
    expect(pinRows.map((row) => row.getAttribute('data-pin-id'))).toEqual(['inbox'])

    // Re-save -> STRICTLY { baseVersion: 2, home: 'library' }, ZERO clobbering!
    await user.click(screen.getByRole('button', { name: '保存设置' }))
    await waitFor(() => expect(onSavePreferences).toHaveBeenCalledTimes(2))
    const secondPatch = onSavePreferences.mock.calls[1]![0]
    assertValidEditPatch(secondPatch)
    expect(secondPatch).toEqual({ baseVersion: 2, home: 'library' })
  })

  test('Probe #2b: all reload/rebase paths (inline current, reload returning Preferences, reload returning void + prop update, and no-reload override) protect unedited fields', async () => {
    const models: readonly ModelOption[] = [
      { id: 'managed-text-v1', label: '受管文本 v1', capability: 'text', providerLabel: '院内托管' },
    ]
    const v1: Preferences = {
      version: 1,
      home: 'workbench',
      pins: ['daily', 'workflow'],
      aiEnabled: true,
      textModelId: 'managed-text-v1',
      visionModelId: null,
    }
    const v2: Preferences = {
      version: 2,
      home: 'workbench',
      pins: ['inbox'],
      aiEnabled: false,
      textModelId: null,
      visionModelId: null,
    }

    // Path B: onReloadPreferences returns Preferences (details omit current)
    {
      let attempt = 0
      const onSavePreferences = vi.fn<SettingsViewProps['onSavePreferences']>(async (patch) => {
        attempt += 1
        if (attempt === 1) {
          throw { code: 'VERSION_CONFLICT', details: { baseVersion: 1, currentVersion: 2 } }
        }
        return { ...v2, version: 3, home: patch.home ?? v2.home }
      })
      const onReloadPreferences = vi.fn(async () => v2)

      const { user, unmount } = renderSettings({
        preferences: v1,
        availableModels: models,
        onSavePreferences,
        onReloadPreferences,
      })

      await user.click(screen.getByRole('radio', { name: /实验库/ }))
      await user.click(screen.getByRole('button', { name: '保存设置' }))
      await screen.findByTestId('settings-conflict-banner')

      await user.click(screen.getByRole('button', { name: '保留本地修改并基于最新版保存' }))
      await waitFor(() => expect(onReloadPreferences).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(screen.getByTestId('settings-version-badge').textContent).toContain('v2'))

      expect((screen.getByRole('checkbox', { name: /启用 AI 辅助整理/ }) as HTMLInputElement).checked).toBe(false)
      await user.click(screen.getByRole('button', { name: '保存设置' }))
      await waitFor(() => expect(onSavePreferences).toHaveBeenCalledTimes(2))
      expect(onSavePreferences.mock.calls[1]![0]).toEqual({ baseVersion: 2, home: 'library' })
      unmount()
    }

    // Path C: onReloadPreferences returns void and parent updates preferences prop to v2
    {
      const user = userEvent.setup()
      let attempt = 0
      const onSavePreferences = vi.fn<SettingsViewProps['onSavePreferences']>(async (patch) => {
        attempt += 1
        if (attempt === 1) {
          throw { code: 'VERSION_CONFLICT', details: { baseVersion: 1, currentVersion: 2 } }
        }
        return { ...v2, version: 3, home: patch.home ?? v2.home }
      })
      let triggerParentPropUpdate: (() => void) | null = null
      const onReloadPreferences = vi.fn(async () => {
        triggerParentPropUpdate?.()
        return undefined
      })

      const { rerender, unmount } = render(
        <StrictMode>
          <SettingsView
            session={SESSION_A}
            sessionGeneration={1}
            preferences={v1}
            availableModels={models}
            onSavePreferences={onSavePreferences}
            onReloadPreferences={onReloadPreferences}
          />
        </StrictMode>,
      )

      triggerParentPropUpdate = () => {
        rerender(
          <StrictMode>
            <SettingsView
              session={SESSION_A}
              sessionGeneration={1}
              preferences={v2}
              availableModels={models}
              onSavePreferences={onSavePreferences}
              onReloadPreferences={onReloadPreferences}
            />
          </StrictMode>,
        )
      }

      await user.click(screen.getByRole('radio', { name: /实验库/ }))
      await user.click(screen.getByRole('button', { name: '保存设置' }))
      await screen.findByTestId('settings-conflict-banner')

      await user.click(screen.getByRole('button', { name: '保留本地修改并基于最新版保存' }))
      await waitFor(() => expect(screen.getByTestId('settings-version-badge').textContent).toContain('v2'))
      expect((screen.getByRole('checkbox', { name: /启用 AI 辅助整理/ }) as HTMLInputElement).checked).toBe(false)
      expect((screen.getByLabelText('受管文本模型') as HTMLSelectElement).value).toBe('')

      await user.click(screen.getByRole('button', { name: '保存设置' }))
      await waitFor(() => expect(onSavePreferences).toHaveBeenCalledTimes(2))
      expect(onSavePreferences.mock.calls[1]![0]).toEqual({ baseVersion: 2, home: 'library' })
      unmount()
    }

    // Path D: conflict without current AND without onReloadPreferences still emits only locally edited fields
    {
      let attempt = 0
      const onSavePreferences = vi.fn<SettingsViewProps['onSavePreferences']>(async (patch) => {
        attempt += 1
        if (attempt === 1) {
          throw { code: 'VERSION_CONFLICT', details: { baseVersion: 1, currentVersion: 2 } }
        }
        return { ...v2, version: 3, home: patch.home ?? v2.home }
      })

      const { user, unmount } = renderSettings({
        preferences: v1,
        availableModels: models,
        onSavePreferences,
      })

      await user.click(screen.getByRole('radio', { name: /实验库/ }))
      await user.click(screen.getByRole('button', { name: '保存设置' }))
      await screen.findByTestId('settings-conflict-banner')

      await user.click(screen.getByRole('button', { name: '保留本地修改并基于最新版保存' }))
      await user.click(screen.getByRole('button', { name: '保存设置' }))
      await waitFor(() => expect(onSavePreferences).toHaveBeenCalledTimes(2))
      expect(onSavePreferences.mock.calls[1]![0]).toEqual({ baseVersion: 2, home: 'library' })
      unmount()
    }
  })

  test('Probe #2c: explicit local edits to BOTH home and pins survive rebase while unedited AI fields adopt server v2', async () => {
    const models: readonly ModelOption[] = [
      { id: 'managed-text-v1', label: '受管文本 v1', capability: 'text', providerLabel: '院内托管' },
    ]
    const v1: Preferences = {
      version: 1,
      home: 'workbench',
      pins: ['daily', 'workflow'],
      aiEnabled: true,
      textModelId: 'managed-text-v1',
      visionModelId: null,
    }
    const v2: Preferences = {
      version: 2,
      home: 'find',
      pins: ['files'],
      aiEnabled: false,
      textModelId: null,
      visionModelId: null,
    }

    let attempt = 0
    const onSavePreferences = vi.fn<SettingsViewProps['onSavePreferences']>(async (patch) => {
      attempt += 1
      if (attempt === 1) {
        throw {
          code: 'VERSION_CONFLICT',
          details: { baseVersion: 1, currentVersion: 2, current: v2 },
        }
      }
      return {
        version: 3,
        home: patch.home ?? v2.home,
        pins: patch.pins ? [...patch.pins] : [...v2.pins],
        aiEnabled: patch.aiEnabled ?? v2.aiEnabled,
        textModelId: patch.textModelId !== undefined ? patch.textModelId : v2.textModelId,
        visionModelId: patch.visionModelId !== undefined ? patch.visionModelId : v2.visionModelId,
      }
    })

    const { user } = renderSettings({
      preferences: v1,
      availableModels: models,
      onSavePreferences,
    })

    // User explicitly edits BOTH home and pins
    await user.click(screen.getByRole('radio', { name: /实验库/ }))
    await user.click(screen.getByRole('button', { name: '固定「待整理」' }))
    await user.click(screen.getByRole('button', { name: '保存设置' }))
    await screen.findByTestId('settings-conflict-banner')

    await user.click(screen.getByRole('button', { name: '保留本地修改并基于最新版保存' }))
    expect((screen.getByRole('radio', { name: /实验库/ }) as HTMLInputElement).checked).toBe(true)
    expect((screen.getByRole('checkbox', { name: /启用 AI 辅助整理/ }) as HTMLInputElement).checked).toBe(false)
    expect((screen.getByLabelText('受管文本模型') as HTMLSelectElement).value).toBe('')

    await user.click(screen.getByRole('button', { name: '保存设置' }))
    await waitFor(() => expect(onSavePreferences).toHaveBeenCalledTimes(2))
    const patch = onSavePreferences.mock.calls[1]![0]
    assertValidEditPatch(patch)
    expect(patch).toEqual({
      baseVersion: 2,
      home: 'library',
      pins: ['daily', 'workflow', 'inbox'],
    })
  })

  test('Probe #2d: monotonic version guard — once v3 arrives, late v2 prop or late v2 reload NEVER downgrades v3', async () => {
    const v1: Preferences = { ...DEFAULT_PREFS, version: 1, home: 'workbench', pins: ['daily'] }
    const v2Stale: Preferences = { ...DEFAULT_PREFS, version: 2, home: 'library', pins: ['workflow'] }
    const v3Fresh: Preferences = { ...DEFAULT_PREFS, version: 3, home: 'find', pins: ['inbox'] }

    let resolveReload: ((value: Preferences) => void) | null = null
    const onReloadPreferences = vi.fn<NonNullable<SettingsViewProps['onReloadPreferences']>>(
      () =>
        new Promise<Preferences>((resolve) => {
          resolveReload = resolve
        }),
    )
    const onSavePreferences = vi.fn<SettingsViewProps['onSavePreferences']>(async () => {
      throw { code: 'VERSION_CONFLICT', details: { baseVersion: 1, currentVersion: 2 } }
    })

    const user = userEvent.setup()
    const { rerender } = render(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={1}
          preferences={v1}
          onSavePreferences={onSavePreferences}
          onReloadPreferences={onReloadPreferences}
        />
      </StrictMode>,
    )

    // v3 arrives via prop -> version badge shows v3 and home is 全局查找
    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={1}
          preferences={v3Fresh}
          onSavePreferences={onSavePreferences}
          onReloadPreferences={onReloadPreferences}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('settings-version-badge').textContent).toContain('v3')
    expect((screen.getByRole('radio', { name: /全局查找/ }) as HTMLInputElement).checked).toBe(true)

    // Late v2 arrives via prop -> MUST NOT downgrade v3 -> v2
    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={1}
          preferences={v2Stale}
          onSavePreferences={onSavePreferences}
          onReloadPreferences={onReloadPreferences}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('settings-version-badge').textContent).toContain('v3')
    expect((screen.getByRole('radio', { name: /全局查找/ }) as HTMLInputElement).checked).toBe(true)

    // Also verify late v2 from in-flight reload NEVER downgrades v3
    const { rerender: rerender2, unmount } = render(
      <StrictMode>
        <SettingsView
          session={SESSION_B}
          sessionGeneration={1}
          preferences={v1}
          onSavePreferences={onSavePreferences}
          onReloadPreferences={onReloadPreferences}
        />
      </StrictMode>,
    )
    const views = screen.getAllByTestId('settings-view')
    const secondView = views[views.length - 1]!

    await user.click(within(secondView).getByRole('radio', { name: /实验库/ }))
    await user.click(within(secondView).getByRole('button', { name: '保存设置' }))
    await within(secondView).findByTestId('settings-conflict-banner')

    // Start reload in adopt mode (returns v2 slowly)
    await user.click(within(secondView).getByRole('button', { name: '采用服务器最新设置' }))
    expect(onReloadPreferences).toHaveBeenCalledTimes(1)

    // Before reload resolves, v3 arrives via prop!
    rerender2(
      <StrictMode>
        <SettingsView
          session={SESSION_B}
          sessionGeneration={1}
          preferences={v3Fresh}
          onSavePreferences={onSavePreferences}
          onReloadPreferences={onReloadPreferences}
        />
      </StrictMode>,
    )
    expect(within(secondView).getByTestId('settings-version-badge').textContent).toContain('v3')
    expect((within(secondView).getByRole('radio', { name: /全局查找/ }) as HTMLInputElement).checked).toBe(true)

    // Now the stale reload resolves with v2 -> MUST NOT downgrade v3 to v2!
    await act(async () => {
      resolveReload?.(v2Stale)
      await Promise.resolve()
    })
    expect(within(secondView).getByTestId('settings-version-badge').textContent).toContain('v3')
    expect((within(secondView).getByRole('radio', { name: /全局查找/ }) as HTMLInputElement).checked).toBe(true)
    unmount()
  })

  test('Probe #2e: new edits made while reload is in-flight are preserved in BOTH rebase and adopt modes', async () => {
    const v1: Preferences = {
      version: 1,
      home: 'workbench',
      pins: ['daily', 'workflow'],
      aiEnabled: false,
      textModelId: null,
      visionModelId: null,
    }
    const v2: Preferences = {
      version: 2,
      home: 'find',
      pins: ['inbox'],
      aiEnabled: false,
      textModelId: null,
      visionModelId: null,
    }

    // Mode 1: rebase reload (returns Preferences) — user adds pin 'files' while reload is in-flight
    {
      let resolveReload: ((value: Preferences) => void) | null = null
      let attempt = 0
      const onSavePreferences = vi.fn<SettingsViewProps['onSavePreferences']>(async (patch) => {
        attempt += 1
        if (attempt === 1) {
          throw { code: 'VERSION_CONFLICT', details: { baseVersion: 1, currentVersion: 2 } }
        }
        return { ...v2, version: 3, home: patch.home ?? v2.home, pins: patch.pins ?? v2.pins }
      })
      const onReloadPreferences = vi.fn(
        () =>
          new Promise<Preferences>((resolve) => {
            resolveReload = resolve
          }),
      )

      const { user, unmount } = renderSettings({
        preferences: v1,
        onSavePreferences,
        onReloadPreferences,
      })

      await user.click(screen.getByRole('radio', { name: /实验库/ }))
      await user.click(screen.getByRole('button', { name: '保存设置' }))
      await screen.findByTestId('settings-conflict-banner')

      await user.click(screen.getByRole('button', { name: '保留本地修改并基于最新版保存' }))
      expect(onReloadPreferences).toHaveBeenCalledTimes(1)

      // Form controls remain editable while reloading; Save & Reset are disabled
      expect((screen.getByRole('button', { name: '保存设置' }) as HTMLButtonElement).disabled).toBe(true)
      expect((screen.getByRole('button', { name: '重置修改' }) as HTMLButtonElement).disabled).toBe(true)
      await user.click(screen.getByRole('button', { name: '固定「样品与文件」' }))

      await act(async () => {
        resolveReload?.(v2)
        await Promise.resolve()
      })

      await waitFor(() => expect(screen.getByTestId('settings-version-badge').textContent).toContain('v2'))
      expect((screen.getByRole('radio', { name: /实验库/ }) as HTMLInputElement).checked).toBe(true)
      const rows = within(screen.getByRole('list', { name: '已固定快捷入口顺序' })).getAllByRole('listitem')
      expect(rows.map((r) => r.getAttribute('data-pin-id'))).toEqual(['daily', 'workflow', 'files'])

      await user.click(screen.getByRole('button', { name: '保存设置' }))
      await waitFor(() => expect(onSavePreferences).toHaveBeenCalledTimes(2))
      expect(onSavePreferences.mock.calls[1]![0]).toEqual({
        baseVersion: 2,
        home: 'library',
        pins: ['daily', 'workflow', 'files'],
      })
      unmount()
    }

    // Mode 2: adopt reload (returns Preferences) — user adds pin 'files' while adopt reload is in-flight
    {
      let resolveReload: ((value: Preferences) => void) | null = null
      let attempt = 0
      const onSavePreferences = vi.fn<SettingsViewProps['onSavePreferences']>(async (patch) => {
        attempt += 1
        if (attempt === 1) {
          throw { code: 'VERSION_CONFLICT', details: { baseVersion: 1, currentVersion: 2 } }
        }
        return { ...v2, version: 3, home: patch.home ?? v2.home, pins: patch.pins ?? v2.pins }
      })
      const onReloadPreferences = vi.fn(
        () =>
          new Promise<Preferences>((resolve) => {
            resolveReload = resolve
          }),
      )

      const { user, unmount } = renderSettings({
        preferences: v1,
        onSavePreferences,
        onReloadPreferences,
      })

      await user.click(screen.getByRole('radio', { name: /实验库/ }))
      await user.click(screen.getByRole('button', { name: '保存设置' }))
      await screen.findByTestId('settings-conflict-banner')

      await user.click(screen.getByRole('button', { name: '采用服务器最新设置' }))
      expect(onReloadPreferences).toHaveBeenCalledTimes(1)

      // User makes a new edit during adopt reload: adds 'files' pin
      await user.click(screen.getByRole('button', { name: '固定「样品与文件」' }))

      await act(async () => {
        resolveReload?.(v2)
        await Promise.resolve()
      })

      await waitFor(() => expect(screen.getByTestId('settings-version-badge').textContent).toContain('v2'))
      // Server v2's home ('find') is adopted while the new in-flight pins edit is preserved!
      expect((screen.getByRole('radio', { name: /全局查找/ }) as HTMLInputElement).checked).toBe(true)
      const rows = within(screen.getByRole('list', { name: '已固定快捷入口顺序' })).getAllByRole('listitem')
      expect(rows.map((r) => r.getAttribute('data-pin-id'))).toEqual(['daily', 'workflow', 'files'])

      await user.click(screen.getByRole('button', { name: '保存设置' }))
      await waitFor(() => expect(onSavePreferences).toHaveBeenCalledTimes(2))
      expect(onSavePreferences.mock.calls[1]![0]).toEqual({
        baseVersion: 2,
        pins: ['daily', 'workflow', 'files'],
      })
      unmount()
    }

    // Mode 3: void rebase reload + prop update — user adds pin 'files' while reload is in-flight
    {
      const user = userEvent.setup()
      let resolveReload: (() => void) | null = null
      let attempt = 0
      const onSavePreferences = vi.fn<SettingsViewProps['onSavePreferences']>(async (patch) => {
        attempt += 1
        if (attempt === 1) {
          throw { code: 'VERSION_CONFLICT', details: { baseVersion: 1, currentVersion: 2 } }
        }
        return { ...v2, version: 3, home: patch.home ?? v2.home, pins: patch.pins ?? v2.pins }
      })
      const onReloadPreferences = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveReload = resolve
          }),
      )

      const { rerender, unmount } = render(
        <StrictMode>
          <SettingsView
            session={SESSION_A}
            sessionGeneration={1}
            preferences={v1}
            onSavePreferences={onSavePreferences}
            onReloadPreferences={onReloadPreferences}
          />
        </StrictMode>,
      )

      await user.click(screen.getByRole('radio', { name: /实验库/ }))
      await user.click(screen.getByRole('button', { name: '保存设置' }))
      await screen.findByTestId('settings-conflict-banner')

      await user.click(screen.getByRole('button', { name: '保留本地修改并基于最新版保存' }))
      await user.click(screen.getByRole('button', { name: '固定「样品与文件」' }))

      // Parent pushes v2 prop and resolves void reload
      rerender(
        <StrictMode>
          <SettingsView
            session={SESSION_A}
            sessionGeneration={1}
            preferences={v2}
            onSavePreferences={onSavePreferences}
            onReloadPreferences={onReloadPreferences}
          />
        </StrictMode>,
      )
      await act(async () => {
        resolveReload?.()
        await Promise.resolve()
      })

      expect(screen.getByTestId('settings-version-badge').textContent).toContain('v2')
      expect((screen.getByRole('radio', { name: /实验库/ }) as HTMLInputElement).checked).toBe(true)
      const rows = within(screen.getByRole('list', { name: '已固定快捷入口顺序' })).getAllByRole('listitem')
      expect(rows.map((r) => r.getAttribute('data-pin-id'))).toEqual(['daily', 'workflow', 'files'])

      await user.click(screen.getByRole('button', { name: '保存设置' }))
      await waitFor(() => expect(onSavePreferences).toHaveBeenCalledTimes(2))
      expect(onSavePreferences.mock.calls[1]![0]).toEqual({
        baseVersion: 2,
        home: 'library',
        pins: ['daily', 'workflow', 'files'],
      })
      unmount()
    }
  })

  test('Harness updateState auto-increments sessionGeneration and clears stale conflict/preferences on account switch or sign-out', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)

    const harness = await mountReady(host, {
      session: SESSION_A,
      sessionGeneration: 1,
      preferences: { ...DEFAULT_PREFS, pins: ['private-A'] },
      simulateNextConflict: true,
      simulateNextErrorCode: 'RATE_LIMITED',
      conflict: { baseVersion: 1, currentVersion: 2 },
    })

    try {
      await within(host).findByText('private-A')

      // Switch to SESSION_B without passing sessionGeneration or preferences -> auto-bumps generation & clears stale state
      act(() => {
        harness.setState({ session: SESSION_B })
      })

      const stateAfterSwitch = harness.getState()
      expect(stateAfterSwitch.sessionGeneration).toBe(2)
      expect(stateAfterSwitch.preferences).toBeNull()
      expect(stateAfterSwitch.conflict).toBeNull()
      expect(stateAfterSwitch.simulateNextConflict).toBeNull()
      expect(stateAfterSwitch.simulateNextErrorCode).toBeNull()
      expect(host.textContent).not.toContain('private-A')

      // Sign out -> auto-bumps generation again and renders signed-out state
      act(() => {
        harness.setState({ session: null })
      })
      expect(harness.getState().sessionGeneration).toBe(3)
      expect(harness.getState().preferences).toBeNull()
      expect(within(host).getByTestId('settings-view').getAttribute('data-settings-state')).toBe(
        'signed-out',
      )
    } finally {
      act(() => {
        harness.unmount()
      })
      host.remove()
    }
  })
})

describe('SettingsView — Codex REQ-G04-02 adversarial regression probes', () => {
  test('extractConflictFromError never fabricates baseVersion + 1 when details/currentVersion/current are absent or malformed', () => {
    expect(extractConflictFromError({ code: 'VERSION_CONFLICT' }, 1)).toEqual({
      baseVersion: 1,
      currentVersion: null,
    })
    expect(extractConflictFromError({ code: 'VERSION_CONFLICT', details: {} }, 3)).toEqual({
      baseVersion: 3,
      currentVersion: null,
    })
    expect(
      extractConflictFromError(
        { code: 'VERSION_CONFLICT', details: { baseVersion: 2, currentVersion: 'invalid' } },
        1,
      ),
    ).toEqual({
      baseVersion: 2,
      currentVersion: null,
    })
    expect(extractConflictFromError(new Error('VERSION_CONFLICT'), 5)).toEqual({
      baseVersion: 5,
      currentVersion: null,
    })
  })

  test('REQ-G04-02 Probe #1: same-scope loading=true -> false preserves dirty draft, rejects late v2 downgrade via versionFloor, rebases onto v4, and hard-resets cross-account', async () => {
    const v3: Preferences = {
      version: 3,
      home: 'workbench',
      pins: ['daily', 'workflow'],
      aiEnabled: false,
      textModelId: null,
      visionModelId: null,
    }
    const v2Stale: Preferences = {
      version: 2,
      home: 'find',
      pins: ['files'],
      aiEnabled: false,
      textModelId: null,
      visionModelId: null,
    }
    const v4Newer: Preferences = {
      version: 4,
      home: 'workbench',
      pins: ['daily', 'inbox'],
      aiEnabled: false,
      textModelId: null,
      visionModelId: null,
    }
    const prefsA: Preferences = {
      ...v3,
      pins: ['private-A'],
    }
    const prefsBV1: Preferences = {
      version: 1,
      home: 'find',
      pins: ['private-B'],
      aiEnabled: false,
      textModelId: null,
      visionModelId: null,
    }

    const onSavePreferences = vi.fn<SettingsViewProps['onSavePreferences']>(async (patch) => ({
      version: patch.baseVersion + 1,
      home: patch.home ?? v3.home,
      pins: patch.pins ? [...patch.pins] : [...v3.pins],
      aiEnabled: patch.aiEnabled ?? v3.aiEnabled,
      textModelId: patch.textModelId !== undefined ? patch.textModelId : v3.textModelId,
      visionModelId: patch.visionModelId !== undefined ? patch.visionModelId : v3.visionModelId,
    }))

    const user = userEvent.setup()
    const { rerender, container } = render(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={1}
          preferences={v3}
          loading={false}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )

    expect(screen.getByTestId('settings-version-badge').textContent).toContain('v3')

    // User edits home -> 'library' (dirty draft on v3)
    await user.click(screen.getByRole('radio', { name: /实验库/ }))
    expect((screen.getByRole('radio', { name: /实验库/ }) as HTMLInputElement).checked).toBe(true)

    // 1) Same session + same sessionGeneration: loading=true hides preferences & omits Save button
    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={1}
          preferences={v3}
          loading={true}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('settings-view').getAttribute('data-settings-state')).toBe('loading')
    expect(screen.queryByRole('radio', { name: /实验库/ })).toBeNull()
    expect(screen.queryByRole('button', { name: '保存设置' })).toBeNull()

    // loading=false with SAME v3 -> restores v3 AND dirty home='library' draft!
    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={1}
          preferences={v3}
          loading={false}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('settings-view').getAttribute('data-settings-state')).toBe('ready')
    expect(screen.getByTestId('settings-version-badge').textContent).toContain('v3')
    expect((screen.getByRole('radio', { name: /实验库/ }) as HTMLInputElement).checked).toBe(true)
    expect((screen.getByRole('button', { name: '保存设置' }) as HTMLButtonElement).disabled).toBe(false)

    // 2) Same session + same sessionGeneration: loading=true (even with preferences=null) -> loading=false with LATE STALE v2
    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={1}
          preferences={null}
          loading={true}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('settings-view').getAttribute('data-settings-state')).toBe('loading')

    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={1}
          preferences={v2Stale}
          loading={false}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )
    // Monotonic versionFloor rejects v2 downgrade -> stays v3 with dirty home='library' intact!
    expect(screen.getByTestId('settings-view').getAttribute('data-settings-state')).toBe('ready')
    expect(screen.getByTestId('settings-version-badge').textContent).toContain('v3')
    expect((screen.getByRole('radio', { name: /实验库/ }) as HTMLInputElement).checked).toBe(true)

    // Saving submits { baseVersion: 3, home: 'library' } (never downgraded to v2!)
    await user.click(screen.getByRole('button', { name: '保存设置' }))
    await waitFor(() => expect(onSavePreferences).toHaveBeenCalledTimes(1))
    const savedPatch = onSavePreferences.mock.calls[0]![0]
    assertValidEditPatch(savedPatch)
    expect(savedPatch).toEqual({ baseVersion: 3, home: 'library' })

    // 3) Same scope loading=true -> loading=false with newer v4 rebases dirty edit onto v4
    const { rerender: rerenderRebase, unmount: unmountRebase } = render(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={2}
          preferences={v3}
          loading={false}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )
    const viewsAfterRebaseMount = screen.getAllByTestId('settings-view')
    const rebaseView = viewsAfterRebaseMount[viewsAfterRebaseMount.length - 1]!
    await user.click(within(rebaseView).getByRole('radio', { name: /实验库/ }))

    rerenderRebase(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={2}
          preferences={v3}
          loading={true}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )
    rerenderRebase(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={2}
          preferences={v4Newer}
          loading={false}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )
    expect(within(rebaseView).getByTestId('settings-version-badge').textContent).toContain('v4')
    expect((within(rebaseView).getByRole('radio', { name: /实验库/ }) as HTMLInputElement).checked).toBe(true)
    const rebasedPins = within(
      within(rebaseView).getByRole('list', { name: '已固定快捷入口顺序' }),
    ).getAllByRole('listitem')
    expect(rebasedPins.map((row) => row.getAttribute('data-pin-id'))).toEqual(['daily', 'inbox'])
    unmountRebase()

    // 4) Cross-account SESSION_A (v3, private-A) -> SESSION_B (loading=true -> false, v1, private-B) STILL hard-resets completely!
    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={10}
          preferences={prefsA}
          loading={false}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )
    expect(container.textContent).toContain('private-A')
    await user.click(screen.getByRole('radio', { name: /实验库/ }))
    expect((screen.getByRole('radio', { name: /实验库/ }) as HTMLInputElement).checked).toBe(true)

    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_B}
          sessionGeneration={11}
          preferences={prefsA}
          loading={true}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('settings-view').getAttribute('data-settings-state')).toBe('loading')
    expect(container.textContent).not.toContain('private-A')
    expect(screen.queryByRole('button', { name: '保存设置' })).toBeNull()

    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_B}
          sessionGeneration={11}
          preferences={prefsBV1}
          loading={false}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('settings-view').getAttribute('data-settings-state')).toBe('ready')
    expect(screen.getByTestId('settings-version-badge').textContent).toContain('v1')
    expect(container.textContent).toContain('private-B')
    expect(container.textContent).not.toContain('private-A')
    expect((screen.getByRole('radio', { name: /全局查找/ }) as HTMLInputElement).checked).toBe(true)
    expect((screen.getByRole('radio', { name: /实验库/ }) as HTMLInputElement).checked).toBe(false)
    expect((screen.getByRole('button', { name: '保存设置' }) as HTMLButtonElement).disabled).toBe(true)
  })

  test('REQ-G04-02 Probe #2: bare VERSION_CONFLICT without details or onReloadPreferences never fabricates v2, preserves edits, and reloads cleanly when onReloadPreferences exists', async () => {
    // Part A: bare { code: 'VERSION_CONFLICT' } with NO details and NO onReloadPreferences
    {
      const onResolveConflict = vi.fn()
      const onSavePreferences = vi.fn<SettingsViewProps['onSavePreferences']>(async () => {
        throw { code: 'VERSION_CONFLICT' }
      })

      const { user, container, unmount } = renderSettings({
        preferences: DEFAULT_PREFS,
        onSavePreferences,
        onResolveConflict,
      })

      // User explicitly pins 'inbox' and clicks Save
      await user.click(screen.getByRole('button', { name: '固定「待整理」' }))
      await user.click(screen.getByRole('button', { name: '保存设置' }))

      const conflictBanner = await screen.findByTestId('settings-conflict-banner')
      expect(conflictBanner.textContent).toContain(
        '当前修改基于 v1，服务器返回版本冲突但未附带最新基线版本，本地未提交修改已保留。',
      )
      expect(conflictBanner.textContent).toContain(
        '服务器未返回最新基线版本且当前未提供重载接口，已保留全部本地编辑，请刷新页面后重试。',
      )
      // Must NEVER invent v2 or leak vnull anywhere in the view
      expect(conflictBanner.textContent).not.toContain('v2')
      expect(container.textContent).not.toContain('v2')
      expect(container.textContent).not.toContain('vnull')

      // Conflict action buttons AND Save button stay disabled so baseVersion: 2 can never be fabricated
      const adoptBtn = screen.getByRole('button', { name: '采用服务器最新设置' }) as HTMLButtonElement
      const rebaseBtn = screen.getByRole('button', {
        name: '保留本地修改并基于最新版保存',
      }) as HTMLButtonElement
      const saveBtn = screen.getByRole('button', { name: '保存设置' }) as HTMLButtonElement
      expect(adoptBtn.disabled).toBe(true)
      expect(rebaseBtn.disabled).toBe(true)
      expect(saveBtn.disabled).toBe(true)

      await user.click(rebaseBtn)
      await user.click(saveBtn)
      expect(onSavePreferences).toHaveBeenCalledTimes(1)
      expect(onResolveConflict).not.toHaveBeenCalled()
      expect(screen.getByTestId('settings-conflict-banner')).toBeTruthy()
      expect(screen.getByTestId('settings-version-badge').textContent).toContain('v1')

      // User's pinned 'inbox' remains 100% preserved
      const pinRows = within(
        screen.getByRole('list', { name: '已固定快捷入口顺序' }),
      ).getAllByRole('listitem')
      expect(pinRows.map((row) => row.getAttribute('data-pin-id'))).toEqual([
        'daily',
        'workflow',
        'inbox',
      ])
      unmount()
    }

    // Part B: bare { code: 'VERSION_CONFLICT' } WITH onReloadPreferences returning real v4 -> loads v4 and preserves 'inbox'
    {
      const serverV4: Preferences = {
        version: 4,
        home: 'find',
        pins: ['daily', 'workflow'],
        aiEnabled: false,
        textModelId: null,
        visionModelId: null,
      }
      let attempt = 0
      const onSavePreferences = vi.fn<SettingsViewProps['onSavePreferences']>(async (patch) => {
        attempt += 1
        if (attempt === 1) {
          throw { code: 'VERSION_CONFLICT' }
        }
        return {
          ...serverV4,
          version: patch.baseVersion + 1,
          pins: patch.pins ? [...patch.pins] : [...serverV4.pins],
        }
      })
      const onReloadPreferences = vi.fn(async () => serverV4)
      const onResolveConflict = vi.fn()

      const { user, container, unmount } = renderSettings({
        preferences: DEFAULT_PREFS,
        onSavePreferences,
        onReloadPreferences,
        onResolveConflict,
      })

      await user.click(screen.getByRole('button', { name: '固定「待整理」' }))
      await user.click(screen.getByRole('button', { name: '保存设置' }))

      const conflictBanner = await screen.findByTestId('settings-conflict-banner')
      expect(conflictBanner.textContent).toContain(
        '当前修改基于 v1，服务器返回版本冲突但未附带最新基线版本，本地未提交修改已保留。',
      )
      expect(container.textContent).not.toContain('v2')

      // Click reload-with-rebase button -> fetches real v4 and preserves 'inbox' while adopting unedited server home='find'
      const reloadRebaseBtn = screen.getByRole('button', {
        name: '重新载入最新设置（保留本地修改）',
      }) as HTMLButtonElement
      expect(reloadRebaseBtn.disabled).toBe(false)
      await user.click(reloadRebaseBtn)

      await waitFor(() => expect(onReloadPreferences).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(screen.getByTestId('settings-version-badge').textContent).toContain('v4'))
      expect(screen.queryByTestId('settings-conflict-banner')).toBeNull()
      expect(onResolveConflict).toHaveBeenCalledWith('rebase_local', serverV4)
      expect((screen.getByRole('radio', { name: /全局查找/ }) as HTMLInputElement).checked).toBe(true)

      const pinRows = within(
        screen.getByRole('list', { name: '已固定快捷入口顺序' }),
      ).getAllByRole('listitem')
      expect(pinRows.map((row) => row.getAttribute('data-pin-id'))).toEqual([
        'daily',
        'workflow',
        'inbox',
      ])

      // Re-submit cleanly sends real baseVersion: 4 with ONLY pins changed
      await user.click(screen.getByRole('button', { name: '保存设置' }))
      await waitFor(() => expect(onSavePreferences).toHaveBeenCalledTimes(2))
      const secondPatch = onSavePreferences.mock.calls[1]![0]
      assertValidEditPatch(secondPatch)
      expect(secondPatch).toEqual({
        baseVersion: 4,
        pins: ['daily', 'workflow', 'inbox'],
      })
      unmount()
    }
  })

  test('REQ-G04-03: same-scope (true,null) -> (false,null) failure -> (true,null) -> (false,v1) retry hides empty state, preserves dirty edits & versionFloor, and isolates A -> B -> A saves', async () => {
    const v1: Preferences = {
      version: 1,
      home: 'workbench',
      pins: ['daily', 'workflow'],
      aiEnabled: false,
      textModelId: null,
      visionModelId: null,
    }
    let resolvePendingA: ((saved: Preferences) => void) | null = null
    const onSavePreferences = vi.fn<SettingsViewProps['onSavePreferences']>(async (patch) => ({
      ...v1,
      version: patch.baseVersion + 1,
      home: patch.home ?? v1.home,
    }))

    const { user, rerender, container } = renderSettings({
      session: SESSION_A,
      sessionGeneration: 1,
      preferences: v1,
      loading: false,
      onSavePreferences,
    })

    // User changes home to 'library' on v1
    await user.click(screen.getByRole('radio', { name: /实验库/ }))
    expect((screen.getByRole('radio', { name: /实验库/ }) as HTMLInputElement).checked).toBe(true)

    // 1. (loading=true, preferences=null) -> loading state hides preference values & submit
    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={1}
          preferences={null}
          loading
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('settings-view').getAttribute('data-settings-state')).toBe('loading')
    expect(screen.queryByRole('radio', { name: /实验库/ })).toBeNull()
    expect(screen.queryByRole('button', { name: '保存设置' })).toBeNull()

    // 2. (loading=false, preferences=null) -> failed reload renders empty state & hides controls/submit
    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={1}
          preferences={null}
          loading={false}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('settings-view').getAttribute('data-settings-state')).toBe('empty')
    expect(screen.queryByRole('radio', { name: /实验库/ })).toBeNull()
    expect(screen.queryByRole('button', { name: '保存设置' })).toBeNull()
    expect(container.textContent).not.toContain('当前版本 v1')

    // 3. (loading=true, preferences=null) -> retry loading
    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={1}
          preferences={null}
          loading
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('settings-view').getAttribute('data-settings-state')).toBe('loading')

    // 4. (loading=false, preferences=v1) -> retry recovers valid v1; dirty 'library' & versionFloor preserved!
    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={1}
          preferences={v1}
          loading={false}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('settings-view').getAttribute('data-settings-state')).toBe('ready')
    expect((screen.getByRole('radio', { name: /实验库/ }) as HTMLInputElement).checked).toBe(true)

    await user.click(screen.getByRole('button', { name: '保存设置' }))
    await waitFor(() => expect(onSavePreferences).toHaveBeenCalledTimes(1))
    expect(onSavePreferences.mock.calls[0]![0]).toEqual({ baseVersion: 1, home: 'library' })

    // 5. Same-scope v3 -> (true,null) -> (false,null) -> (false,v2) retains versionFloor=3 (no downgrade)
    const v3: Preferences = { ...v1, version: 3, home: 'workbench' }
    const staleV2: Preferences = { ...v1, version: 2, home: 'library' }
    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={1}
          preferences={v3}
          loading={false}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )
    await user.click(screen.getByRole('radio', { name: /全局查找/ }))
    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={1}
          preferences={null}
          loading
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )
    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={1}
          preferences={null}
          loading={false}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )
    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={1}
          preferences={staleV2}
          loading={false}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('settings-version-badge').textContent).toContain('v3')
    expect((screen.getByRole('radio', { name: /全局查找/ }) as HTMLInputElement).checked).toBe(true)

    // 6. A -> B -> A round-trip: in-flight save from first A cannot pollute second A session
    onSavePreferences.mockImplementationOnce(
      () =>
        new Promise<Preferences>((resolve) => {
          resolvePendingA = resolve
        }),
    )
    await user.click(screen.getByRole('button', { name: '保存设置' }))
    expect(onSavePreferences).toHaveBeenCalledTimes(2)

    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_B}
          sessionGeneration={2}
          preferences={{ ...v1, version: 1, home: 'find' }}
          loading={false}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )
    expect((screen.getByRole('radio', { name: /全局查找/ }) as HTMLInputElement).checked).toBe(true)

    rerender(
      <StrictMode>
        <SettingsView
          session={SESSION_A}
          sessionGeneration={3}
          preferences={v1}
          loading={false}
          onSavePreferences={onSavePreferences}
        />
      </StrictMode>,
    )
    expect((screen.getByRole('radio', { name: /工作台/ }) as HTMLInputElement).checked).toBe(true)
    expect(screen.getByTestId('settings-version-badge').textContent).toContain('v1')

    await act(async () => {
      resolvePendingA?.({ ...v3, version: 4, home: 'find' })
    })
    expect((screen.getByRole('radio', { name: /工作台/ }) as HTMLInputElement).checked).toBe(true)
    expect(screen.getByTestId('settings-version-badge').textContent).toContain('v1')
  })
})
