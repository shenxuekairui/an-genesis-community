import type { CaptureTimeDraft } from './capture-time.ts'
import type { Session } from '../../../../contracts/core.ts'

export type CaptureEntryOrigin = 'camera' | 'album' | 'file' | 'drop' | 'paste'

export type CaptureLimitStatus =
  | 'within_limit'
  | 'over_prompt_threshold'
  | 'over_hard_limit'

export type CaptureUploadDecision =
  | 'managed'
  | 'awaiting_prompt_confirmation'
  | 'switch_to_external'
  | 'blocked_hard_limit'

export type CaptureFileItem = {
  id: string
  kind: 'file'
  file: File
  name: string
  bytes: number
  mediaType: string
  captureTime?: CaptureTimeDraft | undefined
  origin: CaptureEntryOrigin
  limitStatus: CaptureLimitStatus
  uploadDecision: CaptureUploadDecision
  confirmedPromptBytes?: number | undefined
  externalFallbackLocator?: string | undefined
}

export type CaptureExternalItem = {
  id: string
  kind: 'external'
  locator: string
  device?: string | undefined
  note?: string | undefined
}

export type CaptureItem = CaptureFileItem | CaptureExternalItem

export type CameraPermissionState = 'available' | 'denied' | 'unavailable'

export type CaptureLimits = Pick<Session, 'promptBytes' | 'maxFileBytes'>

export type CaptureDraftState = {
  text: string
  items: readonly CaptureItem[]
}

export type NativeCameraRequest =
  | { mode: 'append' }
  | { mode: 'retake', targetId: string }

export type ManagedSubmissionEntry = {
  id: string
  position: number
  file: File
  name: string
  bytes: number
  mediaType: string
  capturedAt?: string | undefined
  origin: CaptureEntryOrigin
}

export type ExternalSubmissionEntry = {
  id: string
  position: number
  locator: string
  device?: string | undefined
  note?: string | undefined
  fromOversizedFile: boolean
}

export type CaptureSubmissionPayload = {
  text: string
  managedFiles: readonly ManagedSubmissionEntry[]
  externalRefs: readonly ExternalSubmissionEntry[]
  awaitingPromptIds: readonly string[]
  blockedHardLimitIds: readonly string[]
  invalidExternalFallbackIds: readonly string[]
  invalidTextReason: 'nul' | 'lone_surrogate' | null
}
