import { useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import type { SaveState, Session } from '../../../../contracts/core.ts'
import type { EditPreferences, Preferences } from '../../../../contracts/identity.ts'
import {
  ConflictDiffIcon,
  FailedAlertIcon,
  PartialPendingIcon,
  SaveStatus,
  SyncedCheckIcon,
} from '../../ui/index.ts'
import {
  HOME_VIEW_OPTIONS,
  MAX_PINS,
  addPin,
  buildEditPreferencesPatch,
  computePreferencesDiff,
  extractConflictFromError,
  filterModelsByCapability,
  isDraftDirty,
  mapPreferencesError,
  mergePinCatalog,
  movePin,
  preferencesToDraft,
  rebaseDraftOntoServer,
  removePin,
  resolvePinLabel,
  sanitizePreferences,
  type HomeViewId,
  type ModelOption,
  type PinCatalogItem,
  type PreferencesConflictState,
  type PreferencesDraft,
  type PreferencesValidationIssue,
} from './settings-validation.ts'
import styles from './settings.module.css'

export type ConflictResolutionAction = 'adopt_server' | 'rebase_local'

export type SettingsViewProps = {
  session: Session | null
  sessionGeneration?: number | undefined
  preferences: Preferences | null
  availableModels?: readonly ModelOption[] | undefined
  pinCatalog?: readonly PinCatalogItem[] | undefined
  offline?: boolean | undefined
  unsyncedCount?: number | undefined
  saveState?: SaveState | undefined
  saveDetail?: string | undefined
  conflict?: PreferencesConflictState | null | undefined
  loading?: boolean | undefined
  onSavePreferences: (patch: EditPreferences) => Promise<Preferences | void> | Preferences | void
  onReloadPreferences?: (() => Promise<Preferences | void> | Preferences | void) | undefined
  onResolveConflict?:
    | ((action: ConflictResolutionAction, serverCurrent?: Preferences | undefined) => void)
    | undefined
  onOpenAccount?: (() => void) | undefined
  onOpenSyncQueue?: (() => void) | undefined
  onRetrySync?: (() => void) | undefined
}

function buildAccountScopeKey(session: Session | null, sessionGeneration: number): string {
  if (!session) return JSON.stringify(['signed-out', sessionGeneration])
  return JSON.stringify(['signed-in', session.userId, session.spaceId, sessionGeneration])
}

function serializePreferences(prefs: Preferences | null): string {
  if (!prefs) return 'null'
  return JSON.stringify([
    prefs.version,
    prefs.home,
    prefs.pins,
    prefs.aiEnabled,
    prefs.textModelId,
    prefs.visionModelId,
  ])
}

export function SettingsView({
  session,
  sessionGeneration = 0,
  preferences,
  availableModels = [],
  pinCatalog,
  offline = false,
  unsyncedCount = 0,
  saveState,
  saveDetail,
  conflict = null,
  loading = false,
  onSavePreferences,
  onReloadPreferences,
  onResolveConflict,
  onOpenAccount,
  onOpenSyncQueue,
  onRetrySync,
}: SettingsViewProps) {
  const accountScopeKey = buildAccountScopeKey(session, sessionGeneration)
  const prefsSignature = serializePreferences(preferences)

  const [trackedScopeKey, setTrackedScopeKey] = useState(accountScopeKey)
  const [trackedPreferences, setTrackedPreferences] = useState<Preferences | null>(preferences)
  const [trackedPrefsSignature, setTrackedPrefsSignature] = useState(prefsSignature)
  const [trackedLoading, setTrackedLoading] = useState(loading)
  const [staleBlockedPrefs, setStaleBlockedPrefs] = useState<Preferences | null>(null)
  const [versionFloor, setVersionFloor] = useState<number>(() => {
    const initial = session && !loading && preferences ? sanitizePreferences(preferences) : null
    return initial ? initial.version : 0
  })
  const [committedBaseline, setCommittedBaseline] = useState<Preferences | null>(() =>
    session && !loading && preferences ? sanitizePreferences(preferences) : null,
  )
  const [editOriginBaseline, setEditOriginBaseline] = useState<PreferencesDraft | null>(() =>
    session && !loading && preferences ? sanitizePreferences(preferences) : null,
  )
  const [draft, setDraft] = useState<PreferencesDraft | null>(() => {
    const initial = session && !loading && preferences ? sanitizePreferences(preferences) : null
    return initial ? preferencesToDraft(initial) : null
  })
  const [baseVersionOverride, setBaseVersionOverride] = useState<number | undefined>(undefined)
  const [pendingPropSyncMode, setPendingPropSyncMode] = useState<'none' | 'adopt' | 'rebase'>('none')
  const [validationIssues, setValidationIssues] = useState<readonly PreferencesValidationIssue[]>([])
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [successNotice, setSuccessNotice] = useState<string | null>(null)
  const [internalConflict, setInternalConflict] = useState<PreferencesConflictState | null>(null)
  const [saving, setSaving] = useState(false)
  const [reloading, setReloading] = useState(false)
  const [announcement, setAnnouncement] = useState<{ text: string, seq: number }>({ text: '', seq: 0 })

  const activeScopeRef = useRef(accountScopeKey)
  const prevLoadingRef = useRef(loading)
  const prevPrefsMissingRef = useRef(preferences === null)
  const latestPrefsSignatureRef = useRef(prefsSignature)
  const latestDraftRef = useRef(draft)
  const latestCommittedRef = useRef(committedBaseline)
  const latestEditOriginRef = useRef(editOriginBaseline)
  const latestVersionFloorRef = useRef(versionFloor)
  const requestSeqRef = useRef(0)
  const editCountRef = useRef(0)

  const pinButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const catalogAddButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const pinsHeadingRef = useRef<HTMLHeadingElement>(null)
  const aiToggleRef = useRef<HTMLInputElement>(null)
  const textModelSelectRef = useRef<HTMLSelectElement>(null)
  const visionModelSelectRef = useRef<HTMLSelectElement>(null)
  const saveButtonRef = useRef<HTMLButtonElement>(null)
  const conflictBannerRef = useRef<HTMLDivElement>(null)

  const headingId = useId()
  const homeGroupName = useId()
  const pinLimitNoteId = useId()
  const aiToggleId = useId()
  const aiHintId = useId()
  const aiErrorId = useId()
  const textModelSelectId = useId()
  const textModelHintId = useId()
  const textModelErrorId = useId()
  const visionModelSelectId = useId()
  const visionModelHintId = useId()
  const visionModelErrorId = useId()
  const offlineSaveHintId = useId()

  // Synchronously reset all local state during render on account/space/generation change
  // so zero frames can leak Account A's draft, preferences, errors, notices, or conflict into Account B.
  if (!Object.is(trackedScopeKey, accountScopeKey)) {
    const isStaleDuringSwitch =
      loading || (preferences !== null && Object.is(preferences, trackedPreferences))
    const nextCommitted =
      session && !isStaleDuringSwitch && preferences ? sanitizePreferences(preferences) : null

    setTrackedScopeKey(accountScopeKey)
    setTrackedPreferences(preferences)
    setTrackedPrefsSignature(prefsSignature)
    setTrackedLoading(loading)
    setStaleBlockedPrefs(isStaleDuringSwitch ? preferences : null)
    setVersionFloor(nextCommitted ? nextCommitted.version : 0)
    setCommittedBaseline(nextCommitted)
    setEditOriginBaseline(nextCommitted)
    setDraft(nextCommitted ? preferencesToDraft(nextCommitted) : null)
    setBaseVersionOverride(undefined)
    setPendingPropSyncMode('none')
    setValidationIssues([])
    setErrorMessage(null)
    setSuccessNotice(null)
    setInternalConflict(null)
    setSaving(false)
    setReloading(false)
    setAnnouncement({ text: '', seq: 0 })
  } else if (
    !Object.is(trackedLoading, loading) ||
    !Object.is(trackedPreferences, preferences) ||
    !Object.is(trackedPrefsSignature, prefsSignature)
  ) {
    const prevLoading = trackedLoading
    const prevSignature = trackedPrefsSignature
    setTrackedLoading(loading)
    setTrackedPreferences(preferences)
    setTrackedPrefsSignature(prefsSignature)

    if (loading) {
      // Same-scope loading toggle: hide preference values in UI and cancel in-flight ops,
      // while preserving committedBaseline, editOriginBaseline, dirty draft, and versionFloor.
      if (staleBlockedPrefs !== null && (preferences === null || !Object.is(preferences, staleBlockedPrefs))) {
        setStaleBlockedPrefs(null)
      }
      if (!prevLoading) {
        setSaving(false)
        setReloading(false)
      }
    } else if (staleBlockedPrefs !== null) {
      if (preferences === null) {
        setStaleBlockedPrefs(null)
        setCommittedBaseline(null)
        setEditOriginBaseline(null)
        setDraft(null)
        setBaseVersionOverride(undefined)
        setPendingPropSyncMode('none')
        setValidationIssues([])
        setInternalConflict(null)
      } else if (!Object.is(preferences, staleBlockedPrefs)) {
        const nextCommitted = session ? sanitizePreferences(preferences) : null
        setStaleBlockedPrefs(null)
        if (nextCommitted) {
          setVersionFloor(Math.max(versionFloor, nextCommitted.version))
        }
        setCommittedBaseline(nextCommitted)
        setEditOriginBaseline(nextCommitted)
        setDraft(nextCommitted ? preferencesToDraft(nextCommitted) : null)
        setBaseVersionOverride(undefined)
        setPendingPropSyncMode('none')
        setValidationIssues([])
        setErrorMessage(null)
        setSuccessNotice(null)
        setInternalConflict(null)
      }
    } else {
      const nextCommitted = session && preferences ? sanitizePreferences(preferences) : null
      if (!nextCommitted) {
        // Same-scope transient empty/failure state (e.g. loading=true->false with preferences=null):
        // hide controls & block submit in render, cancel in-flight ops, and preserve dirty draft,
        // editOriginBaseline, committedBaseline, and monotonic versionFloor for retry recovery.
        setPendingPropSyncMode('none')
        setSaving(false)
        setReloading(false)
      } else if (nextCommitted.version < versionFloor) {
        // Monotonic version floor within same scope: strictly reject downgrade (e.g. late v2 after v3)
        // and keep committedBaseline, editOriginBaseline, dirty draft, and versionFloor intact.
      } else if (!committedBaseline || !draft) {
        setVersionFloor(Math.max(versionFloor, nextCommitted.version))
        setPendingPropSyncMode('none')
        setCommittedBaseline(nextCommitted)
        setEditOriginBaseline(nextCommitted)
        setDraft(preferencesToDraft(nextCommitted))
        setBaseVersionOverride(undefined)
        setValidationIssues([])
        setInternalConflict(null)
      } else if (nextCommitted.version === committedBaseline.version) {
        const currentlyClean = !isDraftDirty(committedBaseline, draft)
        const draftMatchesIncoming = !isDraftDirty(nextCommitted, draft)
        if (pendingPropSyncMode === 'adopt' || currentlyClean || draftMatchesIncoming) {
          if (
            prevLoading ||
            !Object.is(prevSignature, prefsSignature) ||
            pendingPropSyncMode === 'adopt'
          ) {
            setPendingPropSyncMode('none')
            setCommittedBaseline(nextCommitted)
            setEditOriginBaseline(nextCommitted)
            setDraft(preferencesToDraft(nextCommitted))
            setBaseVersionOverride(undefined)
            setValidationIssues([])
            setInternalConflict(null)
          }
        } else if (prevLoading && pendingPropSyncMode !== 'none') {
          setPendingPropSyncMode('none')
        }
      } else if (nextCommitted.version > committedBaseline.version) {
        setVersionFloor(Math.max(versionFloor, nextCommitted.version))
        const currentlyClean = !isDraftDirty(committedBaseline, draft)
        const draftMatchesIncoming = !isDraftDirty(nextCommitted, draft)

        if (pendingPropSyncMode === 'adopt' || currentlyClean || draftMatchesIncoming) {
          setPendingPropSyncMode('none')
          setCommittedBaseline(nextCommitted)
          setEditOriginBaseline(nextCommitted)
          setDraft(preferencesToDraft(nextCommitted))
          setBaseVersionOverride(undefined)
          setValidationIssues([])
          setInternalConflict(null)
        } else {
          const origin = editOriginBaseline ?? committedBaseline
          const rebasedDraft = rebaseDraftOntoServer(origin, draft, nextCommitted)
          const rebasedMatchesIncoming = !isDraftDirty(nextCommitted, rebasedDraft)
          const wasPendingRebase = pendingPropSyncMode === 'rebase'
          setPendingPropSyncMode('none')
          setCommittedBaseline(nextCommitted)
          setEditOriginBaseline(nextCommitted)
          setDraft(rebasedDraft)
          setBaseVersionOverride(undefined)
          setInternalConflict(null)
          setValidationIssues([])
          if (wasPendingRebase) {
            if (rebasedMatchesIncoming) {
              setSuccessNotice('服务器最新设置已与当前内容一致，无需重复保存。')
              setAnnouncement((prev) => ({
                text: '服务器最新设置已与当前内容一致，无需重复保存。',
                seq: prev.seq + 1,
              }))
            } else {
              setSuccessNotice(
                `已同步服务器最新基线（v${nextCommitted.version}），本地修改已保留，请核对后重新保存。`,
              )
              setAnnouncement((prev) => ({
                text: `已同步服务器最新基线 v${nextCommitted.version}，本地修改已保留。`,
                seq: prev.seq + 1,
              }))
            }
          }
        }
      }
    }
  }

  const prefsMissingNow = preferences === null
  useLayoutEffect(() => {
    const scopeChanged = !Object.is(activeScopeRef.current, accountScopeKey)
    const loadingEntered = !prevLoadingRef.current && loading
    const prefsCleared = !prevPrefsMissingRef.current && prefsMissingNow
    if (scopeChanged || loadingEntered || prefsCleared) {
      activeScopeRef.current = accountScopeKey
      requestSeqRef.current += 1
    }
    prevLoadingRef.current = loading
    prevPrefsMissingRef.current = prefsMissingNow
    latestPrefsSignatureRef.current = prefsSignature
    latestDraftRef.current = draft
    latestCommittedRef.current = committedBaseline
    latestEditOriginRef.current = editOriginBaseline
    latestVersionFloorRef.current = versionFloor
  }, [
    accountScopeKey,
    loading,
    prefsMissingNow,
    prefsSignature,
    draft,
    committedBaseline,
    editOriginBaseline,
    versionFloor,
  ])

  const mergedPinCatalog = useMemo(() => mergePinCatalog(pinCatalog), [pinCatalog])
  const validTextModels = useMemo(
    () => filterModelsByCapability(availableModels, 'text'),
    [availableModels],
  )
  const validVisionModels = useMemo(
    () => filterModelsByCapability(availableModels, 'vision'),
    [availableModels],
  )
  const hasAnyConfiguredModels = validTextModels.length > 0 || validVisionModels.length > 0

  function announce(text: string) {
    setAnnouncement((prev) => ({ text, seq: prev.seq + 1 }))
  }

  function clearFeedbackForEdit(currentDraftSnapshot: PreferencesDraft) {
    if (pendingPropSyncMode === 'adopt') {
      if (reloading) {
        setPendingPropSyncMode('rebase')
        setEditOriginBaseline(currentDraftSnapshot)
        latestEditOriginRef.current = currentDraftSnapshot
      } else {
        setPendingPropSyncMode('none')
      }
    }
    if (validationIssues.length > 0) setValidationIssues([])
    if (errorMessage !== null) setErrorMessage(null)
    if (successNotice !== null) setSuccessNotice(null)
  }

  // Signed-out guard: never reveal stale preferences.
  if (!session) {
    return (
      <section
        className={styles.root}
        aria-labelledby={headingId}
        data-testid="settings-view"
        data-settings-state="signed-out"
      >
        <div className={styles.emptyCard}>
          <h2 id={headingId} className={styles.emptyTitle}>
            设置与隐私
          </h2>
          <p className={styles.emptyDesc}>
            当前尚未登录账号。登录后可管理当前账号私有空间内的默认首页、固定快捷入口与 AI 隐私边界。
          </p>
          {onOpenAccount ? (
            <button type="button" className={styles.primaryBtn} onClick={onOpenAccount}>
              前往账号登录
            </button>
          ) : null}
        </div>
      </section>
    )
  }

  const isWaitingForScopeData = loading || staleBlockedPrefs !== null
  const currentSanitizedPropsPrefs = preferences ? sanitizePreferences(preferences) : null
  const hasVisiblePreferences = !isWaitingForScopeData && currentSanitizedPropsPrefs !== null

  if (!hasVisiblePreferences || !committedBaseline || !draft) {
    const emptyReloadMode: 'adopt' | 'rebase' =
      committedBaseline && draft && isDraftDirty(committedBaseline, draft) ? 'rebase' : 'adopt'
    return (
      <section
        className={styles.root}
        aria-labelledby={headingId}
        data-testid="settings-view"
        data-settings-state={isWaitingForScopeData ? 'loading' : 'empty'}
        data-session-user={session.userId}
      >
        <div className={styles.emptyCard}>
          <h2 id={headingId} className={styles.emptyTitle}>
            {isWaitingForScopeData ? '正在载入设置与隐私' : '暂未载入个人设置'}
          </h2>
          <p className={styles.emptyDesc}>
            {isWaitingForScopeData
              ? '正在读取当前账号私有空间的设置数据，请稍候。'
              : '尚未获取到当前账号的设置数据；为避免跨账号信息泄露，不会展示其他账号的缓存配置。'}
          </p>
          <div className={styles.bannerActions}>
            {onReloadPreferences && !isWaitingForScopeData ? (
              <button
                type="button"
                className={styles.primaryBtn}
                disabled={reloading}
                onClick={() => {
                  void handleReload(emptyReloadMode)
                }}
              >
                {reloading ? '载入中…' : '重新载入设置'}
              </button>
            ) : null}
            {onOpenAccount ? (
              <button type="button" className={styles.secondaryBtn} onClick={onOpenAccount}>
                前往账号登录
              </button>
            ) : null}
          </div>
          {errorMessage && !isWaitingForScopeData ? (
            <p className={styles.fieldError} role="alert">
              {errorMessage}
            </p>
          ) : null}
        </div>
      </section>
    )
  }

  const rawActiveConflict = conflict ?? internalConflict
  const activeConflictCurrent = rawActiveConflict?.current
    ? sanitizePreferences(rawActiveConflict.current)
    : null
  const activeConflictKnownVersion =
    rawActiveConflict &&
    typeof rawActiveConflict.currentVersion === 'number' &&
    Number.isSafeInteger(rawActiveConflict.currentVersion) &&
    rawActiveConflict.currentVersion >= 1
      ? rawActiveConflict.currentVersion
      : activeConflictCurrent?.version ?? null
  const effectiveVersionFloor = Math.max(versionFloor, committedBaseline.version)
  const activeConflict =
    rawActiveConflict &&
    (!activeConflictCurrent || activeConflictCurrent.version >= effectiveVersionFloor) &&
    (activeConflictKnownVersion === null ||
      (activeConflictKnownVersion >= effectiveVersionFloor &&
        (conflict !== null || activeConflictKnownVersion > effectiveVersionFloor)))
      ? rawActiveConflict
      : null
  const hasUnknownConflictVersion = activeConflict !== null && activeConflictKnownVersion === null
  const isUnrecoverableUnknownConflict =
    hasUnknownConflictVersion && !activeConflictCurrent && !onReloadPreferences
  const effectiveBaseVersion = baseVersionOverride ?? committedBaseline.version
  const dirty = isDraftDirty(committedBaseline, draft)
  const canSubmit = !saving && !reloading && !offline && dirty && activeConflict === null
  const safeUnsyncedCount =
    Number.isSafeInteger(unsyncedCount) && unsyncedCount > 0 ? unsyncedCount : 0

  const unpinnedCatalog = mergedPinCatalog.filter((item) => !draft.pins.includes(item.id))
  const pinLimitReached = draft.pins.length >= MAX_PINS

  const aiIssue = validationIssues.find((issue) => issue.field === 'aiEnabled')
  const textModelIssue = validationIssues.find((issue) => issue.field === 'textModelId')
  const visionModelIssue = validationIssues.find((issue) => issue.field === 'visionModelId')
  const pinsIssue = validationIssues.find((issue) => issue.field === 'pins')
  const homeIssue = validationIssues.find((issue) => issue.field === 'home')

  const hasRetiredTextSelection =
    draft.textModelId !== null && !validTextModels.some((model) => model.id === draft.textModelId)
  const hasRetiredVisionSelection =
    draft.visionModelId !== null &&
    !validVisionModels.some((model) => model.id === draft.visionModelId)

  const aiToggleDisabled = saving || (!hasAnyConfiguredModels && !draft.aiEnabled)
  const textSelectDisabled = saving || (validTextModels.length === 0 && draft.textModelId === null)
  const visionSelectDisabled =
    saving || (validVisionModels.length === 0 && draft.visionModelId === null)

  const aiBadgeText = !hasAnyConfiguredModels
    ? draft.aiEnabled
      ? 'AI 待关闭（当前部署未配置模型）'
      : 'AI 已关闭（未配置部署模型）'
    : draft.aiEnabled
      ? 'AI 已启用'
      : 'AI 已关闭'

  const conflictDiffs =
    activeConflict && activeConflictCurrent
      ? computePreferencesDiff(draft, activeConflictCurrent, mergedPinCatalog, availableModels)
      : []

  async function handleReload(
    mode: 'adopt' | 'rebase',
  ): Promise<{ ok: true, reloaded: Preferences | null } | { ok: false }> {
    if (!onReloadPreferences || reloading) return { ok: false }
    const scopeAtStart = activeScopeRef.current
    const reqToken = ++requestSeqRef.current
    const prefsSignatureAtStart = latestPrefsSignatureRef.current
    const editCountAtStart = editCountRef.current
    const originAtStart = latestEditOriginRef.current ?? latestCommittedRef.current
    const draftAtStart = latestDraftRef.current
    setPendingPropSyncMode(mode)
    setReloading(true)
    setErrorMessage(null)

    try {
      const reloaded = await onReloadPreferences()
      if (activeScopeRef.current !== scopeAtStart || requestSeqRef.current !== reqToken) {
        return { ok: false }
      }

      const validReloaded = sanitizePreferences(reloaded)
      if (validReloaded) {
        const currentCommitted = latestCommittedRef.current
        const floor = Math.max(latestVersionFloorRef.current, currentCommitted?.version ?? 0)
        if (validReloaded.version < floor) {
          setPendingPropSyncMode('none')
          return { ok: false }
        }

        const nextFloor = Math.max(floor, validReloaded.version)
        const currentDraft = latestDraftRef.current
        const editedDuringReload = editCountRef.current !== editCountAtStart
        const activeOrigin = latestEditOriginRef.current ?? originAtStart ?? currentCommitted

        setPendingPropSyncMode('none')
        setVersionFloor(nextFloor)
        latestVersionFloorRef.current = nextFloor
        setCommittedBaseline(validReloaded)
        setEditOriginBaseline(validReloaded)
        latestCommittedRef.current = validReloaded
        latestEditOriginRef.current = validReloaded
        setBaseVersionOverride(undefined)
        setInternalConflict(null)
        setValidationIssues([])

        if (mode === 'adopt') {
          if (editedDuringReload && currentDraft) {
            const adoptOrigin = activeOrigin ?? draftAtStart
            const mergedDraft = adoptOrigin
              ? rebaseDraftOntoServer(adoptOrigin, currentDraft, validReloaded)
              : currentDraft
            setDraft(mergedDraft)
            latestDraftRef.current = mergedDraft
            if (!isDraftDirty(validReloaded, mergedDraft)) {
              setSuccessNotice(`已载入服务器最新设置（v${validReloaded.version}）。`)
              announce(`已载入服务器最新设置，当前版本 v${validReloaded.version}。`)
            } else {
              setSuccessNotice(
                `已载入服务器最新设置（v${validReloaded.version}），并保留载入期间的新本地修改，请核对后重新保存。`,
              )
              announce(
                `已载入服务器最新设置 v${validReloaded.version}，并保留载入期间的新本地修改。`,
              )
            }
          } else {
            const adoptedDraft = preferencesToDraft(validReloaded)
            setDraft(adoptedDraft)
            latestDraftRef.current = adoptedDraft
            setSuccessNotice(`已载入服务器最新设置（v${validReloaded.version}）。`)
            announce(`已载入服务器最新设置，当前版本 v${validReloaded.version}。`)
          }
        } else {
          const rebasedDraft =
            activeOrigin && currentDraft
              ? rebaseDraftOntoServer(activeOrigin, currentDraft, validReloaded)
              : preferencesToDraft(validReloaded)
          setDraft(rebasedDraft)
          latestDraftRef.current = rebasedDraft
          if (!isDraftDirty(validReloaded, rebasedDraft)) {
            setSuccessNotice('服务器最新设置已与当前内容一致，无需重复保存。')
            announce('服务器最新设置已与当前内容一致，无需重复保存。')
          } else {
            setSuccessNotice(
              `已同步服务器最新基线（v${validReloaded.version}），本地修改已保留，请核对后重新保存。`,
            )
            announce(`已同步服务器最新基线 v${validReloaded.version}，本地修改已保留。`)
          }
        }
        return { ok: true, reloaded: validReloaded }
      }

      if (latestPrefsSignatureRef.current !== prefsSignatureAtStart) {
        setPendingPropSyncMode('none')
      }
      setInternalConflict(null)
      return { ok: true, reloaded: null }
    } catch (error) {
      if (activeScopeRef.current !== scopeAtStart || requestSeqRef.current !== reqToken) {
        return { ok: false }
      }
      setPendingPropSyncMode('none')
      if (originAtStart) {
        setEditOriginBaseline(originAtStart)
        latestEditOriginRef.current = originAtStart
      }
      const mapped = mapPreferencesError(error)
      setErrorMessage(mapped.message)
      return { ok: false }
    } finally {
      if (activeScopeRef.current === scopeAtStart && requestSeqRef.current === reqToken) {
        setReloading(false)
      }
    }
  }

  function handleHomeChange(nextHome: HomeViewId) {
    if (!draft || saving || draft.home === nextHome) return
    clearFeedbackForEdit(draft)
    const nextDraft: PreferencesDraft = { ...draft, home: nextHome }
    editCountRef.current += 1
    latestDraftRef.current = nextDraft
    setDraft(nextDraft)
  }

  function handleAddPin(pinId: string, label: string) {
    if (!draft || saving) return
    const result = addPin(draft.pins, pinId)
    if (!result.ok) {
      setErrorMessage(null)
      setSuccessNotice(null)
      setValidationIssues([{ field: 'pins', code: result.reason.toUpperCase(), message: result.message }])
      announce(result.message)
      return
    }
    clearFeedbackForEdit(draft)
    const currentCatalogIndex = unpinnedCatalog.findIndex((item) => item.id === pinId)
    const remainingCatalog = unpinnedCatalog.filter((item) => item.id !== pinId)
    const nextCatalogItem =
      remainingCatalog[Math.min(Math.max(currentCatalogIndex, 0), remainingCatalog.length - 1)]

    const nextDraft: PreferencesDraft = { ...draft, pins: result.pins }
    editCountRef.current += 1
    latestDraftRef.current = nextDraft
    setDraft(nextDraft)
    announce(`已固定「${label}」，当前已固定 ${result.pins.length} / ${MAX_PINS} 项。`)

    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => {
        const removeBtn = pinButtonRefs.current.get(`remove:${pinId}`)
        if (removeBtn && !removeBtn.disabled && removeBtn.isConnected) {
          removeBtn.focus()
          return
        }
        const upBtn = pinButtonRefs.current.get(`up:${pinId}`)
        if (upBtn && !upBtn.disabled && upBtn.isConnected) {
          upBtn.focus()
          return
        }
        const downBtn = pinButtonRefs.current.get(`down:${pinId}`)
        if (downBtn && !downBtn.disabled && downBtn.isConnected) {
          downBtn.focus()
          return
        }
        const nextCatalogBtn = nextCatalogItem
          ? catalogAddButtonRefs.current.get(nextCatalogItem.id)
          : undefined
        if (nextCatalogBtn && !nextCatalogBtn.disabled && nextCatalogBtn.isConnected) {
          nextCatalogBtn.focus()
          return
        }
        pinsHeadingRef.current?.focus()
      })
    }
  }

  function handleMovePin(index: number, delta: -1 | 1) {
    if (!draft || saving) return
    const pinId = draft.pins[index]
    const targetIndex = index + delta
    if (!pinId || targetIndex < 0 || targetIndex >= draft.pins.length) return
    clearFeedbackForEdit(draft)
    const nextPins = movePin(draft.pins, index, delta)
    const nextDraft: PreferencesDraft = { ...draft, pins: nextPins }
    editCountRef.current += 1
    latestDraftRef.current = nextDraft
    setDraft(nextDraft)
    const label = resolvePinLabel(pinId, mergedPinCatalog)
    announce(`已将「${label}」移动至第 ${targetIndex + 1} 项，共 ${nextPins.length} 项。`)

    const hitTop = delta === -1 && targetIndex === 0
    const hitBottom = delta === 1 && targetIndex === nextPins.length - 1
    const nextKey = hitTop
      ? `down:${pinId}`
      : hitBottom
        ? `up:${pinId}`
        : `${delta === -1 ? 'up' : 'down'}:${pinId}`

    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => {
        pinButtonRefs.current.get(nextKey)?.focus()
      })
    }
  }

  function handleRemovePin(pinId: string, index: number) {
    if (!draft || saving) return
    clearFeedbackForEdit(draft)
    const nextPins = removePin(draft.pins, pinId)
    const nextDraft: PreferencesDraft = { ...draft, pins: nextPins }
    editCountRef.current += 1
    latestDraftRef.current = nextDraft
    setDraft(nextDraft)
    const label = resolvePinLabel(pinId, mergedPinCatalog)
    announce(`已移除固定入口「${label}」，当前已固定 ${nextPins.length} / ${MAX_PINS} 项。`)

    const neighborId = nextPins[Math.min(index, nextPins.length - 1)]
    const nextFirstCatalogItem = mergedPinCatalog.find((item) => !nextPins.includes(item.id))
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => {
        if (neighborId) {
          const neighborRemoveBtn = pinButtonRefs.current.get(`remove:${neighborId}`)
          if (neighborRemoveBtn && !neighborRemoveBtn.disabled && neighborRemoveBtn.isConnected) {
            neighborRemoveBtn.focus()
            return
          }
        }
        const firstCatalogBtn = nextFirstCatalogItem
          ? catalogAddButtonRefs.current.get(nextFirstCatalogItem.id)
          : undefined
        if (firstCatalogBtn && !firstCatalogBtn.disabled && firstCatalogBtn.isConnected) {
          firstCatalogBtn.focus()
          return
        }
        pinsHeadingRef.current?.focus()
      })
    }
  }

  function handleAiToggleChange(checked: boolean) {
    if (!draft || saving) return
    if (checked && !hasAnyConfiguredModels) {
      setValidationIssues([
        {
          field: 'aiEnabled',
          code: 'AI_MODELS_UNCONFIGURED',
          message: '当前部署尚未配置受管 AI 模型，禁止启用 AI。',
        },
      ])
      return
    }
    clearFeedbackForEdit(draft)
    const nextDraft: PreferencesDraft = { ...draft, aiEnabled: checked }
    editCountRef.current += 1
    latestDraftRef.current = nextDraft
    setDraft(nextDraft)
    announce(
      checked
        ? '已切换为启用 AI 草稿，保存前请确认至少选择一个受管模型。'
        : '已切换为关闭 AI，保存后不会发起任何模型外部请求。',
    )
  }

  function handleModelChange(capability: 'text' | 'vision', rawValue: string) {
    if (!draft || saving) return
    const nextId = rawValue === '' ? null : rawValue
    clearFeedbackForEdit(draft)
    const nextDraft: PreferencesDraft =
      capability === 'text'
        ? { ...draft, textModelId: nextId }
        : { ...draft, visionModelId: nextId }
    editCountRef.current += 1
    latestDraftRef.current = nextDraft
    setDraft(nextDraft)
  }

  function handleResetDraft() {
    if (!committedBaseline || saving || reloading) return
    const resetDraft = preferencesToDraft(committedBaseline)
    setPendingPropSyncMode('none')
    setEditOriginBaseline(committedBaseline)
    setDraft(resetDraft)
    latestDraftRef.current = resetDraft
    latestEditOriginRef.current = committedBaseline
    setValidationIssues([])
    setErrorMessage(null)
    setSuccessNotice(null)
    announce('已撤销未保存的本地修改，恢复至当前已保存版本。')
  }

  async function handleAdoptServerConflict() {
    if (!activeConflict || !committedBaseline || saving || reloading) return
    const floor = Math.max(latestVersionFloorRef.current, committedBaseline.version)
    const serverCurrent = activeConflict.current ? sanitizePreferences(activeConflict.current) : null
    if (serverCurrent) {
      if (serverCurrent.version < floor) {
        setInternalConflict(null)
        return
      }
      const nextFloor = Math.max(floor, serverCurrent.version)
      const adoptedDraft = preferencesToDraft(serverCurrent)
      setPendingPropSyncMode('none')
      setVersionFloor(nextFloor)
      latestVersionFloorRef.current = nextFloor
      setCommittedBaseline(serverCurrent)
      setEditOriginBaseline(serverCurrent)
      setDraft(adoptedDraft)
      latestDraftRef.current = adoptedDraft
      latestCommittedRef.current = serverCurrent
      latestEditOriginRef.current = serverCurrent
      setBaseVersionOverride(undefined)
      setInternalConflict(null)
      setValidationIssues([])
      setErrorMessage(null)
      setSuccessNotice(`已采用服务器最新设置（v${serverCurrent.version}）。`)
      announce(`已采用服务器最新设置，版本 v${serverCurrent.version}。`)
      onResolveConflict?.('adopt_server', serverCurrent)
      return
    }
    if (onReloadPreferences) {
      const result = await handleReload('adopt')
      if (result.ok) {
        if (result.reloaded) {
          onResolveConflict?.('adopt_server', result.reloaded)
        } else {
          onResolveConflict?.('adopt_server')
        }
      }
      return
    }
    const missingMessage = '缺少服务器最新设置，请刷新页面后重试。'
    setErrorMessage(missingMessage)
    announce(missingMessage)
  }

  async function handleRebaseLocalConflict() {
    if (!activeConflict || !draft || !committedBaseline || saving || reloading) return
    const floor = Math.max(latestVersionFloorRef.current, committedBaseline.version)
    const serverCurrent = activeConflict.current ? sanitizePreferences(activeConflict.current) : null
    if (serverCurrent) {
      if (serverCurrent.version < floor) {
        setInternalConflict(null)
        return
      }
      const nextFloor = Math.max(floor, serverCurrent.version)
      const origin = editOriginBaseline ?? committedBaseline
      const rebasedDraft = rebaseDraftOntoServer(origin, draft, serverCurrent)
      setPendingPropSyncMode('none')
      setVersionFloor(nextFloor)
      latestVersionFloorRef.current = nextFloor
      setCommittedBaseline(serverCurrent)
      setEditOriginBaseline(serverCurrent)
      setDraft(rebasedDraft)
      latestDraftRef.current = rebasedDraft
      latestCommittedRef.current = serverCurrent
      latestEditOriginRef.current = serverCurrent
      setBaseVersionOverride(undefined)
      setInternalConflict(null)
      setValidationIssues([])
      setErrorMessage(null)
      onResolveConflict?.('rebase_local', serverCurrent)

      if (isDraftDirty(serverCurrent, rebasedDraft)) {
        setSuccessNotice(
          `已将基线更新为服务器最新 v${serverCurrent.version}，本地修改已保留，请核对后点击「保存设置」。`,
        )
        announce(`已基于服务器最新 v${serverCurrent.version} 保留本地修改，可重新保存。`)
        if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
          window.requestAnimationFrame(() => {
            saveButtonRef.current?.focus()
          })
        }
      } else {
        setSuccessNotice(`服务器最新 v${serverCurrent.version} 已与本地草稿一致，无需重复保存。`)
        announce(`服务器最新 v${serverCurrent.version} 已与本地草稿一致。`)
      }
      return
    }

    if (onReloadPreferences) {
      const result = await handleReload('rebase')
      if (result.ok) {
        if (result.reloaded) {
          onResolveConflict?.('rebase_local', result.reloaded)
          const currentDraft = latestDraftRef.current
          if (currentDraft && isDraftDirty(result.reloaded, currentDraft)) {
            if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
              window.requestAnimationFrame(() => {
                saveButtonRef.current?.focus()
              })
            }
          }
        } else {
          onResolveConflict?.('rebase_local')
        }
      }
      return
    }

    const knownCurrentVersion =
      typeof activeConflict.currentVersion === 'number' &&
      Number.isSafeInteger(activeConflict.currentVersion) &&
      activeConflict.currentVersion >= 1
        ? activeConflict.currentVersion
        : null

    if (knownCurrentVersion === null) {
      const missingVersionMessage =
        '缺少服务器确切最新版本号，无法提交，已保留本地修改，请刷新页面。'
      setErrorMessage(missingVersionMessage)
      announce(missingVersionMessage)
      return
    }

    if (knownCurrentVersion < floor) {
      setInternalConflict(null)
      return
    }
    setPendingPropSyncMode('none')
    setBaseVersionOverride(knownCurrentVersion)
    setInternalConflict(null)
    setErrorMessage(null)
    setSuccessNotice(
      `已将保存基线更新为 v${knownCurrentVersion}，本地修改已保留，请核对后重新保存。`,
    )
    announce(`已将保存基线更新为 v${knownCurrentVersion}，本地修改已保留。`)
    onResolveConflict?.('rebase_local')
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (
      !committedBaseline ||
      !draft ||
      !hasVisiblePreferences ||
      saving ||
      reloading ||
      offline ||
      activeConflict !== null
    ) {
      return
    }

    const patchResult = buildEditPreferencesPatch(
      committedBaseline,
      draft,
      availableModels,
      baseVersionOverride,
    )

    if (!patchResult.ok) {
      setValidationIssues(patchResult.issues)
      setSuccessNotice(null)
      const firstIssue = patchResult.issues[0]
      if (firstIssue) {
        announce(firstIssue.message)
        if (firstIssue.field === 'textModelId') {
          textModelSelectRef.current?.focus()
        } else if (firstIssue.field === 'visionModelId') {
          visionModelSelectRef.current?.focus()
        } else if (firstIssue.field === 'aiEnabled') {
          if (hasAnyConfiguredModels) {
            if (validTextModels.length > 0) {
              textModelSelectRef.current?.focus()
            } else if (validVisionModels.length > 0) {
              visionModelSelectRef.current?.focus()
            } else {
              aiToggleRef.current?.focus()
            }
          } else {
            aiToggleRef.current?.focus()
          }
        }
      }
      return
    }

    if (patchResult.patch === null) {
      return
    }

    const scopeAtStart = activeScopeRef.current
    const reqToken = ++requestSeqRef.current
    const prefsSignatureAtStart = latestPrefsSignatureRef.current
    setValidationIssues([])
    setErrorMessage(null)
    setSuccessNotice(null)
    setSaving(true)

    try {
      const saved = await onSavePreferences(patchResult.patch)
      if (activeScopeRef.current !== scopeAtStart || requestSeqRef.current !== reqToken) return

      const validSaved = sanitizePreferences(saved)
      if (validSaved) {
        const currentCommitted = latestCommittedRef.current
        const floor = Math.max(latestVersionFloorRef.current, currentCommitted?.version ?? 0)
        if (validSaved.version < floor) {
          return
        }
        const nextFloor = Math.max(floor, validSaved.version)
        const savedDraft = preferencesToDraft(validSaved)
        setPendingPropSyncMode('none')
        setVersionFloor(nextFloor)
        latestVersionFloorRef.current = nextFloor
        setCommittedBaseline(validSaved)
        setEditOriginBaseline(validSaved)
        setDraft(savedDraft)
        latestDraftRef.current = savedDraft
        latestCommittedRef.current = validSaved
        latestEditOriginRef.current = validSaved
        setBaseVersionOverride(undefined)
        setInternalConflict(null)
        setSuccessNotice(`设置已保存（v${validSaved.version}）。`)
        announce(`设置已保存，当前版本 v${validSaved.version}。`)
      } else {
        if (latestPrefsSignatureRef.current === prefsSignatureAtStart) {
          setPendingPropSyncMode('adopt')
        } else {
          setPendingPropSyncMode('none')
        }
        setSuccessNotice('设置保存请求已提交。')
        announce('设置保存请求已提交。')
      }
    } catch (error) {
      if (activeScopeRef.current !== scopeAtStart || requestSeqRef.current !== reqToken) return

      const conflictFromError = extractConflictFromError(error, effectiveBaseVersion)
      if (conflictFromError) {
        const currentCommitted = latestCommittedRef.current
        const floor = Math.max(latestVersionFloorRef.current, currentCommitted?.version ?? 0)
        const knownConflictVersion =
          typeof conflictFromError.currentVersion === 'number' &&
          Number.isSafeInteger(conflictFromError.currentVersion) &&
          conflictFromError.currentVersion >= 1
            ? conflictFromError.currentVersion
            : conflictFromError.current?.version ?? null
        if (
          (knownConflictVersion !== null && knownConflictVersion <= floor) ||
          (conflictFromError.current && conflictFromError.current.version < floor)
        ) {
          return
        }
        setInternalConflict(conflictFromError)
        setErrorMessage(null)
        announce(
          knownConflictVersion !== null
            ? `保存冲突：当前修改基于 v${conflictFromError.baseVersion}，服务器最新为 v${knownConflictVersion}，本地未提交修改已保留。`
            : `保存冲突：当前修改基于 v${conflictFromError.baseVersion}，服务器返回版本冲突但未附带最新基线版本，本地未提交修改已保留。`,
        )
        if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
          window.requestAnimationFrame(() => {
            conflictBannerRef.current?.focus()
          })
        }
      } else {
        const mapped = mapPreferencesError(error)
        setErrorMessage(mapped.message)
        announce(mapped.message)
      }
    } finally {
      if (activeScopeRef.current === scopeAtStart && requestSeqRef.current === reqToken) {
        setSaving(false)
      }
    }
  }

  return (
    <section
      className={styles.root}
      aria-labelledby={headingId}
      data-testid="settings-view"
      data-settings-state="ready"
      data-session-user={session.userId}
      data-session-space={session.spaceId}
    >
      <header className={styles.header}>
        <div className={styles.headerText}>
          <div className={styles.titleRow}>
            <h2 id={headingId} className={styles.title}>
              设置与隐私
            </h2>
            <span className={styles.versionBadge} data-testid="settings-version-badge">
              当前版本 v{effectiveBaseVersion}
            </span>
          </div>
          <p className={styles.subtitle}>
            管理当前账号私有空间的默认首页、固定快捷入口与受管 AI 隐私边界。
          </p>
        </div>

        {onOpenAccount ? (
          <div className={styles.headerActions}>
            <button type="button" className={styles.secondaryBtn} onClick={onOpenAccount}>
              账号与会话管理
            </button>
          </div>
        ) : null}
      </header>

      {saveState ? (
        <SaveStatus
          value={saveState}
          detail={saveDetail}
          onRetry={onRetrySync}
          onInspectConflict={
            activeConflict
              ? () => {
                  conflictBannerRef.current?.focus()
                }
              : undefined
          }
        />
      ) : null}

      {offline ? (
        <div
          className={`${styles.banner} ${styles.bannerOffline}`}
          role="status"
          data-testid="settings-offline-banner"
        >
          <div className={styles.bannerRow}>
            <span className={styles.bannerIcon}>
              <PartialPendingIcon size={20} />
            </span>
            <div className={styles.bannerBody}>
              <p className={styles.bannerTitle}>当前处于离线状态</p>
              <p id={offlineSaveHintId} className={styles.bannerText}>
                离线时可浏览已缓存的个人设置，但保存修改需要网络连接；恢复联网后即可提交更改。
              </p>
            </div>
          </div>
        </div>
      ) : null}

      {safeUnsyncedCount > 0 ? (
        <div
          className={`${styles.banner} ${styles.bannerInfo}`}
          role="status"
          data-testid="settings-unsynced-banner"
        >
          <div className={styles.bannerRow}>
            <span className={styles.bannerIcon}>
              <PartialPendingIcon size={20} />
            </span>
            <div className={styles.bannerBody}>
              <p className={styles.bannerText}>
                当前仍有 {safeUnsyncedCount} 项待同步变更尚未完成上传；如需切换账号，建议先处理同步队列。
              </p>
              {onOpenSyncQueue ? (
                <div className={styles.bannerActions}>
                  <button type="button" className={styles.secondaryBtn} onClick={onOpenSyncQueue}>
                    查看同步队列
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {activeConflict ? (
        <div
          ref={conflictBannerRef}
          tabIndex={-1}
          className={`${styles.banner} ${styles.bannerWarning}`}
          role="alert"
          data-testid="settings-conflict-banner"
        >
          <div className={styles.bannerRow}>
            <span className={styles.bannerIcon}>
              <ConflictDiffIcon size={20} />
            </span>
            <div className={styles.bannerBody}>
              <p className={styles.bannerTitle}>
                {activeConflictKnownVersion !== null
                  ? `当前修改基于 v${activeConflict.baseVersion}，服务器最新为 v${activeConflictKnownVersion}，本地未提交修改已保留`
                  : `当前修改基于 v${activeConflict.baseVersion}，服务器返回版本冲突但未附带最新基线版本，本地未提交修改已保留。`}
              </p>
              <p className={styles.bannerText}>
                {isUnrecoverableUnknownConflict
                  ? '服务器未返回最新基线版本且当前未提供重载接口，已保留全部本地编辑，请刷新页面后重试。'
                  : hasUnknownConflictVersion
                    ? '请重新载入服务器最新设置以同步最新基线，可选择保留本地修改或采用服务器最新设置。'
                    : '请选择采用服务器最新设置，或保留本地修改并更新至最新版基线后重新核对保存。'}
              </p>

              {activeConflictCurrent ? (
                conflictDiffs.length > 0 ? (
                  <ul className={styles.diffList} role="list" aria-label="本地修改与服务器最新设置差异">
                    {conflictDiffs.map((diff) => (
                      <li key={diff.field} className={styles.diffItem}>
                        <strong>{diff.label}</strong>：本地「{diff.localSummary}」 / 服务器「{diff.serverSummary}」
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className={styles.bannerText}>
                    核对结果：服务器最新设置与当前本地草稿内容一致。
                  </p>
                )
              ) : null}

              <div className={styles.bannerActions}>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  disabled={saving || reloading || isUnrecoverableUnknownConflict}
                  onClick={() => {
                    void handleAdoptServerConflict()
                  }}
                >
                  采用服务器最新设置
                </button>
                <button
                  type="button"
                  className={styles.primaryBtn}
                  disabled={saving || reloading || isUnrecoverableUnknownConflict}
                  onClick={() => {
                    void handleRebaseLocalConflict()
                  }}
                >
                  {hasUnknownConflictVersion && onReloadPreferences
                    ? '重新载入最新设置（保留本地修改）'
                    : '保留本地修改并基于最新版保存'}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {errorMessage ? (
        <div
          className={`${styles.banner} ${styles.bannerDanger}`}
          role="alert"
          data-testid="settings-error-banner"
        >
          <div className={styles.bannerRow}>
            <span className={styles.bannerIcon}>
              <FailedAlertIcon size={20} />
            </span>
            <div className={styles.bannerBody}>
              <p className={styles.bannerText}>{errorMessage}</p>
            </div>
          </div>
        </div>
      ) : null}

      {validationIssues.length > 0 ? (
        <div
          className={`${styles.banner} ${styles.bannerDanger}`}
          role="alert"
          data-testid="settings-validation-summary"
        >
          <div className={styles.bannerRow}>
            <span className={styles.bannerIcon}>
              <FailedAlertIcon size={20} />
            </span>
            <div className={styles.bannerBody}>
              <p className={styles.bannerTitle}>请先修正以下设置项后再保存</p>
              <ul className={styles.validationList}>
                {validationIssues.map((issue) => (
                  <li key={`${issue.field}:${issue.code}`}>{issue.message}</li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      ) : null}

      {successNotice ? (
        <div
          className={`${styles.banner} ${styles.bannerSuccess}`}
          role="status"
          aria-live="polite"
          data-testid="settings-success-banner"
        >
          <div className={styles.bannerRow}>
            <span className={styles.bannerIcon}>
              <SyncedCheckIcon size={20} />
            </span>
            <div className={styles.bannerBody}>
              <p className={styles.bannerText}>{successNotice}</p>
            </div>
          </div>
        </div>
      ) : null}

      <form className={styles.form} aria-labelledby={headingId} noValidate onSubmit={handleSubmit}>
        <div className={styles.card}>
          <fieldset className={styles.fieldset}>
            <legend className={styles.legend}>默认首页</legend>
            <p className={styles.privacyNote}>
              选择每次打开或登录当前账号时优先进入的起始视图。
            </p>
            <div className={styles.radioGrid}>
              {HOME_VIEW_OPTIONS.map((option) => {
                const radioId = `${homeGroupName}-${option.id}`
                const selected = draft.home === option.id
                return (
                  <label
                    key={option.id}
                    htmlFor={radioId}
                    className={`${styles.radioCard} ${selected ? styles.radioCardSelected : ''} ${saving ? styles.controlDisabled : ''}`}
                  >
                    <input
                      id={radioId}
                      type="radio"
                      name={homeGroupName}
                      value={option.id}
                      className={styles.nativeControl}
                      checked={selected}
                      disabled={saving}
                      onChange={() => handleHomeChange(option.id)}
                    />
                    <span className={styles.controlLabelContent}>
                      <span className={styles.optionTitle}>{option.label}</span>
                      <span className={styles.optionDesc}>{option.description}</span>
                    </span>
                  </label>
                )
              })}
            </div>
            {homeIssue ? <p className={styles.fieldError}>{homeIssue.message}</p> : null}
          </fieldset>
        </div>

        <section className={styles.card} aria-label="固定快捷入口">
          <div className={styles.cardHeader}>
            <h3 ref={pinsHeadingRef} tabIndex={-1} className={styles.cardTitle}>
              固定快捷入口
            </h3>
            <span className={styles.cardMeta} data-testid="pins-counter">
              已固定 {draft.pins.length} / {MAX_PINS}
            </span>
          </div>

          <p className={styles.privacyNote}>
            固定入口与默认首页仅保存在当前账号的私有空间，不影响其他账号。
          </p>

          {draft.pins.length === 0 ? (
            <p className={styles.emptyInline}>
              尚未固定快捷入口，可从下方候选入口添加（最多 {MAX_PINS} 项）。
            </p>
          ) : (
            <ol className={styles.pinList} role="list" aria-label="已固定快捷入口顺序">
              {draft.pins.map((pinId, index) => {
                const catalogMatch = mergedPinCatalog.find((entry) => entry.id === pinId)
                const label = catalogMatch ? catalogMatch.label : pinId
                return (
                  <li key={pinId} className={styles.pinRow} data-pin-id={pinId}>
                    <div className={styles.pinInfo}>
                      <span className={styles.pinPosition}>第 {index + 1} 项</span>
                      <span className={styles.pinLabel}>{label}</span>
                      {!catalogMatch ? (
                        <span className={styles.pinCustomTag}>自定义入口</span>
                      ) : null}
                    </div>

                    <div className={styles.pinControls}>
                      <button
                        ref={(node) => {
                          if (node) pinButtonRefs.current.set(`up:${pinId}`, node)
                          else pinButtonRefs.current.delete(`up:${pinId}`)
                        }}
                        type="button"
                        className={styles.ctrlBtn}
                        aria-label={`上移「${label}」`}
                        disabled={saving || index === 0}
                        onClick={() => handleMovePin(index, -1)}
                      >
                        上移
                      </button>
                      <button
                        ref={(node) => {
                          if (node) pinButtonRefs.current.set(`down:${pinId}`, node)
                          else pinButtonRefs.current.delete(`down:${pinId}`)
                        }}
                        type="button"
                        className={styles.ctrlBtn}
                        aria-label={`下移「${label}」`}
                        disabled={saving || index === draft.pins.length - 1}
                        onClick={() => handleMovePin(index, 1)}
                      >
                        下移
                      </button>
                      <button
                        ref={(node) => {
                          if (node) pinButtonRefs.current.set(`remove:${pinId}`, node)
                          else pinButtonRefs.current.delete(`remove:${pinId}`)
                        }}
                        type="button"
                        className={`${styles.ctrlBtn} ${styles.ctrlBtnDanger}`}
                        aria-label={`移除「${label}」`}
                        disabled={saving}
                        onClick={() => handleRemovePin(pinId, index)}
                      >
                        移除
                      </button>
                    </div>
                  </li>
                )
              })}
            </ol>
          )}

          {pinsIssue ? <p className={styles.fieldError}>{pinsIssue.message}</p> : null}

          <div className={styles.catalogSection}>
            <h4 className={styles.catalogTitle}>可添加的常用入口</h4>

            {pinLimitReached ? (
              <p id={pinLimitNoteId} className={styles.limitNotice}>
                已达到最多 {MAX_PINS} 项固定入口上限，请先移除已有入口后再添加新入口。
              </p>
            ) : null}

            {unpinnedCatalog.length === 0 ? (
              <p className={styles.privacyNote}>候选清单中的常用入口均已固定。</p>
            ) : (
              <div className={styles.catalogGrid}>
                {unpinnedCatalog.map((item) => (
                  <div key={item.id} className={styles.catalogItem}>
                    <div className={styles.catalogItemBody}>
                      <span className={styles.catalogItemLabel}>{item.label}</span>
                      {item.description ? (
                        <span className={styles.catalogItemDesc}>{item.description}</span>
                      ) : null}
                    </div>
                    <button
                      ref={(node) => {
                        if (node) catalogAddButtonRefs.current.set(item.id, node)
                        else catalogAddButtonRefs.current.delete(item.id)
                      }}
                      type="button"
                      className={styles.ctrlBtn}
                      aria-label={`固定「${item.label}」`}
                      aria-describedby={pinLimitReached ? pinLimitNoteId : undefined}
                      disabled={saving || pinLimitReached}
                      onClick={() => handleAddPin(item.id, item.label)}
                    >
                      固定
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>

        <section className={styles.card} aria-label="AI 与隐私边界">
          <div className={styles.cardHeader}>
            <h3 className={styles.cardTitle}>AI 与隐私控制</h3>
            <span
              className={`${styles.statusBadge} ${
                !hasAnyConfiguredModels && draft.aiEnabled
                  ? styles.statusBadgeWarning
                  : draft.aiEnabled && hasAnyConfiguredModels
                    ? styles.statusBadgeActive
                    : styles.statusBadgeMuted
              }`}
              data-testid="ai-status-badge"
            >
              {aiBadgeText}
            </span>
          </div>

          <div className={styles.privacyCard} data-testid="ai-privacy-boundary">
            <p className={styles.privacyCardTitle}>AI 默认关闭与隐私边界说明</p>
            <p className={styles.privacyCardText}>
              默认关闭 AI；关闭 AI 不影响手工录入、检索、工作流与导出。后续启用模型仅按次预览并经你二次确认范围后发送，不接受自定义外部地址或前端密钥。
            </p>
          </div>

          <label
            htmlFor={aiToggleId}
            className={`${styles.checkboxCard} ${aiToggleDisabled ? styles.controlDisabled : ''}`}
          >
            <input
              ref={aiToggleRef}
              id={aiToggleId}
              type="checkbox"
              name="aiEnabled"
              className={styles.nativeControl}
              checked={draft.aiEnabled}
              disabled={aiToggleDisabled}
              aria-describedby={aiIssue ? `${aiHintId} ${aiErrorId}` : aiHintId}
              aria-invalid={aiIssue ? 'true' : undefined}
              onChange={(event) => handleAiToggleChange(event.target.checked)}
            />
            <span className={styles.controlLabelContent}>
              <span className={styles.optionTitle}>启用 AI 辅助整理</span>
              <span id={aiHintId} className={styles.optionDesc}>
                {!hasAnyConfiguredModels
                  ? draft.aiEnabled
                    ? '当前部署未配置可用模型，请取消勾选并保存以关闭 AI。'
                    : '当前部署尚未配置受管模型，已锁定关闭；关闭 AI 不会影响任何手工录入、检索、工作流与导出功能。'
                  : draft.aiEnabled
                    ? '已开启受管 AI 辅助，仅在每次预览并经你二次确认发送范围后才会请求受管模型。'
                    : '当前已关闭 AI，不会向任何外部或受管模型发起请求。'}
              </span>
            </span>
          </label>
          {aiIssue ? (
            <p id={aiErrorId} className={styles.fieldError}>
              {aiIssue.message}
            </p>
          ) : null}

          <div className={styles.modelGrid}>
            <div className={styles.fieldGroup}>
              <label htmlFor={textModelSelectId} className={styles.fieldLabel}>
                受管文本模型
              </label>
              <select
                ref={textModelSelectRef}
                id={textModelSelectId}
                name="textModelId"
                className={styles.selectInput}
                value={draft.textModelId ?? ''}
                disabled={textSelectDisabled}
                aria-describedby={
                  textModelIssue ? `${textModelHintId} ${textModelErrorId}` : textModelHintId
                }
                aria-invalid={textModelIssue || hasRetiredTextSelection ? 'true' : undefined}
                onChange={(event) => handleModelChange('text', event.target.value)}
              >
                <option value="">
                  {validTextModels.length === 0
                    ? hasRetiredTextSelection
                      ? '不使用 / 清除已停用模型'
                      : '未配置受管文本模型'
                    : '未选择'}
                </option>
                {hasRetiredTextSelection && draft.textModelId !== null ? (
                  <option value={draft.textModelId}>
                    {validTextModels.length === 0
                      ? '已停用的文本模型（请选择「不使用 / 清除已停用模型」）'
                      : '未在受管白名单中的模型（请改为未选择或受管模型）'}
                  </option>
                ) : null}
                {validTextModels.map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.providerLabel ? `${model.label}（${model.providerLabel}）` : model.label}
                  </option>
                ))}
              </select>
              <p id={textModelHintId} className={styles.fieldHint}>
                {validTextModels.length === 0
                  ? hasRetiredTextSelection
                    ? '当前部署未配置可用文本模型，请选择「不使用 / 清除已停用模型」并保存以清除已停用模型。'
                    : '当前部署未配置受管文本模型，此处保持锁定不可选。'
                  : '仅可从部署受管白名单中选择文本模型，不提供自定义地址或密钥入口。'}
              </p>
              {textModelIssue ? (
                <p id={textModelErrorId} className={styles.fieldError}>
                  {textModelIssue.message}
                </p>
              ) : null}
            </div>

            <div className={styles.fieldGroup}>
              <label htmlFor={visionModelSelectId} className={styles.fieldLabel}>
                受管视觉模型
              </label>
              <select
                ref={visionModelSelectRef}
                id={visionModelSelectId}
                name="visionModelId"
                className={styles.selectInput}
                value={draft.visionModelId ?? ''}
                disabled={visionSelectDisabled}
                aria-describedby={
                  visionModelIssue ? `${visionModelHintId} ${visionModelErrorId}` : visionModelHintId
                }
                aria-invalid={visionModelIssue || hasRetiredVisionSelection ? 'true' : undefined}
                onChange={(event) => handleModelChange('vision', event.target.value)}
              >
                <option value="">
                  {validVisionModels.length === 0
                    ? hasRetiredVisionSelection
                      ? '不使用 / 清除已停用模型'
                      : '未配置受管视觉模型'
                    : '未选择'}
                </option>
                {hasRetiredVisionSelection && draft.visionModelId !== null ? (
                  <option value={draft.visionModelId}>
                    {validVisionModels.length === 0
                      ? '已停用的视觉模型（请选择「不使用 / 清除已停用模型」）'
                      : '未在受管白名单中的模型（请改为未选择或受管模型）'}
                  </option>
                ) : null}
                {validVisionModels.map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.providerLabel ? `${model.label}（${model.providerLabel}）` : model.label}
                  </option>
                ))}
              </select>
              <p id={visionModelHintId} className={styles.fieldHint}>
                {validVisionModels.length === 0
                  ? hasRetiredVisionSelection
                    ? '当前部署未配置可用视觉模型，请选择「不使用 / 清除已停用模型」并保存以清除已停用模型。'
                    : '当前部署未配置受管视觉模型，此处保持锁定不可选。'
                  : '仅可从部署受管白名单中选择视觉模型，不提供自定义地址或密钥入口。'}
              </p>
              {visionModelIssue ? (
                <p id={visionModelErrorId} className={styles.fieldError}>
                  {visionModelIssue.message}
                </p>
              ) : null}
            </div>
          </div>
        </section>

        <div className={styles.footer}>
          <p className={styles.footerSummary}>
            {offline
              ? '当前离线：已缓存设置仅可浏览，联网后方可保存修改。'
              : reloading
                ? '正在载入服务器最新设置，请稍候…'
                : activeConflict
                  ? isUnrecoverableUnknownConflict
                    ? '存在待处理的版本冲突且缺少服务器最新基线，已保留本地修改，请刷新页面后重试。'
                    : '存在待处理的版本冲突，请先在上方冲突提示中选择处理方式。'
                  : dirty
                    ? `检测到未保存修改（基于 v${effectiveBaseVersion}），确认后点击保存。`
                    : `当前设置已是最新状态（v${effectiveBaseVersion}）。`}
          </p>

          <div className={styles.footerActions}>
            <button
              type="button"
              className={styles.secondaryBtn}
              disabled={!dirty || saving || reloading}
              onClick={handleResetDraft}
            >
              重置修改
            </button>
            <button
              ref={saveButtonRef}
              type="submit"
              className={styles.primaryBtn}
              disabled={!canSubmit}
              aria-describedby={offline ? offlineSaveHintId : undefined}
            >
              {saving ? '保存中…' : '保存设置'}
            </button>
          </div>
        </div>
      </form>

      <div
        className="eln-visually-hidden"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-announcement-seq={announcement.seq}
      >
        {announcement.text}
      </div>
    </section>
  )
}
