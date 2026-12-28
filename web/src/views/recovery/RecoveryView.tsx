import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react'
import {
  Dialog,
  FailedAlertIcon,
  FilesIcon,
  LocalDeviceIcon,
  PartialPendingIcon,
  SaveStatus,
  SyncedCheckIcon,
  SyncingIcon,
} from '../../ui/index.ts'
import {
  DEFAULT_BACKUP_EXCLUDED_CATEGORIES,
  DEFAULT_BACKUP_INCLUDED_CATEGORIES,
  LOCAL_UNSYNCED_GAP_WARNING,
  PERMANENT_PURGE_BOUNDARY_NOTICE,
  PERMANENT_PURGE_CONFIRM_LABEL,
  RESTORE_SECURITY_BOUNDARY_NOTICE,
  RESTORE_UNCHANGED_NOTICE,
  buildBackupJobSignature,
  buildDeleteImpactBindingSignature,
  buildRecoveryIdentity,
  buildRestoreJobSignature,
  buildRestoreValidationSignature,
  buildTrashPurgeBindingSignature,
  canPurgeTrashItem,
  canRestoreTrashItem,
  clampProgress,
  evaluateRestorePackageMatch,
  evaluateRestorePreflight,
  type RestorePreflightEvaluation,
  formatActiveReferenceKind,
  formatBytes,
  formatDeleteActionMeta,
  formatJobStateLabel,
  formatLocalUnsyncedKind,
  formatSafeFormatVersion,
  formatTrashItemKind,
  getEffectiveActiveReferenceCount,
  getSafeNonNegativeInt,
  hasBlockingDeleteImpact,
  hasInvalidActiveReferenceCount,
  isBackupDownloadAvailable,
  isJobActive,
  isRestoreBlockedByJob,
  isValidBackupJobStatus,
  isValidRestoreJobResult,
  isValidRestoreValidationResult,
  mapRecoveryError,
} from './recovery-state.ts'
import type {
  BackupJobStatus,
  DeleteActionKind,
  RecoveryTab,
  RecoveryViewProps,
  RestoreJobResult,
  RestoreValidationResult,
  TrashItem,
  TrashItemKind,
} from './types.ts'
import styles from './recovery.module.css'

const TAB_ORDER: readonly RecoveryTab[] = ['trash', 'backup', 'restore']

function isElementVisible(el: HTMLElement | null): el is HTMLElement {
  if (!el || !el.isConnected) return false
  if (el.closest('[hidden]')) return false
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    let cur: HTMLElement | null = el
    while (cur) {
      if (cur.hasAttribute('hidden')) return false
      const style = window.getComputedStyle(cur)
      if (style.display === 'none' || style.visibility === 'hidden') return false
      cur = cur.parentElement
    }
  }
  return true
}

function cloneRestoreValidationSnapshot(
  validation: RestoreValidationResult,
): RestoreValidationResult {
  return {
    validationId: validation.validationId,
    ...(validation.packageName !== undefined ? { packageName: validation.packageName } : {}),
    ...(validation.packageBytes !== undefined ? { packageBytes: validation.packageBytes } : {}),
    formatVersion: validation.formatVersion,
    valid: validation.valid,
    supportedFormat: validation.supportedFormat,
    ...(validation.isHandoffPackage !== undefined
      ? { isHandoffPackage: validation.isHandoffPackage }
      : {}),
    targetSpaceEmpty: validation.targetSpaceEmpty,
    ...(validation.targetExistingCount !== undefined
      ? { targetExistingCount: validation.targetExistingCount }
      : {}),
    counts:
      validation.counts && typeof validation.counts === 'object' && !Array.isArray(validation.counts)
        ? {
            objects: validation.counts.objects,
            versions: validation.counts.versions,
            files: validation.counts.files,
            links: validation.counts.links,
            external: validation.counts.external,
          }
        : validation.counts,
    externalCount: validation.externalCount,
    warnings: Array.isArray(validation.warnings) ? [...validation.warnings] : validation.warnings,
    errors: Array.isArray(validation.errors) ? [...validation.errors] : validation.errors,
  }
}

type PurgeDialogTarget = {
  source: 'trash' | 'impact'
  id: string
  targetSignature: string
  label: string
  code?: string | undefined
  kind: TrashItemKind
  deletedAt?: string | undefined
  preservedLinkCount: number
}

type RestoreDialogBinding = {
  validationId: string
  validationSignature: string
  packageGeneration: number
  preflightOpId: number | null
  restoreJobSignature: string
  snapshot: RestoreValidationResult
}

type PreflightOpState =
  | {
      phase: 'idle'
    }
  | {
      phase: 'pending'
      opId: number
      packageGen: number
      fileName: string
      fileSize: number
      startedPropRev: number
      propDuringPending: RestoreValidationResult | null
      propDuringPendingSet: boolean
      sawNonEmptyDuringPending: boolean
      nonEmptyValidationDuringPending: RestoreValidationResult | null
      sawBlockingDuringPending: boolean
      blockingValidationDuringPending: RestoreValidationResult | null
      canAcceptVoidProp: boolean
    }
  | {
      phase: 'awaiting_prop'
      opId: number
      packageGen: number
      fileName: string
      fileSize: number
      canAcceptVoidProp: boolean
    }
  | {
      phase: 'bound'
      opId: number
      packageGen: number
      fileName: string
      fileSize: number
      receipt: RestoreValidationResult
      receiptSignature: string
    }
  | {
      phase: 'blocked'
      opId: number
      packageGen: number
      validation: RestoreValidationResult | null
      reason: string | null
    }

function canTrustVoidPreflightProp(
  canAcceptVoidProp: boolean,
  validation: RestoreValidationResult,
): boolean {
  if (!canAcceptVoidProp) return false
  if (validation.packageName === undefined || validation.packageBytes === undefined) {
    return false
  }
  return true
}

