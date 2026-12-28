// @vitest-environment jsdom
import { StrictMode, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { mountBatchViewHarness } from './harness.ts'
import {
  BatchView,
  READING_CONTINUATION_DESCRIPTION,
  ROW_KIND_OPTIONS,
  buildBatchCommitPlan,
  cloneBatchCommitPayload,
  evaluateRawTable,
  formatRowIntentSummary,
  validateAndSnapshotBatchCommitReceipt,
  type BatchCommitPayload,
  type BatchCommitReceipt,
  type BatchUndoPayload,
} from './index.ts'
import {
  createDeferred, getButton, getInput, getTextArea, makeReceipt, renderStrict,
} from './tests/batch-view-fixtures.tsx'

afterEach(() => {
  cleanup()
})

// These adapters record the call immediately, before React has applied the
// receipt or refusal. Flush that transition before the next user action.
// Deliberate in-flight, double-click and late-reply tests keep their own timing.
async function settleClick(control: HTMLElement) {
  await act(async () => { fireEvent.click(control) })
}

describe('REQ-B03-01: readingContinuation compatibility maintenance', () => {
  const READING_TWO_VALID_ONE_INVALID_TSV = '编号\t产率读数\nR-01\t10\nR-02\nR-03\t30'
  const READING_REPAIRED_TSV = '编号\t产率读数\nR-01\t10\nR-02\t20\nR-03\t30'
  const READING_TWO_VALID_TWO_INVALID_TSV = '编号\t产率读数\nR-01\t10\nR-02\nR-03\t30\nR-04'
  const READING_FOUR_VALID_TSV = '编号\t产率读数\nR-01\t10\nR-02\t20\nR-03\t30\nR-04\t40'
  const DEFAULT_READING_DESC =
    ROW_KIND_OPTIONS.find((opt) => opt.value === 'reading')?.description ?? ''
  const CLOSED_PAYLOAD_KEYS = [
    'batchId',
    'clientOperationId',
    'expectedCounts',
    'explicitClears',
    'rowKind',
    'rows',
    'selectedRowNumbers',
  ]

  test('1. Pure helpers: buildBatchCommitPlan, formatRowIntentSummary, and validateAndSnapshotBatchCommitReceipt enforce readingContinuation exact counts & closed schema', () => {
    // formatRowIntentSummary never hardcodes "1 次运行" when addedRuns === 0
    expect(
      formatRowIntentSummary('reading', {
        totalDataRows: 3,
        validRows: 2,
        invalidRows: 1,
        selectedValidRows: 2,
        skippedInvalidRows: 1,
        addedRuns: 1,
        addedSamples: 0,
        addedReadings: 2,
      }),
    ).toBe('1 次运行（含 2 条读数）（新增运行 1、样品 0、读数 2）')

    const contOneSummary = formatRowIntentSummary('reading', {
      totalDataRows: 3,
      validRows: 3,
      invalidRows: 0,
      selectedValidRows: 1,
      skippedInvalidRows: 0,
      addedRuns: 0,
      addedSamples: 0,
      addedReadings: 1,
    })
    expect(contOneSummary).toBe('原运行补交 1 条读数（0 次新增运行）（新增运行 0、样品 0、读数 1）')
    expect(contOneSummary).not.toContain('1 次运行')

    expect(
      formatRowIntentSummary('reading', {
        totalDataRows: 3,
        validRows: 3,
        invalidRows: 0,
        selectedValidRows: 0,
        skippedInvalidRows: 0,
        addedRuns: 0,
        addedSamples: 0,
        addedReadings: 0,
      }),
    ).toBe('0 次运行（0 条读数）（新增运行 0、样品 0、读数 0）')

    // buildBatchCommitPlan backward compatibility & 10th param readingContinuation
    const evalRepaired = evaluateRawTable(READING_FOUR_VALID_TSV, 'tsv')
    const defaultPlan = buildBatchCommitPlan(
      evalRepaired.parsed,
      'reading',
      new Set([3]),
      new Set([2, 4]),
      new Set(),
      new Set(),
      false,
      new Set(),
    )
    expect(defaultPlan.submittablePlan.counts).toMatchObject({
      selectedValidRows: 1,
      addedRuns: 1,
      addedSamples: 0,
      addedReadings: 1,
    })

    const falsePlan = buildBatchCommitPlan(
      evalRepaired.parsed,
      'reading',
      new Set([3]),
      new Set([2, 4]),
      new Set(),
      new Set(),
      false,
      new Set(),
      undefined,
      false,
    )
    expect(falsePlan.submittablePlan.counts.addedRuns).toBe(1)

    // No committed rows -> cannot inherit even when readingContinuation=true
    const emptyCommittedPlan = buildBatchCommitPlan(
      evalRepaired.parsed,
      'reading',
      new Set([2, 4]),
      new Set(),
      new Set(),
      new Set(),
      false,
      new Set(),
      undefined,
      true,
    )
    expect(emptyCommittedPlan.submittablePlan.counts).toMatchObject({
      selectedValidRows: 2,
      addedRuns: 1,
      addedSamples: 0,
      addedReadings: 2,
    })

    // Committed rows present + reading + readingContinuation=true -> addedRuns=0, addedReadings=this commit only
    const contSinglePlan = buildBatchCommitPlan(
      evalRepaired.parsed,
      'reading',
      new Set([3]),
      new Set([2, 4]),
      new Set(),
      new Set(),
      false,
      new Set(),
      undefined,
      true,
    )
    expect(contSinglePlan.submittablePlan.counts).toMatchObject({
      selectedValidRows: 1,
      addedRuns: 0,
      addedSamples: 0,
      addedReadings: 1,
    })
    expect(contSinglePlan.fingerprint).not.toBe(falsePlan.fingerprint)

    const contMultiPlan = buildBatchCommitPlan(
      evalRepaired.parsed,
      'reading',
      new Set([3, 5]),
      new Set([2, 4]),
      new Set(),
      new Set(),
      false,
      new Set(),
      undefined,
      true,
    )
    expect(contMultiPlan.submittablePlan.counts).toMatchObject({
      selectedValidRows: 2,
      addedRuns: 0,
      addedSamples: 0,
      addedReadings: 2,
    })

    // run and sample never inherit readingContinuation
    const runPlan = buildBatchCommitPlan(
      evalRepaired.parsed,
      'run',
      new Set([3, 5]),
      new Set([2, 4]),
      new Set(),
      new Set(),
      false,
      new Set(),
      undefined,
      true,
    )
    expect(runPlan.submittablePlan.counts).toMatchObject({
      addedRuns: 2,
      addedSamples: 0,
      addedReadings: 0,
    })
    const samplePlan = buildBatchCommitPlan(
      evalRepaired.parsed,
      'sample',
      new Set([3, 5]),
      new Set([2, 4]),
      new Set(),
      new Set(),
      false,
      new Set(),
      undefined,
      true,
    )
    expect(samplePlan.submittablePlan.counts).toMatchObject({
      addedRuns: 0,
      addedSamples: 2,
      addedReadings: 0,
    })

    // validateAndSnapshotBatchCommitReceipt exact 8-count matching for addedRuns: 0 vs 1, -0, cumulative, 2-read getter
    const contPayload: BatchCommitPayload = {
      batchId: 'batch-cont',
      clientOperationId: 'op-cont',
      rowKind: 'reading',
      selectedRowNumbers: [3],
      rows: contSinglePlan.rows,
      expectedCounts: contSinglePlan.submittablePlan.counts,
      explicitClears: [],
    }
    const validContReceipt = makeReceipt(contPayload, 2)
    const snapshot = validateAndSnapshotBatchCommitReceipt(validContReceipt, contPayload, [])
    expect(snapshot).not.toBeNull()
    expect(snapshot?.expectedCounts.addedRuns).toBe(0)
    expect(snapshot?.expectedCounts.addedReadings).toBe(1)

    expect(
      validateAndSnapshotBatchCommitReceipt(
        { ...validContReceipt, expectedCounts: { ...contPayload.expectedCounts, addedRuns: 1 } },
        contPayload,
        [],
      ),
    ).toBeNull()
    expect(
      validateAndSnapshotBatchCommitReceipt(
        {
          ...validContReceipt,
          expectedCounts: { ...contPayload.expectedCounts, addedReadings: 3 },
        },
        contPayload,
        [],
      ),
    ).toBeNull()
    expect(
      validateAndSnapshotBatchCommitReceipt(
        { ...validContReceipt, expectedCounts: { ...contPayload.expectedCounts, addedRuns: -0 } },
        contPayload,
        [],
      ),
    ).toBeNull()

    let getterReads = 0
    const mutatingCounts = { ...contPayload.expectedCounts }
    Object.defineProperty(mutatingCounts, 'addedRuns', {
      enumerable: true,
      get() {
        getterReads += 1
        return getterReads === 1 ? 0 : 1
      },
    })
    expect(
      validateAndSnapshotBatchCommitReceipt(
        { ...validContReceipt, expectedCounts: mutatingCounts },
        contPayload,
        [],
      ),
    ).toBeNull()

    const initialPayload: BatchCommitPayload = {
      batchId: 'batch-init',
      clientOperationId: 'op-init',
      rowKind: 'reading',
      selectedRowNumbers: [2, 4],
      rows: emptyCommittedPlan.rows,
      expectedCounts: emptyCommittedPlan.submittablePlan.counts,
      explicitClears: [],
    }
    expect(
      validateAndSnapshotBatchCommitReceipt(
        {
          ...makeReceipt(initialPayload, 1),
          expectedCounts: { ...initialPayload.expectedCounts, addedRuns: 0 },
        },
        initialPayload,
        [],
      ),
    ).toBeNull()
  })

  test('2. 首交两行 + 修正补交: default stays addedRuns=1; readingContinuation=true (from mount or toggled) uses addedRuns=0 across inline/raw/multi-row repair and never writes 1 for 0', async () => {
    // Case A: default (omitted / false) stays backward-compatible (addedRuns: 1 on Commit 2)
    for (const propValue of [undefined, false] as const) {
      const commits: BatchCommitPayload[] = []
      const rendered = renderStrict({
        initialText: READING_TWO_VALID_ONE_INVALID_TSV,
        initialFormat: 'tsv',
        initialRowKind: 'reading',
        ...(propValue !== undefined ? { readingContinuation: propValue } : {}),
        onCommitBatch: vi.fn(async (payload) => {
          commits.push(cloneBatchCommitPayload(payload))
          return makeReceipt(payload, commits.length)
        }),
      })
      try {
        await settleClick(getButton('batch-commit-btn'))
        await waitFor(() => expect(commits).toHaveLength(1))
        expect(commits[0]!.selectedRowNumbers).toEqual([2, 4])
        expect(commits[0]!.expectedCounts).toMatchObject({ addedRuns: 1, addedReadings: 2 })
        expect(screen.getByText(DEFAULT_READING_DESC)).toBeTruthy()
        expect(screen.queryByText(READING_CONTINUATION_DESCRIPTION)).toBeNull()

        fireEvent.click(getButton('batch-fix-row-btn-3'))
        fireEvent.change(getTextArea('batch-fix-row-input-3'), { target: { value: 'R-02\t20' } })
        fireEvent.click(getButton('batch-fix-row-apply-3'))

        expect(screen.getByTestId('batch-intent-summary').textContent).toContain(
          '1 次运行（含 1 条读数）（新增运行 1、样品 0、读数 1）',
        )
        await settleClick(getButton('batch-commit-btn'))
        await waitFor(() => expect(commits).toHaveLength(2))
        expect(commits[1]!.selectedRowNumbers).toEqual([3])
        expect(commits[1]!.expectedCounts).toMatchObject({ addedRuns: 1, addedReadings: 1 })
        expect(screen.getByTestId('batch-commit-summary').textContent).toContain(
          '1 次运行（含 1 条读数）（新增运行 1、样品 0、读数 1）',
        )
      } finally {
        rendered.unmount()
      }
    }

    // Case B: readingContinuation=true from mount + inline repair (batch-fix-row-btn-3)
    const inlineCommits: BatchCommitPayload[] = []
    const inlineRender = renderStrict({
      initialText: READING_TWO_VALID_ONE_INVALID_TSV,
      initialFormat: 'tsv',
      initialRowKind: 'reading',
      readingContinuation: true,
      onCommitBatch: vi.fn(async (payload) => {
        inlineCommits.push(cloneBatchCommitPayload(payload))
        return makeReceipt(payload, inlineCommits.length)
      }),
    })
    try {
      // Before Commit 1: no committed rows -> default description & addedRuns=1
      expect(screen.getByText(DEFAULT_READING_DESC)).toBeTruthy()
      expect(screen.getByTestId('batch-intent-summary').textContent).toContain(
        '1 次运行（含 2 条读数）（新增运行 1、样品 0、读数 2）',
      )

      await settleClick(getButton('batch-commit-btn'))
      await waitFor(() => expect(inlineCommits).toHaveLength(1))
      expect(inlineCommits[0]!.selectedRowNumbers).toEqual([2, 4])
      expect(inlineCommits[0]!.expectedCounts).toMatchObject({
        totalDataRows: 3,
        validRows: 2,
        invalidRows: 1,
        selectedValidRows: 2,
        skippedInvalidRows: 1,
        addedRuns: 1,
        addedSamples: 0,
        addedReadings: 2,
      })
      expect(Object.keys(inlineCommits[0]!).sort()).toEqual(CLOSED_PAYLOAD_KEYS)
      expect(screen.getByText(READING_CONTINUATION_DESCRIPTION)).toBeTruthy()

      // Inline repair Row 3
      fireEvent.click(getButton('batch-fix-row-btn-3'))
      fireEvent.change(getTextArea('batch-fix-row-input-3'), { target: { value: 'R-02\t20' } })
      fireEvent.click(getButton('batch-fix-row-apply-3'))

      const intentSummary = screen.getByTestId('batch-intent-summary').textContent ?? ''
      expect(intentSummary).toContain(
        '原运行补交 1 条读数（0 次新增运行）（新增运行 0、样品 0、读数 1）',
      )
      expect(intentSummary).not.toContain('1 次运行')

      await settleClick(getButton('batch-commit-btn'))
      await waitFor(() => expect(inlineCommits).toHaveLength(2))
      expect(inlineCommits[1]!.selectedRowNumbers).toEqual([3])
      expect(inlineCommits[1]!.batchId).not.toBe(inlineCommits[0]!.batchId)
      expect(inlineCommits[1]!.clientOperationId).not.toBe(inlineCommits[0]!.clientOperationId)
      expect(inlineCommits[1]!.expectedCounts).toMatchObject({
        totalDataRows: 3,
        validRows: 3,
        invalidRows: 0,
        selectedValidRows: 1,
        skippedInvalidRows: 0,
        addedRuns: 0,
        addedSamples: 0,
        addedReadings: 1,
      })
      expect(Object.keys(inlineCommits[1]!).sort()).toEqual(CLOSED_PAYLOAD_KEYS)

      const commitSummary = screen.getByTestId('batch-commit-summary').textContent ?? ''
      expect(commitSummary).toContain(
        '原运行补交 1 条读数（0 次新增运行）（新增运行 0、样品 0、读数 1）',
      )
      expect(commitSummary).not.toContain('1 次运行')
    } finally {
      inlineRender.unmount()
    }

    // Case C: readingContinuation toggled false -> true AFTER Commit 1 + raw textarea multi-row repair [3, 5]
    const rawCommits: BatchCommitPayload[] = []
    const onCommitRaw = vi.fn(async (payload: BatchCommitPayload) => {
      rawCommits.push(cloneBatchCommitPayload(payload))
      return makeReceipt(payload, rawCommits.length)
    })
    const rawRender = renderStrict({
      initialText: READING_TWO_VALID_TWO_INVALID_TSV,
      initialFormat: 'tsv',
      initialRowKind: 'reading',
      readingContinuation: false,
      onCommitBatch: onCommitRaw,
    })
    try {
      await settleClick(getButton('batch-commit-btn'))
      await waitFor(() => expect(rawCommits).toHaveLength(1))
      expect(rawCommits[0]!.selectedRowNumbers).toEqual([2, 4])
      expect(rawCommits[0]!.expectedCounts).toMatchObject({ addedRuns: 1, addedReadings: 2 })

      // Host flips readingContinuation false -> true after Commit 1
      rawRender.rerender(
        <StrictMode>
          <BatchView
            initialText={READING_TWO_VALID_TWO_INVALID_TSV}
            initialFormat="tsv"
            initialRowKind="reading"
            readingContinuation={true}
            onCommitBatch={onCommitRaw}
          />
        </StrictMode>,
      )
      expect(screen.getByText(READING_CONTINUATION_DESCRIPTION)).toBeTruthy()

      // Raw textarea fixes BOTH Row 3 and Row 5 -> addedRuns=0, addedReadings=2 (this commit only!)
      fireEvent.change(getTextArea('batch-paste-input'), {
        target: { value: READING_FOUR_VALID_TSV },
      })
      const multiPreview = screen.getByTestId('batch-intent-summary').textContent ?? ''
      expect(multiPreview).toContain(
        '原运行补交 2 条读数（0 次新增运行）（新增运行 0、样品 0、读数 2）',
      )
      expect(multiPreview).not.toContain('1 次运行')

      await settleClick(getButton('batch-commit-btn'))
      await waitFor(() => expect(rawCommits).toHaveLength(2))
      expect(rawCommits[1]!.selectedRowNumbers).toEqual([3, 5])
      expect(rawCommits[1]!.expectedCounts).toMatchObject({
        selectedValidRows: 2,
        addedRuns: 0,
        addedSamples: 0,
        addedReadings: 2,
      })
      const multiReceiptText = screen.getByTestId('batch-commit-summary').textContent ?? ''
      expect(multiReceiptText).toContain(
        '原运行补交 2 条读数（0 次新增运行）（新增运行 0、样品 0、读数 2）',
      )
      expect(multiReceiptText).not.toContain('1 次运行')
    } finally {
      rawRender.unmount()
    }

    // Harness smoke check: mountBatchViewHarness forwards readingContinuation option & update()
    const container = document.createElement('div')
    document.body.appendChild(container)
    // Flush StrictMode's initial effect cleanup before dispatching the first
    // request. A visible DOM alone can precede the cleanup and remount.
    let handle!: ReturnType<typeof mountBatchViewHarness>
    await act(async () => {
      handle = mountBatchViewHarness(container, {
        preset: 'empty',
        initialText: READING_TWO_VALID_ONE_INVALID_TSV,
        initialRowKind: 'reading',
        readingContinuation: true,
      })
    })
    try {
      await waitFor(() => expect(within(container).getByTestId('batch-view-root')).toBeTruthy())
      await settleClick(within(container).getByTestId('batch-commit-btn'))
      await waitFor(() => expect(handle.getLog().commits).toHaveLength(1))
      expect(handle.getLog().commits[0]!.expectedCounts.addedRuns).toBe(1)

      fireEvent.change(within(container).getByTestId('batch-paste-input'), {
        target: { value: READING_REPAIRED_TSV },
      })
      await settleClick(within(container).getByTestId('batch-commit-btn'))
      await waitFor(() => expect(handle.getLog().commits).toHaveLength(2))
      expect(handle.getLog().commits[1]!.expectedCounts).toMatchObject({
        addedRuns: 0,
        addedReadings: 1,
      })
    } finally {
      await act(async () => {
        handle.unmount()
      })
      container.remove()
    }
  })

  test('3. 无已交行 / 新批次 / 切换意图负例: fresh mount, full vs partial undo, new batch after alter, reading->run/sample, and run/sample->reading never falsely inherit run', async () => {
    // Part A: Partial undo keeps continuation (addedRuns=0), full undo resets to addedRuns=1
    const undoCommits: BatchCommitPayload[] = []
    const undos: BatchUndoPayload[] = []
    const undoRender = renderStrict({
      initialText: READING_TWO_VALID_ONE_INVALID_TSV,
      initialFormat: 'tsv',
      initialRowKind: 'reading',
      readingContinuation: true,
      onCommitBatch: vi.fn(async (payload) => {
        undoCommits.push(cloneBatchCommitPayload(payload))
        return makeReceipt(payload, undoCommits.length)
      }),
      onUndoBatch: vi.fn(async (payload) => {
        undos.push(payload)
      }),
    })
    try {
      // Fresh mount -> Commit 1 [2, 4] has addedRuns=1
      await settleClick(getButton('batch-commit-btn'))
      await waitFor(() => expect(undoCommits).toHaveLength(1))
      expect(undoCommits[0]!.expectedCounts).toMatchObject({ addedRuns: 1, addedReadings: 2 })

      // Repair Row 3 & Commit 2 [3] -> addedRuns=0
      fireEvent.change(getTextArea('batch-paste-input'), {
        target: { value: READING_REPAIRED_TSV },
      })
      await settleClick(getButton('batch-commit-btn'))
      await waitFor(() => expect(undoCommits).toHaveLength(2))
      expect(undoCommits[1]!.expectedCounts).toMatchObject({ addedRuns: 0, addedReadings: 1 })

      // Partial undo (undoes Commit 2 only; Commit 1 [2, 4] remains committed) -> Row 3 stays addedRuns=0!
      fireEvent.click(getButton('batch-undo-btn'))
      await settleClick(getButton('batch-undo-confirm-btn'))
      await waitFor(() => expect(undos).toHaveLength(1))
      expect(screen.getByText(READING_CONTINUATION_DESCRIPTION)).toBeTruthy()
      expect(screen.getByTestId('batch-intent-summary').textContent).toContain(
        '原运行补交 1 条读数（0 次新增运行）（新增运行 0、样品 0、读数 1）',
      )

      // Full undo (undo Commit 1 as well -> 0 committed rows) -> reverts to addedRuns=1!
      fireEvent.click(getButton('batch-undo-btn'))
      await settleClick(getButton('batch-undo-confirm-btn'))
      await waitFor(() => expect(undos).toHaveLength(2))
      expect(screen.getByText(DEFAULT_READING_DESC)).toBeTruthy()
      expect(screen.getByTestId('batch-intent-summary').textContent).toContain(
        '1 次运行（含 3 条读数）（新增运行 1、样品 0、读数 3）',
      )
      await settleClick(getButton('batch-commit-btn'))
      await waitFor(() => expect(undoCommits).toHaveLength(3))
      expect(undoCommits[2]!.selectedRowNumbers).toEqual([2, 3, 4])
      expect(undoCommits[2]!.expectedCounts).toMatchObject({ addedRuns: 1, addedReadings: 3 })
    } finally {
      undoRender.unmount()
    }

    // Part B: Altering committed row + clicking 另开新批次 resets continuation to addedRuns=1
    const newBatchCommits: BatchCommitPayload[] = []
    const newBatchRender = renderStrict({
      initialText: READING_TWO_VALID_ONE_INVALID_TSV,
      initialFormat: 'tsv',
      initialRowKind: 'reading',
      readingContinuation: true,
      onCommitBatch: vi.fn(async (payload) => {
        newBatchCommits.push(cloneBatchCommitPayload(payload))
        return makeReceipt(payload, newBatchCommits.length)
      }),
    })
    try {
      await settleClick(getButton('batch-commit-btn'))
      await waitFor(() => expect(newBatchCommits).toHaveLength(1))
      expect(screen.getByText(READING_CONTINUATION_DESCRIPTION)).toBeTruthy()

      // Alter committed Row 2 -> guard banner blocks commit & continuation deactivates
      fireEvent.change(getTextArea('batch-paste-input'), {
        target: { value: '编号\t产率读数\nR-01-改\t99\nR-02\t20\nR-03\t30' },
      })
      expect(screen.getByTestId('batch-new-batch-guard-banner')).toBeTruthy()
      expect(getButton('batch-commit-btn').disabled).toBe(true)
      expect(screen.getByText(DEFAULT_READING_DESC)).toBeTruthy()

      // Explicit 另开新批次 -> fresh batch MUST create addedRuns=1
      fireEvent.click(getButton('batch-new-batch-btn'))
      expect(screen.queryByTestId('batch-new-batch-guard-banner')).toBeNull()
      expect(screen.getByTestId('batch-intent-summary').textContent).toContain(
        '1 次运行（含 3 条读数）（新增运行 1、样品 0、读数 3）',
      )
      await settleClick(getButton('batch-commit-btn'))
      await waitFor(() => expect(newBatchCommits).toHaveLength(2))
      expect(newBatchCommits[1]!.selectedRowNumbers).toEqual([2, 3, 4])
      expect(newBatchCommits[1]!.expectedCounts).toMatchObject({ addedRuns: 1, addedReadings: 3 })
    } finally {
      newBatchRender.unmount()
    }

    // Part C: Switching reading -> run and reading -> sample after Commit 1 uses target intent counts
    for (const targetKind of ['run', 'sample'] as const) {
      const switchCommits: BatchCommitPayload[] = []
      const switchRender = renderStrict({
        initialText: READING_TWO_VALID_TWO_INVALID_TSV,
        initialFormat: 'tsv',
        initialRowKind: 'reading',
        readingContinuation: true,
        onCommitBatch: vi.fn(async (payload) => {
          switchCommits.push(cloneBatchCommitPayload(payload))
          return makeReceipt(payload, switchCommits.length)
        }),
      })
      try {
        await settleClick(getButton('batch-commit-btn'))
        await waitFor(() => expect(switchCommits).toHaveLength(1))
        fireEvent.change(getTextArea('batch-paste-input'), {
          target: { value: READING_FOUR_VALID_TSV },
        })
        fireEvent.click(getInput(`batch-row-kind-${targetKind}`))
        await settleClick(getButton('batch-commit-btn'))
        await waitFor(() => expect(switchCommits).toHaveLength(2))
        expect(switchCommits[1]!.rowKind).toBe(targetKind)
        expect(switchCommits[1]!.selectedRowNumbers).toEqual([3, 5])
        if (targetKind === 'run') {
          expect(switchCommits[1]!.expectedCounts).toMatchObject({
            addedRuns: 2,
            addedSamples: 0,
            addedReadings: 0,
          })
        } else {
          expect(switchCommits[1]!.expectedCounts).toMatchObject({
            addedRuns: 0,
            addedSamples: 2,
            addedReadings: 0,
          })
        }
      } finally {
        switchRender.unmount()
      }
    }

    // Part D: Committing run or sample first, then switching to reading -> CANNOT inherit run (addedRuns=1!)
    for (const firstKind of ['run', 'sample'] as const) {
      const priorCommits: BatchCommitPayload[] = []
      const priorRender = renderStrict({
        initialText: READING_TWO_VALID_ONE_INVALID_TSV,
        initialFormat: 'tsv',
        initialRowKind: firstKind,
        readingContinuation: true,
        onCommitBatch: vi.fn(async (payload) => {
          priorCommits.push(cloneBatchCommitPayload(payload))
          return makeReceipt(payload, priorCommits.length)
        }),
      })
      try {
        await settleClick(getButton('batch-commit-btn'))
        await waitFor(() => expect(priorCommits).toHaveLength(1))
        expect(priorCommits[0]!.rowKind).toBe(firstKind)

        fireEvent.change(getTextArea('batch-paste-input'), {
          target: { value: READING_REPAIRED_TSV },
        })
        fireEvent.click(getInput('batch-row-kind-reading'))

        expect(screen.getByText(DEFAULT_READING_DESC)).toBeTruthy()
        expect(screen.queryByText(READING_CONTINUATION_DESCRIPTION)).toBeNull()
        expect(screen.getByTestId('batch-intent-summary').textContent).toContain(
          '1 次运行（含 1 条读数）（新增运行 1、样品 0、读数 1）',
        )

        await settleClick(getButton('batch-commit-btn'))
        await waitFor(() => expect(priorCommits).toHaveLength(2))
        expect(priorCommits[1]!.rowKind).toBe('reading')
        expect(priorCommits[1]!.selectedRowNumbers).toEqual([3])
        expect(priorCommits[1]!.expectedCounts).toMatchObject({
          addedRuns: 1,
          addedSamples: 0,
          addedReadings: 1,
        })
      } finally {
        priorRender.unmount()
      }
    }
  })

  test('4. 重复确认: same-tick double-click deduplicates, uncertain lock freezes addedRuns=0 across prop flip and intent switch, and plannedToExecutionMode continuation retry preserves confirmExecutionRowNumbers', async () => {
    // Part A: Same-tick double-click during continuation Commit 2 fires onCommitBatch once
    const dblCommits: BatchCommitPayload[] = []
    const dblDeferred = createDeferred<BatchCommitReceipt>()
    const dblRender = renderStrict({
      initialText: READING_TWO_VALID_ONE_INVALID_TSV,
      initialFormat: 'tsv',
      initialRowKind: 'reading',
      readingContinuation: true,
      onCommitBatch: vi.fn((payload) => {
        dblCommits.push(cloneBatchCommitPayload(payload))
        if (dblCommits.length === 1) {
          return Promise.resolve(makeReceipt(payload, 1))
        }
        return dblDeferred.promise
      }),
    })
    try {
      await settleClick(getButton('batch-commit-btn'))
      await waitFor(() => expect(dblCommits).toHaveLength(1))
      fireEvent.change(getTextArea('batch-paste-input'), {
        target: { value: READING_REPAIRED_TSV },
      })

      const commitBtn = getButton('batch-commit-btn')
      fireEvent.click(commitBtn)
      fireEvent.click(commitBtn)
      expect(dblCommits).toHaveLength(2)
      expect(dblCommits[1]!.expectedCounts).toMatchObject({ addedRuns: 0, addedReadings: 1 })

      await act(async () => {
        dblDeferred.resolve(makeReceipt(dblCommits[1]!, 2))
        await Promise.resolve()
      })
      await waitFor(() => expect(getInput('batch-row-select-3').disabled).toBe(true))
    } finally {
      dblRender.unmount()
    }

    // Part B: Uncertain failure locks frozen addedRuns=0 payload; flipping readingContinuation true->false
    // or switching intent keeps batch-commit-btn disabled and retries exact frozen payload without turning 0 into 1
    const lockCommits: BatchCommitPayload[] = []
    let failSecond = true
    const onCommitLock = vi.fn(async (payload: BatchCommitPayload) => {
      lockCommits.push(cloneBatchCommitPayload(payload))
      if (lockCommits.length === 2 && failSecond) {
        failSecond = false
        throw new TypeError('Failed to fetch')
      }
      return makeReceipt(payload, lockCommits.length)
    })

    const lockRender = renderStrict({
      initialText: READING_TWO_VALID_ONE_INVALID_TSV,
      initialFormat: 'tsv',
      initialRowKind: 'reading',
      readingContinuation: true,
      onCommitBatch: onCommitLock,
    })
    try {
      await settleClick(getButton('batch-commit-btn'))
      await waitFor(() => expect(lockCommits).toHaveLength(1))

      fireEvent.change(getTextArea('batch-paste-input'), {
        target: { value: READING_REPAIRED_TSV },
      })
      await settleClick(getButton('batch-commit-btn'))
      await waitFor(() => expect(lockCommits).toHaveLength(2))
      expect(lockCommits[1]!.expectedCounts).toMatchObject({ addedRuns: 0, addedReadings: 1 })
      expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()

      // Switch rowKind -> normal commit disabled, uncertain banner stays locked
      fireEvent.click(getInput('batch-row-kind-run'))
      expect(getButton('batch-commit-btn').disabled).toBe(true)
      expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()

      // Switch back to reading AND flip readingContinuation true -> false:
      // fingerprint diverges (addedRuns 0 vs 1), so batch-commit-btn MUST stay disabled!
      fireEvent.click(getInput('batch-row-kind-reading'))
      lockRender.rerender(
        <StrictMode>
          <BatchView
            initialText={READING_TWO_VALID_ONE_INVALID_TSV}
            initialFormat="tsv"
            initialRowKind="reading"
            readingContinuation={false}
            onCommitBatch={onCommitLock}
          />
        </StrictMode>,
      )
      expect(getButton('batch-commit-btn').disabled).toBe(true)
      expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()

      // Retry dispatches the EXACT frozen addedRuns=0 payload with original batchId & clientOperationId
      await settleClick(getButton('batch-retry-uncertain-commit-btn'))
      await waitFor(() => expect(lockCommits).toHaveLength(3))
      expect(lockCommits[2]!.batchId).toBe(lockCommits[1]!.batchId)
      expect(lockCommits[2]!.clientOperationId).toBe(lockCommits[1]!.clientOperationId)
      expect(lockCommits[2]!.rowKind).toBe('reading')
      expect(lockCommits[2]!.selectedRowNumbers).toEqual([3])
      expect(lockCommits[2]!.expectedCounts).toMatchObject({ addedRuns: 0, addedReadings: 1 })

      // Receipt summary MUST display actual 0, NEVER 1, even though readingContinuation is now false
      const summaryAfterRetry = screen.getByTestId('batch-commit-summary').textContent ?? ''
      expect(summaryAfterRetry).toContain(
        '原运行补交 1 条读数（0 次新增运行）（新增运行 0、样品 0、读数 1）',
      )
      expect(summaryAfterRetry).not.toContain('1 次运行')
    } finally {
      lockRender.unmount()
    }

    // Part C: plannedToExecutionMode + readingContinuation frozen retry preserves confirmExecutionRowNumbers=[3]
    const execCommits: BatchCommitPayload[] = []
    let failExecSecond = true
    const execRender = renderStrict({
      initialText: READING_TWO_VALID_ONE_INVALID_TSV,
      initialFormat: 'tsv',
      initialRowKind: 'reading',
      plannedToExecutionMode: true,
      readingContinuation: true,
      onCommitBatch: vi.fn(async (payload) => {
        execCommits.push(cloneBatchCommitPayload(payload))
        if (execCommits.length === 2 && failExecSecond) {
          failExecSecond = false
          throw new TypeError('Failed to fetch')
        }
        return makeReceipt(payload, execCommits.length)
      }),
    })
    try {
      fireEvent.click(getInput('batch-row-confirm-exec-2'))
      fireEvent.click(getInput('batch-row-confirm-exec-4'))
      await settleClick(getButton('batch-commit-btn'))
      await waitFor(() => expect(execCommits).toHaveLength(1))
      expect(execCommits[0]!.expectedCounts).toMatchObject({ addedRuns: 1, addedReadings: 2 })
      expect(execCommits[0]!.confirmExecutionRowNumbers).toEqual([2, 4])

      fireEvent.change(getTextArea('batch-paste-input'), {
        target: { value: READING_REPAIRED_TSV },
      })
      expect(getButton('batch-commit-btn').disabled).toBe(true)
      fireEvent.click(getInput('batch-row-confirm-exec-3'))
      expect(getButton('batch-commit-btn').disabled).toBe(false)

      await settleClick(getButton('batch-commit-btn'))
      await waitFor(() => expect(execCommits).toHaveLength(2))
      expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()

      await settleClick(getButton('batch-retry-uncertain-commit-btn'))
      await waitFor(() => expect(execCommits).toHaveLength(3))
      expect(execCommits[2]!.batchId).toBe(execCommits[1]!.batchId)
      expect(execCommits[2]!.clientOperationId).toBe(execCommits[1]!.clientOperationId)
      expect(execCommits[2]!.confirmExecutionRowNumbers).toEqual([3])
      expect(execCommits[2]!.expectedCounts).toMatchObject({ addedRuns: 0, addedReadings: 1 })
      expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull()
    } finally {
      execRender.unmount()
    }
  })

  test('5. 错误计数: continuation Commit 2 rejects addedRuns=1, cumulative addedReadings=3, addedRuns=-0, and 2-read getter 0->1 while locking frozen retry; Commit 1 rejects addedRuns=0', async () => {
    // Part A: Commit 2 rejects bad receipts and keeps exact frozen key until valid 0/1 receipt returns
    const commits: BatchCommitPayload[] = []
    let commit2Attempt = 0
    const rendered = renderStrict({
      initialText: READING_TWO_VALID_ONE_INVALID_TSV,
      initialFormat: 'tsv',
      initialRowKind: 'reading',
      readingContinuation: true,
      onCommitBatch: vi.fn(async (payload) => {
        commits.push(cloneBatchCommitPayload(payload))
        if (commits.length === 1) {
          return makeReceipt(payload, 1)
        }
        commit2Attempt += 1
        if (commit2Attempt === 1) {
          return {
            ...makeReceipt(payload, 21),
            expectedCounts: { ...payload.expectedCounts, addedRuns: 1 },
          }
        }
        if (commit2Attempt === 2) {
          return {
            ...makeReceipt(payload, 22),
            expectedCounts: { ...payload.expectedCounts, addedReadings: 3 },
          }
        }
        if (commit2Attempt === 3) {
          return {
            ...makeReceipt(payload, 23),
            expectedCounts: { ...payload.expectedCounts, addedRuns: -0 },
          }
        }
        if (commit2Attempt === 4) {
          let reads = 0
          const trickyCounts = { ...payload.expectedCounts }
          Object.defineProperty(trickyCounts, 'addedRuns', {
            enumerable: true,
            get() {
              reads += 1
              return reads === 1 ? 0 : 1
            },
          })
          return {
            ...makeReceipt(payload, 24),
            expectedCounts: trickyCounts,
          }
        }
        return makeReceipt(payload, 25)
      }),
    })
    try {
      // Commit 1 succeeds ([2, 4], addedRuns=1, addedReadings=2)
      await settleClick(getButton('batch-commit-btn'))
      await waitFor(() => expect(commits).toHaveLength(1))

      // Repair Row 3 -> Commit 2 expects addedRuns=0, addedReadings=1
      fireEvent.change(getTextArea('batch-paste-input'), {
        target: { value: READING_REPAIRED_TSV },
      })

      // Attempts 1..4 all fail receipt validation and stay locked on the exact same frozen key
      for (let i = 1; i <= 4; i += 1) {
        if (i === 1) {
          await settleClick(getButton('batch-commit-btn'))
        } else {
          await settleClick(getButton('batch-retry-uncertain-commit-btn'))
        }
        await waitFor(() => expect(commits).toHaveLength(1 + i))
        expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()
        expect(getInput('batch-row-select-3').disabled).toBe(false)
      }

      // Attempt 5 returns exact 0/1 receipt -> unlocks & commits Row 3 with original key
      await settleClick(getButton('batch-retry-uncertain-commit-btn'))
      await waitFor(() => expect(commits).toHaveLength(6))

      const firstContOp = commits[1]!
      for (let idx = 2; idx < 6; idx += 1) {
        expect(commits[idx]!.batchId).toBe(firstContOp.batchId)
        expect(commits[idx]!.clientOperationId).toBe(firstContOp.clientOperationId)
        expect(commits[idx]!.expectedCounts).toMatchObject({ addedRuns: 0, addedReadings: 1 })
      }
      expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull()
      expect(getInput('batch-row-select-3').disabled).toBe(true)
      const finalSummary = screen.getByTestId('batch-commit-summary').textContent ?? ''
      expect(finalSummary).toContain('新增运行 0、样品 0、读数 1')
      expect(finalSummary).not.toContain('1 次运行')
    } finally {
      rendered.unmount()
    }

    // Part B: Commit 1 (addedRuns=1) rejects receipt with addedRuns=0
    const initCommits: BatchCommitPayload[] = []
    let failInitOnce = true
    const initRender = renderStrict({
      initialText: READING_TWO_VALID_ONE_INVALID_TSV,
      initialFormat: 'tsv',
      initialRowKind: 'reading',
      readingContinuation: true,
      onCommitBatch: vi.fn(async (payload) => {
        initCommits.push(cloneBatchCommitPayload(payload))
        if (failInitOnce) {
          failInitOnce = false
          return {
            ...makeReceipt(payload, 99),
            expectedCounts: { ...payload.expectedCounts, addedRuns: 0 },
          }
        }
        return makeReceipt(payload, 100)
      }),
    })
    try {
      await settleClick(getButton('batch-commit-btn'))
      await waitFor(() => expect(initCommits).toHaveLength(1))
      expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()
      expect(screen.queryByTestId('batch-commit-summary')).toBeNull()

      await settleClick(getButton('batch-retry-uncertain-commit-btn'))
      await waitFor(() => expect(initCommits).toHaveLength(2))
      expect(initCommits[1]!.clientOperationId).toBe(initCommits[0]!.clientOperationId)
      expect(initCommits[1]!.expectedCounts).toMatchObject({ addedRuns: 1, addedReadings: 2 })
      expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull()
      expect(screen.getByTestId('batch-commit-summary')).toBeTruthy()
    } finally {
      initRender.unmount()
    }
  })

  test('6. 换号 (contextKey): Account A in-flight & uncertain continuation Commit 2 resets on switch to Account B, late Account A response is ignored, and Account B first reading sends addedRuns=1', async () => {
    const acctACommit2Deferred = createDeferred<BatchCommitReceipt>()
    const commitsByAcct: { ctx: string; payload: BatchCommitPayload }[] = []

    function AccountHost() {
      const [ctx, setCtx] = useState<'acct-a' | 'acct-b' | 'acct-c'>('acct-a')
      return (
        <div>
          <button type="button" data-testid="switch-acct-b" onClick={() => setCtx('acct-b')}>
            切到账号B
          </button>
          <button type="button" data-testid="switch-acct-c" onClick={() => setCtx('acct-c')}>
            切到账号C
          </button>
          <BatchView
            contextKey={ctx}
            initialText={READING_TWO_VALID_ONE_INVALID_TSV}
            initialFormat="tsv"
            initialRowKind="reading"
            readingContinuation={true}
            onCommitBatch={(payload) => {
              const snap = cloneBatchCommitPayload(payload)
              commitsByAcct.push({ ctx, payload: snap })
              if (ctx === 'acct-a' && commitsByAcct.filter((c) => c.ctx === 'acct-a').length === 2) {
                return acctACommit2Deferred.promise
              }
              if (ctx === 'acct-b' && commitsByAcct.filter((c) => c.ctx === 'acct-b').length === 2) {
                return Promise.reject(new TypeError('Failed to fetch'))
              }
              return Promise.resolve(makeReceipt(snap, commitsByAcct.length))
            }}
          />
        </div>
      )
    }

    const hostRender = render(
      <StrictMode>
        <AccountHost />
      </StrictMode>,
    )
    try {
      // Account A: Commit 1 [2, 4] (addedRuns=1), repair Row 3, start in-flight continuation Commit 2 [3] (addedRuns=0)
      fireEvent.click(getButton('batch-commit-btn'))
      // The adapter records the dispatch synchronously. Wait for the UI to
      // settle the receipt before editing the next row or changing accounts.
      await screen.findByTestId('batch-commit-summary')
      expect(commitsByAcct).toHaveLength(1)
      expect(commitsByAcct[0]!.payload.expectedCounts).toMatchObject({ addedRuns: 1, addedReadings: 2 })

      fireEvent.change(getTextArea('batch-paste-input'), {
        target: { value: READING_REPAIRED_TSV },
      })
      fireEvent.click(getButton('batch-commit-btn'))
      expect(commitsByAcct).toHaveLength(2)
      expect(commitsByAcct[1]!.payload.expectedCounts).toMatchObject({ addedRuns: 0, addedReadings: 1 })

      // Switch to Account B while Account A's Commit 2 is still in-flight!
      fireEvent.click(screen.getByTestId('switch-acct-b'))
      expect(screen.queryByTestId('batch-commit-summary')).toBeNull()
      expect(screen.getByText(DEFAULT_READING_DESC)).toBeTruthy()
      expect(screen.getByTestId('batch-intent-summary').textContent).toContain(
        '1 次运行（含 2 条读数）（新增运行 1、样品 0、读数 2）',
      )

      // Late settlement of Account A's Commit 2 MUST be ignored in Account B!
      await act(async () => {
        acctACommit2Deferred.resolve(makeReceipt(commitsByAcct[1]!.payload, 999))
        await Promise.resolve()
      })
      expect(screen.queryByTestId('batch-commit-summary')).toBeNull()
      expect(getInput('batch-row-select-2').disabled).toBe(false)

      // Account B's first reading commit MUST send addedRuns=1 (NEVER inherits Account A!)
      fireEvent.click(getButton('batch-commit-btn'))
      await screen.findByTestId('batch-commit-summary')
      expect(commitsByAcct).toHaveLength(3)
      expect(commitsByAcct[2]!.ctx).toBe('acct-b')
      expect(commitsByAcct[2]!.payload.selectedRowNumbers).toEqual([2, 4])
      expect(commitsByAcct[2]!.payload.expectedCounts).toMatchObject({ addedRuns: 1, addedReadings: 2 })

      // Account B enters uncertain continuation lock on Commit 2, then switches to Account C -> clean reset & addedRuns=1
      fireEvent.change(getTextArea('batch-paste-input'), {
        target: { value: READING_REPAIRED_TSV },
      })
      fireEvent.click(getButton('batch-commit-btn'))
      await screen.findByTestId('batch-uncertain-commit-banner')
      expect(commitsByAcct).toHaveLength(4)
      expect(commitsByAcct[3]!.payload.expectedCounts).toMatchObject({ addedRuns: 0, addedReadings: 1 })
      expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()

      fireEvent.click(screen.getByTestId('switch-acct-c'))
      expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull()
      expect(screen.getByText(DEFAULT_READING_DESC)).toBeTruthy()
      fireEvent.click(getButton('batch-commit-btn'))
      await screen.findByTestId('batch-commit-summary')
      expect(commitsByAcct).toHaveLength(5)
      expect(commitsByAcct[4]!.ctx).toBe('acct-c')
      expect(commitsByAcct[4]!.payload.expectedCounts).toMatchObject({ addedRuns: 1, addedReadings: 2 })
    } finally {
      hostRender.unmount()
    }
  })

  test('7. 取消: inline repair cancel, undo dialog cancel, abandon dialog cancel, unchecking all rows, host readingContinuation true->false cancel, and unmount in-flight drop', async () => {
    const commits: BatchCommitPayload[] = []
    let failUncertainOnce = true
    const onCommit = vi.fn(async (payload: BatchCommitPayload) => {
      commits.push(cloneBatchCommitPayload(payload))
      if (commits.length === 2 && failUncertainOnce) {
        failUncertainOnce = false
        throw new TypeError('Failed to fetch')
      }
      return makeReceipt(payload, commits.length)
    })

    const rendered = renderStrict({
      initialText: READING_TWO_VALID_ONE_INVALID_TSV,
      initialFormat: 'tsv',
      initialRowKind: 'reading',
      readingContinuation: true,
      onCommitBatch: onCommit,
      onUndoBatch: vi.fn(async () => undefined),
    })

    try {
      // Commit 1 [2, 4]
      await settleClick(getButton('batch-commit-btn'))
      await waitFor(() => expect(commits).toHaveLength(1))

      // 1) Inline repair cancel leaves Row 3 invalid and commit disabled
      fireEvent.click(getButton('batch-fix-row-btn-3'))
      expect(screen.getByTestId('batch-fix-row-input-3')).toBeTruthy()
      const repairRow = screen.getByTestId('batch-fix-row-input-3').closest('tr')!
      fireEvent.click(within(repairRow).getByRole('button', { name: '取消' }))
      expect(screen.queryByTestId('batch-fix-row-input-3')).toBeNull()
      expect(getInput('batch-row-select-3').disabled).toBe(true)
      expect(getButton('batch-commit-btn').disabled).toBe(true)

      // 2) Whole-batch undo dialog cancel preserves Commit 1 and continuation state
      fireEvent.click(getButton('batch-undo-btn'))
      const undoDialog = screen.getByTestId('batch-undo-reason-input').closest('dialog')!
      fireEvent.click(within(undoDialog).getByRole('button', { name: '取消' }))
      expect(screen.queryByTestId('batch-undo-confirm-btn')).toBeNull()
      expect(screen.getByText(READING_CONTINUATION_DESCRIPTION)).toBeTruthy()

      // Repair Row 3 -> 3) Unchecking all rows shows "0 次运行（0 条读数）" and disables commit
      fireEvent.change(getTextArea('batch-paste-input'), {
        target: { value: READING_REPAIRED_TSV },
      })
      expect(getInput('batch-row-select-3').checked).toBe(true)
      fireEvent.click(getInput('batch-row-select-3'))
      expect(getInput('batch-row-select-3').checked).toBe(false)
      expect(screen.getByTestId('batch-intent-summary').textContent).toContain(
        '0 次运行（0 条读数）（新增运行 0、样品 0、读数 0）',
      )
      expect(getButton('batch-commit-btn').disabled).toBe(true)

      // Re-check Row 3, trigger uncertain continuation Commit 2 -> 4) Abandon dialog cancel preserves frozen addedRuns=0
      fireEvent.click(getInput('batch-row-select-3'))
      await settleClick(getButton('batch-commit-btn'))
      await waitFor(() => expect(commits).toHaveLength(2))
      expect(commits[1]!.expectedCounts).toMatchObject({ addedRuns: 0, addedReadings: 1 })
      expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()

      fireEvent.click(getButton('batch-discard-uncertain-commit-btn'))
      const abandonDialog = screen.getByTestId('batch-abandon-uncertain-dialog')
      fireEvent.click(getInput('batch-abandon-uncertain-ack'))
      fireEvent.click(within(abandonDialog).getByRole('button', { name: '取消' }))
      expect(screen.queryByTestId('batch-abandon-uncertain-dialog')).toBeNull()
      expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()

      // Frozen retry still succeeds with exact addedRuns=0
      await settleClick(getButton('batch-retry-uncertain-commit-btn'))
      await waitFor(() => expect(commits).toHaveLength(3))
      expect(commits[2]!.clientOperationId).toBe(commits[1]!.clientOperationId)
      expect(commits[2]!.expectedCounts).toMatchObject({ addedRuns: 0, addedReadings: 1 })
      expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull()

      // 5) Host cancels readingContinuation (true -> false) before next row -> reverts to addedRuns=1
      fireEvent.change(getTextArea('batch-paste-input'), {
        target: { value: READING_FOUR_VALID_TSV },
      })
      expect(screen.getByTestId('batch-intent-summary').textContent).toContain(
        '原运行补交 1 条读数（0 次新增运行）（新增运行 0、样品 0、读数 1）',
      )
      rendered.rerender(
        <StrictMode>
          <BatchView
            initialText={READING_TWO_VALID_ONE_INVALID_TSV}
            initialFormat="tsv"
            initialRowKind="reading"
            readingContinuation={false}
            onCommitBatch={onCommit}
          />
        </StrictMode>,
      )
      expect(screen.getByText(DEFAULT_READING_DESC)).toBeTruthy()
      expect(screen.getByTestId('batch-intent-summary').textContent).toContain(
        '1 次运行（含 1 条读数）（新增运行 1、样品 0、读数 1）',
      )
      await settleClick(getButton('batch-commit-btn'))
      await waitFor(() => expect(commits).toHaveLength(4))
      expect(commits[3]!.selectedRowNumbers).toEqual([5])
      expect(commits[3]!.expectedCounts).toMatchObject({ addedRuns: 1, addedReadings: 1 })
    } finally {
      rendered.unmount()
    }

    // 6) Unmount while in-flight continuation Commit 2 settles late -> drops silently without error
    const inflightDeferred = createDeferred<BatchCommitReceipt>()
    let callCount = 0
    const unmountRender = renderStrict({
      initialText: READING_TWO_VALID_ONE_INVALID_TSV,
      initialFormat: 'tsv',
      initialRowKind: 'reading',
      readingContinuation: true,
      onCommitBatch: vi.fn((payload) => {
        callCount += 1
        if (callCount === 1) {
          return Promise.resolve(makeReceipt(payload, 1))
        }
        return inflightDeferred.promise
      }),
    })
    fireEvent.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(screen.getByTestId('batch-commit-summary')).toBeTruthy())
    fireEvent.change(getTextArea('batch-paste-input'), {
      target: { value: READING_REPAIRED_TSV },
    })
    fireEvent.click(getButton('batch-commit-btn'))
    expect(callCount).toBe(2)

    unmountRender.unmount()
    await act(async () => {
      inflightDeferred.resolve({
        batchCommitId: 'late-cont',
        revisionId: 'late-rev',
        batchId: 'late-batch',
        clientOperationId: 'late-op',
        rowKind: 'reading',
        committedRowNumbers: [3],
        skippedInvalidCount: 0,
        expectedCounts: {
          totalDataRows: 3,
          validRows: 3,
          invalidRows: 0,
          selectedValidRows: 1,
          skippedInvalidRows: 0,
          addedRuns: 0,
          addedSamples: 0,
          addedReadings: 1,
        },
      })
      await Promise.resolve()
    })
  })
})
