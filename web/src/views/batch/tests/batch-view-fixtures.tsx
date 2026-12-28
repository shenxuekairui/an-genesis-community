import { StrictMode } from 'react'
import { render, screen } from '@testing-library/react'
import { BatchView, type BatchCommitPayload, type BatchCommitReceipt, type BatchViewProps } from '../index.ts'

export function renderStrict(props: BatchViewProps) {
  return render(
    <StrictMode>
      <BatchView {...props} />
    </StrictMode>,
  )
}

export function getInput(testId: string): HTMLInputElement {
  return screen.getByTestId(testId) as HTMLInputElement
}

export function getButton(testId: string): HTMLButtonElement {
  return screen.getByTestId(testId) as HTMLButtonElement
}

export function getSelect(testId: string): HTMLSelectElement {
  return screen.getByTestId(testId) as HTMLSelectElement
}

export function getTextArea(testId: string): HTMLTextAreaElement {
  return screen.getByTestId(testId) as HTMLTextAreaElement
}

export function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export function makeReceipt(
  payload: BatchCommitPayload,
  seq: number,
): BatchCommitReceipt {
  return {
    batchCommitId: `commit-${seq}`,
    revisionId: `rev-${seq}`,
    batchId: payload.batchId,
    clientOperationId: payload.clientOperationId,
    rowKind: payload.rowKind,
    committedRowNumbers: [...payload.selectedRowNumbers],
    skippedInvalidCount: payload.expectedCounts.skippedInvalidRows,
    expectedCounts: payload.expectedCounts,
    committedAt: '2026-12-24T10:30:00Z',
  }
}
