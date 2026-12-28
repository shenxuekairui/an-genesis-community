import type { Ref } from 'react'
import type { SaveState, Session } from '../../../../contracts/core.ts'
import type { DraftPort, DraftSnapshot } from '../../../../contracts/drafts.ts'
import type {
  CameraPermissionState,
  CaptureDraftState,
  CaptureItem,
  CaptureLimits,
} from '../../views/capture/index.ts'
import type { IntakeProgress } from '../intake-files/index.ts'
import type {
  BackHandlingEffect,
  LifecycleEffect,
  MobileRouteEntry,
  MobileRouteKind,
  NavigationSnapshotStore,
  SafeAreaInsets,
} from '../mobile-navigation/index.ts'
import type {
  CaptureOperationPhase,
  DraftSaveErrorCode,
  PreparedDraftFile,
} from '../capture/index.ts'

export type MobileCapturePanel = 'note' | 'attachments'

export type MobileCaptureNativeKind =
  | 'camera-append'
  | 'camera-retake'
  | 'album-pick'
  | 'file-import'

export type MobileCaptureNativeAction =
  | {
      readonly kind: 'camera-append'
      readonly actionId: string
      readonly requestId: string
      readonly intentId: string
      readonly sessionScopeKey: string
      readonly scopeEpoch: number
      readonly draftId: string
      readonly requestSeq: number
    }
  | {
      readonly kind: 'camera-retake'
      readonly actionId: string
      readonly requestId: string
      readonly intentId: string
      readonly sessionScopeKey: string
      readonly scopeEpoch: number
      readonly draftId: string
      readonly targetItemId: string
      readonly requestSeq: number
    }
  | {
      readonly kind: 'album-pick' | 'file-import'
      readonly actionId: string
      readonly requestId: string
      readonly intentId: string
      readonly sessionScopeKey: string
      readonly scopeEpoch: number
      readonly draftId: string
      readonly requestSeq: number
    }

export type MobileCaptureForwardedAction =
  | MobileCaptureNativeAction
  | {
      readonly kind: 'save-draft'
      readonly actionId: string
      readonly sessionScopeKey: string
      readonly scopeEpoch: number
      readonly draftId: string
      readonly expectedVersion: number
      readonly fileCount: number
      readonly externalCount: number
      readonly hasText: boolean
    }
  | {
      readonly kind: 'retry-draft'
      readonly actionId: string
      readonly sessionScopeKey: string
      readonly scopeEpoch: number
      readonly draftId: string
      readonly version: number
    }
  | {
      readonly kind: 'cancel-sync'
      readonly actionId: string
      readonly sessionScopeKey: string
      readonly scopeEpoch: number
      readonly draftId: string
      readonly version: number
    }
  | {
      readonly kind: 'inspect-conflict'
      readonly actionId: string
      readonly sessionScopeKey: string
      readonly scopeEpoch: number
      readonly draftId: string
      readonly version: number
      readonly baseVersion: number
      readonly currentVersion: number
    }
  | {
      readonly kind: 'exit-root'
      readonly actionId: string
      readonly sessionScopeKey: string
      readonly route: MobileRouteEntry
    }

export type MobileCaptureActionBinding = {
  readonly requestId: string
  readonly intentId?: string | undefined
  readonly kind?: MobileCaptureNativeKind | undefined
  readonly sessionScopeKey: string
  readonly scopeEpoch?: number | undefined
  readonly draftId: string
  readonly requestSeq: number
  readonly targetItemId?: string | undefined
}

export type SerializedExternalCaptureItem = {
  readonly id: string
  readonly locator: string
  readonly device?: string | undefined
  readonly note?: string | undefined
}

export type MobileCaptureSnapshot = {
  readonly format: 'eln-mobile-capture/1'
  readonly sessionScopeKey: string
  readonly draftId: string
  readonly title: string
  readonly text: string
  readonly activePanel: MobileCapturePanel
  readonly selectedItemId: string | null
  readonly externalItems: readonly SerializedExternalCaptureItem[]
  readonly managedFileIds?: readonly string[] | undefined
  readonly itemOrder?: readonly string[] | undefined
  readonly externalItemsTruncated?: boolean | undefined
  readonly totalExternalCount?: number | undefined
  readonly loadedBaseVersion: number
  readonly committedVersion: number
  readonly dirtySinceCommit: boolean
  readonly saveState: SaveState
  readonly pendingNativeAction: MobileCaptureNativeAction | null
  readonly savedAt?: string | undefined
}

export type MobileCaptureSnapshotStore = {
  save: (snapshot: MobileCaptureSnapshot) => void
  load: () => unknown
  clear: () => void
}

