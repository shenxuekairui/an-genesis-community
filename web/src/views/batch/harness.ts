import { createElement, StrictMode, useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { RowKind, TableFormat } from '../../../../modules/ingest/index.ts'
import {
  BATCH_PRESET_AC11_TEXT,
  BATCH_PRESET_AC12_TEXT,
} from './batch-state.ts'
import { BatchView } from './BatchView.tsx'
import type {
  BatchCommitPayload,
  BatchCommitReceipt,
  BatchTemplateHint,
  BatchUndoPayload,
} from './types.ts'

export type BatchHarnessEventLog = {
  commits: BatchCommitPayload[]
  undos: BatchUndoPayload[]
  lastReceipt: BatchCommitReceipt | null
}

export type MountBatchHarnessOptions = {
  preset?: 'ac11-six-groups' | 'ac12-three-rows' | 'empty'
  initialText?: string
  initialFormat?: TableFormat
  initialRowKind?: RowKind
  templateHint?: BatchTemplateHint
  readOnly?: boolean
  offline?: boolean
  contextKey?: string
  plannedToExecutionMode?: boolean
  readingContinuation?: boolean
  failNextCommit?: boolean
  failNextUndo?: boolean
}

export type BatchHarnessHandle = {
  unmount(): void
  getLog(): BatchHarnessEventLog
  update(next: Partial<MountBatchHarnessOptions>): void
}

type InternalHarnessState = {
  preset: 'ac11-six-groups' | 'ac12-three-rows' | 'empty'
  initialText: string
  initialFormat: TableFormat
  initialRowKind: RowKind | undefined
  templateHint: BatchTemplateHint | undefined
  readOnly: boolean
  offline: boolean
  contextKey: string
  plannedToExecutionMode: boolean
  readingContinuation: boolean
  failNextCommit: boolean
  failNextUndo: boolean
}

function resolvePresetText(preset: 'ac11-six-groups' | 'ac12-three-rows' | 'empty'): string {
  if (preset === 'ac11-six-groups') return BATCH_PRESET_AC11_TEXT
  if (preset === 'ac12-three-rows') return BATCH_PRESET_AC12_TEXT
  return ''
}

// Dev / Playwright mount harness strictly inside web/src/views/batch/.
// Zero network requests; never imported by web/src/main.tsx or bundled into production.
export function mountBatchViewHarness(
  container: HTMLElement,
  options: MountBatchHarnessOptions = {},
): BatchHarnessHandle {
  const initialPreset = options.preset ?? 'ac11-six-groups'
  let commitCounter = 0
  let presetSwitchCounter = 0

  const log: BatchHarnessEventLog = {
    commits: [],
    undos: [],
    lastReceipt: null,
  }

  let currentState: InternalHarnessState = {
    preset: initialPreset,
    initialText: options.initialText ?? resolvePresetText(initialPreset),
    initialFormat: options.initialFormat ?? 'tsv',
    initialRowKind: options.initialRowKind,
    templateHint: options.templateHint,
    readOnly: options.readOnly ?? false,
    offline: options.offline ?? false,
    contextKey: options.contextKey ?? `batch-harness-${initialPreset}-0`,
    plannedToExecutionMode: options.plannedToExecutionMode ?? false,
    readingContinuation: options.readingContinuation ?? false,
    failNextCommit: options.failNextCommit ?? false,
    failNextUndo: options.failNextUndo ?? false,
  }

  let pushStateToReact: ((next: InternalHarnessState) => void) | null = null

  function updateState(next: Partial<MountBatchHarnessOptions>) {
    const nextPreset = next.preset ?? currentState.preset
    const presetChanged = next.preset !== undefined && next.preset !== currentState.preset
    const textChanged = next.initialText !== undefined && next.initialText !== currentState.initialText
    const formatChanged =
      next.initialFormat !== undefined && next.initialFormat !== currentState.initialFormat

    const nextInitialText =
      next.initialText !== undefined
        ? next.initialText
        : presetChanged
          ? resolvePresetText(nextPreset)
          : currentState.initialText

    const nextInitialFormat =
      next.initialFormat !== undefined
        ? next.initialFormat
        : presetChanged
          ? 'tsv'
          : currentState.initialFormat

    let nextContextKey = currentState.contextKey
    if (next.contextKey !== undefined) {
      nextContextKey = next.contextKey
    } else if (presetChanged || textChanged || formatChanged) {
      presetSwitchCounter += 1
      nextContextKey = `batch-harness-${nextPreset}-${presetSwitchCounter}`
    }

    currentState = {
      preset: nextPreset,
      initialText: nextInitialText,
      initialFormat: nextInitialFormat,
      initialRowKind:
        'initialRowKind' in next ? next.initialRowKind : currentState.initialRowKind,
      templateHint: 'templateHint' in next ? next.templateHint : currentState.templateHint,
      readOnly: next.readOnly ?? currentState.readOnly,
      offline: next.offline ?? currentState.offline,
      contextKey: nextContextKey,
      plannedToExecutionMode:
        next.plannedToExecutionMode ?? currentState.plannedToExecutionMode,
      readingContinuation:
        next.readingContinuation ?? currentState.readingContinuation,
      failNextCommit: next.failNextCommit ?? currentState.failNextCommit,
      failNextUndo: next.failNextUndo ?? currentState.failNextUndo,
    }
    pushStateToReact?.(currentState)
  }

  function Harness() {
    const [state, setReactState] = useState<InternalHarnessState>(currentState)
    const [status, setStatus] = useState('ready')

    useEffect(() => {
      pushStateToReact = setReactState
      return () => {
        if (pushStateToReact === setReactState) {
          pushStateToReact = null
        }
      }
    }, [])

    return createElement(
      'main',
      {
        lang: 'zh-CN',
        style: { padding: '12px', maxWidth: '1080px', margin: '0 auto' },
      },
      createElement(BatchView, {
        contextKey: state.contextKey,
        initialText: state.initialText,
        initialFormat: state.initialFormat,
        initialRowKind: state.initialRowKind,
        templateHint: state.templateHint,
        readOnly: state.readOnly,
        offline: state.offline,
        plannedToExecutionMode: state.plannedToExecutionMode,
        readingContinuation: state.readingContinuation,
        onCommitBatch: async (payload) => {
          log.commits.push(payload)
          if (currentState.failNextCommit) {
            currentState = { ...currentState, failNextCommit: false }
            pushStateToReact?.(currentState)
            setStatus(`commit-failed:${payload.clientOperationId}`)
            throw { code: 'NETWORK_INTERRUPTED' }
          }
          commitCounter += 1
          const receipt: BatchCommitReceipt = {
            batchCommitId: `batch-commit-${commitCounter}`,
            revisionId: `rev-batch-${commitCounter}`,
            batchId: payload.batchId,
            clientOperationId: payload.clientOperationId,
            rowKind: payload.rowKind,
            committedRowNumbers: [...payload.selectedRowNumbers],
            skippedInvalidCount: payload.expectedCounts.skippedInvalidRows,
            expectedCounts: payload.expectedCounts,
            committedAt: '2026-12-24T10:30:00Z',
          }
          log.lastReceipt = receipt
          setStatus(`committed:${receipt.batchCommitId}:${receipt.committedRowNumbers.length}`)
          return receipt
        },
        onUndoBatch: async (payload) => {
          log.undos.push(payload)
          if (currentState.failNextUndo) {
            currentState = { ...currentState, failNextUndo: false }
            pushStateToReact?.(currentState)
            setStatus(`undo-failed:${payload.batchCommitId}`)
            throw { code: 'TEMPORARY_FAILURE' }
          }
          log.lastReceipt = null
          setStatus(`undone:${payload.batchCommitId}`)
        },
      }),
      createElement('output', { 'data-testid': 'batch-harness-status' }, status),
    )
  }

  const root: Root = createRoot(container)
  root.render(createElement(StrictMode, null, createElement(Harness)))

  return {
    unmount: () => {
      pushStateToReact = null
      root.unmount()
    },
    getLog: () => ({
      commits: [...log.commits],
      undos: [...log.undos],
      lastReceipt: log.lastReceipt,
    }),
    update: updateState,
  }
}
