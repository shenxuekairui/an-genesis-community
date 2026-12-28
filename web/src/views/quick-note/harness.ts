import { createElement, StrictMode, useEffect, useState, type CSSProperties } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { SaveState } from '../../../../contracts/core.ts'
import { QuickNoteView } from './QuickNoteView.tsx'
import {
  extractSafeQuickNoteErrorCode,
  type QuickNoteSubmission,
  type QuickNoteValue,
} from './quick-note-state.ts'

export type QuickNoteHarnessEventLog = {
  submits: QuickNoteSubmission[]
  cancels: QuickNoteValue[]
  discards: QuickNoteValue[]
  retries: number
  conflictInspects: number
  pastedImages: File[][]
}

export type QuickNoteHarnessState = {
  value: QuickNoteValue
  saveState: SaveState
  saveDetail?: string | undefined
  draftKey?: string | number | undefined
  offline: boolean
  hasOtherContent: boolean
  dirtySinceSaved?: boolean | undefined
  disabled: boolean
  showTitleByDefault: boolean
  omitOnSubmit: boolean
  simulateNextErrorCode?: string | null | undefined
  simulatedSaveDelayMs: number
  simulatedKeyboardInsetPx: number
}

export type MountQuickNoteHarnessOptions = Partial<QuickNoteHarnessState>

// Dev / Playwright mount harness strictly inside web/src/views/quick-note/.
// Zero /api/ or network requests; never imported by web/src/main.tsx or bundled into production builds.
export function mountQuickNoteHarness(
  container: HTMLElement,
  options: MountQuickNoteHarnessOptions = {},
): {
  log: QuickNoteHarnessEventLog
  setState: (patch: Partial<QuickNoteHarnessState>) => void
  getState: () => QuickNoteHarnessState
  unmount: () => void
} {
  const log: QuickNoteHarnessEventLog = {
    submits: [],
    cancels: [],
    discards: [],
    retries: 0,
    conflictInspects: 0,
    pastedImages: [],
  }

  let currentState: QuickNoteHarnessState = {
    value: options.value ?? { text: '' },
    saveState: options.saveState ?? { state: 'unsaved' },
    ...(options.saveDetail !== undefined ? { saveDetail: options.saveDetail } : {}),
    ...(options.draftKey !== undefined ? { draftKey: options.draftKey } : {}),
    offline: options.offline ?? false,
    hasOtherContent: options.hasOtherContent ?? false,
    ...(options.dirtySinceSaved !== undefined
      ? { dirtySinceSaved: options.dirtySinceSaved }
      : {}),
    disabled: options.disabled ?? false,
    showTitleByDefault: options.showTitleByDefault ?? false,
    omitOnSubmit: options.omitOnSubmit ?? false,
    ...(options.simulateNextErrorCode !== undefined
      ? { simulateNextErrorCode: options.simulateNextErrorCode }
      : {}),
    simulatedSaveDelayMs: options.simulatedSaveDelayMs ?? 0,
    simulatedKeyboardInsetPx: options.simulatedKeyboardInsetPx ?? 0,
  }

  let pushStateToReact: ((next: QuickNoteHarnessState) => void) | null = null
  let unmounted = false
  let draftEpoch = 0

  function updateState(patch: Partial<QuickNoteHarnessState>) {
    if ('draftKey' in patch && !Object.is(currentState.draftKey, patch.draftKey)) {
      draftEpoch += 1
    }
    currentState = { ...currentState, ...patch }
    pushStateToReact?.(currentState)
  }

  function Harness() {
    const [state, setReactState] = useState<QuickNoteHarnessState>(currentState)
    const [status, setStatus] = useState('ready')

    useEffect(() => {
      pushStateToReact = setReactState
      return () => {
        if (pushStateToReact === setReactState) {
          pushStateToReact = null
        }
      }
    }, [])

    const safeInset =
      Number.isFinite(state.simulatedKeyboardInsetPx) && state.simulatedKeyboardInsetPx > 0
        ? Math.round(state.simulatedKeyboardInsetPx)
        : 0

    const mainStyle = {
      padding: '12px',
      maxWidth: '720px',
      margin: '0 auto',
      '--eln-kb-inset-override': `${safeInset}px`,
    } as CSSProperties

    const submitHandler = state.omitOnSubmit
      ? undefined
      : async (submission: QuickNoteSubmission) => {
          const keyAtStart = currentState.draftKey
          const epochAtStart = draftEpoch
          log.submits.push(submission)

          const delay = currentState.simulatedSaveDelayMs
          if (Number.isFinite(delay) && delay > 0) {
            await new Promise<void>((resolve) => {
              window.setTimeout(resolve, delay)
            })
          }

          if (
            unmounted ||
            draftEpoch !== epochAtStart ||
            !Object.is(currentState.draftKey, keyAtStart)
          ) {
            return
          }

          if (currentState.simulateNextErrorCode) {
            const rawCode = currentState.simulateNextErrorCode
            const safeCode = extractSafeQuickNoteErrorCode({ code: rawCode }) ?? 'UNKNOWN_ERROR'
            updateState({
              simulateNextErrorCode: null,
              saveState: { state: 'failed', code: safeCode, localCopy: false },
            })
            setStatus(`error:${safeCode}`)
            throw { code: rawCode }
          }

          updateState({
            saveState: { state: 'local' },
            dirtySinceSaved: false,
          })
          setStatus(`saved:len=${submission.text.length}`)
        }

    return createElement(
      'main',
      {
        lang: 'zh-CN',
        style: mainStyle,
        'data-simulated-keyboard-inset': String(safeInset),
      },
      createElement(QuickNoteView, {
        value: state.value,
        onChange: (next) => {
          const shouldMarkDirty =
            currentState.saveState.state !== 'unsaved' || currentState.dirtySinceSaved === true
          updateState({
            value: next,
            ...(shouldMarkDirty ? { dirtySinceSaved: true } : {}),
          })
        },
        saveState: state.saveState,
        saveDetail: state.saveDetail,
        draftKey: state.draftKey,
        offline: state.offline,
        hasOtherContent: state.hasOtherContent,
        dirtySinceSaved: state.dirtySinceSaved,
        disabled: state.disabled,
        showTitleByDefault: state.showTitleByDefault,
        ...(submitHandler ? { onSubmit: submitHandler } : {}),
        onCancel: (current) => {
          log.cancels.push(current)
          setStatus(`cancelled:len=${current.text.length}`)
        },
        onDiscard: (current) => {
          log.discards.push(current)
          setStatus(`discarded:len=${current.text.length}`)
        },
        onRetry: () => {
          log.retries += 1
          setStatus('retry')
        },
        onInspectConflict: () => {
          log.conflictInspects += 1
          setStatus('inspect-conflict')
        },
        onPasteImageFiles: (files) => {
          log.pastedImages.push([...files])
          setStatus(`pasted-images:${files.length}`)
        },
      }),
      createElement('output', { 'data-testid': 'harness-status' }, status),
    )
  }

  const root: Root = createRoot(container)
  root.render(createElement(StrictMode, null, createElement(Harness)))

  return {
    log,
    setState: updateState,
    getState: () => currentState,
    unmount: () => {
      unmounted = true
      draftEpoch += 1
      pushStateToReact = null
      root.unmount()
    },
  }
}