export type MobileCaptureStateSnapshot = {
  readonly sessionScopeKey: string
  readonly activeRouteKind: MobileRouteKind
  readonly activePanel: MobileCapturePanel
  readonly selectedItemId: string | null
  readonly draftId: string
  readonly title: string
  readonly text: string
  readonly itemIds: readonly string[]
  readonly managedItemCount: number
  readonly externalItemCount: number
  readonly totalItemCount: number
  readonly loadedBaseVersion: number
  readonly committedVersion: number
  readonly dirtySinceCommit: boolean
  readonly isDraftDirty: boolean
  readonly hasStaleBaseline: boolean
  readonly saveState: SaveState
  readonly operationPhase: CaptureOperationPhase
  readonly sessionLocked: boolean
  readonly pendingNativeAction: MobileCaptureNativeAction | null
  readonly recoveredFromLifecycle: boolean
}

export type MobileCaptureHandle = {
  readonly getState: () => MobileCaptureStateSnapshot
  readonly openQuickCapture: (panel?: MobileCapturePanel) => void
  readonly selectPanel: (panel: MobileCapturePanel) => void
  readonly selectItem: (itemId: string | null) => void
  readonly handleBack: (eventId?: string) => BackHandlingEffect
  readonly pause: (pausedAt?: string, eventId?: string) => LifecycleEffect
  readonly resume: (eventId?: string) => LifecycleEffect
  readonly restoreSnapshot: (
    rawNavSnapshot: unknown,
    rawCaptureSnapshot?: unknown,
  ) => LifecycleEffect
  readonly completeNativeCapture: (
    binding: MobileCaptureActionBinding,
    files: readonly File[],
  ) => boolean
  readonly cancelNativeCapture: (binding: MobileCaptureActionBinding) => boolean
  readonly failNativeCapture: (
    binding: MobileCaptureActionBinding,
    code?: string,
  ) => boolean
  readonly setKeyboardOpen: (open: boolean) => void
  readonly startNewDraft: () => void
}

export type MobileCapturePageProps = {
  session: Session | null
  sessionGeneration?: number | undefined
  draftPort: DraftPort | null
  initialDraftId?: string | undefined
  initialTitle?: string | undefined
  initialDraft?: CaptureDraftState | undefined
  initialSnapshot?: DraftSnapshot | undefined
  initialPanel?: MobileCapturePanel | undefined
  startOnWorkbench?: boolean | undefined
  limits?: CaptureLimits | undefined
  offline?: boolean | undefined
  cameraPermission?: CameraPermissionState | undefined
  safeAreaInsets?: Partial<SafeAreaInsets> | undefined
  keyboardInsetOverride?: number | undefined
  navSnapshotStore?: NavigationSnapshotStore | undefined
  initialNavSnapshot?: unknown | undefined
  captureSnapshotStore?: MobileCaptureSnapshotStore | undefined
  initialCaptureSnapshot?: unknown | undefined
  controllerRef?: Ref<MobileCaptureHandle> | undefined
  ref?: Ref<MobileCaptureHandle> | undefined

  onForwardAction?: ((action: MobileCaptureForwardedAction) => void) | undefined
  onRequestNativeCapture?: ((action: MobileCaptureNativeAction) => void) | undefined
  onPrepareDraftFiles?:
    | ((
        draftId: string,
        files: readonly PreparedDraftFile[],
        signal: AbortSignal,
      ) => void | Promise<void>)
    | undefined
  onDraftSnapshotAccepted?: ((snapshot: DraftSnapshot) => void) | undefined
  onInspectConflict?: ((snapshot: DraftSnapshot) => void) | undefined
  onSessionExpired?: (() => void) | undefined
  /** An embedded notebook has its own list, outside the capture navigator. */
  notebook?: { back(): void, storage: string, paused?: boolean } | undefined
  onRootExit?: ((route: MobileRouteEntry) => void) | undefined
  onBackEffect?: ((effect: BackHandlingEffect) => void) | undefined
  onLifecycleEffect?: ((effect: LifecycleEffect) => void) | undefined
  onCaptureSnapshotChange?: ((snapshot: MobileCaptureSnapshot) => void) | undefined
  onHashingProgress?: ((progress: IntakeProgress) => void) | undefined
  onItemsChange?: ((items: readonly CaptureItem[]) => void) | undefined
}

export type MobileCaptureErrorCode =
  | DraftSaveErrorCode
  | 'CAMERA_DENIED'
  | 'CAMERA_UNAVAILABLE'
  | 'CAPTURE_FAILED'
  | 'PICKER_FAILED'
  | 'PERMISSION_DENIED'
  | 'PORT_UNAVAILABLE'
