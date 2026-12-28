import type { NavId } from '../../ui/index.ts'

export type MobileRouteKind = NavId | 'quick-capture' | 'capture-preview' | 'record-detail'

export type MobileRouteEntry = {
  readonly id: string
  readonly kind: MobileRouteKind
  readonly label: string
  readonly draftId?: string | undefined
  readonly recordCode?: string | undefined
  readonly dirty?: boolean | undefined
}

export type OverlayEntry = {
  readonly id: string
  readonly label: string
  readonly dismissible?: boolean | undefined
}

export type CaptureIntentKind =
  | 'camera-append'
  | 'camera-retake'
  | 'album-pick'
  | 'file-import'

export type CaptureIntentStatus = 'pending' | 'completed' | 'cancelled' | 'failed'

export type PendingCaptureIntent = {
  readonly intentId: string
  readonly kind: CaptureIntentKind
  readonly sessionKey: string
  readonly draftId: string
  readonly targetSlotId?: string | undefined
  readonly routeId: string
  readonly startedAt: string
  readonly status: 'pending'
}

export type CaptureIntentOutcome =
  | { readonly status: 'completed', readonly receiptCount: number }
  | { readonly status: 'cancelled' }
  | { readonly status: 'failed', readonly code: string }

export type DiscardPromptState = {
  readonly routeId: string
  readonly routeLabel: string
  readonly reason: 'back' | 'navigate' | 'close-route'
  readonly targetRoute?: MobileRouteEntry | undefined
}

export type LifecyclePhase = 'active' | 'paused' | 'restoring'

export type MobileNavigationState = {
  readonly sessionKey: string
  readonly routeStack: readonly MobileRouteEntry[]
  readonly overlays: readonly OverlayEntry[]
  readonly keyboardOpen: boolean
  readonly discardPrompt: DiscardPromptState | null
  readonly pendingCaptureIntent: PendingCaptureIntent | null
  readonly lifecyclePhase: LifecyclePhase
  readonly recoveredFromLifecycle: boolean
  readonly lastHandledEventId: string | null
  readonly handledEventIds: readonly string[]
  readonly settledIntentIds: readonly string[]
}

export type BackHandlingEffect =
  | { readonly kind: 'ignored-duplicate', readonly eventId: string }
  | { readonly kind: 'ignored-stale' }
  | { readonly kind: 'dismiss-keyboard' }
  | {
      readonly kind: 'close-discard-prompt'
      readonly routeId: string
      readonly blocked?: boolean | undefined
    }
  | { readonly kind: 'close-overlay', readonly overlayId: string, readonly blocked: boolean }
  | { readonly kind: 'open-discard-prompt', readonly routeId: string, readonly routeLabel: string }
  | { readonly kind: 'pop-route', readonly popped: MobileRouteEntry, readonly nextActive: MobileRouteEntry }
  | { readonly kind: 'exit-root', readonly root: MobileRouteEntry }
  | { readonly kind: 'blocked-busy', readonly layer: 'route' | 'root' }

export type LifecycleEffect =
  | { readonly kind: 'none' }
  | { readonly kind: 'ignored-duplicate', readonly eventId: string }
  | { readonly kind: 'paused', readonly snapshot: MobileLifecycleSnapshot }
  | { readonly kind: 'resumed', readonly restoredIntent: PendingCaptureIntent | null }
  | {
      readonly kind: 'restored-snapshot'
      readonly routeCount: number
      readonly restoredIntent: PendingCaptureIntent | null
    }
  | {
      readonly kind: 'rejected-snapshot'
      readonly reason:
        | 'invalid_format'
        | 'session_mismatch'
        | 'corrupted'
        | 'active_state_protected'
    }
  | { readonly kind: 'session-reset', readonly sessionKey: string }

export type CaptureIntentResolutionEffect =
  | {
      readonly accepted: true
      readonly intent: PendingCaptureIntent
      readonly outcome: CaptureIntentOutcome
    }
  | {
      readonly accepted: false
      readonly reason: 'duplicate' | 'stale_session' | 'unknown_intent' | 'invalid_outcome'
    }

export type MobileLifecycleSnapshot = {
  readonly format: 'eln-mobile-nav/1'
  readonly sessionKey: string
  readonly routeStack: readonly MobileRouteEntry[]
  readonly pendingCaptureIntent: PendingCaptureIntent | null
  readonly pausedAt?: string | undefined
}

export type SafeAreaInsets = {
  readonly top: number
  readonly right: number
  readonly bottom: number
  readonly left: number
  readonly keyboardBottom: number
}

export type NavigationSnapshotStore = {
  save: (snapshot: MobileLifecycleSnapshot) => void
  load: () => unknown
  clear: () => void
}
