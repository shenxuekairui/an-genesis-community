import { createElement, StrictMode, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { CapturePreview } from './CapturePreview.tsx'
import type {
  CameraPermissionState,
  CaptureDraftState,
  CaptureLimits,
  CaptureSubmissionPayload,
  NativeCameraRequest,
} from './types.ts'

export type HarnessEventLog = {
  submits: CaptureSubmissionPayload[]
  cancels: CaptureDraftState[]
  nativeCameraRequests: NativeCameraRequest[]
  nativeAlbumRequests: number
  nativeFileRequests: number
}

export type MountHarnessOptions = {
  limits?: CaptureLimits | undefined
  cameraPermission?: CameraPermissionState | undefined
  useNativeCallbacks?: boolean | undefined
  initialDraft?: CaptureDraftState | undefined
}

// Dev / Playwright mount harness strictly inside web/src/views/capture/.
// Never imported by web/src/main.tsx or bundled into production builds.
export function mountCapturePreviewHarness(
  container: HTMLElement,
  options: MountHarnessOptions = {},
): { log: HarnessEventLog, unmount: () => void } {
  const log: HarnessEventLog = {
    submits: [],
    cancels: [],
    nativeCameraRequests: [],
    nativeAlbumRequests: 0,
    nativeFileRequests: 0,
  }

  function Harness() {
    const [draft, setDraft] = useState<CaptureDraftState>(
      options.initialDraft ?? { text: '', items: [] },
    )
    const [status, setStatus] = useState('')

    return createElement(
      'main',
      { lang: 'zh-CN', style: { padding: '12px', maxWidth: '960px', margin: '0 auto' } },
      createElement(CapturePreview, {
        value: draft,
        onChange: setDraft,
        limits: options.limits,
        cameraPermission: options.cameraPermission,
        onRequestNativeCamera: options.useNativeCallbacks
          ? (req) => {
              log.nativeCameraRequests.push(req)
              setStatus(`native-camera:${req.mode}`)
            }
          : undefined,
        onRequestNativeAlbum: options.useNativeCallbacks
          ? () => {
              log.nativeAlbumRequests += 1
              setStatus('native-album')
            }
          : undefined,
        onRequestNativeFiles: options.useNativeCallbacks
          ? () => {
              log.nativeFileRequests += 1
              setStatus('native-files')
            }
          : undefined,
        onSubmit: (payload) => {
          log.submits.push(payload)
          setStatus(
            `submitted:managed=${payload.managedFiles.length},external=${payload.externalRefs.length}`,
          )
        },
        onCancel: (current) => {
          log.cancels.push(current)
          setStatus(`cancelled:items=${current.items.length},textLen=${current.text.length}`)
        },
      }),
      createElement('output', { 'data-testid': 'harness-status' }, status),
    )
  }

  const root: Root = createRoot(container)
  root.render(createElement(StrictMode, null, createElement(Harness)))
  return {
    log,
    unmount: () => root.unmount(),
  }
}
