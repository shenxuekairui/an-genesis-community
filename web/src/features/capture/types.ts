import type { RefObject } from 'react'
import type { SaveState, Session } from '../../../../contracts/core.ts'
import type { DraftInput, DraftPort, DraftSnapshot } from '../../../../contracts/drafts.ts'
import type { CaptureActionId, NavId, NavItem, PinnedViewItem } from '../../ui/index.ts'
import type { PendingItem, RecentItem } from '../../views/home/HomeContent.tsx'
import type { AccountViewProps, LogoutChoice } from '../../views/account/index.ts'
import type {
  CameraPermissionState,
  CaptureDraftState,
  CaptureEntryOrigin,
  NativeCameraRequest,
} from '../../views/capture/index.ts'
import type { IntakeProgress } from '../intake-files/index.ts'

export type CaptureOperationPhase =
  | 'idle'
  | 'hashing'
  | 'saving'
  | 'retrying'
  | 'cancelling'

export type NativeCaptureKind = 'camera-append' | 'camera-retake' | 'album' | 'files'

export type PendingNativeCaptureRequest =
  | {
      readonly kind: 'camera-append'
      readonly requestId: string
      readonly sessionScopeKey: string
      readonly scopeEpoch: number
      readonly draftId: string
      readonly requestSeq: number
    }
  | {
      readonly kind: 'camera-retake'
      readonly requestId: string
      readonly sessionScopeKey: string
      readonly scopeEpoch: number
      readonly draftId: string
      readonly targetId: string
      readonly requestSeq: number
    }
  | {
      readonly kind: 'album' | 'files'
      readonly requestId: string
      readonly sessionScopeKey: string
      readonly scopeEpoch: number
      readonly draftId: string
      readonly requestSeq: number
    }

export type NativeCaptureRequestBinding = {
  readonly kind?: NativeCaptureKind | undefined
  readonly requestId: string
  readonly sessionScopeKey: string
  readonly scopeEpoch?: number | undefined
  readonly draftId: string
  readonly requestSeq: number
  readonly targetId?: string | undefined
}

export type DirectDraftFilesBinding = {
  readonly sessionScopeKey?: string | undefined
  readonly draftId?: string | undefined
}

export type PreparedDraftFile = {
  readonly localFileId: string
  readonly uiItemId: string
  readonly position: number
  readonly file: File
  readonly name: string
  readonly bytes: number
  readonly mediaType: string
  readonly sha256: string
  readonly origin: CaptureEntryOrigin
}

export type DraftSaveErrorCode =
  | 'LOCAL_QUOTA'
  | 'STORAGE_FULL'
  | 'QUOTA_EXCEEDED'
  | 'LOCAL_WRITE_FAILED'
  | 'FILE_TOO_LARGE'
  | 'SESSION_EXPIRED'
  | 'STALE_SESSION'
  | 'FORBIDDEN'
  | 'VERSION_CONFLICT'
  | 'OPERATION_REUSED'
  | 'NETWORK_INTERRUPTED'
  | 'RATE_LIMITED'
  | 'TEMPORARY_FAILURE'
  | 'INVALID_INPUT'
  | 'CANCELLED'
  | 'INVALID_RECEIPT'
  | 'UNKNOWN_FAILURE'

export type NormalizedDraftError = {
  readonly code: DraftSaveErrorCode
  readonly message: string
  readonly retryable: boolean
  readonly sessionFatal: boolean
  readonly cancelled: boolean
  readonly localCopyOverride?: boolean | undefined
  readonly conflict?:
    | {
        readonly baseVersion: number
        readonly currentVersion: number
      }
    | undefined
}

export type DraftBuildSuccess = {
  readonly ok: true
  readonly draftInput: DraftInput
  readonly preparedFiles: readonly PreparedDraftFile[]
  readonly nextIdMap: ReadonlyMap<string, string>
}

export type DraftBuildFailure = {
  readonly ok: false
  readonly code: DraftSaveErrorCode
  readonly message: string
  readonly issues: readonly string[]
}

export type DraftBuildResult = DraftBuildSuccess | DraftBuildFailure

export type CaptureWorkspaceViewMode = 'workbench' | 'capture' | 'account'

