import type { SaveState } from '../../../../contracts/core.ts'

export type RecoveryTab = 'trash' | 'backup' | 'restore'

export type DeleteActionKind =
  | 'unlink_reference'
  | 'remove_from_folder'
  | 'move_to_trash'
  | 'permanent_purge'

export type TrashItemKind = 'record' | 'source' | 'folder' | 'workflow' | 'file'

export type ActiveReferenceKind = 'record' | 'workflow' | 'folder' | 'measurement' | 'source'

export type ActiveReferenceItem = {
  id: string
  kind: ActiveReferenceKind
  label: string
  code?: string | undefined
  relation: string
}

export type TrashItem = {
  id: string
  kind: TrashItemKind
  label: string
  code?: string | undefined
  deletedAt: string
  expiresAt?: string | undefined
  preservedLinkCount: number
  preservedLinksSummary?: readonly string[] | undefined
  activeReferenceCount: number
  activeReferences?: readonly ActiveReferenceItem[] | undefined
  canRestore?: boolean | undefined
  canPurge?: boolean | undefined
}

export type DeleteImpactPreview = {
  targetId: string
  targetKind: TrashItemKind
  targetLabel: string
  targetCode?: string | undefined
  proposedAction: DeleteActionKind
  affectedRecordsCount?: number | undefined
  activeReferenceCount: number
  activeReferences: readonly ActiveReferenceItem[]
  preservedInLibrary?: boolean | undefined
  summary?: string | undefined
}

export type LocalUnsyncedItemKind = 'draft' | 'source' | 'attachment' | 'edit'

export type LocalUnsyncedItem = {
  id: string
  kind: LocalUnsyncedItemKind
  label: string
  detail?: string | undefined
  bytes?: number | undefined
}

export type BackupScopeCounts = {
  records: number
  revisions: number
  sources: number
  managedFiles: number
  workflows: number
  folders: number
  externalReferences: number
}

export type BackupScopeInfo = {
  formatVersion: string
  asOf?: string | undefined
  estimatedBytes?: number | undefined
  counts: BackupScopeCounts
  includedCategories?: readonly string[] | undefined
  excludedCategories?: readonly string[] | undefined
  localUnsyncedCount: number
  localUnsyncedItems: readonly LocalUnsyncedItem[]
}

export type RecoveryJobState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'

export type BackupJobStatus = {
  jobId: string
  state: RecoveryJobState
  stage?: string | undefined
  progress?: number | undefined
  createdAt?: string | undefined
  completedAt?: string | undefined
  bytes?: number | undefined
  downloadReady?: boolean | undefined
  failureCode?: string | undefined
}

export type RestorePackageCounts = {
  objects: number
  versions: number
  files: number
  links: number
  external: number
}

export type RestoreValidationResult = {
  validationId: string
  packageName?: string | undefined
  packageBytes?: number | undefined
  formatVersion: string
  valid: boolean
  supportedFormat: boolean
  isHandoffPackage?: boolean | undefined
  targetSpaceEmpty: boolean
  targetExistingCount?: number | undefined
  counts: RestorePackageCounts
  externalCount: number
  warnings: readonly string[]
  errors: readonly string[]
}

export type RestoreStartRequest = {
  validationId: string
  confirmEmpty: true
}

export type RestoreExternalReviewItem = {
  id: string
  label: string
  device?: string | undefined
}

export type RestoreJobResult = {
  jobId: string
  state: RecoveryJobState
  stage?: string | undefined
  progress?: number | undefined
  counts?: RestorePackageCounts | undefined
  remapped?: number | undefined
  verifiedFiles?: number | undefined
  externalToCheck?: number | undefined
  externalToCheckItems?: readonly RestoreExternalReviewItem[] | undefined
  failureCode?: string | undefined
  completedAt?: string | undefined
}

export type RecoveryViewProps = {
  recoveryKey?: string | number | undefined
  activeTab?: RecoveryTab | undefined
  defaultTab?: RecoveryTab | undefined
  onTabChange?: ((tab: RecoveryTab) => void) | undefined
  saveState?: SaveState | undefined
  saveStateDetail?: string | undefined
  onRetrySave?: (() => void) | undefined
  onInspectConflict?: (() => void) | undefined
  offline?: boolean | undefined
  readOnly?: boolean | undefined

  // Trash & Delete Impact
  pendingDeleteImpact?: DeleteImpactPreview | null | undefined
  trashItems?: readonly TrashItem[] | undefined
  onConfirmDeleteImpact?:
    | ((targetId: string, action: DeleteActionKind) => Promise<void> | void)
    | undefined
  onDismissDeleteImpact?: (() => void) | undefined
  onResolveReference?: ((referenceId: string) => void) | undefined
  onRestoreTrashItem?: ((trashId: string) => Promise<void> | void) | undefined
  onPurgeTrashItem?: ((trashId: string) => Promise<void> | void) | undefined

  // Backup Scope & Job
  backupScope?: BackupScopeInfo | null | undefined
  backupJob?: BackupJobStatus | null | undefined
  onStartBackup?:
    | (() => Promise<BackupJobStatus | void> | BackupJobStatus | void)
    | undefined
  onCancelBackup?: ((jobId: string) => Promise<void> | void) | undefined
  onDownloadBackup?: ((jobId: string) => Promise<void> | void) | undefined
  onOpenSyncQueue?: (() => void) | undefined

  // Empty-Space Restore Preflight & Execution
  restoreValidation?: RestoreValidationResult | null | undefined
  restoreJob?: RestoreJobResult | null | undefined
  onValidateBackupFile?:
    | ((file: File) => Promise<RestoreValidationResult | void> | RestoreValidationResult | void)
    | undefined
  onStartRestore?:
    | ((request: RestoreStartRequest) => Promise<RestoreJobResult | void> | RestoreJobResult | void)
    | undefined
  onCancelRestore?: ((jobId: string) => Promise<void> | void) | undefined
  onReviewExternalFiles?: (() => void) | undefined
}
