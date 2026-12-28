export { MobileNavigationShell } from './MobileNavigationShell.tsx'
export type {
  MobileNavigationHandle,
  MobileNavigationRenderContext,
  MobileNavigationShellProps,
} from './MobileNavigationShell.tsx'
export { DiscardConfirmDialog } from './DiscardConfirmDialog.tsx'
export type { DiscardConfirmDialogProps } from './DiscardConfirmDialog.tsx'
export { CaptureRecoveryBanner, formatCaptureIntentKind } from './CaptureRecoveryBanner.tsx'
export type { CaptureRecoveryBannerProps } from './CaptureRecoveryBanner.tsx'
export {
  ALLOWED_CAPTURE_ERROR_CODES,
  DEFAULT_ROOT_ROUTE,
  MAX_EVENT_DEDUP_HISTORY,
  MAX_ROUTE_STACK_DEPTH,
  MAX_SETTLED_INTENTS,
  MOBILE_LIFECYCLE_SNAPSHOT_FORMAT,
  cancelDiscardPrompt,
  closeOverlay,
  confirmDiscardPrompt,
  createInitialNavigationState,
  createLifecycleSnapshot,
  dismissRecoveredIntent,
  getActiveRoute,
  handleBackPress,
  openOverlay,
  parseLifecycleSnapshot,
  pauseNavigation,
  pushRoute,
  replaceRootRoute,
  requestNavigate,
  resetForSessionChange,
  resolveCaptureIntent,
  restoreFromLifecycleSnapshot,
  restoreRuntimeSnapshot,
  resumeNavigation,
  sanitizeCaptureErrorCode,
  setKeyboardOpen,
  setRouteDirty,
  startCaptureIntent,
} from './navigation-state.ts'
export type {
  BackPressResult,
  CaptureIntentResolutionResult,
  HandleBackPressOptions,
  LifecycleTransitionResult,
  ParseLifecycleSnapshotResult,
  RestoreSnapshotOptions,
  SafeCaptureErrorCode,
  StartCaptureIntentInput,
} from './navigation-state.ts'
export {
  DEFAULT_SAFE_AREA_INSETS,
  buildSafeAreaCssVars,
  computeVisualViewportKeyboardInset,
  isKeyboardElementFocused,
  normalizeInsetPx,
  normalizeSafeAreaInsets,
} from './safe-area.ts'
export type { VisualViewportLike } from './safe-area.ts'
export type {
  BackHandlingEffect,
  CaptureIntentKind,
  CaptureIntentOutcome,
  CaptureIntentResolutionEffect,
  CaptureIntentStatus,
  DiscardPromptState,
  LifecycleEffect,
  LifecyclePhase,
  MobileLifecycleSnapshot,
  MobileNavigationState,
  MobileRouteEntry,
  MobileRouteKind,
  NavigationSnapshotStore,
  OverlayEntry,
  PendingCaptureIntent,
  SafeAreaInsets,
} from './types.ts'
