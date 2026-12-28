import { createElement, StrictMode, useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { SaveState } from '../../../../contracts/core.ts'
import { RecoveryView } from './RecoveryView.tsx'
import type {
  BackupJobStatus,
  BackupScopeInfo,
  DeleteActionKind,
  DeleteImpactPreview,
  RecoveryTab,
  RestoreJobResult,
  RestoreStartRequest,
  RestoreValidationResult,
  TrashItem,
} from './types.ts'

export type RestorePreflightPresetName =
  | 'valid-empty'
  | 'non-empty-target'
  | 'unknown-version'
  | 'corrupt-backup'
  | 'handoff-rejected'

export const HARNESS_TRASH_ITEMS: readonly TrashItem[] = [
  {
    id: 'trash-src-s2',
    kind: 'source',
    code: 'S2',
    label: '2026-12-22 苹果酸电解纸本记录原图',
    deletedAt: '2026-12-23 16:40',
    expiresAt: '2027-01-22',
    preservedLinkCount: 3,
    preservedLinksSummary: ['E-017 A组', 'E-018 B组', 'E-019 C组'],
    activeReferenceCount: 2,
    activeReferences: [
      {
        id: 'ref-e018',
        kind: 'record',
        code: 'E-018',
        label: '苹果酸 pH 2.5 电解实验（B组）',
        relation: '正文与电位核准依据引用',
      },
      {
        id: 'ref-wf01',
        kind: 'workflow',
        code: 'WF-01',
        label: '电催化苹果酸筛选工作流',
        relation: '步骤 2 证据原件引用',
      },
    ],
  },
  {
    id: 'trash-note-04',
    kind: 'record',
    code: 'N-04',
    label: '废弃讨论草稿（电极预处理备忘）',
    deletedAt: '2026-12-23 18:05',
    expiresAt: '2027-01-22',
    preservedLinkCount: 2,
    preservedLinksSummary: ['课题：电催化筛选', '来源：S4 讨论摘录'],
    activeReferenceCount: 0,
    activeReferences: [],
  },
]

export const HARNESS_DELETE_IMPACT_BLOCKED: DeleteImpactPreview = {
  targetId: 'src-s2-origin',
  targetKind: 'source',
  targetCode: 'S2',
  targetLabel: '2026-12-22 苹果酸电解纸本记录原图',
  proposedAction: 'move_to_trash',
  activeReferenceCount: 2,
  activeReferences: [
    {
      id: 'ref-e018',
      kind: 'record',
      code: 'E-018',
      label: '苹果酸 pH 2.5 电解实验（B组）',
      relation: '引用该纸本原件',
    },
    {
      id: 'ref-e019',
      kind: 'record',
      code: 'E-019',
      label: '苹果酸 pH 4.2 电解实验（C组）',
      relation: '引用该纸本原件',
    },
  ],
}

export const HARNESS_BACKUP_SCOPE: BackupScopeInfo = {
  formatVersion: 'eln-backup/1',
  asOf: '2026-12-24 06:00 (UTC+8)',
  estimatedBytes: 18_450_000,
  counts: {
    records: 18,
    revisions: 42,
    sources: 11,
    managedFiles: 9,
    workflows: 3,
    folders: 4,
    externalReferences: 2,
  },
  localUnsyncedCount: 2,
  localUnsyncedItems: [
    {
      id: 'local-draft-1',
      kind: 'draft',
      label: '离线拍照草稿：B 组搅拌转速补充说明',
      detail: '本机已保存，待联网上传',
      bytes: 1_240_000,
    },
    {
      id: 'local-att-2',
      kind: 'attachment',
      label: '待传附件：L-18_cv_scan_02.csv',
      detail: '附件待传（正文已同步）',
      bytes: 348_000,
    },
  ],
}

export const RESTORE_PREFLIGHT_PRESETS: Readonly<
  Record<RestorePreflightPresetName, RestoreValidationResult>
> = {
  'valid-empty': {
    validationId: 'val-empty-0001',
    packageName: 'eln-private-backup-20261224.zip',
    packageBytes: 18_450_000,
    formatVersion: 'eln-backup/1',
    valid: true,
    supportedFormat: true,
    isHandoffPackage: false,
    targetSpaceEmpty: true,
    targetExistingCount: 0,
    counts: {
      objects: 36,
      versions: 53,
      files: 9,
      links: 48,
      external: 2,
    },
    externalCount: 2,
    warnings: ['EXTERNAL_FILES_NEED_REVIEW', 'OPERATOR_REMAPPED'],
    errors: [],
  },
  'non-empty-target': {
    validationId: 'val-nonempty-0002',
    packageName: 'eln-private-backup-20261224.zip',
    packageBytes: 18_450_000,
    formatVersion: 'eln-backup/1',
    valid: false,
    supportedFormat: true,
    isHandoffPackage: false,
    targetSpaceEmpty: false,
    targetExistingCount: 7,
    counts: {
      objects: 36,
      versions: 53,
      files: 9,
      links: 48,
      external: 2,
    },
    externalCount: 2,
    warnings: [],
    errors: ['TARGET_NOT_EMPTY'],
  },
  'unknown-version': {
    validationId: 'val-unknown-0003',
    packageName: 'eln-future-backup-v99.zip',
    packageBytes: 21_000_000,
    formatVersion: 'eln-backup/99',
    valid: false,
    supportedFormat: false,
    isHandoffPackage: false,
    targetSpaceEmpty: true,
    targetExistingCount: 0,
    counts: {
      objects: 0,
      versions: 0,
      files: 0,
      links: 0,
      external: 0,
    },
    externalCount: 0,
    warnings: [],
    errors: ['FORMAT_UNSUPPORTED'],
  },
  'corrupt-backup': {
    validationId: 'val-corrupt-0004',
    packageName: 'eln-broken-archive.zip',
    packageBytes: 6_420_000,
    formatVersion: 'eln-backup/1',
    valid: false,
    supportedFormat: true,
    isHandoffPackage: false,
    targetSpaceEmpty: true,
    targetExistingCount: 0,
    counts: {
      objects: 12,
      versions: 14,
      files: 3,
      links: 9,
      external: 0,
    },
    externalCount: 0,
    warnings: [],
    errors: ['BACKUP_INVALID', 'CHECKSUM_MISMATCH'],
  },
  'handoff-rejected': {
    validationId: 'val-handoff-0005',
    packageName: 'workflow-handoff-WF01.zip',
    packageBytes: 4_120_000,
    formatVersion: 'eln-handoff/1',
    valid: false,
    supportedFormat: false,
    isHandoffPackage: true,
    targetSpaceEmpty: true,
    targetExistingCount: 0,
    counts: {
      objects: 4,
      versions: 4,
      files: 1,
      links: 5,
      external: 2,
    },
    externalCount: 2,
    warnings: [],
    errors: ['HANDOFF_PACKAGE_REJECTED'],
  },
}

export type RecoveryHarnessEventLog = {
  restoredTrashIds: string[]
  purgedTrashIds: string[]
  confirmedImpacts: Array<{ targetId: string, action: DeleteActionKind }>
  resolvedReferenceIds: string[]
  backupStarts: number
  backupCancels: string[]
  backupDownloads: string[]
  syncQueueOpens: number
  validatedFileNames: string[]
  restoreStarts: RestoreStartRequest[]
  restoreCancels: string[]
  externalReviewOpens: number
}

export type RecoveryHarnessState = {
  recoveryKey: string | number
  activeTab: RecoveryTab
  saveState?: SaveState | undefined
  offline: boolean
  readOnly: boolean
  pendingDeleteImpact: DeleteImpactPreview | null
  trashItems: readonly TrashItem[]
  backupScope: BackupScopeInfo | null
  backupJob: BackupJobStatus | null
  restorePreset: RestorePreflightPresetName
  restoreValidation: RestoreValidationResult | null
  restoreJob: RestoreJobResult | null
  simulateBackupOutcome: 'succeeded' | 'failed' | 'cancelled'
}

export type MountRecoveryHarnessOptions = Partial<RecoveryHarnessState>

// Synthetic StrictMode dev / Playwright harness strictly inside web/src/views/recovery/.
// Zero /api/ calls; never imported by web/src/main.tsx or bundled into production.
export function mountRecoveryViewHarness(
  container: HTMLElement,
  options: MountRecoveryHarnessOptions = {},
): {
  log: RecoveryHarnessEventLog
  setState: (patch: Partial<RecoveryHarnessState>) => void
  setRestorePreset: (preset: RestorePreflightPresetName) => void
  getState: () => RecoveryHarnessState
  armDeferredPurge: () => void
  resolveDeferredPurge: () => void
  rejectDeferredPurge: (code?: string) => void
  armDeferredBackupStart: () => void
  resolveDeferredBackupStart: (overrideJob?: BackupJobStatus) => void
  rejectDeferredBackupStart: (code?: string) => void
  armDeferredValidate: () => void
  resolveDeferredValidate: (overrideValidation?: RestoreValidationResult) => void
  resolveDeferredValidateVoid: () => void
  rejectDeferredValidate: (code?: string) => void
  armDeferredRestoreStart: () => void
  resolveDeferredRestoreStart: (overrideJob?: RestoreJobResult) => void
  rejectDeferredRestoreStart: (code?: string) => void
  unmount: () => void
} {
  const log: RecoveryHarnessEventLog = {
    restoredTrashIds: [],
    purgedTrashIds: [],
    confirmedImpacts: [],
    resolvedReferenceIds: [],
    backupStarts: 0,
    backupCancels: [],
    backupDownloads: [],
    syncQueueOpens: 0,
    validatedFileNames: [],
    restoreStarts: [],
    restoreCancels: [],
    externalReviewOpens: 0,
  }

  const initialPreset: RestorePreflightPresetName = options.restorePreset ?? 'valid-empty'

  let currentState: RecoveryHarnessState = {
    recoveryKey: options.recoveryKey ?? 'space-harness-1',
    activeTab: options.activeTab ?? 'trash',
    ...(options.saveState !== undefined ? { saveState: options.saveState } : {}),
    offline: options.offline ?? false,
    readOnly: options.readOnly ?? false,
    pendingDeleteImpact:
      options.pendingDeleteImpact === undefined
        ? HARNESS_DELETE_IMPACT_BLOCKED
        : options.pendingDeleteImpact,
    trashItems: options.trashItems ?? HARNESS_TRASH_ITEMS,
    backupScope: options.backupScope === undefined ? HARNESS_BACKUP_SCOPE : options.backupScope,
    backupJob: options.backupJob ?? null,
    restorePreset: initialPreset,
    restoreValidation:
      options.restoreValidation === undefined
        ? RESTORE_PREFLIGHT_PRESETS[initialPreset]
        : options.restoreValidation,
    restoreJob: options.restoreJob ?? null,
    simulateBackupOutcome: options.simulateBackupOutcome ?? 'succeeded',
  }

  let pushStateToReact: ((next: RecoveryHarnessState) => void) | null = null
  let jobCounter = 0

  let deferNextPurge = false
  let pendingPurge: {
    resolve: () => void
    reject: (reason?: unknown) => void
  } | null = null

  let deferNextBackupStart = false
  let pendingBackupStart: {
    resolve: (overrideJob?: BackupJobStatus) => void
    reject: (reason?: unknown) => void
  } | null = null

  let deferNextValidate = false
  let pendingValidate: {
    resolve: (overrideValidation?: RestoreValidationResult) => void
    resolveVoid: () => void
    reject: (reason?: unknown) => void
  } | null = null

  let deferNextRestoreStart = false
  let pendingRestoreStart: {
    resolve: (overrideJob?: RestoreJobResult) => void
    reject: (reason?: unknown) => void
  } | null = null

  function updateState(patch: Partial<RecoveryHarnessState>) {
    currentState = { ...currentState, ...patch }
    pushStateToReact?.(currentState)
  }

  function setRestorePreset(preset: RestorePreflightPresetName) {
    updateState({
      restorePreset: preset,
      restoreValidation: RESTORE_PREFLIGHT_PRESETS[preset],
      restoreJob: null,
    })
  }

  function Harness() {
    const [state, setReactState] = useState<RecoveryHarnessState>(currentState)
    const [status, setStatus] = useState('ready')

    useEffect(() => {
      pushStateToReact = setReactState
      return () => {
        if (pushStateToReact === setReactState) {
          pushStateToReact = null
        }
      }
    }, [])

    return createElement(
      'main',
      {
        lang: 'zh-CN',
        style: { padding: '12px', maxWidth: '980px', margin: '0 auto' },
      },
      createElement(RecoveryView, {
        recoveryKey: state.recoveryKey,
        activeTab: state.activeTab,
        onTabChange: (tab) => {
          updateState({ activeTab: tab })
          setStatus(`tab:${tab}`)
        },
        saveState: state.saveState,
        offline: state.offline,
        readOnly: state.readOnly,
        pendingDeleteImpact: state.pendingDeleteImpact,
        trashItems: state.trashItems,
        onConfirmDeleteImpact: async (targetId, action) => {
          log.confirmedImpacts.push({ targetId, action })
          updateState({ pendingDeleteImpact: null })
          setStatus(`impact:${action}:${targetId}`)
        },
        onDismissDeleteImpact: () => {
          updateState({ pendingDeleteImpact: null })
          setStatus('impact:dismissed')
        },
        onResolveReference: (refId) => {
          log.resolvedReferenceIds.push(refId)
          setStatus(`resolve-ref:${refId}`)
        },
        onRestoreTrashItem: async (trashId) => {
          log.restoredTrashIds.push(trashId)
          updateState({
            trashItems: currentState.trashItems.filter((item) => item.id !== trashId),
          })
          setStatus(`restored:${trashId}`)
        },
        onPurgeTrashItem: async (trashId) => {
          log.purgedTrashIds.push(trashId)
          if (deferNextPurge) {
            deferNextPurge = false
            return new Promise<void>((resolve, reject) => {
              pendingPurge = {
                resolve: () => {
                  updateState({
                    trashItems: currentState.trashItems.filter((item) => item.id !== trashId),
                  })
                  setStatus(`purged:${trashId}`)
                  resolve()
                },
                reject: (err) => {
                  setStatus(`purge-failed:${trashId}`)
                  reject(err)
                },
              }
            })
          }
          updateState({
            trashItems: currentState.trashItems.filter((item) => item.id !== trashId),
          })
          setStatus(`purged:${trashId}`)
        },
        backupScope: state.backupScope,
        backupJob: state.backupJob,
        onStartBackup: async () => {
          log.backupStarts += 1
          jobCounter += 1
          const jobId = `backup-job-${jobCounter}`
          const outcome = currentState.simulateBackupOutcome
          const defaultJob: BackupJobStatus =
            outcome === 'succeeded'
              ? {
                  jobId,
                  state: 'succeeded',
                  progress: 100,
                  bytes: currentState.backupScope?.estimatedBytes ?? 18_450_000,
                  completedAt: '2026-12-24 06:06',
                  downloadReady: true,
                }
              : outcome === 'cancelled'
                ? {
                    jobId,
                    state: 'cancelled',
                    downloadReady: false,
                  }
                : {
                    jobId,
                    state: 'failed',
                    downloadReady: false,
                    failureCode: 'TEMPORARY_FAILURE',
                  }
          if (deferNextBackupStart) {
            deferNextBackupStart = false
            return new Promise<BackupJobStatus>((resolve, reject) => {
              pendingBackupStart = {
                resolve: (overrideJob) => {
                  const chosen = overrideJob ?? defaultJob
                  setStatus(`backup-resolved:${chosen.state}:${chosen.jobId}`)
                  resolve(chosen)
                },
                reject: (err) => {
                  setStatus(`backup-rejected:${jobId}`)
                  reject(err)
                },
              }
            })
          }
          updateState({ backupJob: defaultJob })
          setStatus(`backup:${outcome}:${jobId}`)
          return defaultJob
        },
        onCancelBackup: async (jobId) => {
          log.backupCancels.push(jobId)
          updateState({
            backupJob: { jobId, state: 'cancelled', downloadReady: false },
          })
          setStatus(`backup-cancelled:${jobId}`)
        },
        onDownloadBackup: async (jobId) => {
          log.backupDownloads.push(jobId)
          setStatus(`backup-download:${jobId}`)
        },
        onOpenSyncQueue: () => {
          log.syncQueueOpens += 1
          setStatus('open-sync-queue')
        },
        restoreValidation: state.restoreValidation,
        restoreJob: state.restoreJob,
        onValidateBackupFile: async (file) => {
          log.validatedFileNames.push(file.name)
          const lower = file.name.toLowerCase()
          const matchedPreset: RestorePreflightPresetName = lower.includes('handoff')
            ? 'handoff-rejected'
            : lower.includes('v99') || lower.includes('unknown')
              ? 'unknown-version'
              : lower.includes('corrupt') || lower.includes('broken')
                ? 'corrupt-backup'
                : lower.includes('nonempty')
                  ? 'non-empty-target'
                  : currentState.restorePreset
          const validation: RestoreValidationResult = {
            ...RESTORE_PREFLIGHT_PRESETS[matchedPreset],
            packageName: file.name,
            packageBytes: file.size,
          }
          if (deferNextValidate) {
            deferNextValidate = false
            return new Promise<RestoreValidationResult | void>((resolve, reject) => {
              pendingValidate = {
                resolve: (overrideValidation) => {
                  const chosen = overrideValidation ?? validation
                  setStatus(`validated-resolved:${chosen.validationId}`)
                  resolve(chosen)
                },
                resolveVoid: () => {
                  setStatus(`validated-void:${file.name}`)
                  resolve(undefined)
                },
                reject: (err) => {
                  setStatus(`validated-rejected:${file.name}`)
                  reject(err)
                },
              }
            })
          }
          updateState({
            restorePreset: matchedPreset,
            restoreValidation: validation,
            restoreJob: null,
          })
          setStatus(`validated:${matchedPreset}`)
          return validation
        },
        onStartRestore: async (request) => {
          log.restoreStarts.push(request)
          jobCounter += 1
          const job: RestoreJobResult = {
            jobId: `restore-job-${jobCounter}`,
            state: 'succeeded',
            progress: 100,
            counts: {
              objects: 36,
              versions: 53,
              files: 9,
              links: 48,
              external: 2,
            },
            remapped: 27,
            verifiedFiles: 9,
            externalToCheck: 2,
            externalToCheckItems: [
              { id: 'ext-1', label: 'NMR_L18/1/fid', device: '核磁工作站-02' },
              { id: 'ext-2', label: 'NMR_L18/1/acqus', device: '核磁工作站-02' },
            ],
            completedAt: '2026-12-24 06:10',
          }
          if (deferNextRestoreStart) {
            deferNextRestoreStart = false
            return new Promise<RestoreJobResult>((resolve, reject) => {
              pendingRestoreStart = {
                resolve: (overrideJob) => {
                  const chosen = overrideJob ?? job
                  updateState({ restoreJob: chosen })
                  setStatus(`restore-resolved:${chosen.state}:${request.validationId}`)
                  resolve(chosen)
                },
                reject: (err) => {
                  setStatus(`restore-rejected:${request.validationId}`)
                  reject(err)
                },
              }
            })
          }
          updateState({ restoreJob: job })
          setStatus(`restore-succeeded:${request.validationId}`)
          return job
        },
        onCancelRestore: async (jobId) => {
          log.restoreCancels.push(jobId)
          updateState({
            restoreJob: { jobId, state: 'cancelled' },
          })
          setStatus(`restore-cancelled:${jobId}`)
        },
        onReviewExternalFiles: () => {
          log.externalReviewOpens += 1
          setStatus('review-external-files')
        },
      }),
      createElement('output', { 'data-testid': 'recovery-harness-status' }, status),
    )
  }

  const root: Root = createRoot(container)
  root.render(createElement(StrictMode, null, createElement(Harness)))

  return {
    log,
    setState: updateState,
    setRestorePreset,
    getState: () => currentState,
    armDeferredPurge: () => {
      deferNextPurge = true
    },
    resolveDeferredPurge: () => {
      const active = pendingPurge
      pendingPurge = null
      active?.resolve()
    },
    rejectDeferredPurge: (code = 'FORBIDDEN') => {
      const active = pendingPurge
      pendingPurge = null
      active?.reject({ code })
    },
    armDeferredBackupStart: () => {
      deferNextBackupStart = true
    },
    resolveDeferredBackupStart: (overrideJob) => {
      const active = pendingBackupStart
      pendingBackupStart = null
      active?.resolve(overrideJob)
    },
    rejectDeferredBackupStart: (code = 'TEMPORARY_FAILURE') => {
      const active = pendingBackupStart
      pendingBackupStart = null
      active?.reject({ code })
    },
    armDeferredValidate: () => {
      deferNextValidate = true
    },
    resolveDeferredValidate: (overrideValidation) => {
      const active = pendingValidate
      pendingValidate = null
      active?.resolve(overrideValidation)
    },
    resolveDeferredValidateVoid: () => {
      const active = pendingValidate
      pendingValidate = null
      active?.resolveVoid()
    },
    rejectDeferredValidate: (code = 'BACKUP_INVALID') => {
      const active = pendingValidate
      pendingValidate = null
      active?.reject({ code })
    },
    armDeferredRestoreStart: () => {
      deferNextRestoreStart = true
    },
    resolveDeferredRestoreStart: (overrideJob) => {
      const active = pendingRestoreStart
      pendingRestoreStart = null
      active?.resolve(overrideJob)
    },
    rejectDeferredRestoreStart: (code = 'TARGET_NOT_EMPTY') => {
      const active = pendingRestoreStart
      pendingRestoreStart = null
      active?.reject({ code })
    },
    unmount: () => {
      pushStateToReact = null
      pendingPurge = null
      pendingBackupStart = null
      pendingValidate = null
      pendingRestoreStart = null
      root.unmount()
    },
  }
}
