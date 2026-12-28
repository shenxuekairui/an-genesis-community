export { CaptureDraftWorkspace } from './CaptureDraftWorkspace.tsx'
export {
  buildDraftInputFromPayload,
  buildSessionScopeKey,
  computeEffectiveUnsyncedCount,
  createDraftId,
  hasCaptureDraftContent,
  isValidDraftId,
  isValidDraftSnapshot,
  isValidSaveState,
  isVersionCommittingState,
  mergePendingItemsWithDraft,
  normalizeDraftError,
  shouldAcceptDraftSnapshot,
} from './draft-mapper.ts'
export type {
  ActiveDraftPendingState,
  BuildDraftInputArgs,
  DraftSnapshotCursor,
} from './draft-mapper.ts'
export type {
  AccountSectionCallbacks,
  CaptureDraftWorkspaceProps,
  CaptureOperationPhase,
  CaptureWorkspaceHandle,
  CaptureWorkspaceStateSnapshot,
  CaptureWorkspaceViewMode,
  DirectDraftFilesBinding,
  DraftBuildFailure,
  DraftBuildResult,
  DraftBuildSuccess,
  DraftSaveErrorCode,
  NativeCaptureKind,
  NativeCaptureRequestBinding,
  NormalizedDraftError,
  PendingNativeCaptureRequest,
  PreparedDraftFile,
} from './types.ts'