export function RecoveryView({
  recoveryKey,
  activeTab,
  defaultTab = 'trash',
  onTabChange,
  saveState,
  saveStateDetail,
  onRetrySave,
  onInspectConflict,
  offline = false,
  readOnly = false,
  pendingDeleteImpact = null,
  trashItems = [],
  onConfirmDeleteImpact,
  onDismissDeleteImpact,
  onResolveReference,
  onRestoreTrashItem,
  onPurgeTrashItem,
  backupScope = null,
  backupJob,
  onStartBackup,
  onCancelBackup,
  onDownloadBackup,
  onOpenSyncQueue,
  restoreValidation,
  restoreJob,
  onValidateBackupFile,
  onStartRestore,
  onCancelRestore,
  onReviewExternalFiles,
}: RecoveryViewProps) {
  const recoveryIdentity = buildRecoveryIdentity(recoveryKey)
  const backupJobPropSig = buildBackupJobSignature(backupJob)
  const restoreValidationPropSig = buildRestoreValidationSignature(restoreValidation)
  const restoreJobPropSig = buildRestoreJobSignature(restoreJob)

  const [trackedIdentity, setTrackedIdentity] = useState(recoveryIdentity)
  const [scopeEpoch, setScopeEpoch] = useState(1)
  const [internalTab, setInternalTab] = useState<RecoveryTab>(defaultTab)

  // Track controlled prop canonical value signatures and revisions so identical structuredClones
  // never falsely resurrect invalidated preflight or discard active confirmations, while genuine
  // parent updates supersede local or in-flight callback results deterministically.
  const [trackedBackupJobPropSig, setTrackedBackupJobPropSig] = useState(backupJobPropSig)
  const [backupJobPropRev, setBackupJobPropRev] = useState(0)
  const [trackedRestoreValidationPropSig, setTrackedRestoreValidationPropSig] = useState(
    restoreValidationPropSig,
  )
  const [restoreValidationPropRev, setRestoreValidationPropRev] = useState(0)
  const [trackedRestoreJobPropSig, setTrackedRestoreJobPropSig] = useState(restoreJobPropSig)
  const [restoreJobPropRev, setRestoreJobPropRev] = useState(0)

  // Trash & Delete Impact local state
  const [deleteImpactSubmitting, setDeleteImpactSubmitting] = useState(false)
  const [restoringTrashId, setRestoringTrashId] = useState<string | null>(null)
  const [trashNotice, setTrashNotice] = useState<string | null>(null)
  const [trashError, setTrashError] = useState<string | null>(null)

  // 2-Step Permanent Purge Dialog state
  const [purgeDialog, setPurgeDialog] = useState<PurgeDialogTarget | null>(null)
  const [purgeReturnTarget, setPurgeReturnTarget] = useState<HTMLElement | null>(null)
  const [purgeStep, setPurgeStep] = useState<1 | 2>(1)
  const [purgeConfirmChecked, setPurgeConfirmChecked] = useState(false)
  const [purgeSubmitting, setPurgeSubmitting] = useState(false)
  const [purgeDialogError, setPurgeDialogError] = useState<string | null>(null)

  // Backup local state
  const [localBackupJob, setLocalBackupJob] = useState<BackupJobStatus | null>(null)
  const [backupSubmitting, setBackupSubmitting] = useState(false)
  const [backupCancelling, setBackupCancelling] = useState(false)
  const [backupDownloading, setBackupDownloading] = useState(false)
  const [backupNotice, setBackupNotice] = useState<string | null>(null)
  const [backupError, setBackupError] = useState<string | null>(null)

  // Restore Preflight & Execution local state
  const [selectedFile, setSelectedFile] = useState<File | null>(null)
  const [selectedPackageGen, setSelectedPackageGen] = useState(0)
  const [hadUnsettledLocalPreflight, setHadUnsettledLocalPreflight] = useState(false)
  const [preflightOp, setPreflightOp] = useState<PreflightOpState>({ phase: 'idle' })
  const [fileInputError, setFileInputError] = useState<string | null>(null)
  const [validatingFile, setValidatingFile] = useState(false)
  const [localRestoreJob, setLocalRestoreJob] = useState<RestoreJobResult | null>(null)
  const [restoreDialogOpen, setRestoreDialogOpen] = useState(false)
  const [restoreDialogBinding, setRestoreDialogBinding] = useState<RestoreDialogBinding | null>(
    null,
  )
  const [restoreReturnTarget, setRestoreReturnTarget] = useState<HTMLElement | null>(null)
  const [restoreConfirmChecked, setRestoreConfirmChecked] = useState(false)
  const [restoreSubmitting, setRestoreSubmitting] = useState(false)
  const [restoreCancelling, setRestoreCancelling] = useState(false)
  const [restoreDialogError, setRestoreDialogError] = useState<string | null>(null)
  const [restoreNotice, setRestoreNotice] = useState<string | null>(null)
  const [restoreError, setRestoreError] = useState<string | null>(null)

  // Screen reader announcements
  const [announcement, setAnnouncement] = useState<{ text: string, seq: number }>({
    text: '',
    seq: 0,
  })

  // Synchronous render-phase reset on recoveryKey switch (StrictMode-pure, zero ref access).
  const identityChanged = !Object.is(trackedIdentity, recoveryIdentity)
  const backupJobPropChanged =
    !identityChanged && !Object.is(trackedBackupJobPropSig, backupJobPropSig)
  const restoreValidationPropChanged =
    !identityChanged && !Object.is(trackedRestoreValidationPropSig, restoreValidationPropSig)
  const restoreJobPropChanged =
    !identityChanged && !Object.is(trackedRestoreJobPropSig, restoreJobPropSig)

  const renderedActiveTab: RecoveryTab = activeTab ?? (identityChanged ? defaultTab : internalTab)

  const propRestoreHasValue = restoreValidation !== undefined && restoreValidation !== null
  const propRestoreEval = evaluateRestorePreflight(restoreValidation)
  const propRestoreIsBlocking = propRestoreHasValue && !propRestoreEval.canRestore
  const propRestoreTargetNotEmpty = propRestoreHasValue && propRestoreEval.isTargetNotEmpty

  const nextSelectedFile = identityChanged ? null : selectedFile
  const nextSelectedPackageGen = identityChanged ? 0 : selectedPackageGen
  const nextHadUnsettledLocalPreflight = identityChanged ? false : hadUnsettledLocalPreflight
  let nextPreflightOp: PreflightOpState = identityChanged ? { phase: 'idle' } : preflightOp

  if (!identityChanged && restoreValidationPropChanged && nextSelectedPackageGen > 0) {
    if (nextPreflightOp.phase === 'pending') {
      const nextSawNonEmpty =
        nextPreflightOp.sawNonEmptyDuringPending || (propRestoreHasValue && propRestoreTargetNotEmpty)
      const nextNonEmptyValidation =
        nextPreflightOp.nonEmptyValidationDuringPending ??
        (propRestoreHasValue && propRestoreTargetNotEmpty
          ? cloneRestoreValidationSnapshot(restoreValidation)
          : null)
      const nextSawBlocking =
        nextPreflightOp.sawBlockingDuringPending || (propRestoreHasValue && propRestoreIsBlocking)
      const nextBlockingValidation =
        nextPreflightOp.blockingValidationDuringPending ??
        (propRestoreHasValue && propRestoreIsBlocking
          ? cloneRestoreValidationSnapshot(restoreValidation)
          : null)

      nextPreflightOp = {
        ...nextPreflightOp,
        propDuringPending: propRestoreHasValue ? restoreValidation : null,
        propDuringPendingSet: true,
        sawNonEmptyDuringPending: nextSawNonEmpty,
        nonEmptyValidationDuringPending: nextNonEmptyValidation,
        sawBlockingDuringPending: nextSawBlocking,
        blockingValidationDuringPending: nextBlockingValidation,
      }
    } else if (nextPreflightOp.phase === 'awaiting_prop') {
      if (propRestoreHasValue) {
        const pkgMatch = evaluateRestorePackageMatch(restoreValidation, {
          name: nextPreflightOp.fileName,
          size: nextPreflightOp.fileSize,
        })
        if (!propRestoreEval.canRestore) {
          nextPreflightOp = {
            phase: 'blocked',
            opId: nextPreflightOp.opId,
            packageGen: nextPreflightOp.packageGen,
            validation: restoreValidation,
            reason: null,
          }
        } else if (!canTrustVoidPreflightProp(nextPreflightOp.canAcceptVoidProp, restoreValidation)) {
          nextPreflightOp = {
            phase: 'blocked',
            opId: nextPreflightOp.opId,
            packageGen: nextPreflightOp.packageGen,
            validation: restoreValidation,
            reason:
              '换包或省略元信息时无法证明异步下发的预检回执属于当前所选备份包，已阻止恢复，请重新执行预检并返回明确回执。',
          }
        } else if (!pkgMatch.matches) {
          nextPreflightOp = {
            phase: 'blocked',
            opId: nextPreflightOp.opId,
            packageGen: nextPreflightOp.packageGen,
            validation: restoreValidation,
            reason: pkgMatch.reasons.join(' '),
          }
        } else {
          nextPreflightOp = {
            phase: 'bound',
            opId: nextPreflightOp.opId,
            packageGen: nextPreflightOp.packageGen,
            fileName: nextPreflightOp.fileName,
            fileSize: nextPreflightOp.fileSize,
            receipt: cloneRestoreValidationSnapshot(restoreValidation),
            receiptSignature: restoreValidationPropSig,
          }
        }
      }
    } else if (nextPreflightOp.phase === 'bound') {
      if (restoreValidationPropSig === nextPreflightOp.receiptSignature) {
        // Exact structuredClone or parent sync of the already-bound receipt: keep bound cleanly.
      } else if (!propRestoreHasValue) {
        nextPreflightOp = { phase: 'idle' }
      } else if (propRestoreIsBlocking) {
        nextPreflightOp = {
          phase: 'blocked',
          opId: nextPreflightOp.opId,
          packageGen: nextPreflightOp.packageGen,
          validation: restoreValidation,
          reason: null,
        }
      } else {
        // Any different canRestore=true prop arriving after this preflight op already bound its
        // receipt (whether different packageName/size OR same packageName/size with a different
        // validationId/counts) MUST block rather than silently substituting a foreign receipt.
        const pkgMatch = evaluateRestorePackageMatch(restoreValidation, {
          name: nextPreflightOp.fileName,
          size: nextPreflightOp.fileSize,
        })
        nextPreflightOp = {
          phase: 'blocked',
          opId: nextPreflightOp.opId,
          packageGen: nextPreflightOp.packageGen,
          validation: restoreValidation,
          reason: !pkgMatch.matches
            ? pkgMatch.reasons.join(' ')
            : '收到与当前预检回执不一致的恢复预检结果，已阻止恢复，请重新执行预检校验。',
        }
      }
    } else if (nextPreflightOp.phase === 'blocked') {
      if (propRestoreHasValue && propRestoreIsBlocking) {
        nextPreflightOp = {
          ...nextPreflightOp,
          validation: restoreValidation,
          reason: null,
        }
      }
    }
  }

  const effectiveBackupJob =
    identityChanged || backupJobPropChanged
      ? (backupJob !== undefined ? backupJob : null)
      : (localBackupJob ?? (backupJob !== undefined ? backupJob : null))

  let effectiveRestoreValidation: RestoreValidationResult | null = null
  let effectiveRestoreBoundOpId: number | null = null
  let effectiveRestoreBoundPackageGen: number | null = null

  if (nextSelectedPackageGen === 0) {
    effectiveRestoreValidation = propRestoreHasValue ? restoreValidation : null
    effectiveRestoreBoundPackageGen = 0
    effectiveRestoreBoundOpId = null
  } else if (nextPreflightOp.phase === 'bound') {
    if (propRestoreHasValue && propRestoreTargetNotEmpty) {
      // Live non-empty target prop overrides bound empty receipt (contradiction fails closed).
      effectiveRestoreValidation = restoreValidation
      effectiveRestoreBoundPackageGen = null
      effectiveRestoreBoundOpId = null
    } else {
      effectiveRestoreValidation = nextPreflightOp.receipt
      effectiveRestoreBoundPackageGen = nextPreflightOp.packageGen
      effectiveRestoreBoundOpId = nextPreflightOp.opId
    }
  } else if (nextPreflightOp.phase === 'blocked') {
    effectiveRestoreValidation = nextPreflightOp.validation
    effectiveRestoreBoundPackageGen = null
    effectiveRestoreBoundOpId = null
  } else if (nextPreflightOp.phase === 'pending') {
    if (nextPreflightOp.sawNonEmptyDuringPending && nextPreflightOp.nonEmptyValidationDuringPending) {
      effectiveRestoreValidation = nextPreflightOp.nonEmptyValidationDuringPending
    } else if (
      nextPreflightOp.sawBlockingDuringPending &&
      nextPreflightOp.blockingValidationDuringPending
    ) {
      effectiveRestoreValidation = nextPreflightOp.blockingValidationDuringPending
    } else {
      const pendingProp = nextPreflightOp.propDuringPendingSet
        ? nextPreflightOp.propDuringPending
        : null
      const pendingPropBlocking =
        pendingProp !== null &&
        (!evaluateRestorePreflight(pendingProp).canRestore ||
          !evaluateRestorePackageMatch(pendingProp, {
            name: nextPreflightOp.fileName,
            size: nextPreflightOp.fileSize,
          }).matches)
      effectiveRestoreValidation = pendingPropBlocking ? pendingProp : null
    }
    effectiveRestoreBoundPackageGen = null
    effectiveRestoreBoundOpId = null
  } else if (nextPreflightOp.phase === 'idle') {
    effectiveRestoreValidation = propRestoreIsBlocking ? (restoreValidation ?? null) : null
    effectiveRestoreBoundPackageGen = null
    effectiveRestoreBoundOpId = null
  } else {
    // phase === 'awaiting_prop'
    effectiveRestoreValidation = null
    effectiveRestoreBoundPackageGen = null
    effectiveRestoreBoundOpId = null
  }

  const effectiveRestoreJob =
    identityChanged || restoreJobPropChanged
      ? (restoreJob !== undefined ? restoreJob : null)
      : (localRestoreJob ?? (restoreJob !== undefined ? restoreJob : null))

  const basePreflight = evaluateRestorePreflight(effectiveRestoreValidation)
  const effectivePackageMatch =
    nextSelectedPackageGen > 0 && effectiveRestoreValidation !== null
      ? evaluateRestorePackageMatch(effectiveRestoreValidation, nextSelectedFile)
      : { matches: true, nameMismatch: false, sizeMismatch: false, reasons: [] as readonly string[] }

  const preflight: RestorePreflightEvaluation = (() => {
    const extraReasons: string[] = []
    for (const reason of effectivePackageMatch.reasons) {
      if (!basePreflight.blockingReasons.includes(reason) && !extraReasons.includes(reason)) {
        extraReasons.push(reason)
      }
    }
    if (
      nextPreflightOp.phase === 'blocked' &&
      nextPreflightOp.reason &&
      !basePreflight.blockingReasons.includes(nextPreflightOp.reason) &&
      !extraReasons.includes(nextPreflightOp.reason)
    ) {
      extraReasons.push(nextPreflightOp.reason)
    }

    const boundValid =
      nextSelectedPackageGen === 0 ||
      (nextPreflightOp.phase === 'bound' &&
        nextPreflightOp.packageGen === nextSelectedPackageGen &&
        !(propRestoreHasValue && propRestoreTargetNotEmpty))

    const forcedBlocked = !boundValid || !effectivePackageMatch.matches
    if (!forcedBlocked && extraReasons.length === 0) {
      return basePreflight
    }

    const combinedReasons = [...basePreflight.blockingReasons, ...extraReasons]
    if (
      effectiveRestoreValidation !== null &&
      combinedReasons.length === 0 &&
      nextPreflightOp.phase !== 'pending'
    ) {
      combinedReasons.push(
        '当前预检结果与所选备份包或最新空间状态不一致，已阻止恢复，请重新执行预检校验。',
      )
    }
    return {
      ...basePreflight,
      canRestore: false,
      blockingReasons: combinedReasons,
    }
  })()

  const effectiveRestoreValidationSig = buildRestoreValidationSignature(effectiveRestoreValidation)
  const effectiveRestoreJobSig = buildRestoreJobSignature(effectiveRestoreJob)
  const effectiveRestoreJobBlocksStart = isRestoreBlockedByJob(effectiveRestoreJob)

  const livePurgeTrashMatch =
    purgeDialog !== null && purgeDialog.source === 'trash'
      ? (trashItems.find((item) => item.id === purgeDialog.id) ?? null)
      : null
  const purgeTargetMatches =
    purgeDialog !== null &&
    (purgeDialog.source === 'trash'
      ? livePurgeTrashMatch !== null &&
        canPurgeTrashItem(livePurgeTrashMatch) &&
        buildTrashPurgeBindingSignature(livePurgeTrashMatch) === purgeDialog.targetSignature
      : pendingDeleteImpact !== null &&
        pendingDeleteImpact.targetId === purgeDialog.id &&
        pendingDeleteImpact.proposedAction === 'permanent_purge' &&
        !hasBlockingDeleteImpact(pendingDeleteImpact) &&
        buildDeleteImpactBindingSignature(pendingDeleteImpact) === purgeDialog.targetSignature)

  if (identityChanged) {
    setTrackedIdentity(recoveryIdentity)
    setScopeEpoch((prev) => prev + 1)
    setInternalTab(defaultTab)
    setTrackedBackupJobPropSig(backupJobPropSig)
    setBackupJobPropRev(0)
    setTrackedRestoreValidationPropSig(restoreValidationPropSig)
    setRestoreValidationPropRev(0)
    setTrackedRestoreJobPropSig(restoreJobPropSig)
    setRestoreJobPropRev(0)

    setDeleteImpactSubmitting(false)
    setRestoringTrashId(null)
    setTrashNotice(null)
    setTrashError(null)

    setPurgeDialog(null)
    setPurgeReturnTarget(null)
    setPurgeStep(1)
    setPurgeConfirmChecked(false)
    setPurgeSubmitting(false)
    setPurgeDialogError(null)

    setLocalBackupJob(null)
    setBackupSubmitting(false)
    setBackupCancelling(false)
    setBackupDownloading(false)
    setBackupNotice(null)
    setBackupError(null)

    setSelectedFile(null)
    setSelectedPackageGen(0)
    setHadUnsettledLocalPreflight(false)
    setPreflightOp({ phase: 'idle' })
    setFileInputError(null)
    setValidatingFile(false)
    setLocalRestoreJob(null)
    setRestoreDialogOpen(false)
    setRestoreDialogBinding(null)
    setRestoreReturnTarget(null)
    setRestoreConfirmChecked(false)
    setRestoreSubmitting(false)
    setRestoreCancelling(false)
    setRestoreDialogError(null)
    setRestoreNotice(null)
    setRestoreError(null)
    setAnnouncement({ text: '', seq: 0 })
  } else {
    if (backupJobPropChanged) {
      setTrackedBackupJobPropSig(backupJobPropSig)
      setBackupJobPropRev((prev) => prev + 1)
      setLocalBackupJob(null)
      if (backupJob?.state === 'failed' || backupJob?.state === 'cancelled') {
        setBackupNotice(null)
      }
    }
    if (restoreValidationPropChanged) {
      setTrackedRestoreValidationPropSig(restoreValidationPropSig)
      setRestoreValidationPropRev((prev) => prev + 1)
      if (nextPreflightOp !== preflightOp) {
        setPreflightOp(nextPreflightOp)
        if (nextPreflightOp.phase === 'blocked') {
          setRestoreNotice(null)
        }
      }
    }
    if (restoreJobPropChanged) {
      setTrackedRestoreJobPropSig(restoreJobPropSig)
      setRestoreJobPropRev((prev) => prev + 1)
      setLocalRestoreJob(null)
      if (restoreJob?.state === 'failed' || restoreJob?.state === 'cancelled') {
        setRestoreNotice(null)
      }
    }

    // Invalidate open purge dialog synchronously if target disappears, becomes blocked, or changes
    // identity, version, or impact (while preserving identical structuredClone updates).
    if (purgeDialog !== null && !purgeSubmitting && !purgeTargetMatches) {
      setPurgeDialog(null)
      setPurgeStep(1)
      setPurgeConfirmChecked(false)
      setPurgeDialogError(null)
    }

    // Invalidate open restore dialog synchronously if validation is invalidated, disappears,
    // changes any preflight detail/count, package generation/opId changes, or restore job advances.
    if (restoreDialogOpen && !restoreSubmitting) {
      const restoreBindingValid =
        restoreDialogBinding !== null &&
        effectiveRestoreValidation !== null &&
        preflight.canRestore &&
        !effectiveRestoreJobBlocksStart &&
        effectiveRestoreBoundPackageGen === nextSelectedPackageGen &&
        restoreDialogBinding.packageGeneration === nextSelectedPackageGen &&
        restoreDialogBinding.preflightOpId === effectiveRestoreBoundOpId &&
        restoreDialogBinding.validationSignature === effectiveRestoreValidationSig &&
        restoreDialogBinding.restoreJobSignature === effectiveRestoreJobSig

      if (!restoreBindingValid) {
        setRestoreDialogOpen(false)
        setRestoreDialogBinding(null)
        setRestoreConfirmChecked(false)
        setRestoreDialogError(null)
      }
    }
  }

  // Commit-phase refs for StrictMode-safe async cancellation, synchronous mutexes & focus management
  const mountedRef = useRef(false)
  const scopeEpochRef = useRef(scopeEpoch)
  const identityRef = useRef(recoveryIdentity)

  const latestTrashItemsRef = useRef(trashItems)
  const latestPendingDeleteImpactRef = useRef(pendingDeleteImpact)
  const latestBackupJobPropRef = useRef(backupJob)
  const backupJobPropRevRef = useRef(backupJobPropRev)
  const backupJobPropSigRef = useRef(backupJobPropSig)
  const latestRestoreValidationPropRef = useRef(restoreValidation)
  const restoreValidationPropRevRef = useRef(restoreValidationPropRev)
  const restoreValidationPropSigRef = useRef(restoreValidationPropSig)
  const latestRestoreJobPropRef = useRef(restoreJob)
  const restoreJobPropRevRef = useRef(restoreJobPropRev)
  const restoreJobPropSigRef = useRef(restoreJobPropSig)
  const selectedPackageGenRef = useRef(nextSelectedPackageGen)
  const effectiveRestoreBoundOpIdRef = useRef(effectiveRestoreBoundOpId)
  const effectiveRestoreValidationSigRef = useRef(effectiveRestoreValidationSig)
  const effectiveRestoreJobSigRef = useRef(effectiveRestoreJobSig)
  const effectiveRestoreJobBlocksStartRef = useRef(effectiveRestoreJobBlocksStart)
  const pendingOpLatchRef = useRef<{
    opId: number
    sawNonEmpty: boolean
    nonEmptyValidation: RestoreValidationResult | null
    sawBlocking: boolean
    blockingValidation: RestoreValidationResult | null
  }>({
    opId: 0,
    sawNonEmpty: false,
    nonEmptyValidation: null,
    sawBlocking: false,
    blockingValidation: null,
  })

  const deleteImpactSeqRef = useRef(0)
  const restoreTrashSeqRef = useRef(0)
  const purgeSeqRef = useRef(0)
  const backupStartSeqRef = useRef(0)
  const backupCancelSeqRef = useRef(0)
  const backupDownloadSeqRef = useRef(0)
  const validateSeqRef = useRef(0)
  const restoreStartSeqRef = useRef(0)
  const restoreCancelSeqRef = useRef(0)

  const inFlightDeleteImpactRef = useRef(false)
  const inFlightRestoreTrashRef = useRef(false)
  const inFlightPurgeRef = useRef(false)
  const inFlightBackupStartRef = useRef(false)
  const inFlightBackupCancelRef = useRef(false)
  const inFlightBackupDownloadRef = useRef(false)
  const inFlightValidateRef = useRef(false)
  const inFlightRestoreStartRef = useRef(false)
  const inFlightRestoreCancelRef = useRef(false)

  const tabRefs = useRef<Record<RecoveryTab, HTMLButtonElement | null>>({
    trash: null,
    backup: null,
    restore: null,
  })
  const trashHeadingRef = useRef<HTMLHeadingElement>(null)
  const backupHeadingRef = useRef<HTMLHeadingElement>(null)
  const restoreHeadingRef = useRef<HTMLHeadingElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const purgeCancelBtnRef = useRef<HTMLButtonElement>(null)
  const purgeBackBtnRef = useRef<HTMLButtonElement>(null)
  const purgeDialogBodyRef = useRef<HTMLDivElement>(null)
  const restoreCancelBtnRef = useRef<HTMLButtonElement>(null)
  const restoreDialogBodyRef = useRef<HTMLDivElement>(null)

  const headingId = useId()
  const trashTabId = useId()
  const backupTabId = useId()
  const restoreTabId = useId()
  const trashPanelId = useId()
  const backupPanelId = useId()
  const restorePanelId = useId()
  const validateFormHeadingId = useId()
  const fileInputId = useId()
  const fileInputErrorId = useId()
  const fileInputHintId = useId()
  const purgeCheckboxId = useId()
  const restoreCheckboxId = useId()
  const trashBlockPrefix = useId()

  useLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useLayoutEffect(() => {
    latestTrashItemsRef.current = trashItems
    latestPendingDeleteImpactRef.current = pendingDeleteImpact
    latestBackupJobPropRef.current = backupJob
    backupJobPropRevRef.current = backupJobPropRev
    backupJobPropSigRef.current = backupJobPropSig
    latestRestoreValidationPropRef.current = restoreValidation
    restoreValidationPropRevRef.current = restoreValidationPropRev
    restoreValidationPropSigRef.current = restoreValidationPropSig
    latestRestoreJobPropRef.current = restoreJob
    restoreJobPropRevRef.current = restoreJobPropRev
    restoreJobPropSigRef.current = restoreJobPropSig
    selectedPackageGenRef.current = selectedPackageGen
    effectiveRestoreBoundOpIdRef.current = effectiveRestoreBoundOpId
    effectiveRestoreValidationSigRef.current = effectiveRestoreValidationSig
    effectiveRestoreJobSigRef.current = effectiveRestoreJobSig
    effectiveRestoreJobBlocksStartRef.current = effectiveRestoreJobBlocksStart
    if (preflightOp.phase === 'pending') {
      const sameOp = pendingOpLatchRef.current.opId === preflightOp.opId
      pendingOpLatchRef.current = {
        opId: preflightOp.opId,
        sawNonEmpty:
          preflightOp.sawNonEmptyDuringPending || (sameOp && pendingOpLatchRef.current.sawNonEmpty),
        nonEmptyValidation:
          preflightOp.nonEmptyValidationDuringPending ??
          (sameOp ? pendingOpLatchRef.current.nonEmptyValidation : null),
        sawBlocking:
          preflightOp.sawBlockingDuringPending || (sameOp && pendingOpLatchRef.current.sawBlocking),
        blockingValidation:
          preflightOp.blockingValidationDuringPending ??
          (sameOp ? pendingOpLatchRef.current.blockingValidation : null),
      }
    } else if (pendingOpLatchRef.current.opId !== 0) {
      pendingOpLatchRef.current = {
        opId: 0,
        sawNonEmpty: false,
        nonEmptyValidation: null,
        sawBlocking: false,
        blockingValidation: null,
      }
    }
  }, [
    trashItems,
    pendingDeleteImpact,
    backupJob,
    backupJobPropRev,
    backupJobPropSig,
    restoreValidation,
    restoreValidationPropRev,
    restoreValidationPropSig,
    restoreJob,
    restoreJobPropRev,
    restoreJobPropSig,
    selectedPackageGen,
    effectiveRestoreBoundOpId,
    effectiveRestoreValidationSig,
    effectiveRestoreJobSig,
    effectiveRestoreJobBlocksStart,
    preflightOp,
  ])

  useLayoutEffect(() => {
    scopeEpochRef.current = scopeEpoch
    identityRef.current = recoveryIdentity
    deleteImpactSeqRef.current += 1
    restoreTrashSeqRef.current += 1
    purgeSeqRef.current += 1
    backupStartSeqRef.current += 1
    backupCancelSeqRef.current += 1
    backupDownloadSeqRef.current += 1
    validateSeqRef.current += 1
    restoreStartSeqRef.current += 1
    restoreCancelSeqRef.current += 1

    inFlightDeleteImpactRef.current = false
    inFlightRestoreTrashRef.current = false
    inFlightPurgeRef.current = false
    inFlightBackupStartRef.current = false
    inFlightBackupCancelRef.current = false
    inFlightBackupDownloadRef.current = false
    inFlightValidateRef.current = false
    inFlightRestoreStartRef.current = false
    inFlightRestoreCancelRef.current = false

    if (fileInputRef.current) {
      fileInputRef.current.value = ''
    }
  }, [scopeEpoch, recoveryIdentity])

  // Prevent repeated native Escape close-watcher bypasses while destructive purge is submitting.
  useLayoutEffect(() => {
    if (!purgeSubmitting) return
    const dialogEl = purgeDialogBodyRef.current?.closest('dialog')
    if (!dialogEl) return
    dialogEl.setAttribute('closedby', 'none')
    const handleNativeClose = () => {
      if (!mountedRef.current || !inFlightPurgeRef.current || !dialogEl.isConnected) return
      if (!dialogEl.open) {
        if (typeof dialogEl.showModal === 'function') {
          dialogEl.showModal()
        } else {
          dialogEl.setAttribute('open', '')
        }
      }
    }
    dialogEl.addEventListener('close', handleNativeClose)
    return () => {
      dialogEl.removeEventListener('close', handleNativeClose)
      if (dialogEl.isConnected) {
        dialogEl.setAttribute('closedby', 'any')
      }
    }
  }, [purgeSubmitting])

  useLayoutEffect(() => {
    if (!purgeSubmitting) return
    const dialogEl = purgeDialogBodyRef.current?.closest('dialog')
    if (dialogEl && dialogEl.getAttribute('closedby') !== 'none') {
      dialogEl.setAttribute('closedby', 'none')
    }
  })

  // Prevent repeated native Escape close-watcher bypasses while restore start is submitting.
  useLayoutEffect(() => {
    if (!restoreSubmitting) return
    const dialogEl = restoreDialogBodyRef.current?.closest('dialog')
    if (!dialogEl) return
    dialogEl.setAttribute('closedby', 'none')
    const handleNativeClose = () => {
      if (!mountedRef.current || !inFlightRestoreStartRef.current || !dialogEl.isConnected) return
      if (!dialogEl.open) {
        if (typeof dialogEl.showModal === 'function') {
          dialogEl.showModal()
        } else {
          dialogEl.setAttribute('open', '')
        }
      }
    }
    dialogEl.addEventListener('close', handleNativeClose)
    return () => {
      dialogEl.removeEventListener('close', handleNativeClose)
      if (dialogEl.isConnected) {
        dialogEl.setAttribute('closedby', 'any')
      }
    }
  }, [restoreSubmitting])

  useLayoutEffect(() => {
    if (!restoreSubmitting) return
    const dialogEl = restoreDialogBodyRef.current?.closest('dialog')
    if (dialogEl && dialogEl.getAttribute('closedby') !== 'none') {
      dialogEl.setAttribute('closedby', 'none')
    }
  })

  // Keep focus safely on the non-destructive action when stepping between Step 1 and Step 2.
  useLayoutEffect(() => {
    if (purgeDialog === null) return
    if (purgeStep === 2) {
      purgeBackBtnRef.current?.focus()
    } else if (purgeStep === 1) {
      purgeCancelBtnRef.current?.focus()
    }
  }, [purgeDialog, purgeStep])

  function isCurrentRequest(
    startedEpoch: number,
    startedIdentity: string,
    seqRef: { current: number },
    startedSeq: number,
  ): boolean {
    return (
      mountedRef.current &&
      scopeEpochRef.current === startedEpoch &&
      identityRef.current === startedIdentity &&
      seqRef.current === startedSeq
    )
  }

  function announce(text: string) {
    setAnnouncement((prev) => ({ text, seq: prev.seq + 1 }))
  }

  function getDialogFallbackFocusTarget(
    preferredHeading: HTMLHeadingElement | null,
  ): HTMLElement | null {
    if (isElementVisible(preferredHeading)) {
      return preferredHeading
    }
    return tabRefs.current[renderedActiveTab] ?? null
  }

  function selectTab(nextTab: RecoveryTab) {
    if (activeTab === undefined) {
      setInternalTab(nextTab)
    }
    onTabChange?.(nextTab)
  }

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, tab: RecoveryTab) {
    const currentIndex = TAB_ORDER.indexOf(tab)
    if (currentIndex === -1) return

    let nextIndex: number | null = null
    switch (event.key) {
      case 'ArrowRight':
        nextIndex = (currentIndex + 1) % TAB_ORDER.length
        break
      case 'ArrowLeft':
        nextIndex = (currentIndex - 1 + TAB_ORDER.length) % TAB_ORDER.length
        break
      case 'Home':
        nextIndex = 0
        break
      case 'End':
        nextIndex = TAB_ORDER.length - 1
        break
      default:
        return
    }

    const nextTab = TAB_ORDER[nextIndex]
    if (!nextTab) return
    event.preventDefault()
    if (activeTab !== undefined && !onTabChange) return
    selectTab(nextTab)
    const nextButton = tabRefs.current[nextTab]
    if (nextButton) {
      nextButton.focus()
      if (typeof nextButton.scrollIntoView === 'function') {
        nextButton.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      }
    }
  }

  const sanitizedSaveStatus = useMemo(() => {
    if (!saveState) return null
    if (saveState.state !== 'failed') {
      return { value: saveState, detail: saveStateDetail }
    }
    const mapped = mapRecoveryError(saveState.code)
    const nonEmptyDetail =
      typeof saveStateDetail === 'string' && saveStateDetail.trim().length > 0
        ? saveStateDetail
        : undefined
    return {
      value: { ...saveState, code: mapped.code },
      detail: nonEmptyDetail ?? mapped.message,
    }
  }, [saveState, saveStateDetail])

  const backupIncludedCategories =
    backupScope &&
    Array.isArray(backupScope.includedCategories) &&
    backupScope.includedCategories.length > 0
      ? backupScope.includedCategories
      : DEFAULT_BACKUP_INCLUDED_CATEGORIES

  const backupExcludedCategories =
    backupScope &&
    Array.isArray(backupScope.excludedCategories) &&
    backupScope.excludedCategories.length > 0
      ? backupScope.excludedCategories
      : DEFAULT_BACKUP_EXCLUDED_CATEGORIES

  const localUnsyncedItems =
    backupScope && Array.isArray(backupScope.localUnsyncedItems)
      ? backupScope.localUnsyncedItems
      : []

  const hasInvalidLocalUnsyncedCount =
    backupScope !== null &&
    (!Number.isSafeInteger(backupScope.localUnsyncedCount) || backupScope.localUnsyncedCount < 0)

  const effectiveLocalUnsyncedCount = backupScope
    ? Math.max(
        getSafeNonNegativeInt(backupScope.localUnsyncedCount),
        localUnsyncedItems.length,
      )
    : 0

  const backupScopeCounts =
    backupScope?.counts && typeof backupScope.counts === 'object' ? backupScope.counts : null

  const backupJobActive = isJobActive(effectiveBackupJob?.state)
  const backupDownloadReady = isBackupDownloadAvailable(effectiveBackupJob)
  const restoreJobActive = isJobActive(effectiveRestoreJob?.state)

  const validationCounts =
    effectiveRestoreValidation?.counts && typeof effectiveRestoreValidation.counts === 'object'
      ? effectiveRestoreValidation.counts
      : null

  const effectiveValidationExternalCount = effectiveRestoreValidation
    ? Math.max(
        getSafeNonNegativeInt(effectiveRestoreValidation.externalCount),
        getSafeNonNegativeInt(validationCounts?.external),
      )
    : 0

  const restoreJobCounts =
    effectiveRestoreJob?.counts && typeof effectiveRestoreJob.counts === 'object'
      ? effectiveRestoreJob.counts
      : null

  const effectiveRestoreExternalToCheckCount = effectiveRestoreJob
    ? Math.max(
        getSafeNonNegativeInt(effectiveRestoreJob.externalToCheck),
        Array.isArray(effectiveRestoreJob.externalToCheckItems)
          ? effectiveRestoreJob.externalToCheckItems.length
          : 0,
        getSafeNonNegativeInt(restoreJobCounts?.external),
      )
    : 0

  // --- Trash & Delete Impact Handlers ---

  async function handleConfirmDeleteImpact(targetId: string, action: DeleteActionKind) {
    if (
      !pendingDeleteImpact ||
      !onConfirmDeleteImpact ||
      deleteImpactSubmitting ||
      inFlightDeleteImpactRef.current ||
      inFlightPurgeRef.current ||
      offline ||
      readOnly
    ) {
      return
    }
    if (hasBlockingDeleteImpact(pendingDeleteImpact)) return

    const startedEpoch = scopeEpochRef.current
    const startedIdentity = identityRef.current
    const startedSeq = ++deleteImpactSeqRef.current
    const actionMeta = formatDeleteActionMeta(action)
    const targetLabel = pendingDeleteImpact.targetLabel

    inFlightDeleteImpactRef.current = true
    setDeleteImpactSubmitting(true)
    setTrashError(null)
    setTrashNotice(null)
    try {
      await onConfirmDeleteImpact(targetId, action)
      if (!isCurrentRequest(startedEpoch, startedIdentity, deleteImpactSeqRef, startedSeq)) return
      const msg = `已完成「${actionMeta.label}」：${targetLabel}。`
      setTrashNotice(msg)
    } catch (error) {
      if (!isCurrentRequest(startedEpoch, startedIdentity, deleteImpactSeqRef, startedSeq)) return
      setTrashError(mapRecoveryError(error).message)
    } finally {
      if (isCurrentRequest(startedEpoch, startedIdentity, deleteImpactSeqRef, startedSeq)) {
        inFlightDeleteImpactRef.current = false
        setDeleteImpactSubmitting(false)
      }
    }
  }

  async function handleRestoreTrashItem(item: TrashItem) {
    if (
      !onRestoreTrashItem ||
      !canRestoreTrashItem(item) ||
      restoringTrashId !== null ||
      inFlightRestoreTrashRef.current ||
      purgeSubmitting ||
      inFlightPurgeRef.current ||
      offline ||
      readOnly
    ) {
      return
    }

    const startedEpoch = scopeEpochRef.current
    const startedIdentity = identityRef.current
    const startedSeq = ++restoreTrashSeqRef.current
    const preservedCount = getSafeNonNegativeInt(item.preservedLinkCount)

    inFlightRestoreTrashRef.current = true
    setRestoringTrashId(item.id)
    setTrashError(null)
    setTrashNotice(null)
    try {
      await onRestoreTrashItem(item.id)
      if (!isCurrentRequest(startedEpoch, startedIdentity, restoreTrashSeqRef, startedSeq)) return
      const msg =
        preservedCount > 0
          ? `已恢复「${item.label}」，并还原其保留的 ${preservedCount} 条关联。`
          : `已恢复「${item.label}」。`
      setTrashNotice(msg)
    } catch (error) {
      if (!isCurrentRequest(startedEpoch, startedIdentity, restoreTrashSeqRef, startedSeq)) return
      setTrashError(mapRecoveryError(error).message)
    } finally {
      if (isCurrentRequest(startedEpoch, startedIdentity, restoreTrashSeqRef, startedSeq)) {
        inFlightRestoreTrashRef.current = false
        setRestoringTrashId(null)
      }
    }
  }

  function openPurgeDialogForTrashItem(item: TrashItem, trigger: HTMLButtonElement) {
    if (
      !canPurgeTrashItem(item) ||
      !onPurgeTrashItem ||
      offline ||
      readOnly ||
      purgeSubmitting ||
      inFlightPurgeRef.current ||
      restoringTrashId !== null ||
      inFlightRestoreTrashRef.current
    ) {
      return
    }
    setPurgeReturnTarget(trigger)
    setPurgeDialog({
      source: 'trash',
      id: item.id,
      targetSignature: buildTrashPurgeBindingSignature(item),
      label: item.label,
      ...(item.code !== undefined ? { code: item.code } : {}),
      kind: item.kind,
      deletedAt: item.deletedAt,
      preservedLinkCount: getSafeNonNegativeInt(item.preservedLinkCount),
    })
    setPurgeStep(1)
    setPurgeConfirmChecked(false)
    setPurgeDialogError(null)
  }

  function openPurgeDialogForImpact(trigger: HTMLButtonElement) {
    if (
      !pendingDeleteImpact ||
      pendingDeleteImpact.proposedAction !== 'permanent_purge' ||
      hasBlockingDeleteImpact(pendingDeleteImpact) ||
      !onConfirmDeleteImpact ||
      offline ||
      readOnly ||
      purgeSubmitting ||
      inFlightPurgeRef.current ||
      deleteImpactSubmitting ||
      inFlightDeleteImpactRef.current
    ) {
      return
    }
    setPurgeReturnTarget(trigger)
    setPurgeDialog({
      source: 'impact',
      id: pendingDeleteImpact.targetId,
      targetSignature: buildDeleteImpactBindingSignature(pendingDeleteImpact),
      label: pendingDeleteImpact.targetLabel,
      ...(pendingDeleteImpact.targetCode !== undefined
        ? { code: pendingDeleteImpact.targetCode }
        : {}),
      kind: pendingDeleteImpact.targetKind,
      preservedLinkCount: 0,
    })
    setPurgeStep(1)
    setPurgeConfirmChecked(false)
    setPurgeDialogError(null)
  }

  function closePurgeDialog() {
    if (purgeSubmitting || inFlightPurgeRef.current) return
    setPurgeDialog(null)
    setPurgeStep(1)
    setPurgeConfirmChecked(false)
    setPurgeDialogError(null)
  }

  async function handleConfirmFinalPurge() {
    if (
      !purgeDialog ||
      purgeStep !== 2 ||
      !purgeConfirmChecked ||
      purgeSubmitting ||
      inFlightPurgeRef.current ||
      inFlightRestoreTrashRef.current ||
      inFlightDeleteImpactRef.current ||
      offline ||
      readOnly
    ) {
      return
    }

    if (purgeDialog.source === 'trash') {
      const liveItem = trashItems.find((item) => item.id === purgeDialog.id)
      if (
        !liveItem ||
        !canPurgeTrashItem(liveItem) ||
        buildTrashPurgeBindingSignature(liveItem) !== purgeDialog.targetSignature ||
        !onPurgeTrashItem
      ) {
        setPurgeDialog(null)
        setPurgeStep(1)
        setPurgeConfirmChecked(false)
        setPurgeDialogError(null)
        return
      }
    } else if (
      !pendingDeleteImpact ||
      pendingDeleteImpact.targetId !== purgeDialog.id ||
      pendingDeleteImpact.proposedAction !== 'permanent_purge' ||
      hasBlockingDeleteImpact(pendingDeleteImpact) ||
      buildDeleteImpactBindingSignature(pendingDeleteImpact) !== purgeDialog.targetSignature ||
      !onConfirmDeleteImpact
    ) {
      setPurgeDialog(null)
      setPurgeStep(1)
      setPurgeConfirmChecked(false)
      setPurgeDialogError(null)
      return
    }

    const startedEpoch = scopeEpochRef.current
    const startedIdentity = identityRef.current
    const startedSeq = ++purgeSeqRef.current
    const target = purgeDialog

    inFlightPurgeRef.current = true
    setPurgeSubmitting(true)
    setPurgeDialogError(null)
    setTrashError(null)
    setTrashNotice(null)
    try {
      if (target.source === 'trash' && onPurgeTrashItem) {
        await onPurgeTrashItem(target.id)
      } else if (target.source === 'impact' && onConfirmDeleteImpact) {
        await onConfirmDeleteImpact(target.id, 'permanent_purge')
      }
      if (!isCurrentRequest(startedEpoch, startedIdentity, purgeSeqRef, startedSeq)) return
      setPurgeDialog(null)
      setPurgeStep(1)
      setPurgeConfirmChecked(false)
      setPurgeDialogError(null)
      const msg = `已永久删除「${target.label}」。${PERMANENT_PURGE_BOUNDARY_NOTICE}`
      setTrashNotice(msg)
    } catch (error) {
      if (!isCurrentRequest(startedEpoch, startedIdentity, purgeSeqRef, startedSeq)) return
      const mapped = mapRecoveryError(error).message
      const stillBound =
        target.source === 'trash'
          ? (() => {
              const latest = latestTrashItemsRef.current.find((item) => item.id === target.id)
              return (
                latest !== undefined &&
                canPurgeTrashItem(latest) &&
                buildTrashPurgeBindingSignature(latest) === target.targetSignature
              )
            })()
          : (() => {
              const latest = latestPendingDeleteImpactRef.current
              return (
                latest !== null &&
                latest.targetId === target.id &&
                latest.proposedAction === 'permanent_purge' &&
                !hasBlockingDeleteImpact(latest) &&
                buildDeleteImpactBindingSignature(latest) === target.targetSignature
              )
            })()
      if (stillBound) {
        setPurgeDialogError(mapped)
      } else {
        setPurgeDialog(null)
        setPurgeStep(1)
        setPurgeConfirmChecked(false)
        setPurgeDialogError(null)
        setTrashError(mapped)
      }
    } finally {
      if (isCurrentRequest(startedEpoch, startedIdentity, purgeSeqRef, startedSeq)) {
        inFlightPurgeRef.current = false
        setPurgeSubmitting(false)
      }
    }
  }

  // --- Backup Handlers ---

  async function handleStartBackup() {
    if (
      !onStartBackup ||
      backupSubmitting ||
      inFlightBackupStartRef.current ||
      backupJobActive ||
      offline ||
      readOnly
    ) {
      return
    }

    const startedEpoch = scopeEpochRef.current
    const startedIdentity = identityRef.current
    const startedSeq = ++backupStartSeqRef.current
    const startedBackupPropRev = backupJobPropRevRef.current

    inFlightBackupStartRef.current = true
    setBackupSubmitting(true)
    setBackupError(null)
    setBackupNotice(null)
    try {
      const result = await onStartBackup()
      if (!isCurrentRequest(startedEpoch, startedIdentity, backupStartSeqRef, startedSeq)) return
      const propAdvanced = backupJobPropRevRef.current !== startedBackupPropRev
      const latestPropJob = latestBackupJobPropRef.current

      if (isValidBackupJobStatus(result)) {
        const resultSig = buildBackupJobSignature(result)
        if (propAdvanced && resultSig !== backupJobPropSigRef.current) {
          // A newer authoritative backupJob prop (e.g. failed/cancelled) arrived while pending;
          // discard the stale resolved job status so it cannot re-enable download.
          return
        }
        if (
          latestPropJob &&
          latestPropJob.jobId === result.jobId &&
          (latestPropJob.state === 'failed' || latestPropJob.state === 'cancelled') &&
          result.state === 'succeeded'
        ) {
          return
        }
        setLocalBackupJob(result)
        if (result.state === 'failed' || result.state === 'cancelled') {
          setBackupNotice(null)
        } else {
          setBackupNotice('已提交私有空间备份任务（仅包含云端已同步数据）。')
        }
      } else if (result !== undefined) {
        setBackupNotice(null)
        setBackupError(mapRecoveryError('UNKNOWN_FAILURE').message)
      } else if (
        !(
          propAdvanced &&
          (latestPropJob?.state === 'failed' || latestPropJob?.state === 'cancelled')
        )
      ) {
        setBackupNotice('已提交私有空间备份任务（仅包含云端已同步数据）。')
      }
    } catch (error) {
      if (!isCurrentRequest(startedEpoch, startedIdentity, backupStartSeqRef, startedSeq)) return
      setBackupError(mapRecoveryError(error).message)
    } finally {
      if (isCurrentRequest(startedEpoch, startedIdentity, backupStartSeqRef, startedSeq)) {
        inFlightBackupStartRef.current = false
        setBackupSubmitting(false)
      }
    }
  }

  async function handleCancelBackup() {
    if (
      !onCancelBackup ||
      !effectiveBackupJob ||
      !backupJobActive ||
      backupCancelling ||
      inFlightBackupCancelRef.current ||
      offline ||
      readOnly
    ) {
      return
    }

    const startedEpoch = scopeEpochRef.current
    const startedIdentity = identityRef.current
    const startedSeq = ++backupCancelSeqRef.current

    inFlightBackupCancelRef.current = true
    setBackupCancelling(true)
    setBackupError(null)
    setBackupNotice(null)
    try {
      await onCancelBackup(effectiveBackupJob.jobId)
      if (!isCurrentRequest(startedEpoch, startedIdentity, backupCancelSeqRef, startedSeq)) return
      const msg = '已提交取消备份任务请求，未生成可用备份包。'
      setBackupNotice(msg)
    } catch (error) {
      if (!isCurrentRequest(startedEpoch, startedIdentity, backupCancelSeqRef, startedSeq)) return
      setBackupError(mapRecoveryError(error).message)
    } finally {
      if (isCurrentRequest(startedEpoch, startedIdentity, backupCancelSeqRef, startedSeq)) {
        inFlightBackupCancelRef.current = false
        setBackupCancelling(false)
      }
    }
  }

  async function handleDownloadBackup() {
    if (
      !onDownloadBackup ||
      !effectiveBackupJob ||
      !backupDownloadReady ||
      backupDownloading ||
      inFlightBackupDownloadRef.current ||
      offline
    ) {
      return
    }

    const startedEpoch = scopeEpochRef.current
    const startedIdentity = identityRef.current
    const startedSeq = ++backupDownloadSeqRef.current

    inFlightBackupDownloadRef.current = true
    setBackupDownloading(true)
    setBackupError(null)
    setBackupNotice(null)
    try {
      await onDownloadBackup(effectiveBackupJob.jobId)
      if (!isCurrentRequest(startedEpoch, startedIdentity, backupDownloadSeqRef, startedSeq)) return
      const msg = '已开始下载云端私有空间备份包。'
      setBackupNotice(msg)
    } catch (error) {
      if (!isCurrentRequest(startedEpoch, startedIdentity, backupDownloadSeqRef, startedSeq)) return
      setBackupError(mapRecoveryError(error).message)
    } finally {
      if (isCurrentRequest(startedEpoch, startedIdentity, backupDownloadSeqRef, startedSeq)) {
        inFlightBackupDownloadRef.current = false
        setBackupDownloading(false)
      }
    }
  }

  // --- Restore Preflight & Execution Handlers ---

  const canStartRestoreFromPreflight =
    effectiveRestoreValidation !== null &&
    preflight.canRestore &&
    effectiveRestoreBoundPackageGen === nextSelectedPackageGen &&
    !effectiveRestoreJobBlocksStart &&
    !validatingFile &&
    !restoreSubmitting

  async function handleValidateSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (
      !onValidateBackupFile ||
      validatingFile ||
      inFlightValidateRef.current ||
      restoreSubmitting ||
      inFlightRestoreStartRef.current ||
      restoreJobActive ||
      offline ||
      readOnly
    ) {
      return
    }

    if (!selectedFile) {
      setFileInputError('请先选择需要预检的私有备份包（eln-backup/1）文件。')
      fileInputRef.current?.focus()
      return
    }

    const startedEpoch = scopeEpochRef.current
    const startedIdentity = identityRef.current
    const startedOpId = ++validateSeqRef.current
    const startedPkgGen = nextSelectedPackageGen
    const startedFileName = selectedFile.name
    const startedFileSize = selectedFile.size
    const startedPropRev = restoreValidationPropRevRef.current
    const priorUnsettled =
      nextHadUnsettledLocalPreflight ||
      preflightOp.phase === 'pending' ||
      preflightOp.phase === 'awaiting_prop'
    const canAcceptVoidPropForOp = startedPkgGen === 1 && !priorUnsettled
    const fileToValidate = selectedFile

    if (priorUnsettled && !nextHadUnsettledLocalPreflight) {
      setHadUnsettledLocalPreflight(true)
    }

    pendingOpLatchRef.current = {
      opId: startedOpId,
      sawNonEmpty: false,
      nonEmptyValidation: null,
      sawBlocking: false,
      blockingValidation: null,
    }
    inFlightValidateRef.current = true
    setPreflightOp({
      phase: 'pending',
      opId: startedOpId,
      packageGen: startedPkgGen,
      fileName: startedFileName,
      fileSize: startedFileSize,
      startedPropRev,
      propDuringPending: null,
      propDuringPendingSet: false,
      sawNonEmptyDuringPending: false,
      nonEmptyValidationDuringPending: null,
      sawBlockingDuringPending: false,
      blockingValidationDuringPending: null,
      canAcceptVoidProp: canAcceptVoidPropForOp,
    })
    setRestoreDialogOpen(false)
    setRestoreDialogBinding(null)
    setRestoreConfirmChecked(false)
    setRestoreDialogError(null)
    setFileInputError(null)
    setRestoreError(null)
    setRestoreNotice(null)
    setValidatingFile(true)
    try {
      const result = await onValidateBackupFile(fileToValidate)
      if (
        !isCurrentRequest(startedEpoch, startedIdentity, validateSeqRef, startedOpId) ||
        selectedPackageGenRef.current !== startedPkgGen
      ) {
        return
      }
      const propAdvanced = restoreValidationPropRevRef.current !== startedPropRev
      const latestPropValidation = latestRestoreValidationPropRef.current
      const latestPropHasValue =
        latestPropValidation !== null && latestPropValidation !== undefined
      const latestPropEval = evaluateRestorePreflight(latestPropValidation)
      const latestPropMatch = evaluateRestorePackageMatch(latestPropValidation, {
        name: startedFileName,
        size: startedFileSize,
      })
      const latestPropSig = restoreValidationPropSigRef.current
      const latchForOp =
        pendingOpLatchRef.current.opId === startedOpId ? pendingOpLatchRef.current : null

      // Hard latch: if a non-empty target was observed at ANY point during this pending preflight
      // (even if subsequently followed by an empty prop and an empty callback result), this round
      // MUST remain blocked until the user explicitly initiates a fresh preflight after clearing.
      if (latchForOp?.sawNonEmpty) {
        setPreflightOp({
          phase: 'blocked',
          opId: startedOpId,
          packageGen: startedPkgGen,
          validation: latchForOp.nonEmptyValidation ?? (latestPropHasValue ? latestPropValidation : null),
          reason: '本次预检期间曾观测到目标空间非空，已阻止恢复，请核清目标空间后重新执行预检校验。',
        })
        setRestoreNotice(null)
        announce(`本次预检期间目标空间曾为非空，已阻止恢复。${RESTORE_UNCHANGED_NOTICE}`)
        return
      }

      if (isValidRestoreValidationResult(result)) {
        const resultEval = evaluateRestorePreflight(result)
        const resultMatch = evaluateRestorePackageMatch(result, {
          name: startedFileName,
          size: startedFileSize,
        })
        const resultSig = buildRestoreValidationSignature(result)

        // Priority 1: Non-empty target from callback ALWAYS wins (even if parent sent empty B).
        if (resultEval.isTargetNotEmpty) {
          setPreflightOp({
            phase: 'blocked',
            opId: startedOpId,
            packageGen: startedPkgGen,
            validation: result,
            reason: null,
          })
          setRestoreNotice(null)
          announce(`目标空间非空，已阻止恢复。${RESTORE_UNCHANGED_NOTICE}`)
          return
        }

        // Priority 2: Non-empty target from parent prop ALWAYS wins (even if callback resolved empty).
        if (latestPropHasValue && latestPropEval.isTargetNotEmpty) {
          setPreflightOp({
            phase: 'blocked',
            opId: startedOpId,
            packageGen: startedPkgGen,
            validation: latestPropValidation,
            reason: null,
          })
          setRestoreNotice(null)
          announce(`目标空间非空，已阻止恢复。${RESTORE_UNCHANGED_NOTICE}`)
          return
        }

        // Priority 3: Any blocking preflight failure from callback wins.
        if (!resultEval.canRestore) {
          setPreflightOp({
            phase: 'blocked',
            opId: startedOpId,
            packageGen: startedPkgGen,
            validation: result,
            reason: null,
          })
          setRestoreNotice(null)
          announce(`备份包预检未通过，已阻止恢复。${RESTORE_UNCHANGED_NOTICE}`)
          return
        }

        // Priority 4: Any blocking preflight prop observed during this pending op wins.
        if (latchForOp?.sawBlocking) {
          setPreflightOp({
            phase: 'blocked',
            opId: startedOpId,
            packageGen: startedPkgGen,
            validation:
              latchForOp.blockingValidation ?? (latestPropHasValue ? latestPropValidation : null),
            reason: '本次预检期间曾收到阻断状态，已阻止恢复，请核实后重新执行预检校验。',
          })
          setRestoreNotice(null)
          announce(`备份包预检未通过，已阻止恢复。${RESTORE_UNCHANGED_NOTICE}`)
          return
        }
        if (propAdvanced && latestPropHasValue && !latestPropEval.canRestore) {
          setPreflightOp({
            phase: 'blocked',
            opId: startedOpId,
            packageGen: startedPkgGen,
            validation: latestPropValidation,
            reason: null,
          })
          setRestoreNotice(null)
          announce(`备份包预检未通过，已阻止恢复。${RESTORE_UNCHANGED_NOTICE}`)
          return
        }

        // Priority 5: Callback receipt packageName / packageBytes mismatch against selected file MUST block.
        if (!resultMatch.matches) {
          setPreflightOp({
            phase: 'blocked',
            opId: startedOpId,
            packageGen: startedPkgGen,
            validation: result,
            reason: resultMatch.reasons.join(' '),
          })
          setRestoreNotice(null)
          announce(`预检回执与当前所选文件不一致，已阻止恢复。${RESTORE_UNCHANGED_NOTICE}`)
          return
        }

        // Priority 6: Bidirectional contradiction when parent pushed a different validation while pending.
        if (propAdvanced && resultSig !== latestPropSig) {
          const conflictReason =
            latestPropHasValue && !latestPropMatch.matches
              ? latestPropMatch.reasons.join(' ')
              : '预检回调回执与上层预检状态不一致，已阻止恢复，请重新执行预检校验。'
          setPreflightOp({
            phase: 'blocked',
            opId: startedOpId,
            packageGen: startedPkgGen,
            validation: result,
            reason: conflictReason,
          })
          setRestoreNotice(null)
          announce(`预检结果存在冲突，已阻止恢复。${RESTORE_UNCHANGED_NOTICE}`)
          return
        }

        // Priority 7: Verified, consistent, package-matched receipt bound strictly to this opId.
        setPreflightOp({
          phase: 'bound',
          opId: startedOpId,
          packageGen: startedPkgGen,
          fileName: startedFileName,
          fileSize: startedFileSize,
          receipt: cloneRestoreValidationSnapshot(result),
          receiptSignature: resultSig,
        })
        setRestoreNotice('备份包预检通过，目标空间为空，可打开恢复确认。')
      } else if (result !== undefined) {
        setPreflightOp({
          phase: 'blocked',
          opId: startedOpId,
          packageGen: startedPkgGen,
          validation:
            propAdvanced && latestPropHasValue && !latestPropEval.canRestore
              ? latestPropValidation
              : null,
          reason: null,
        })
        setRestoreNotice(null)
        setRestoreError(mapRecoveryError('BACKUP_INVALID').message)
      } else if (propAdvanced && latestPropHasValue) {
        // Void callback whose receipt was delivered via restoreValidation prop during the call.
        if (latchForOp?.sawBlocking) {
          setPreflightOp({
            phase: 'blocked',
            opId: startedOpId,
            packageGen: startedPkgGen,
            validation: latchForOp.blockingValidation ?? latestPropValidation,
            reason: '本次预检期间曾收到阻断状态，已阻止恢复，请核实后重新执行预检校验。',
          })
          setRestoreNotice(null)
        } else if (!latestPropEval.canRestore) {
          setPreflightOp({
            phase: 'blocked',
            opId: startedOpId,
            packageGen: startedPkgGen,
            validation: latestPropValidation,
            reason: null,
          })
          setRestoreNotice(null)
        } else if (!canTrustVoidPreflightProp(canAcceptVoidPropForOp, latestPropValidation)) {
          setPreflightOp({
            phase: 'blocked',
            opId: startedOpId,
            packageGen: startedPkgGen,
            validation: latestPropValidation,
            reason:
              '换包或省略元信息时无法证明异步下发的预检回执属于当前所选备份包，已阻止恢复，请重新执行预检并返回明确回执。',
          })
          setRestoreNotice(null)
        } else if (!latestPropMatch.matches) {
          setPreflightOp({
            phase: 'blocked',
            opId: startedOpId,
            packageGen: startedPkgGen,
            validation: latestPropValidation,
            reason: latestPropMatch.reasons.join(' '),
          })
          setRestoreNotice(null)
        } else {
          setPreflightOp({
            phase: 'bound',
            opId: startedOpId,
            packageGen: startedPkgGen,
            fileName: startedFileName,
            fileSize: startedFileSize,
            receipt: cloneRestoreValidationSnapshot(latestPropValidation),
            receiptSignature: latestPropSig,
          })
          setRestoreNotice('备份包预检通过，目标空间为空，可打开恢复确认。')
        }
      } else {
        setPreflightOp({
          phase: 'awaiting_prop',
          opId: startedOpId,
          packageGen: startedPkgGen,
          fileName: startedFileName,
          fileSize: startedFileSize,
          canAcceptVoidProp: canAcceptVoidPropForOp,
        })
        setRestoreNotice('已提交备份包预检请求，请查看下方预检结果。')
      }
    } catch (error) {
      if (
        !isCurrentRequest(startedEpoch, startedIdentity, validateSeqRef, startedOpId) ||
        selectedPackageGenRef.current !== startedPkgGen
      ) {
        return
      }
      const propAdvanced = restoreValidationPropRevRef.current !== startedPropRev
      const latestPropValidation = latestRestoreValidationPropRef.current
      const latchForOp =
        pendingOpLatchRef.current.opId === startedOpId ? pendingOpLatchRef.current : null
      const keepNewBlockingProp =
        propAdvanced &&
        latestPropValidation !== null &&
        latestPropValidation !== undefined &&
        !evaluateRestorePreflight(latestPropValidation).canRestore
      setPreflightOp({
        phase: 'blocked',
        opId: startedOpId,
        packageGen: startedPkgGen,
        validation:
          latchForOp?.nonEmptyValidation ??
          latchForOp?.blockingValidation ??
          (keepNewBlockingProp ? latestPropValidation : null),
        reason: null,
      })
      setRestoreNotice(null)
      setRestoreError(mapRecoveryError(error).message)
    } finally {
      if (isCurrentRequest(startedEpoch, startedIdentity, validateSeqRef, startedOpId)) {
        inFlightValidateRef.current = false
        setValidatingFile(false)
      }
    }
  }

  function openRestoreConfirmDialog(trigger: HTMLButtonElement) {
    if (
      !canStartRestoreFromPreflight ||
      !effectiveRestoreValidation ||
      !onStartRestore ||
      offline ||
      readOnly ||
      inFlightValidateRef.current ||
      inFlightRestoreStartRef.current
    ) {
      return
    }
    // Live re-evaluation at click time guards against in-place prop object mutations without rerender.
    const liveEval = evaluateRestorePreflight(effectiveRestoreValidation)
    const liveSig = buildRestoreValidationSignature(effectiveRestoreValidation)
    const livePropEval = evaluateRestorePreflight(restoreValidation)
    const livePropHasValue = restoreValidation !== null && restoreValidation !== undefined
    const livePropSig = buildRestoreValidationSignature(restoreValidation)
    const liveJobBlocked =
      isRestoreBlockedByJob(effectiveRestoreJob) || isRestoreBlockedByJob(restoreJob)
    const livePackageOk =
      nextSelectedPackageGen === 0 ||
      evaluateRestorePackageMatch(effectiveRestoreValidation, nextSelectedFile).matches
    const localPropContradictedOnOpen =
      nextSelectedPackageGen > 0 &&
      livePropHasValue &&
      (livePropEval.isTargetNotEmpty ||
        (!livePropEval.canRestore && livePropSig !== trackedRestoreValidationPropSig) ||
        (livePropSig !== trackedRestoreValidationPropSig &&
          livePropSig !== effectiveRestoreValidationSig))

    if (
      !liveEval.canRestore ||
      liveEval.isTargetNotEmpty ||
      !livePackageOk ||
      liveSig !== effectiveRestoreValidationSig ||
      localPropContradictedOnOpen ||
      (nextSelectedPackageGen === 0 &&
        (!livePropHasValue ||
          !livePropEval.canRestore ||
          livePropSig !== effectiveRestoreValidationSig)) ||
      liveJobBlocked
    ) {
      setRestoreNotice(null)
      setRestoreError(
        liveEval.isTargetNotEmpty || (livePropHasValue && livePropEval.isTargetNotEmpty)
          ? mapRecoveryError('TARGET_NOT_EMPTY').message
          : '预检结果或目标空间状态已变化，已阻止打开恢复确认，请刷新核对。',
      )
      return
    }

    const immutableSnapshot = cloneRestoreValidationSnapshot(effectiveRestoreValidation)
    const snapshotSig = buildRestoreValidationSignature(immutableSnapshot)
    setRestoreReturnTarget(trigger)
    setRestoreDialogBinding({
      validationId: immutableSnapshot.validationId,
      validationSignature: snapshotSig,
      packageGeneration: nextSelectedPackageGen,
      preflightOpId: effectiveRestoreBoundOpId,
      restoreJobSignature: buildRestoreJobSignature(effectiveRestoreJob),
      snapshot: immutableSnapshot,
    })
    setRestoreConfirmChecked(false)
    setRestoreDialogError(null)
    setRestoreDialogOpen(true)
  }

  function closeRestoreConfirmDialog() {
    if (restoreSubmitting || inFlightRestoreStartRef.current) return
    setRestoreDialogOpen(false)
    setRestoreDialogBinding(null)
    setRestoreConfirmChecked(false)
    setRestoreDialogError(null)
  }

  async function handleConfirmStartRestore() {
    if (
      !restoreDialogOpen ||
      !restoreDialogBinding ||
      !restoreConfirmChecked ||
      validatingFile ||
      inFlightValidateRef.current ||
      restoreSubmitting ||
      inFlightRestoreStartRef.current ||
      !onStartRestore ||
      !canStartRestoreFromPreflight ||
      !effectiveRestoreValidation ||
      restoreDialogBinding.packageGeneration !== nextSelectedPackageGen ||
      restoreDialogBinding.preflightOpId !== effectiveRestoreBoundOpId ||
      restoreDialogBinding.validationSignature !== effectiveRestoreValidationSig ||
      restoreDialogBinding.restoreJobSignature !== effectiveRestoreJobSig ||
      offline ||
      readOnly
    ) {
      return
    }

    // Re-verify LIVE objects against the immutable binding snapshot right at submit time so even
    // an in-place mutation of the restoreValidation / restoreJob prop without React re-render
    // (e.g. val-B mutated in place to val-A / non-empty 11 items) is strictly rejected.
    const liveValidation = effectiveRestoreValidation
    const liveEvalNow = evaluateRestorePreflight(liveValidation)
    const liveValidationSigNow = buildRestoreValidationSignature(liveValidation)
    const snapshotEval = evaluateRestorePreflight(restoreDialogBinding.snapshot)
    const snapshotSig = buildRestoreValidationSignature(restoreDialogBinding.snapshot)
    const livePropHasValue = restoreValidation !== null && restoreValidation !== undefined
    const livePropEvalNow = evaluateRestorePreflight(restoreValidation)
    const livePropSigNow = buildRestoreValidationSignature(restoreValidation)
    const livePackageOkNow =
      nextSelectedPackageGen === 0 ||
      evaluateRestorePackageMatch(liveValidation, nextSelectedFile).matches
    const liveJobSigNow = buildRestoreJobSignature(effectiveRestoreJob)
    const liveJobBlockedNow =
      isRestoreBlockedByJob(effectiveRestoreJob) || isRestoreBlockedByJob(restoreJob)

    const controlledPropMutated =
      nextSelectedPackageGen === 0 &&
      (!livePropHasValue ||
        !livePropEvalNow.canRestore ||
        livePropEvalNow.isTargetNotEmpty ||
        livePropSigNow !== restoreDialogBinding.validationSignature)
    const localPropContradicted =
      nextSelectedPackageGen > 0 &&
      livePropHasValue &&
      (livePropEvalNow.isTargetNotEmpty ||
        (!livePropEvalNow.canRestore && livePropSigNow !== trackedRestoreValidationPropSig) ||
        (livePropSigNow !== trackedRestoreValidationPropSig &&
          livePropSigNow !== restoreDialogBinding.validationSignature))

    if (
      !liveEvalNow.canRestore ||
      liveEvalNow.isTargetNotEmpty ||
      !snapshotEval.canRestore ||
      snapshotEval.isTargetNotEmpty ||
      !livePackageOkNow ||
      liveValidationSigNow !== restoreDialogBinding.validationSignature ||
      snapshotSig !== restoreDialogBinding.validationSignature ||
      liveValidation.validationId !== restoreDialogBinding.snapshot.validationId ||
      controlledPropMutated ||
      localPropContradicted ||
      liveJobSigNow !== restoreDialogBinding.restoreJobSignature ||
      liveJobBlockedNow
    ) {
      setRestoreDialogOpen(false)
      setRestoreDialogBinding(null)
      setRestoreConfirmChecked(false)
      setRestoreDialogError(null)
      setRestoreNotice(null)
      setRestoreError(
        liveEvalNow.isTargetNotEmpty || (livePropHasValue && livePropEvalNow.isTargetNotEmpty)
          ? mapRecoveryError('TARGET_NOT_EMPTY').message
          : '预检数据或目标空间状态在确认后发生了变动，原确认已失效，已阻止恢复。',
      )
      return
    }

    const startedEpoch = scopeEpochRef.current
    const startedIdentity = identityRef.current
    const startedSeq = ++restoreStartSeqRef.current
    const startedRestoreJobPropRev = restoreJobPropRevRef.current
    const bound = restoreDialogBinding
    const validationId = bound.snapshot.validationId

    inFlightRestoreStartRef.current = true
    setRestoreSubmitting(true)
    setRestoreDialogError(null)
    setRestoreError(null)
    setRestoreNotice(null)
    try {
      const result = await onStartRestore({ validationId, confirmEmpty: true })
      if (!isCurrentRequest(startedEpoch, startedIdentity, restoreStartSeqRef, startedSeq)) return
      const jobPropAdvanced = restoreJobPropRevRef.current !== startedRestoreJobPropRev
      const latestPropJob = latestRestoreJobPropRef.current

      setRestoreDialogOpen(false)
      setRestoreDialogBinding(null)
      setRestoreConfirmChecked(false)
      setRestoreDialogError(null)

      if (isValidRestoreJobResult(result)) {
        const resultSig = buildRestoreJobSignature(result)
        if (jobPropAdvanced && resultSig !== restoreJobPropSigRef.current) {
          return
        }
        setLocalRestoreJob(result)
        if (result.state === 'failed' || result.state === 'cancelled') {
          setRestoreNotice(null)
        } else {
          const msg =
            result.state === 'succeeded'
              ? '空空间恢复已完成，请核对数量统计与待复核外部文件。'
              : '已确认空空间并提交恢复任务。'
          setRestoreNotice(msg)
        }
      } else if (
        !(
          jobPropAdvanced &&
          (latestPropJob?.state === 'failed' || latestPropJob?.state === 'cancelled')
        )
      ) {
        setRestoreNotice('已确认空空间并提交恢复任务。')
      }
    } catch (error) {
      if (!isCurrentRequest(startedEpoch, startedIdentity, restoreStartSeqRef, startedSeq)) return
      const mapped = mapRecoveryError(error).message
      const stillBound =
        selectedPackageGenRef.current === bound.packageGeneration &&
        effectiveRestoreBoundOpIdRef.current === bound.preflightOpId &&
        effectiveRestoreValidationSigRef.current === bound.validationSignature &&
        effectiveRestoreJobSigRef.current === bound.restoreJobSignature &&
        !effectiveRestoreJobBlocksStartRef.current
      if (stillBound) {
        setRestoreDialogError(mapped)
      } else {
        setRestoreDialogOpen(false)
        setRestoreDialogBinding(null)
        setRestoreConfirmChecked(false)
        setRestoreDialogError(null)
        setRestoreError(mapped)
      }
    } finally {
      if (isCurrentRequest(startedEpoch, startedIdentity, restoreStartSeqRef, startedSeq)) {
        inFlightRestoreStartRef.current = false
        setRestoreSubmitting(false)
      }
    }
  }

  async function handleCancelRestore() {
    if (
      !onCancelRestore ||
      !effectiveRestoreJob ||
      !restoreJobActive ||
      restoreCancelling ||
      inFlightRestoreCancelRef.current ||
      offline ||
      readOnly
    ) {
      return
    }

    const startedEpoch = scopeEpochRef.current
    const startedIdentity = identityRef.current
    const startedSeq = ++restoreCancelSeqRef.current

    inFlightRestoreCancelRef.current = true
    setRestoreCancelling(true)
    setRestoreError(null)
    setRestoreNotice(null)
    try {
      await onCancelRestore(effectiveRestoreJob.jobId)
      if (!isCurrentRequest(startedEpoch, startedIdentity, restoreCancelSeqRef, startedSeq)) return
      const msg = '已提交取消恢复请求，目标空间数据保持不变。'
      setRestoreNotice(msg)
    } catch (error) {
      if (!isCurrentRequest(startedEpoch, startedIdentity, restoreCancelSeqRef, startedSeq)) return
      setRestoreError(mapRecoveryError(error).message)
    } finally {
      if (isCurrentRequest(startedEpoch, startedIdentity, restoreCancelSeqRef, startedSeq)) {
        inFlightRestoreCancelRef.current = false
        setRestoreCancelling(false)
      }
    }
  }

  // --- Computed helpers for UI ---
  const impactBlocked = hasBlockingDeleteImpact(pendingDeleteImpact)
  const impactInvalidRefCount = pendingDeleteImpact
    ? hasInvalidActiveReferenceCount(pendingDeleteImpact)
    : false
  const impactActiveCount = pendingDeleteImpact
    ? getEffectiveActiveReferenceCount(pendingDeleteImpact)
    : 0
  const impactActiveReferences =
    pendingDeleteImpact && Array.isArray(pendingDeleteImpact.activeReferences)
      ? pendingDeleteImpact.activeReferences
      : []
  const impactActionMeta = pendingDeleteImpact
    ? formatDeleteActionMeta(pendingDeleteImpact.proposedAction)
    : null

  const backupProgressValue = clampProgress(effectiveBackupJob?.progress)
  const restoreProgressValue = clampProgress(effectiveRestoreJob?.progress)

  return (
    <section
      className={styles.root}
      aria-labelledby={headingId}
      data-testid="recovery-view"
      data-active-tab={renderedActiveTab}
    >
      <div className={styles.header}>
        <div className={styles.headerText}>
          <h2 id={headingId} className={styles.title}>
            回收站、私有备份与空空间恢复
          </h2>
          <p className={styles.subtitle}>
            区分解除引用、移出目录、移入回收站与永久删除；明确云端备份边界与本机未同步缺口，严格按空空间预检执行恢复。
          </p>
        </div>
        {sanitizedSaveStatus ? (
          <SaveStatus
            value={sanitizedSaveStatus.value}
            detail={sanitizedSaveStatus.detail}
            onRetry={onRetrySave}
            onInspectConflict={onInspectConflict}
          />
        ) : null}
      </div>

      {offline ? (
        <div className={`${styles.banner} ${styles.bannerWarning}`} role="status">
          <div className={styles.bannerRow}>
            <span className={styles.bannerIcon}>
              <LocalDeviceIcon size={18} />
            </span>
            <div className={styles.bannerBody}>
              <p className={styles.bannerTitle}>当前处于离线状态</p>
              <p className={styles.bodyText}>
                当前仅可查看本地状态与边界说明；回收站恢复、永久删除、云端备份及空空间恢复需恢复联网并经服务端确认后执行。
              </p>
            </div>
          </div>
        </div>
      ) : null}

      {readOnly ? (
        <div className={`${styles.banner} ${styles.bannerInfo}`} role="status">
          <p className={styles.bodyText}>当前为只读视图，删除、恢复、备份与导入操作已禁用。</p>
        </div>
      ) : null}

      <div className={styles.visuallyHidden} role="status" aria-live="polite" aria-atomic="true">
        {announcement.text}
      </div>

      {/* Single-row accessible tablist */}
      <div className={styles.tablistWrap}>
        <div
          role="tablist"
          aria-label="回收、备份与恢复功能区"
          className={styles.tablist}
        >
          <button
            ref={(el) => {
              tabRefs.current.trash = el
            }}
            id={trashTabId}
            type="button"
            role="tab"
            aria-selected={renderedActiveTab === 'trash'}
            tabIndex={renderedActiveTab === 'trash' ? 0 : -1}
            className={styles.tab}
            onClick={() => selectTab('trash')}
            onKeyDown={(e) => handleTabKeyDown(e, 'trash')}
          >
            <span>回收站与删除保护</span>
            {trashItems.length > 0 ? (
              <span className={styles.tabBadge}>{trashItems.length}</span>
            ) : null}
          </button>

          <button
            ref={(el) => {
              tabRefs.current.backup = el
            }}
            id={backupTabId}
            type="button"
            role="tab"
            aria-selected={renderedActiveTab === 'backup'}
            tabIndex={renderedActiveTab === 'backup' ? 0 : -1}
            className={styles.tab}
            onClick={() => selectTab('backup')}
            onKeyDown={(e) => handleTabKeyDown(e, 'backup')}
          >
            <span>私有空间备份</span>
            {effectiveLocalUnsyncedCount > 0 ? (
              <span className={`${styles.tabBadge} ${styles.tabBadgeWarn}`}>
                未同步 {effectiveLocalUnsyncedCount}
              </span>
            ) : hasInvalidLocalUnsyncedCount ? (
              <span className={`${styles.tabBadge} ${styles.tabBadgeWarn}`}>未同步待核实</span>
            ) : null}
          </button>

          <button
            ref={(el) => {
              tabRefs.current.restore = el
            }}
            id={restoreTabId}
            type="button"
            role="tab"
            aria-selected={renderedActiveTab === 'restore'}
            tabIndex={renderedActiveTab === 'restore' ? 0 : -1}
            className={styles.tab}
            onClick={() => selectTab('restore')}
            onKeyDown={(e) => handleTabKeyDown(e, 'restore')}
          >
            <span>空空间恢复预检</span>
            {effectiveRestoreValidation ? (
              <span
                className={`${styles.tabBadge} ${
                  preflight.canRestore ? styles.tabBadgeSuccess : styles.tabBadgeDanger
                }`}
              >
                {preflight.canRestore ? '预检通过' : '已阻止'}
              </span>
            ) : null}
          </button>
        </div>
      </div>

      {/* PANEL 1: Trash & Delete Impact Protection */}
      <div
        id={trashPanelId}
        role="tabpanel"
        aria-labelledby={trashTabId}
        hidden={renderedActiveTab !== 'trash'}
        className={styles.tabpanel}
        data-testid="recovery-panel-trash"
      >
        <div className={styles.panelInner}>
          {/* Action semantics boundary card */}
          <div className={styles.card}>
            <div className={styles.cardHeader}>
              <h3 ref={trashHeadingRef} tabIndex={-1} className={styles.sectionHeading}>
                删除影响边界与回收站
              </h3>
              <span className={`${styles.badge} ${styles.badgePrimary}`}>活动引用防误删保护</span>
            </div>
            <div className={styles.boundaryGrid}>
              <div className={styles.boundaryItem}>
                <span className={styles.cardSubheading}>解除引用 / 移出目录</span>
                <p className={styles.mutedText}>
                  仅断开当前关联或移出指定目录，原记录与原件仍完整留在空间库中，不进入回收站。
                </p>
              </div>
              <div className={styles.boundaryItem}>
                <span className={styles.cardSubheading}>移入回收站</span>
                <p className={styles.mutedText}>
                  保留原有对象关联并支持从回收站恢复；存在活动引用的原件不可静默销毁，须先解决引用。
                </p>
              </div>
              <div className={`${styles.boundaryItem} ${styles.boundaryItemDanger}`}>
                <span className={styles.cardSubheading}>永久删除（需两步确认）</span>
                <p className={styles.mutedText}>
                  不可逆销毁回收站条目；{PERMANENT_PURGE_BOUNDARY_NOTICE}
                </p>
              </div>
              <div className={styles.boundaryItem}>
                <span className={styles.cardSubheading}>从回收站恢复</span>
                <p className={styles.mutedText}>
                  恢复条目本身及其保留的关联关系，不会产生重复运行编号或改写历史修订。
                </p>
              </div>
            </div>
          </div>

          {trashNotice ? (
            <div className={`${styles.banner} ${styles.bannerSuccess}`} role="status">
              <div className={styles.bannerRow}>
                <span className={styles.bannerIcon}>
                  <SyncedCheckIcon size={18} />
                </span>
                <p className={styles.bodyText}>{trashNotice}</p>
              </div>
            </div>
          ) : null}

          {trashError ? (
            <div className={`${styles.banner} ${styles.bannerDanger}`} role="alert">
              <div className={styles.bannerRow}>
                <span className={styles.bannerIcon}>
                  <FailedAlertIcon size={18} />
                </span>
                <p className={styles.bodyText}>{trashError}</p>
              </div>
            </div>
          ) : null}

          {/* Pending Delete Impact Preview */}
          {pendingDeleteImpact && impactActionMeta ? (
            <div
              className={`${styles.card} ${impactBlocked ? styles.trashCardBlocked : ''}`}
              data-testid="delete-impact-preview"
            >
              <div className={styles.cardHeader}>
                <div className={styles.itemTitleRow}>
                  <h4 className={styles.sectionHeading}>待确认操作影响预览</h4>
                  <span
                    className={`${styles.badge} ${
                      pendingDeleteImpact.proposedAction === 'permanent_purge'
                        ? styles.badgeDanger
                        : pendingDeleteImpact.proposedAction === 'move_to_trash'
                          ? styles.badgeWarning
                          : styles.badgeInfo
                    }`}
                  >
                    {impactActionMeta.label}
                  </span>
                </div>
                {onDismissDeleteImpact ? (
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    disabled={deleteImpactSubmitting || purgeSubmitting}
                    onClick={() => {
                      if (
                        deleteImpactSubmitting ||
                        inFlightDeleteImpactRef.current ||
                        purgeSubmitting ||
                        inFlightPurgeRef.current
                      ) {
                        return
                      }
                      onDismissDeleteImpact()
                    }}
                  >
                    关闭影响预览
                  </button>
                ) : null}
              </div>

              <div className={styles.itemTitleRow}>
                <span className={styles.badge}>
                  {formatTrashItemKind(pendingDeleteImpact.targetKind)}
                </span>
                {pendingDeleteImpact.targetCode ? (
                  <code className={styles.monoCode}>{pendingDeleteImpact.targetCode}</code>
                ) : null}
                <strong className={styles.itemTitle}>{pendingDeleteImpact.targetLabel}</strong>
              </div>

              <p className={styles.bodyText}>
                {pendingDeleteImpact.summary ?? impactActionMeta.impactNote}
              </p>

              {typeof pendingDeleteImpact.affectedRecordsCount === 'number' &&
              Number.isSafeInteger(pendingDeleteImpact.affectedRecordsCount) &&
              pendingDeleteImpact.affectedRecordsCount > 0 ? (
                <p className={styles.mutedText}>
                  受影响条目数：{pendingDeleteImpact.affectedRecordsCount} 项
                  {pendingDeleteImpact.preservedInLibrary ? '（记录仍保留在空间库中）' : ''}
                </p>
              ) : null}

              {impactBlocked ? (
                <div className={`${styles.banner} ${styles.bannerDanger}`} role="alert">
                  <div className={styles.bannerRow}>
                    <span className={styles.bannerIcon}>
                      <FailedAlertIcon size={18} />
                    </span>
                    <div className={styles.bannerBody}>
                      <p className={styles.bannerTitle}>
                        {impactInvalidRefCount && impactActiveCount === 0
                          ? '活动引用计数异常，已阻止静默销毁'
                          : `存在 ${impactActiveCount} 条活动引用，已阻止静默销毁`}
                      </p>
                      <p className={styles.bodyText}>
                        {impactInvalidRefCount && impactActiveCount === 0
                          ? '当前无法确认活动引用数量，系统已按默认拒绝策略阻止操作，请刷新核实引用状态后再试。'
                          : '以下记录、工作流或测量仍在引用此条目。请先逐项解除活动引用，再重新发起移入回收站或永久删除。'}
                      </p>
                      {impactActiveReferences.length > 0 ? (
                        <ul role="list" className={styles.refList}>
                          {impactActiveReferences.map((refItem) => (
                            <li key={refItem.id} className={styles.refRow}>
                              <div className={styles.refInfo}>
                                <span className={`${styles.badge} ${styles.badgeInfo}`}>
                                  {formatActiveReferenceKind(refItem.kind)}
                                </span>
                                {refItem.code ? (
                                  <code className={styles.monoCode}>{refItem.code}</code>
                                ) : null}
                                <span>{refItem.label}</span>
                                <span className={styles.mutedText}>（{refItem.relation}）</span>
                              </div>
                              {onResolveReference ? (
                                <button
                                  type="button"
                                  className={styles.secondaryBtn}
                                  onClick={() => onResolveReference(refItem.id)}
                                >
                                  去解除引用
                                </button>
                              ) : null}
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </div>
                  </div>
                </div>
              ) : null}

              <div className={styles.actionRow}>
                {pendingDeleteImpact.proposedAction === 'permanent_purge' ? (
                  <button
                    type="button"
                    className={styles.dangerSolidBtn}
                    disabled={
                      impactBlocked ||
                      !onConfirmDeleteImpact ||
                      offline ||
                      readOnly ||
                      purgeSubmitting
                    }
                    onClick={(e) => openPurgeDialogForImpact(e.currentTarget)}
                  >
                    进入永久删除确认
                  </button>
                ) : (
                  <button
                    type="button"
                    className={
                      pendingDeleteImpact.proposedAction === 'move_to_trash'
                        ? styles.dangerBtn
                        : styles.primaryBtn
                    }
                    disabled={
                      impactBlocked ||
                      !onConfirmDeleteImpact ||
                      offline ||
                      readOnly ||
                      deleteImpactSubmitting
                    }
                    onClick={() => {
                      void handleConfirmDeleteImpact(
                        pendingDeleteImpact.targetId,
                        pendingDeleteImpact.proposedAction,
                      )
                    }}
                  >
                    {deleteImpactSubmitting ? '处理中…' : impactActionMeta.confirmVerb}
                  </button>
                )}

                {!onConfirmDeleteImpact ? (
                  <span className={styles.mutedText}>
                    当前视图未接入确认执行回调，仅展示影响预览。
                  </span>
                ) : null}
              </div>
            </div>
          ) : null}

          {/* Trash Items Card */}
          <div className={styles.card}>
            <div className={styles.cardHeader}>
              <h4 className={styles.sectionHeading}>回收站条目（{trashItems.length}）</h4>
              {!onRestoreTrashItem && !onPurgeTrashItem && trashItems.length > 0 ? (
                <span className={styles.mutedText}>当前仅展示只读回收清单</span>
              ) : null}
            </div>

            {trashItems.length === 0 ? (
              <div className={styles.emptyState}>
                <p className={styles.cardSubheading}>回收站当前为空</p>
                <p className={styles.mutedText}>
                  移入回收站的记录、原件或目录会保留关联关系，可在此恢复；解除引用或移出目录的条目不会进入回收站。
                </p>
              </div>
            ) : (
              <ul role="list" className={styles.itemList}>
                {trashItems.map((item) => {
                  const activeRefCount = getEffectiveActiveReferenceCount(item)
                  const hasInvalidRefCount = hasInvalidActiveReferenceCount(item)
                  const isBlocked = activeRefCount > 0 || hasInvalidRefCount
                  const purgeAllowed = canPurgeTrashItem(item)
                  const restoreAllowed = canRestoreTrashItem(item)
                  const blockNoteId = `${trashBlockPrefix}-${item.id}`
                  const isRestoringThis = restoringTrashId === item.id
                  const anyTrashBusy = restoringTrashId !== null || purgeSubmitting
                  const itemActiveRefs = Array.isArray(item.activeReferences)
                    ? item.activeReferences
                    : []
                  const itemPreservedSummary = Array.isArray(item.preservedLinksSummary)
                    ? item.preservedLinksSummary
                    : []

                  return (
                    <li
                      key={item.id}
                      className={`${styles.trashCard} ${isBlocked ? styles.trashCardBlocked : ''}`}
                      data-testid={`trash-item-${item.id}`}
                    >
                      <div className={styles.itemTitleRow}>
                        <span className={`${styles.badge} ${styles.badgePrimary}`}>
                          {formatTrashItemKind(item.kind)}
                        </span>
                        {item.code ? <code className={styles.monoCode}>{item.code}</code> : null}
                        <h5 className={styles.itemTitle}>{item.label}</h5>
                        {isBlocked ? (
                          <span className={`${styles.badge} ${styles.badgeDanger}`}>
                            {hasInvalidRefCount && activeRefCount === 0
                              ? '活动引用状态异常（禁止清除）'
                              : `活动引用 ${activeRefCount} 条（禁止清除）`}
                          </span>
                        ) : null}
                      </div>

                      <div className={styles.metaRow}>
                        <span>移入时间：{item.deletedAt}</span>
                        {item.expiresAt ? <span>预计保留至：{item.expiresAt}</span> : null}
                        <span>
                          保留关联：{getSafeNonNegativeInt(item.preservedLinkCount)} 条（恢复时一并还原）
                        </span>
                      </div>

                      {itemPreservedSummary.length > 0 ? (
                        <div className={styles.actionRow}>
                          {itemPreservedSummary.map((summary, idx) => (
                            <span key={`${item.id}-link-${idx}`} className={styles.badge}>
                              {summary}
                            </span>
                          ))}
                        </div>
                      ) : null}

                      {isBlocked ? (
                        <div
                          id={blockNoteId}
                          className={`${styles.banner} ${styles.bannerDanger}`}
                          role="alert"
                        >
                          <div className={styles.bannerRow}>
                            <span className={styles.bannerIcon}>
                              <FailedAlertIcon size={18} />
                            </span>
                            <div className={styles.bannerBody}>
                              <p className={styles.bannerTitle}>
                                {hasInvalidRefCount && activeRefCount === 0
                                  ? '活动引用计数异常，已阻止永久删除'
                                  : `存在 ${activeRefCount} 条活动引用，已阻止永久删除`}
                              </p>
                              <p className={styles.bodyText}>
                                {hasInvalidRefCount && activeRefCount === 0
                                  ? '收到异常的活动引用计数，系统按默认拒绝策略已阻止永久删除，请刷新并核实引用关系后再试。'
                                  : '不可静默销毁仍被引用的条目。请先解除以下活动引用，再决定是否永久清除：'}
                              </p>
                              {itemActiveRefs.length > 0 ? (
                                <ul role="list" className={styles.refList}>
                                  {itemActiveRefs.map((refItem) => (
                                    <li key={refItem.id} className={styles.refRow}>
                                      <div className={styles.refInfo}>
                                        <span className={`${styles.badge} ${styles.badgeInfo}`}>
                                          {formatActiveReferenceKind(refItem.kind)}
                                        </span>
                                        {refItem.code ? (
                                          <code className={styles.monoCode}>{refItem.code}</code>
                                        ) : null}
                                        <span>{refItem.label}</span>
                                        <span className={styles.mutedText}>
                                          （{refItem.relation}）
                                        </span>
                                      </div>
                                      {onResolveReference ? (
                                        <button
                                          type="button"
                                          className={styles.secondaryBtn}
                                          onClick={() => onResolveReference(refItem.id)}
                                        >
                                          去解除引用
                                        </button>
                                      ) : null}
                                    </li>
                                  ))}
                                </ul>
                              ) : null}
                            </div>
                          </div>
                        </div>
                      ) : null}

                      <div className={styles.actionRow}>
                        <button
                          type="button"
                          className={styles.primaryBtn}
                          disabled={
                            !restoreAllowed ||
                            !onRestoreTrashItem ||
                            offline ||
                            readOnly ||
                            anyTrashBusy
                          }
                          onClick={() => {
                            void handleRestoreTrashItem(item)
                          }}
                        >
                          {isRestoringThis ? '恢复中…' : '恢复并还原关联'}
                        </button>

                        <button
                          type="button"
                          className={styles.dangerBtn}
                          aria-describedby={isBlocked ? blockNoteId : undefined}
                          disabled={
                            !purgeAllowed ||
                            !onPurgeTrashItem ||
                            offline ||
                            readOnly ||
                            anyTrashBusy
                          }
                          onClick={(e) => openPurgeDialogForTrashItem(item, e.currentTarget)}
                        >
                          永久删除
                        </button>

                        {!onRestoreTrashItem ? (
                          <span className={styles.mutedText}>未接入恢复操作</span>
                        ) : null}
                        {!onPurgeTrashItem ? (
                          <span className={styles.mutedText}>未接入永久删除操作</span>
                        ) : null}
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </div>
      </div>

      {/* PANEL 2: Private Space Backup Scope & Job */}
      <div
        id={backupPanelId}
        role="tabpanel"
        aria-labelledby={backupTabId}
        hidden={renderedActiveTab !== 'backup'}
        className={styles.tabpanel}
        data-testid="recovery-panel-backup"
      >
        <div className={styles.panelInner}>
          {/* Local Unsynced Gap Warning (Separate & Prominent!) */}
          {backupScope ? (
            effectiveLocalUnsyncedCount > 0 ? (
              <div
                className={`${styles.banner} ${styles.bannerWarning}`}
                role="region"
                aria-label="本机尚未同步项提醒"
                data-testid="local-unsynced-gap"
              >
                <div className={styles.bannerRow}>
                  <span className={styles.bannerIcon}>
                    <LocalDeviceIcon size={20} />
                  </span>
                  <div className={styles.bannerBody}>
                    <div className={styles.cardHeader}>
                      <h3 className={styles.bannerTitle}>
                        本机尚未同步项（{effectiveLocalUnsyncedCount} 项）
                      </h3>
                      <span className={`${styles.badge} ${styles.badgeWarning}`}>
                        不含在云端备份中
                      </span>
                    </div>
                    <p className={styles.bodyText}>{LOCAL_UNSYNCED_GAP_WARNING}</p>

                    {localUnsyncedItems.length > 0 ? (
                      <ul role="list" className={styles.refList}>
                        {localUnsyncedItems.map((unsynced) => (
                          <li key={unsynced.id} className={styles.unsyncedRow}>
                            <div className={styles.refInfo}>
                              <span className={`${styles.badge} ${styles.badgeWarning}`}>
                                {formatLocalUnsyncedKind(unsynced.kind)}
                              </span>
                              <strong>{unsynced.label}</strong>
                              {unsynced.detail ? (
                                <span className={styles.mutedText}>{unsynced.detail}</span>
                              ) : null}
                            </div>
                            {unsynced.bytes !== undefined ? (
                              <span className={styles.mutedText}>
                                {formatBytes(unsynced.bytes)}
                              </span>
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    ) : null}

                    {onOpenSyncQueue ? (
                      <div className={styles.actionRow}>
                        <button
                          type="button"
                          className={styles.secondaryBtn}
                          onClick={onOpenSyncQueue}
                        >
                          前往同步队列
                        </button>
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>
            ) : hasInvalidLocalUnsyncedCount ? (
              <div
                className={`${styles.banner} ${styles.bannerWarning}`}
                role="alert"
                data-testid="local-unsynced-unknown"
              >
                <div className={styles.bannerRow}>
                  <span className={styles.bannerIcon}>
                    <LocalDeviceIcon size={20} />
                  </span>
                  <div className={styles.bannerBody}>
                    <div className={styles.cardHeader}>
                      <h3 className={styles.bannerTitle}>本机未同步数量待核实</h3>
                      <span className={`${styles.badge} ${styles.badgeWarning}`}>
                        不含在云端备份中
                      </span>
                    </div>
                    <p className={styles.bodyText}>
                      未能读取有效的本机未同步计数，暂无法确认所有本地草稿与附件均已上传。{LOCAL_UNSYNCED_GAP_WARNING}
                    </p>
                    {onOpenSyncQueue ? (
                      <div className={styles.actionRow}>
                        <button
                          type="button"
                          className={styles.secondaryBtn}
                          onClick={onOpenSyncQueue}
                        >
                          前往同步队列
                        </button>
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>
            ) : (
              <div
                className={`${styles.banner} ${styles.bannerSuccess}`}
                role="status"
                data-testid="local-unsynced-clear"
              >
                <div className={styles.bannerRow}>
                  <span className={styles.bannerIcon}>
                    <SyncedCheckIcon size={18} />
                  </span>
                  <div className={styles.bannerBody}>
                    <p className={styles.bannerTitle}>本机暂无未同步项（0 项）</p>
                    <p className={styles.bodyText}>
                      当前设备上的记录与附件均已与云端同步，私有空间备份将涵盖当前已确认内容。
                    </p>
                    {onOpenSyncQueue ? (
                      <div className={styles.actionRow}>
                        <button
                          type="button"
                          className={styles.secondaryBtn}
                          onClick={onOpenSyncQueue}
                        >
                          查看同步队列
                        </button>
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>
            )
          ) : null}

          {/* Cloud Synced Backup Scope Card */}
          <div className={styles.card}>
            <div className={styles.cardHeader}>
              <h3 ref={backupHeadingRef} tabIndex={-1} className={styles.sectionHeading}>
                云端已同步备份范围
              </h3>
              <div className={styles.actionRow}>
                <span className={`${styles.badge} ${styles.badgePrimary}`}>
                  格式：{formatSafeFormatVersion(backupScope?.formatVersion ?? 'eln-backup/1')}
                </span>
                {backupScope?.estimatedBytes !== undefined ? (
                  <span className={styles.badge}>
                    预估体积：{formatBytes(backupScope.estimatedBytes)}
                  </span>
                ) : null}
              </div>
            </div>

            {backupScope?.asOf ? (
              <p className={styles.mutedText}>云端统计截止：{backupScope.asOf}</p>
            ) : null}

            {backupScopeCounts ? (
              <div className={styles.countsGrid} aria-label="云端已同步数据计数">
                <div className={styles.statTile}>
                  <span className={styles.statValue}>
                    {getSafeNonNegativeInt(backupScopeCounts.records)}
                  </span>
                  <span className={styles.statLabel}>实验记录</span>
                </div>
                <div className={styles.statTile}>
                  <span className={styles.statValue}>
                    {getSafeNonNegativeInt(backupScopeCounts.revisions)}
                  </span>
                  <span className={styles.statLabel}>修订版本</span>
                </div>
                <div className={styles.statTile}>
                  <span className={styles.statValue}>
                    {getSafeNonNegativeInt(backupScopeCounts.sources)}
                  </span>
                  <span className={styles.statLabel}>原件来源</span>
                </div>
                <div className={styles.statTile}>
                  <span className={styles.statValue}>
                    {getSafeNonNegativeInt(backupScopeCounts.managedFiles)}
                  </span>
                  <span className={styles.statLabel}>托管文件</span>
                </div>
                <div className={styles.statTile}>
                  <span className={styles.statValue}>
                    {getSafeNonNegativeInt(backupScopeCounts.workflows)}
                  </span>
                  <span className={styles.statLabel}>工作流</span>
                </div>
                <div className={styles.statTile}>
                  <span className={styles.statValue}>
                    {getSafeNonNegativeInt(backupScopeCounts.folders)}
                  </span>
                  <span className={styles.statLabel}>普通目录</span>
                </div>
                <div className={styles.statTile}>
                  <span className={styles.statValue}>
                    {getSafeNonNegativeInt(backupScopeCounts.externalReferences)}
                  </span>
                  <span className={styles.statLabel}>外部引用清单</span>
                </div>
              </div>
            ) : (
              <div className={styles.emptyState}>
                <p className={styles.cardSubheading}>暂未载入云端备份范围统计</p>
                <p className={styles.mutedText}>
                  私有空间备份仅导出当前空间在云端已同步的持久数据与托管原件，不包含凭据与本机未上传草稿。
                </p>
              </div>
            )}

            <div className={styles.scopeColumns}>
              <div className={`${styles.scopeBox} ${styles.scopeBoxIncluded}`}>
                <h4 className={styles.cardSubheading}>包含项（云端已同步私有数据）</h4>
                <ul className={styles.bulletList}>
                  {backupIncludedCategories.map((entry, idx) => (
                    <li key={`inc-${idx}`}>{entry}</li>
                  ))}
                </ul>
              </div>
              <div className={`${styles.scopeBox} ${styles.scopeBoxExcluded}`}>
                <h4 className={styles.cardSubheading}>明确排除项（绝不写入备份包）</h4>
                <ul className={styles.bulletList}>
                  {backupExcludedCategories.map((entry, idx) => (
                    <li key={`exc-${idx}`}>{entry}</li>
                  ))}
                </ul>
              </div>
            </div>
          </div>

          {/* Backup Job Controls & Status */}
          <div className={styles.card}>
            <div className={styles.cardHeader}>
              <h4 className={styles.sectionHeading}>备份任务与下载</h4>
              {effectiveBackupJob ? (
                <span
                  className={`${styles.badge} ${
                    effectiveBackupJob.state === 'succeeded'
                      ? styles.badgeSuccess
                      : effectiveBackupJob.state === 'failed'
                        ? styles.badgeDanger
                        : effectiveBackupJob.state === 'cancelled'
                          ? styles.badgeWarning
                          : styles.badgeInfo
                  }`}
                >
                  {formatJobStateLabel(effectiveBackupJob.state)}
                </span>
              ) : null}
            </div>

            {backupNotice ? (
              <div className={`${styles.banner} ${styles.bannerSuccess}`} role="status">
                <p className={styles.bodyText}>{backupNotice}</p>
              </div>
            ) : null}

            {backupError ? (
              <div className={`${styles.banner} ${styles.bannerDanger}`} role="alert">
                <div className={styles.bannerRow}>
                  <span className={styles.bannerIcon}>
                    <FailedAlertIcon size={18} />
                  </span>
                  <p className={styles.bodyText}>{backupError}</p>
                </div>
              </div>
            ) : null}

            {effectiveBackupJob ? (
              <div className={styles.formStack} data-testid="backup-job-status">
                {backupJobActive ? (
                  <div className={styles.progressWrap}>
                    <div className={styles.progressHeader}>
                      <span className={styles.bodyText}>
                        <SyncingIcon size={16} />{' '}
                        {effectiveBackupJob.stage ?? '正在打包云端已同步数据…'}
                      </span>
                      <span className={styles.mutedText}>
                        {backupProgressValue !== undefined ? `${backupProgressValue}%` : '处理中…'}
                      </span>
                    </div>
                    <progress
                      className={styles.progressBar}
                      aria-label="私有空间备份进度"
                      max={100}
                      {...(backupProgressValue !== undefined
                        ? { value: backupProgressValue }
                        : {})}
                    />
                  </div>
                ) : null}

                {effectiveBackupJob.state === 'succeeded' ? (
                  <div className={`${styles.banner} ${styles.bannerSuccess}`} role="status">
                    <div className={styles.bannerRow}>
                      <span className={styles.bannerIcon}>
                        <SyncedCheckIcon size={18} />
                      </span>
                      <div className={styles.bannerBody}>
                        <p className={styles.bannerTitle}>私有空间备份已生成</p>
                        <p className={styles.bodyText}>
                          备份包仅包含生成时刻的云端已同步数据
                          {effectiveBackupJob.bytes !== undefined
                            ? `，体积 ${formatBytes(effectiveBackupJob.bytes)}`
                            : ''}
                          {effectiveBackupJob.completedAt
                            ? `（完成时间：${effectiveBackupJob.completedAt}）`
                            : ''}
                          。
                        </p>
                        {!backupDownloadReady ? (
                          <p className={styles.mutedText}>
                            备份包已生成，但受控下载通道尚未就绪，暂不可下载。
                          </p>
                        ) : null}
                      </div>
                    </div>
                  </div>
                ) : null}

                {effectiveBackupJob.state === 'failed' ? (
                  <div className={`${styles.banner} ${styles.bannerDanger}`} role="alert">
                    <div className={styles.bannerRow}>
                      <span className={styles.bannerIcon}>
                        <FailedAlertIcon size={18} />
                      </span>
                      <div className={styles.bannerBody}>
                        <p className={styles.bannerTitle}>备份任务失败，未生成完整可下载备份包</p>
                        <p className={styles.bodyText}>
                          {mapRecoveryError(effectiveBackupJob.failureCode ?? 'TEMPORARY_FAILURE').message}
                        </p>
                      </div>
                    </div>
                  </div>
                ) : null}

                {effectiveBackupJob.state === 'cancelled' ? (
                  <div className={`${styles.banner} ${styles.bannerWarning}`} role="status">
                    <div className={styles.bannerRow}>
                      <span className={styles.bannerIcon}>
                        <PartialPendingIcon size={18} />
                      </span>
                      <div className={styles.bannerBody}>
                        <p className={styles.bannerTitle}>备份任务已取消</p>
                        <p className={styles.bodyText}>
                          本次备份已中止，未生成可下载备份包；空间内原有数据不受影响。
                        </p>
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className={styles.actionRow}>
              <button
                type="button"
                className={styles.primaryBtn}
                disabled={
                  !onStartBackup || offline || readOnly || backupSubmitting || backupJobActive
                }
                onClick={() => {
                  void handleStartBackup()
                }}
              >
                {backupSubmitting ? '正在创建备份任务…' : '生成私有空间备份'}
              </button>

              {backupJobActive && onCancelBackup ? (
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  disabled={offline || readOnly || backupCancelling}
                  onClick={() => {
                    void handleCancelBackup()
                  }}
                >
                  {backupCancelling ? '取消中…' : '取消备份任务'}
                </button>
              ) : null}

              <button
                type="button"
                className={styles.secondaryBtn}
                disabled={
                  !backupDownloadReady || !onDownloadBackup || backupDownloading || offline
                }
                onClick={() => {
                  void handleDownloadBackup()
                }}
              >
                {backupDownloading ? '准备下载中…' : '下载备份包'}
              </button>
            </div>

            {!onStartBackup ? (
              <p className={styles.mutedText}>
                当前视图未接入创建备份回调，仅展示云端范围与本机未同步说明。
              </p>
            ) : null}
          </div>
        </div>
      </div>

      {/* PANEL 3: Empty-Space Restore Preflight & Execution */}
      <div
        id={restorePanelId}
        role="tabpanel"
        aria-labelledby={restoreTabId}
        hidden={renderedActiveTab !== 'restore'}
        className={styles.tabpanel}
        data-testid="recovery-panel-restore"
      >
        <div className={styles.panelInner}>
          {/* Step 1: Select & Validate Package */}
          <div className={styles.card}>
            <div className={styles.cardHeader}>
              <h3 ref={restoreHeadingRef} tabIndex={-1} className={styles.sectionHeading}>
                空空间恢复预检（eln-backup/1）
              </h3>
              <span className={`${styles.badge} ${styles.badgePrimary}`}>先预检校验，后确认恢复</span>
            </div>

            <p className={styles.bodyText}>
              恢复仅允许在已认证的空空间导入本人私有空间备份包（<code>eln-backup/1</code>
              ）。交接包（<code>eln-handoff/1</code>）、未知版本或损坏备份包将被直接拒绝，目标空间数据保持不变。
            </p>

            <form
              className={styles.formStack}
              aria-labelledby={validateFormHeadingId}
              onSubmit={(e) => {
                void handleValidateSubmit(e)
              }}
              noValidate
            >
              <span id={validateFormHeadingId} className={styles.visuallyHidden}>
                选择私有备份包并执行预检校验
              </span>

              <div className={styles.fieldGroup}>
                <label htmlFor={fileInputId} className={styles.fieldLabel}>
                  选择私有备份包文件（eln-backup/1）
                </label>
                <input
                  ref={fileInputRef}
                  id={fileInputId}
                  name="backupFile"
                  type="file"
                  accept=".zip,.eln,application/zip"
                  className={styles.fileInput}
                  disabled={
                    !onValidateBackupFile ||
                    offline ||
                    readOnly ||
                    validatingFile ||
                    restoreSubmitting ||
                    restoreJobActive
                  }
                  aria-invalid={fileInputError ? 'true' : undefined}
                  aria-describedby={
                    fileInputError ? `${fileInputErrorId} ${fileInputHintId}` : fileInputHintId
                  }
                  onChange={(e) => {
                    if (restoreSubmitting || inFlightRestoreStartRef.current) return
                    const nextFile = e.currentTarget.files?.[0] ?? null
                    if (preflightOp.phase === 'pending' || preflightOp.phase === 'awaiting_prop') {
                      setHadUnsettledLocalPreflight(true)
                    }
                    validateSeqRef.current += 1
                    inFlightValidateRef.current = false
                    pendingOpLatchRef.current = {
                      opId: 0,
                      sawNonEmpty: false,
                      nonEmptyValidation: null,
                      sawBlocking: false,
                      blockingValidation: null,
                    }
                    setValidatingFile(false)
                    setSelectedFile(nextFile)
                    setSelectedPackageGen((prev) => prev + 1)
                    setPreflightOp({ phase: 'idle' })
                    setRestoreDialogOpen(false)
                    setRestoreDialogBinding(null)
                    setRestoreConfirmChecked(false)
                    setRestoreDialogError(null)
                    setFileInputError(null)
                    setRestoreError(null)
                    setRestoreNotice(null)
                  }}
                />
                <p id={fileInputHintId} className={styles.mutedText}>
                  {selectedFile
                    ? `已选择：${selectedFile.name}（${formatBytes(selectedFile.size)}）`
                    : '选择备份包后请点击“执行预检校验”，系统不会在选文件时自动写入空间。'}
                </p>
                {fileInputError ? (
                  <p id={fileInputErrorId} className={styles.fieldError} role="alert">
                    {fileInputError}
                  </p>
                ) : null}
              </div>

              <div className={styles.actionRow}>
                <button
                  type="submit"
                  className={styles.primaryBtn}
                  disabled={
                    !onValidateBackupFile ||
                    offline ||
                    readOnly ||
                    validatingFile ||
                    restoreSubmitting ||
                    restoreJobActive
                  }
                >
                  {validatingFile ? '正在校验备份包…' : '执行预检校验'}
                </button>
                {!onValidateBackupFile ? (
                  <span className={styles.mutedText}>
                    当前视图未接入上传校验回调，以下仅展示传入的预检结果。
                  </span>
                ) : null}
              </div>
            </form>

            {restoreNotice ? (
              <div className={`${styles.banner} ${styles.bannerSuccess}`} role="status">
                <p className={styles.bodyText}>{restoreNotice}</p>
              </div>
            ) : null}

            {restoreError ? (
              <div className={`${styles.banner} ${styles.bannerDanger}`} role="alert">
                <div className={styles.bannerRow}>
                  <span className={styles.bannerIcon}>
                    <FailedAlertIcon size={18} />
                  </span>
                  <p className={styles.bodyText}>{restoreError}</p>
                </div>
              </div>
            ) : null}
          </div>

          {/* Step 2: Preflight Verdict Card */}
          {effectiveRestoreValidation ? (
            <div className={styles.card} data-testid="restore-preflight-card">
              <div className={styles.cardHeader}>
                <h4 className={styles.sectionHeading}>预检报告与门槛判定</h4>
                <span
                  className={`${styles.badge} ${
                    preflight.canRestore ? styles.badgeSuccess : styles.badgeDanger
                  }`}
                >
                  {preflight.canRestore ? '预检通过（允许确认恢复）' : '预检未通过（已阻止恢复）'}
                </span>
              </div>

              <dl className={styles.metaTable}>
                {effectiveRestoreValidation.packageName ? (
                  <div className={styles.metaPair}>
                    <dt className={styles.metaTerm}>备份文件名</dt>
                    <dd className={styles.metaDesc}>{effectiveRestoreValidation.packageName}</dd>
                  </div>
                ) : null}
                <div className={styles.metaPair}>
                  <dt className={styles.metaTerm}>格式版本</dt>
                  <dd className={styles.metaDesc}>
                    <code className={styles.monoCode}>
                      {formatSafeFormatVersion(effectiveRestoreValidation.formatVersion)}
                    </code>{' '}
                    {preflight.isHandoffPackage
                      ? '（交接包，禁止恢复）'
                      : preflight.isUnsupportedFormat
                        ? '（不受支持的版本）'
                        : '（已支持）'}
                  </dd>
                </div>
                <div className={styles.metaPair}>
                  <dt className={styles.metaTerm}>目标空间状态</dt>
                  <dd className={styles.metaDesc}>
                    {preflight.isTargetNotEmpty
                      ? `非空空间（已阻止${
                          typeof effectiveRestoreValidation.targetExistingCount === 'number' &&
                          Number.isSafeInteger(effectiveRestoreValidation.targetExistingCount) &&
                          effectiveRestoreValidation.targetExistingCount > 0
                            ? `，现有 ${effectiveRestoreValidation.targetExistingCount} 项数据`
                            : ''
                        }）`
                      : '已认证空空间（允许恢复）'}
                  </dd>
                </div>
                {effectiveRestoreValidation.packageBytes !== undefined ? (
                  <div className={styles.metaPair}>
                    <dt className={styles.metaTerm}>包体积</dt>
                    <dd className={styles.metaDesc}>
                      {formatBytes(effectiveRestoreValidation.packageBytes)}
                    </dd>
                  </div>
                ) : null}
              </dl>

              <div className={styles.countsGrid} aria-label="备份包内容预检计数">
                <div className={styles.statTile}>
                  <span className={styles.statValue}>
                    {getSafeNonNegativeInt(validationCounts?.objects)}
                  </span>
                  <span className={styles.statLabel}>对象总数</span>
                </div>
                <div className={styles.statTile}>
                  <span className={styles.statValue}>
                    {getSafeNonNegativeInt(validationCounts?.versions)}
                  </span>
                  <span className={styles.statLabel}>历史版本</span>
                </div>
                <div className={styles.statTile}>
                  <span className={styles.statValue}>
                    {getSafeNonNegativeInt(validationCounts?.files)}
                  </span>
                  <span className={styles.statLabel}>托管文件</span>
                </div>
                <div className={styles.statTile}>
                  <span className={styles.statValue}>
                    {getSafeNonNegativeInt(validationCounts?.links)}
                  </span>
                  <span className={styles.statLabel}>关系链接</span>
                </div>
                <div
                  className={`${styles.statTile} ${
                    effectiveValidationExternalCount > 0 ? styles.statTileWarn : ''
                  }`}
                >
                  <span className={styles.statValue}>{effectiveValidationExternalCount}</span>
                  <span className={styles.statLabel}>待复核外链</span>
                </div>
              </div>

              {/* Hard Preflight Blocking Alerts */}
              {!preflight.canRestore ? (
                <div
                  className={`${styles.banner} ${styles.bannerDanger}`}
                  role="alert"
                  data-testid="restore-preflight-blocked"
                >
                  <div className={styles.bannerRow}>
                    <span className={styles.bannerIcon}>
                      <FailedAlertIcon size={20} />
                    </span>
                    <div className={styles.bannerBody}>
                      <p className={styles.bannerTitle}>预检未通过，已阻止开始恢复</p>
                      <ul className={styles.bulletList}>
                        {preflight.blockingReasons.map((reason, idx) => (
                          <li key={`block-${idx}`}>{reason}</li>
                        ))}
                      </ul>
                      <p className={styles.bodyText}>
                        <strong>{RESTORE_UNCHANGED_NOTICE}</strong>
                      </p>
                    </div>
                  </div>
                </div>
              ) : (
                <div className={`${styles.banner} ${styles.bannerSuccess}`} role="status">
                  <div className={styles.bannerRow}>
                    <span className={styles.bannerIcon}>
                      <SyncedCheckIcon size={18} />
                    </span>
                    <div className={styles.bannerBody}>
                      <p className={styles.bannerTitle}>预检通过，可进入空空间恢复确认</p>
                      <p className={styles.bodyText}>{RESTORE_SECURITY_BOUNDARY_NOTICE}</p>
                    </div>
                  </div>
                </div>
              )}

              {preflight.sanitizedWarnings.length > 0 || effectiveValidationExternalCount > 0 ? (
                <div className={`${styles.banner} ${styles.bannerWarning}`} role="status">
                  <div className={styles.bannerRow}>
                    <span className={styles.bannerIcon}>
                      <FilesIcon size={18} />
                    </span>
                    <div className={styles.bannerBody}>
                      <p className={styles.bannerTitle}>恢复注意事项与外链复核提示</p>
                      <ul className={styles.bulletList}>
                        {effectiveValidationExternalCount > 0 ? (
                          <li>
                            本次备份含 {effectiveValidationExternalCount}{' '}
                            条外部位置引用；恢复后全部外链将标记为“待复核”，不会自动读取外部路径。
                          </li>
                        ) : null}
                        {preflight.sanitizedWarnings.map((warning, idx) => (
                          <li key={`warn-${idx}`}>{warning}</li>
                        ))}
                      </ul>
                    </div>
                  </div>
                </div>
              ) : null}

              <div className={styles.actionRow}>
                <button
                  type="button"
                  className={styles.primaryBtn}
                  disabled={
                    !canStartRestoreFromPreflight || !onStartRestore || offline || readOnly
                  }
                  onClick={(e) => openRestoreConfirmDialog(e.currentTarget)}
                >
                  确认开始恢复
                </button>
                {!onStartRestore ? (
                  <span className={styles.mutedText}>
                    当前视图未接入恢复提交回调，仅可查看预检结果。
                  </span>
                ) : null}
              </div>
            </div>
          ) : null}

          {/* Step 3: Restore Execution & Completion Summary */}
          {effectiveRestoreJob ? (
            <div className={styles.card} data-testid="restore-job-summary">
              <div className={styles.cardHeader}>
                <h4 className={styles.sectionHeading}>恢复任务状态与验收汇总</h4>
                <span
                  className={`${styles.badge} ${
                    effectiveRestoreJob.state === 'succeeded'
                      ? styles.badgeSuccess
                      : effectiveRestoreJob.state === 'failed'
                        ? styles.badgeDanger
                        : effectiveRestoreJob.state === 'cancelled'
                          ? styles.badgeWarning
                          : styles.badgeInfo
                  }`}
                >
                  {formatJobStateLabel(effectiveRestoreJob.state)}
                </span>
              </div>

              {restoreJobActive ? (
                <div className={styles.formStack}>
                  <div className={styles.progressWrap}>
                    <div className={styles.progressHeader}>
                      <span className={styles.bodyText}>
                        <SyncingIcon size={16} />{' '}
                        {effectiveRestoreJob.stage ?? '正在核验文件、重映射标识并重建索引…'}
                      </span>
                      <span className={styles.mutedText}>
                        {restoreProgressValue !== undefined
                          ? `${restoreProgressValue}%`
                          : '执行中…'}
                      </span>
                    </div>
                    <progress
                      className={styles.progressBar}
                      aria-label="空空间恢复进度"
                      max={100}
                      {...(restoreProgressValue !== undefined
                        ? { value: restoreProgressValue }
                        : {})}
                    />
                  </div>

                  {onCancelRestore ? (
                    <div className={styles.actionRow}>
                      <button
                        type="button"
                        className={styles.secondaryBtn}
                        disabled={offline || readOnly || restoreCancelling}
                        onClick={() => {
                          void handleCancelRestore()
                        }}
                      >
                        {restoreCancelling ? '取消中…' : '取消恢复任务'}
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {effectiveRestoreJob.state === 'succeeded' ? (
                <div className={styles.formStack}>
                  <div className={`${styles.banner} ${styles.bannerSuccess}`} role="status">
                    <div className={styles.bannerRow}>
                      <span className={styles.bannerIcon}>
                        <SyncedCheckIcon size={18} />
                      </span>
                      <div className={styles.bannerBody}>
                        <p className={styles.bannerTitle}>空空间恢复已完成并校验通过</p>
                        <p className={styles.bodyText}>
                          已将{' '}
                          <strong>{getSafeNonNegativeInt(effectiveRestoreJob.remapped)}</strong>{' '}
                          项内部标识一致重映射至当前空间，已核验{' '}
                          <strong>
                            {getSafeNonNegativeInt(effectiveRestoreJob.verifiedFiles)}
                          </strong>{' '}
                          份托管文件完整性并重建检索索引。旧账号会话、邀请与凭据未被恢复。
                        </p>
                      </div>
                    </div>
                  </div>

                  {restoreJobCounts ? (
                    <div className={styles.countsGrid} aria-label="恢复完成数量核验">
                      <div className={styles.statTile}>
                        <span className={styles.statValue}>
                          {getSafeNonNegativeInt(restoreJobCounts.objects)}
                        </span>
                        <span className={styles.statLabel}>已恢复对象</span>
                      </div>
                      <div className={styles.statTile}>
                        <span className={styles.statValue}>
                          {getSafeNonNegativeInt(restoreJobCounts.versions)}
                        </span>
                        <span className={styles.statLabel}>已恢复版本</span>
                      </div>
                      <div className={styles.statTile}>
                        <span className={styles.statValue}>
                          {getSafeNonNegativeInt(
                            effectiveRestoreJob.verifiedFiles ?? restoreJobCounts.files,
                          )}
                        </span>
                        <span className={styles.statLabel}>已核验托管文件</span>
                      </div>
                      <div className={styles.statTile}>
                        <span className={styles.statValue}>
                          {getSafeNonNegativeInt(restoreJobCounts.links)}
                        </span>
                        <span className={styles.statLabel}>已恢复关联</span>
                      </div>
                      <div className={styles.statTile}>
                        <span className={styles.statValue}>
                          {getSafeNonNegativeInt(effectiveRestoreJob.remapped)}
                        </span>
                        <span className={styles.statLabel}>重映射内部标识</span>
                      </div>
                    </div>
                  ) : null}

                  {effectiveRestoreExternalToCheckCount > 0 ? (
                    <div
                      className={`${styles.banner} ${styles.bannerWarning}`}
                      role="status"
                      data-testid="restore-external-to-check"
                    >
                      <div className={styles.bannerRow}>
                        <span className={styles.bannerIcon}>
                          <FilesIcon size={20} />
                        </span>
                        <div className={styles.bannerBody}>
                          <p className={styles.bannerTitle}>
                            待复核外部文件（{effectiveRestoreExternalToCheckCount} 项）
                          </p>
                          <p className={styles.bodyText}>
                            全部外部文件位置引用已标记为“待复核”。请在原设备或新存储位置逐项核实可访问性，系统不会自动改动外部路径。
                          </p>
                          {Array.isArray(effectiveRestoreJob.externalToCheckItems) &&
                          effectiveRestoreJob.externalToCheckItems.length > 0 ? (
                            <ul role="list" className={styles.refList}>
                              {effectiveRestoreJob.externalToCheckItems.map((ext) => (
                                <li key={ext.id} className={styles.unsyncedRow}>
                                  <div className={styles.refInfo}>
                                    <span className={`${styles.badge} ${styles.badgeWarning}`}>
                                      待复核
                                    </span>
                                    <code className={styles.monoCode}>{ext.label}</code>
                                    {ext.device ? (
                                      <span className={styles.mutedText}>
                                        原登记设备：{ext.device}
                                      </span>
                                    ) : null}
                                  </div>
                                </li>
                              ))}
                            </ul>
                          ) : null}
                          {onReviewExternalFiles ? (
                            <div className={styles.actionRow}>
                              <button
                                type="button"
                                className={styles.secondaryBtn}
                                onClick={onReviewExternalFiles}
                              >
                                前往复核外部文件
                              </button>
                            </div>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  ) : (
                    <p className={styles.mutedText}>本次恢复无待复核的外部文件位置引用。</p>
                  )}
                </div>
              ) : null}

              {effectiveRestoreJob.state === 'failed' ? (
                <div className={`${styles.banner} ${styles.bannerDanger}`} role="alert">
                  <div className={styles.bannerRow}>
                    <span className={styles.bannerIcon}>
                      <FailedAlertIcon size={18} />
                    </span>
                    <div className={styles.bannerBody}>
                      <p className={styles.bannerTitle}>恢复任务失败，目标空间数据保持不变</p>
                      <p className={styles.bodyText}>
                        {mapRecoveryError(effectiveRestoreJob.failureCode ?? 'BACKUP_INVALID').message}
                      </p>
                    </div>
                  </div>
                </div>
              ) : null}

              {effectiveRestoreJob.state === 'cancelled' ? (
                <div className={`${styles.banner} ${styles.bannerWarning}`} role="status">
                  <p className={styles.bodyText}>
                    恢复任务已取消，未提交任何恢复变更，目标空间数据保持不变。
                  </p>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      {/* 2-Step Permanent Purge Confirmation Dialog */}
      <Dialog
        open={purgeDialog !== null}
        title={purgeStep === 1 ? '永久删除确认（第 1 步 / 共 2 步）' : '永久删除最终确认（第 2 步 / 共 2 步）'}
        description={
          purgeStep === 1
            ? '请先核对即将永久销毁的目标元数据与历史备份边界。'
            : '勾选确认后将永久删除该条目，此操作不可撤销。'
        }
        dismissible={!purgeSubmitting}
        onClose={closePurgeDialog}
        initialFocusRef={purgeCancelBtnRef}
        returnFocusTo={purgeReturnTarget}
        getFallbackFocusTarget={() =>
          getDialogFallbackFocusTarget(
            renderedActiveTab === 'trash' ? trashHeadingRef.current : null,
          )
        }
        footer={
          purgeDialog ? (
            <div className={styles.dialogFooterActions}>
              {purgeStep === 1 ? (
                <>
                  <button
                    ref={purgeCancelBtnRef}
                    type="button"
                    className={styles.secondaryBtn}
                    disabled={purgeSubmitting}
                    onClick={closePurgeDialog}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className={styles.dangerSolidBtn}
                    disabled={purgeSubmitting || offline || readOnly}
                    onClick={() => {
                      if (purgeSubmitting || inFlightPurgeRef.current || offline || readOnly) return
                      setPurgeStep(2)
                      setPurgeConfirmChecked(false)
                      setPurgeDialogError(null)
                    }}
                  >
                    下一步：最终确认
                  </button>
                </>
              ) : (
                <>
                  <button
                    ref={purgeBackBtnRef}
                    type="button"
                    className={styles.secondaryBtn}
                    disabled={purgeSubmitting}
                    onClick={() => {
                      if (purgeSubmitting || inFlightPurgeRef.current) return
                      setPurgeStep(1)
                      setPurgeConfirmChecked(false)
                      setPurgeDialogError(null)
                    }}
                  >
                    返回上一步
                  </button>
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    disabled={purgeSubmitting}
                    onClick={closePurgeDialog}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className={styles.dangerSolidBtn}
                    disabled={
                      !purgeConfirmChecked ||
                      purgeSubmitting ||
                      !purgeTargetMatches ||
                      offline ||
                      readOnly
                    }
                    onClick={() => {
                      void handleConfirmFinalPurge()
                    }}
                  >
                    {purgeSubmitting ? '正在永久删除…' : '确认永久删除'}
                  </button>
                </>
              )}
            </div>
          ) : undefined
        }
      >
        <div ref={purgeDialogBodyRef}>
          {purgeDialog ? (
            <div className={styles.dialogStack}>
              <span className={styles.stepTag}>
                {purgeStep === 1 ? '第 1 步 / 共 2 步：核对目标与边界' : '第 2 步 / 共 2 步：不可逆确认'}
              </span>

              <dl className={styles.metaTable}>
                <div className={styles.metaPair}>
                  <dt className={styles.metaTerm}>目标条目</dt>
                  <dd className={styles.metaDesc}>{purgeDialog.label}</dd>
                </div>
                {purgeDialog.code ? (
                  <div className={styles.metaPair}>
                    <dt className={styles.metaTerm}>条目编号</dt>
                    <dd className={styles.metaDesc}>
                      <code className={styles.monoCode}>{purgeDialog.code}</code>
                    </dd>
                  </div>
                ) : null}
                <div className={styles.metaPair}>
                  <dt className={styles.metaTerm}>条目类型</dt>
                  <dd className={styles.metaDesc}>{formatTrashItemKind(purgeDialog.kind)}</dd>
                </div>
                {purgeDialog.deletedAt ? (
                  <div className={styles.metaPair}>
                    <dt className={styles.metaTerm}>移入回收站时间</dt>
                    <dd className={styles.metaDesc}>{purgeDialog.deletedAt}</dd>
                  </div>
                ) : null}
                <div className={styles.metaPair}>
                  <dt className={styles.metaTerm}>已保留关联</dt>
                  <dd className={styles.metaDesc}>{purgeDialog.preservedLinkCount} 条（销毁后不再可恢复）</dd>
                </div>
              </dl>

              <div className={`${styles.banner} ${styles.bannerDanger}`}>
                <p className={styles.bannerTitle}>永久删除无法撤销</p>
                <p className={styles.bodyText}>
                  确认后该条目将从当前私有空间的回收站永久移除且无法找回。
                </p>
                <p className={styles.bodyText}>
                  <strong>{PERMANENT_PURGE_BOUNDARY_NOTICE}</strong>
                </p>
              </div>

              {purgeStep === 2 ? (
                <label
                  htmlFor={purgeCheckboxId}
                  className={`${styles.checkboxCard} ${styles.checkboxCardDanger}`}
                >
                  <input
                    id={purgeCheckboxId}
                    type="checkbox"
                    className={styles.checkboxInput}
                    checked={purgeConfirmChecked}
                    disabled={purgeSubmitting}
                    onChange={(e) => {
                      if (purgeSubmitting || inFlightPurgeRef.current) return
                      setPurgeConfirmChecked(e.currentTarget.checked)
                      setPurgeDialogError(null)
                    }}
                  />
                  <span className={styles.checkboxLabelText}>{PERMANENT_PURGE_CONFIRM_LABEL}</span>
                </label>
              ) : null}

              {purgeDialogError ? (
                <div className={`${styles.banner} ${styles.bannerDanger}`} role="alert">
                  <p className={styles.bodyText}>{purgeDialogError}</p>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </Dialog>

      {/* 2-Step Empty-Space Restore Confirmation Dialog */}
      {(() => {
        const restoreBindingMatchesNow =
          restoreDialogBinding !== null &&
          canStartRestoreFromPreflight &&
          restoreDialogBinding.packageGeneration === nextSelectedPackageGen &&
          restoreDialogBinding.preflightOpId === effectiveRestoreBoundOpId &&
          restoreDialogBinding.validationSignature === effectiveRestoreValidationSig &&
          restoreDialogBinding.restoreJobSignature === effectiveRestoreJobSig
        const restoreDialogVisible =
          restoreDialogOpen &&
          restoreDialogBinding !== null &&
          (restoreSubmitting || restoreBindingMatchesNow)
        const dialogValidation =
          restoreSubmitting
            ? (restoreDialogBinding?.snapshot ?? effectiveRestoreValidation)
            : effectiveRestoreValidation
        const dialogCounts =
          dialogValidation?.counts && typeof dialogValidation.counts === 'object'
            ? dialogValidation.counts
            : null
        const dialogExternalCount = dialogValidation
          ? Math.max(
              getSafeNonNegativeInt(dialogValidation.externalCount),
              getSafeNonNegativeInt(dialogCounts?.external),
            )
          : 0

        return (
          <Dialog
            open={restoreDialogVisible}
            title="确认空空间恢复"
            description="仅在已认证空空间执行完整恢复；确认后将映射内部标识并重建索引。"
            dismissible={!restoreSubmitting}
            onClose={closeRestoreConfirmDialog}
            initialFocusRef={restoreCancelBtnRef}
            returnFocusTo={restoreReturnTarget}
            getFallbackFocusTarget={() =>
              getDialogFallbackFocusTarget(
                renderedActiveTab === 'restore' ? restoreHeadingRef.current : null,
              )
            }
            footer={
              <div className={styles.dialogFooterActions}>
                <button
                  ref={restoreCancelBtnRef}
                  type="button"
                  className={styles.secondaryBtn}
                  disabled={restoreSubmitting}
                  onClick={closeRestoreConfirmDialog}
                >
                  取消
                </button>
                <button
                  type="button"
                  className={styles.primaryBtn}
                  disabled={
                    !restoreConfirmChecked ||
                    restoreSubmitting ||
                    !restoreBindingMatchesNow ||
                    validatingFile ||
                    offline ||
                    readOnly
                  }
                  onClick={() => {
                    void handleConfirmStartRestore()
                  }}
                >
                  {restoreSubmitting ? '正在提交恢复…' : '确认并开始恢复'}
                </button>
              </div>
            }
          >
            <div ref={restoreDialogBodyRef}>
              {dialogValidation ? (
                <div className={styles.dialogStack}>
                  <dl className={styles.metaTable}>
                    <div className={styles.metaPair}>
                      <dt className={styles.metaTerm}>备份包格式</dt>
                      <dd className={styles.metaDesc}>
                        <code className={styles.monoCode}>
                          {formatSafeFormatVersion(dialogValidation.formatVersion)}
                        </code>
                      </dd>
                    </div>
                    <div className={styles.metaPair}>
                      <dt className={styles.metaTerm}>拟恢复数据量</dt>
                      <dd className={styles.metaDesc}>
                        对象 {getSafeNonNegativeInt(dialogCounts?.objects)} · 版本{' '}
                        {getSafeNonNegativeInt(dialogCounts?.versions)} · 托管文件{' '}
                        {getSafeNonNegativeInt(dialogCounts?.files)} · 关联{' '}
                        {getSafeNonNegativeInt(dialogCounts?.links)} · 待复核外链{' '}
                        {dialogExternalCount}
                      </dd>
                    </div>
                  </dl>

                  <div className={`${styles.banner} ${styles.bannerWarning}`}>
                    <p className={styles.bannerTitle}>身份安全与外链复核边界</p>
                    <p className={styles.bodyText}>{RESTORE_SECURITY_BOUNDARY_NOTICE}</p>
                  </div>

                  <label htmlFor={restoreCheckboxId} className={styles.checkboxCard}>
                    <input
                      id={restoreCheckboxId}
                      type="checkbox"
                      className={styles.checkboxInput}
                      checked={restoreConfirmChecked}
                      disabled={restoreSubmitting}
                      onChange={(e) => {
                        if (restoreSubmitting || inFlightRestoreStartRef.current) return
                        setRestoreConfirmChecked(e.currentTarget.checked)
                        setRestoreDialogError(null)
                      }}
                    />
                    <span className={styles.checkboxLabelText}>
                      我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）
                    </span>
                  </label>

                  {restoreDialogError ? (
                    <div className={`${styles.banner} ${styles.bannerDanger}`} role="alert">
                      <p className={styles.bodyText}>{restoreDialogError}</p>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          </Dialog>
        )
      })()}
    </section>
  )
}