export type CaptureWorkspaceStateSnapshot = {
  readonly sessionScopeKey: string
  readonly viewMode: CaptureWorkspaceViewMode
  readonly activeNav: NavId
  readonly draftId: string
  readonly committedVersion: number
  readonly loadedBaseVersion: number
  readonly dirtySinceCommit: boolean
  readonly saveState: SaveState
  readonly operationPhase: CaptureOperationPhase
  readonly hasDraftContent: boolean
  readonly managedItemCount: number
  readonly externalItemCount: number
  readonly sessionLocked: boolean
  readonly pendingNativeRequest: PendingNativeCaptureRequest | null
  readonly effectiveUnsyncedCount: number | undefined
}

export type CaptureWorkspaceHandle = {
  readonly getState: () => CaptureWorkspaceStateSnapshot
  readonly openCapture: (action?: CaptureActionId, trigger?: HTMLButtonElement | null) => void
  readonly openAccount: (trigger?: HTMLButtonElement | null) => void
  readonly returnToContext: () => void
  readonly addDraftFiles: (
    files: readonly File[],
    origin: CaptureEntryOrigin,
    binding?: DirectDraftFilesBinding,
  ) => boolean
  readonly appendCapturedFiles: (
    files: readonly File[],
    origin: CaptureEntryOrigin,
    binding: NativeCaptureRequestBinding,
  ) => boolean
  readonly replaceCapturedFile: (
    targetId: string,
    file: File,
    origin: CaptureEntryOrigin,
    binding: NativeCaptureRequestBinding,
  ) => boolean
  readonly notifyNativeRequestCancelled: (
    kind: NativeCaptureKind,
    binding: NativeCaptureRequestBinding,
  ) => boolean
  readonly notifyNativeRequestFailed: (
    kind: NativeCaptureKind,
    code: string | undefined,
    binding: NativeCaptureRequestBinding,
  ) => boolean
  readonly startNewDraft: () => void
}

export type AccountSectionCallbacks = Pick<
  AccountViewProps,
  | 'initialMode'
  | 'sessions'
  | 'sessionsLoading'
  | 'invitations'
  | 'onLogin'
  | 'onClaimInvitation'
  | 'onResetPassword'
  | 'onRefreshInvitations'
  | 'onCreateInvitation'
  | 'onRevokeInvitation'
  | 'onRefreshSessions'
  | 'onRevokeSession'
  | 'onChangePassword'
>

export type CaptureDraftWorkspaceProps = {
  session: Session | null
  sessionGeneration?: number | undefined
  draftPort: DraftPort | null
  initialDraftId?: string | undefined
  initialDraft?: CaptureDraftState | undefined
  initialSnapshot?: DraftSnapshot | undefined
  initialNav?: NavId | undefined
  navItems?: readonly NavItem[] | undefined
  pinnedViews?: readonly PinnedViewItem[] | undefined
  recentItems?: readonly RecentItem[] | undefined
  pendingItems?: readonly PendingItem[] | undefined
  unsyncedCount?: number | undefined
  offline?: boolean | undefined
  cameraPermission?: CameraPermissionState | undefined
  accountProps?: AccountSectionCallbacks | undefined
  controllerRef?: RefObject<CaptureWorkspaceHandle | null> | undefined

  onPrepareDraftFiles?:
    | ((draftId: string, files: readonly PreparedDraftFile[], signal: AbortSignal) => void | Promise<void>)
    | undefined
  onNativeCaptureRequested?: ((request: PendingNativeCaptureRequest) => void) | undefined
  onRequestNativeCamera?: ((request: NativeCameraRequest) => void) | undefined
  onRequestNativeAlbum?: (() => void) | undefined
  onRequestNativeFiles?: (() => void) | undefined
  onLogout?: ((choice: LogoutChoice) => void | Promise<void>) | undefined
  onSessionExpired?: (() => void) | undefined
  onInspectConflict?: ((snapshot: DraftSnapshot) => void) | undefined
  onOpenRecent?: ((id: string, trigger: HTMLButtonElement) => void) | undefined
  onOpenPending?: ((id: string, trigger: HTMLButtonElement) => void) | undefined
  onSelectPinnedView?: ((viewId: string, trigger: HTMLButtonElement) => void) | undefined
  onSearchSubmit?: ((query: string) => void) | undefined
  onDraftSnapshotAccepted?: ((snapshot: DraftSnapshot) => void) | undefined
  onHashingProgress?: ((progress: IntakeProgress) => void) | undefined
}
