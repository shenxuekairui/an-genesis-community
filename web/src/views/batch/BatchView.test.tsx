// @vitest-environment jsdom
import { Activity, StrictMode, Suspense, startTransition, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { matchesTableInput, parseTable } from '../../../../modules/ingest/index.ts'
import { checkBatchHarness } from './tests/batch-harness-case.ts'
import {
  BATCH_PRESET_AC11_TEXT,
  BATCH_PRESET_AC12_TEXT,
  BatchView,
  appendNewColumnsToRawText,
  applyCellPatchesToRawText,
  buildBatchCommitPlan,
  buildBatchContextIdentity,
  classifyBatchCommitError,
  cloneBatchCommitPayload,
  computeBatchRowContentSignature,
  computeCommonBatchPreview,
  deepFreezeBatchCommitPayload,
  detectTableFormat,
  doesParsedTablePreserveCommittedRows,
  encodeCellForFormat,
  evaluateRawTable,
  mapBatchError,
  replaceRowRawLine,
  tryAppendNewColumnsToRawText,
  tryApplyCellPatchesToRawText,
  tryEncodeCellForFormat,
  validateAndSnapshotBatchCommitReceipt,
  type BatchCommitPayload,
  type BatchCommitReceipt,
  type BatchDraftSnapshot,
  type BatchUndoPayload,
} from './index.ts'
import {
  createDeferred, getButton, getInput, getSelect, getTextArea, makeReceipt, renderStrict,
} from './tests/batch-view-fixtures.tsx'

afterEach(() => {
  cleanup()
})

describe('batch-state pure helpers & security invariants', () => {
  test('buildBatchContextIdentity distinguishes undefined, 0, -0, NaN, and string equivalents', () => {
    const keys: ReadonlyArray<string | number | null | undefined> = [
      undefined,
      null,
      0,
      -0,
      NaN,
      '0',
      '-0',
      'NaN',
      'undefined',
      'null',
      'ctx-a',
    ]
    const ids = keys.map((k) => buildBatchContextIdentity(k))
    expect(new Set(ids).size).toBe(keys.length)
    expect(buildBatchContextIdentity(NaN)).toBe(buildBatchContextIdentity(Number.NaN))
  })

  test('mapBatchError maps allowlisted codes and never echoes raw URLs, tokens, or file paths', () => {
    const leaked = new Error(
      'https://lab.internal/api/batch?token=SECRET_XYZ at C:\\Users\\lab\\secret.tsv',
    )
    const unknown = mapBatchError(leaked)
    expect(unknown.code).toBe('UNKNOWN_FAILURE')
    expect(unknown.message).not.toContain('https://')
    expect(unknown.message).not.toContain('SECRET_XYZ')
    expect(unknown.message).not.toContain('C:\\Users')

    expect(mapBatchError({ code: 'NETWORK_INTERRUPTED' }).code).toBe('NETWORK_INTERRUPTED')
    expect(mapBatchError({ error: { code: 'OPERATION_REUSED' } }).code).toBe('OPERATION_REUSED')
    expect(mapBatchError({ code: 'UNDO_CONFLICT' }).code).toBe('UNDO_CONFLICT')
    expect(mapBatchError({ code: 'EXECUTION_CONFIRM_REQUIRED' }).code).toBe(
      'EXECUTION_CONFIRM_REQUIRED',
    )
    expect(mapBatchError({ code: 'TIMEOUT' }).code).toBe('TIMEOUT')
    expect(mapBatchError({ code: 'TIMEOUT' }).retryable).toBe(true)
    expect(mapBatchError({ code: 'RECEIPT_PARSE_ERROR' }).code).toBe('RECEIPT_PARSE_ERROR')
    expect(mapBatchError({ code: 'RECEIPT_PARSE_ERROR' }).retryable).toBe(true)
    expect(mapBatchError(new DOMException('https://secret/timeout', 'TimeoutError')).code).toBe(
      'TIMEOUT',
    )
    expect(mapBatchError(new DOMException('https://secret/abort', 'AbortError')).code).toBe(
      'TIMEOUT',
    )
    expect(
      mapBatchError(new SyntaxError('Unexpected end of JSON input https://secret')).code,
    ).toBe('RECEIPT_PARSE_ERROR')
  })

  test('classifyBatchCommitError enforces closed pre-write allowlist and fails closed to uncertain', () => {
    const definiteCodes = [
      'INVALID_INPUT',
      'ROW_INVALID',
      'EXECUTION_CONFIRM_REQUIRED',
      'FORBIDDEN',
      'READ_ONLY',
      'SESSION_EXPIRED',
      'STALE_SESSION',
      'VERSION_CONFLICT',
      'NOT_FOUND',
    ] as const

    for (const code of definiteCodes) {
      const direct = classifyBatchCommitError({ code })
      expect(direct.outcome).toBe('definite_not_persisted')
      expect(direct.presentation.code).toBe(code)

      const nested = classifyBatchCommitError({ error: { code } })
      expect(nested.outcome).toBe('definite_not_persisted')
      expect(nested.presentation.code).toBe(code)
    }

    let mutatingReads = 0
    const mutatingCodeError = {
      get code() {
        mutatingReads += 1
        return mutatingReads === 1 ? 'INVALID_INPUT' : 'NETWORK_INTERRUPTED'
      },
    }
    const throwingCodeError = {
      get code() {
        throw new Error('getter exploded https://secret')
      },
    }
    const throwingNameError = {
      code: 'INVALID_INPUT',
      get name() {
        throw new Error('name getter exploded')
      },
    }

    const uncertainInputs: readonly unknown[] = [
      new TypeError('Failed to fetch'),
      Object.assign(new TypeError('Failed to fetch'), { code: 'INVALID_INPUT' }),
      { code: 'NETWORK_INTERRUPTED' },
      { code: 'OFFLINE' },
      { code: 'TIMEOUT' },
      new DOMException('timed out https://secret', 'TimeoutError'),
      new DOMException('aborted https://secret', 'AbortError'),
      { code: 'TEMPORARY_FAILURE' },
      { code: 'RATE_LIMITED' },
      { code: 'UNKNOWN_FAILURE' },
      { code: 'OPERATION_REUSED' },
      { code: 'RECEIPT_PARSE_ERROR' },
      new SyntaxError('Unexpected end of JSON input https://secret'),
      new Error('https://internal.secret/api'),
      { code: 'NON_ALLOWLISTED_CODE' },
      { code: 'UNDO_CONFLICT' },
      'INVALID_INPUT',
      'Failed to fetch',
      42,
      true,
      null,
      undefined,
      throwingCodeError,
      mutatingCodeError,
      throwingNameError,
    ]

    for (const err of uncertainInputs) {
      const classified = classifyBatchCommitError(err)
      expect(classified.outcome).toBe('uncertain')
      expect(classified.presentation.message).not.toContain('Failed to fetch')
      expect(classified.presentation.message).not.toContain('https://')
      expect(classified.presentation.message).not.toContain('Unexpected end of JSON')
    }

    // P2-1: contradictory definite `.code` on direct or wrapped TypeError / SyntaxError / TimeoutError
    // MUST yield both `outcome: 'uncertain'` and a consistent retryable presentation (never INVALID_INPUT!)
    const contradictoryTypeErr = Object.assign(new TypeError('Failed to fetch'), {
      code: 'INVALID_INPUT',
    })
    const contradictorySyntaxErr = Object.assign(new SyntaxError('bad json'), {
      code: 'INVALID_INPUT',
    })
    const contradictoryTimeoutErr = Object.defineProperty(
      new DOMException('timed out', 'TimeoutError'),
      'code',
      { value: 'INVALID_INPUT', enumerable: true, configurable: true },
    )
    const contradictoryNamedTimeoutErr = { name: 'TimeoutError', code: 'INVALID_INPUT' }
    const wrappedTypeErr = {
      error: Object.assign(new TypeError('Failed to fetch'), { code: 'INVALID_INPUT' }),
    }
    const wrappedSyntaxErr = {
      error: Object.assign(new SyntaxError('bad json'), { code: 'FORBIDDEN' }),
    }
    const wrappedAbortErr = {
      error: Object.defineProperty(new DOMException('aborted', 'AbortError'), 'code', {
        value: 'SESSION_EXPIRED',
        enumerable: true,
        configurable: true,
      }),
    }
    let nestedMutateReads = 0
    const mutatingNestedErr = {
      code: 'INVALID_INPUT',
      get error() {
        nestedMutateReads += 1
        return nestedMutateReads === 1 ? null : new TypeError('Failed to fetch')
      },
    }
    const throwingNestedNameErr = {
      code: 'INVALID_INPUT',
      error: {
        get name() {
          throw new Error('nested name getter exploded')
        },
      },
    }

    expect(classifyBatchCommitError(contradictoryTypeErr)).toMatchObject({
      outcome: 'uncertain',
      presentation: { code: 'UNKNOWN_FAILURE', retryable: true },
    })
    expect(mapBatchError(contradictoryTypeErr)).toMatchObject({
      code: 'UNKNOWN_FAILURE',
      retryable: true,
    })

    expect(classifyBatchCommitError(contradictorySyntaxErr)).toMatchObject({
      outcome: 'uncertain',
      presentation: { code: 'RECEIPT_PARSE_ERROR', retryable: true },
    })
    expect(mapBatchError(contradictorySyntaxErr)).toMatchObject({
      code: 'RECEIPT_PARSE_ERROR',
      retryable: true,
    })

    expect(classifyBatchCommitError(contradictoryTimeoutErr)).toMatchObject({
      outcome: 'uncertain',
      presentation: { code: 'TIMEOUT', retryable: true },
    })
    expect(mapBatchError(contradictoryTimeoutErr)).toMatchObject({
      code: 'TIMEOUT',
      retryable: true,
    })
    expect(classifyBatchCommitError(contradictoryNamedTimeoutErr)).toMatchObject({
      outcome: 'uncertain',
      presentation: { code: 'TIMEOUT', retryable: true },
    })

    expect(classifyBatchCommitError(wrappedTypeErr)).toMatchObject({
      outcome: 'uncertain',
      presentation: { code: 'UNKNOWN_FAILURE', retryable: true },
    })
    expect(mapBatchError(wrappedTypeErr)).toMatchObject({
      code: 'UNKNOWN_FAILURE',
      retryable: true,
    })

    expect(classifyBatchCommitError(wrappedSyntaxErr)).toMatchObject({
      outcome: 'uncertain',
      presentation: { code: 'RECEIPT_PARSE_ERROR', retryable: true },
    })
    expect(classifyBatchCommitError(wrappedAbortErr)).toMatchObject({
      outcome: 'uncertain',
      presentation: { code: 'TIMEOUT', retryable: true },
    })
    expect(classifyBatchCommitError(mutatingNestedErr)).toMatchObject({
      outcome: 'uncertain',
      presentation: { code: 'UNKNOWN_FAILURE', retryable: true },
    })
    expect(classifyBatchCommitError(throwingNestedNameErr)).toMatchObject({
      outcome: 'uncertain',
      presentation: { code: 'UNKNOWN_FAILURE', retryable: true },
    })

    // Valid retryable NETWORK_INTERRUPTED and bare string 'INVALID_INPUT' remain consistent
    expect(mapBatchError({ code: 'NETWORK_INTERRUPTED' })).toMatchObject({
      code: 'NETWORK_INTERRUPTED',
      retryable: true,
    })
    expect(classifyBatchCommitError('INVALID_INPUT')).toMatchObject({
      outcome: 'uncertain',
      presentation: { code: 'UNKNOWN_FAILURE', retryable: true },
    })
  })

  test('detectTableFormat identifies markdown, tsv, csv, and respects BOM', () => {
    expect(detectTableFormat('| A | B |\n| --- | --- |\n| 1 | 2 |')).toBe('markdown')
    expect(detectTableFormat('\uFEFF组别\t电位\nG-01\t-1.40')).toBe('tsv')
    expect(detectTableFormat('组别,电位\nG-01,-1.40')).toBe('csv')
  })

  test('applyCellPatchesToRawText and replaceRowRawLine preserve matchesTableInput including emoji and invalid rows', () => {
    const { parsed: ac11Parsed, validInputMatch: ac11Match } = evaluateRawTable(
      BATCH_PRESET_AC11_TEXT,
      'tsv',
    )
    expect(ac11Match).toBe(true)

    const patched = applyCellPatchesToRawText(BATCH_PRESET_AC11_TEXT, ac11Parsed, 'tsv', [
      { rowNumber: 3, column: 2, nextValue: '40 °C' },
      { rowNumber: 6, column: 8, nextValue: '含emoji 🧪 更新' },
    ])
    const reparsed = parseTable(patched, 'tsv')
    expect(matchesTableInput(patched, reparsed)).toBe(true)
    expect(reparsed.rows[1]?.[1]?.text).toBe('40 °C')
    expect(reparsed.rows[4]?.[7]?.text).toBe('含emoji 🧪 更新')
    // Row 5 remains untouched and still reports column-count at (5, 8)
    expect(
      reparsed.issues.some((i) => i.row === 5 && i.column === 8 && i.code === 'column-count'),
    ).toBe(true)

    const repaired = replaceRowRawLine(
      patched,
      reparsed,
      'tsv',
      5,
      'G-04\t25 °C\t2 h\t-1.38 V\tAg/AgCl\t0.1 M KHCO3\t60.1\t行内补录',
    )
    const repairedParsed = parseTable(repaired, 'tsv')
    expect(matchesTableInput(repaired, repairedParsed)).toBe(true)
    expect(repairedParsed.issues).toHaveLength(0)

    // Astral emoji test on AC12 preset
    const { parsed: ac12Parsed, validInputMatch: ac12Match } = evaluateRawTable(
      BATCH_PRESET_AC12_TEXT,
      'tsv',
    )
    expect(ac12Match).toBe(true)
    const ac12Patched = applyCellPatchesToRawText(BATCH_PRESET_AC12_TEXT, ac12Parsed, 'tsv', [
      { rowNumber: 3, column: 5, nextValue: 'B组修正 🧪 完成' },
    ])
    const ac12Reparsed = parseTable(ac12Patched, 'tsv')
    expect(matchesTableInput(ac12Patched, ac12Reparsed)).toBe(true)
    expect(ac12Reparsed.rows[1]?.[4]?.text).toBe('B组修正 🧪 完成')
  })

  test('computeCommonBatchPreview never throws on duplicate headers', () => {
    const dupText = '温度\t温度\n25 °C\t30 °C'
    const parsed = parseTable(dupText, 'tsv')
    expect(matchesTableInput(dupText, parsed)).toBe(true)
    const result = computeCommonBatchPreview(
      parsed,
      {
        rowKind: 'run',
        blockedByTableErrors: true,
        tableErrors: parsed.issues,
        rows: [],
        validRowNumbers: [],
        invalidRowNumbers: [],
        counts: {
          totalDataRows: 1,
          validRows: 0,
          invalidRows: 1,
          selectedValidRows: 0,
          skippedInvalidRows: 0,
          addedRuns: 0,
          addedSamples: 0,
          addedReadings: 0,
        },
      },
      new Set(),
      new Set(),
      new Set(),
      ['温度'],
      { 温度: '40 °C' },
      new Set(),
      false,
    )
    expect(result.preview.affectedRowNumbers).toHaveLength(0)
  })
})

describe('BatchView AC11: 6 groups, 5 common values, single-row exception, blank-vs-clear, valid-only commit, inline fix & retry, undo', () => {
  test('full AC11 workflow with idempotent retry and whole-batch undo dialog', async () => {
    const user = userEvent.setup()
    const commits: BatchCommitPayload[] = []
    const undos: BatchUndoPayload[] = []
    let failFirstCommit = true
    let failFirstUndo = true
    let seq = 0

    const onCommitBatch = vi.fn(async (payload: BatchCommitPayload) => {
      commits.push(payload)
      if (failFirstCommit) {
        failFirstCommit = false
        throw { code: 'NETWORK_INTERRUPTED', message: 'https://secret.internal/leak' }
      }
      seq += 1
      return makeReceipt(payload, seq)
    })

    const onUndoBatch = vi.fn(async (payload: BatchUndoPayload) => {
      undos.push(payload)
      if (failFirstUndo) {
        failFirstUndo = false
        throw { code: 'TEMPORARY_FAILURE', message: 'raw server stack trace' }
      }
    })

    renderStrict({
      initialText: BATCH_PRESET_AC11_TEXT,
      initialFormat: 'tsv',
      initialRowKind: 'run',
      onCommitBatch,
      onUndoBatch,
    })

    // 1. Verify initial 6-group structure: 5 valid [2,3,4,6,7], 1 invalid [5]
    expect(getInput('batch-row-select-2').checked).toBe(true)
    expect(getInput('batch-row-select-3').checked).toBe(true)
    expect(getInput('batch-row-select-4').checked).toBe(true)
    const row5Select = getInput('batch-row-select-5')
    expect(row5Select.disabled).toBe(true)
    expect(row5Select.checked).toBe(false)
    expect(getInput('batch-row-select-6').checked).toBe(true)
    expect(getInput('batch-row-select-7').checked).toBe(true)

    // G-05 preserves Unicode minus −1.40 V and explicit 0 verbatim
    expect(getInput('batch-cell-input-6-4').value).toBe('−1.40 V')
    expect(getInput('batch-cell-input-6-7').value).toBe('0')
    // G-02 blank remark stays blank (keep, NOT clear)
    expect(getInput('batch-cell-input-3-8').value).toBe('')

    // 2. Edit row 3 (G-02) 温度 -> 40 °C to create a single-row exception
    const row3TempInput = getInput('batch-cell-input-3-2')
    await user.clear(row3TempInput)
    await user.type(row3TempInput, '40 °C')
    expect(within(screen.getByTestId('batch-row-3')).getByText('单行例外')).toBeTruthy()

    // 3. Fill 5 common values (leaving 电解液 whitespace -> MUST keep!)
    await user.type(getInput('batch-common-input-温度'), '30 °C')
    await user.type(getInput('batch-common-input-时长'), '4 h')
    await user.type(getInput('batch-common-input-电位'), '-1.30 V')
    await user.type(getInput('batch-common-input-参比电极'), 'SCE')
    await user.type(getInput('batch-common-input-电解液'), '   ')

    const previewSummary = screen.getByTestId('batch-common-preview-summary')
    expect(previewSummary.textContent).toContain('将更新 5 行')
    expect(previewSummary.textContent).toContain('保留 1 行单行例外')
    expect(previewSummary.textContent).toContain('显式清空 0 处')

    // Apply common values ONCE
    await user.click(getButton('batch-common-apply-btn'))

    // Non-exception row 2 gets updated, while blank/whitespace 电解液 is KEPT!
    expect(getInput('batch-cell-input-2-2').value).toBe('30 °C')
    expect(getInput('batch-cell-input-2-3').value).toBe('4 h')
    expect(getInput('batch-cell-input-2-4').value).toBe('-1.30 V')
    expect(getInput('batch-cell-input-2-5').value).toBe('SCE')
    expect(getInput('batch-cell-input-2-6').value).toBe('0.1 M KHCO3')

    // Row 3 (G-02) exception 温度 remains 40 °C!
    expect(getInput('batch-cell-input-3-2').value).toBe('40 °C')
    expect(getInput('batch-cell-input-3-3').value).toBe('4 h')

    // Explicit common clear on 电解液 AND cell-level explicit clear on row 2 col 8
    await user.click(getInput('batch-common-clear-电解液'))
    expect(screen.getByTestId('batch-common-preview-summary').textContent).toContain(
      '显式清空 5 处',
    )
    await user.click(getButton('batch-common-apply-btn'))
    expect(getInput('batch-cell-input-2-6').value).toBe('')

    // Click cell-level explicit clear on row 2 col 8 (备注)
    const row2ClearBtn = getButton('batch-cell-clear-2-8')
    await user.click(row2ClearBtn)
    expect(row2ClearBtn.getAttribute('aria-pressed')).toBe('true')

    // 4. First commit attempt FAILS -> safe message (no URL leak), then retry reuses SAME clientOperationId
    await user.click(getButton('batch-commit-btn'))
    const alertBanner = await screen.findByRole('alert')
    expect(alertBanner.textContent).toContain('网络连接中断')
    expect(alertBanner.textContent).not.toContain('secret.internal')

    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('batch-commit-summary')).toBeTruthy()
    })

    expect(commits).toHaveLength(2)
    const firstAttempt = commits[0]
    const retryAttempt = commits[1]
    expect(firstAttempt).toBeDefined()
    expect(retryAttempt).toBeDefined()
    if (!firstAttempt || !retryAttempt) throw new Error('Expected 2 commit payloads')

    // Same operation key on unchanged retry!
    expect(retryAttempt.clientOperationId).toBe(firstAttempt.clientOperationId)
    expect(retryAttempt.batchId).toBe(firstAttempt.batchId)
    // Valid-row-only commit: [2, 3, 4, 6, 7], NEVER row 5!
    expect(retryAttempt.selectedRowNumbers).toEqual([2, 3, 4, 6, 7])
    expect(retryAttempt.rows.map((r) => r.rowNumber)).toEqual([2, 3, 4, 6, 7])
    expect(retryAttempt.expectedCounts.selectedValidRows).toBe(5)
    expect(retryAttempt.expectedCounts.skippedInvalidRows).toBe(1)

    // Verify blank-vs-clear + exception flags + explicit 0 inside payload
    const row2Payload = retryAttempt.rows.find((r) => r.rowNumber === 2)
    const row3Payload = retryAttempt.rows.find((r) => r.rowNumber === 3)
    const row6Payload = retryAttempt.rows.find((r) => r.rowNumber === 6)
    expect(row2Payload?.cells.find((c) => c.column === 6)?.action).toBe('clear')
    expect(row2Payload?.cells.find((c) => c.column === 6)?.value).toBeNull()
    expect(row2Payload?.cells.find((c) => c.column === 8)?.action).toBe('clear')
    expect(row2Payload?.cells.find((c) => c.column === 8)?.value).toBeNull()
    expect(row3Payload?.cells.find((c) => c.column === 8)?.action).toBe('keep')
    expect(row3Payload?.cells.find((c) => c.column === 8)?.value).toBeNull()
    expect(row3Payload?.cells.find((c) => c.column === 2)?.value).toBe('40 °C')
    expect(row3Payload?.cells.find((c) => c.column === 2)?.isException).toBe(true)
    expect(row6Payload?.cells.find((c) => c.column === 7)?.action).toBe('set')
    expect(row6Payload?.cells.find((c) => c.column === 7)?.value).toBe('0')

    // Commit summary shows committed 5 & skipped 1
    expect(screen.getByTestId('batch-commit-summary').textContent).toContain('已提交 5 条有效行')
    expect(screen.getByTestId('batch-commit-summary').textContent).toContain('跳过 1 条无效行')
    // Committed rows are excluded from re-submission
    expect(getInput('batch-row-select-2').disabled).toBe(true)
    expect(getButton('batch-commit-btn').disabled).toBe(true)

    // 5. Inline repair of invalid row 5 & separate retry commit with FRESH operation key
    await user.click(getButton('batch-fix-row-btn-5'))
    const fixInput = getTextArea('batch-fix-row-input-5')
    expect(fixInput.value).toContain('G-04')
    fireEvent.change(fixInput, {
      target: {
        value: 'G-04\t30 °C\t4 h\t-1.38 V\tSCE\t0.1 M KHCO3\t60.1\t补录完成',
      },
    })
    await user.click(getButton('batch-fix-row-apply-5'))

    // Verify raw input matches parsed table & row 5 is now valid and selected!
    const rawTextarea = getTextArea('batch-paste-input')
    expect(matchesTableInput(rawTextarea.value, parseTable(rawTextarea.value, 'tsv'))).toBe(true)
    expect(getInput('batch-row-select-5').disabled).toBe(false)
    expect(getInput('batch-row-select-5').checked).toBe(true)

    // Submit ONLY repaired row 5 -> fresh clientOperationId!
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => {
      expect(commits).toHaveLength(3)
    })
    const thirdCommit = commits[2]
    expect(thirdCommit).toBeDefined()
    if (!thirdCommit) throw new Error('Expected 3rd commit')
    expect(thirdCommit.selectedRowNumbers).toEqual([5])
    expect(thirdCommit.clientOperationId).not.toBe(retryAttempt.clientOperationId)

    // 6. Whole-batch undo via Dialog: first attempt fails, retry reuses undo clientOperationId & restores row 5
    await user.click(getButton('batch-undo-btn'))
    const reasonInput = getInput('batch-undo-reason-input')
    await user.type(reasonInput, '核对第5行补录条件')
    await user.click(getButton('batch-undo-confirm-btn'))

    await waitFor(() => {
      expect(undos).toHaveLength(1)
    })
    // Safe error shown without leaking raw stack trace
    expect(screen.getByText(/服务暂不可用/)).toBeTruthy()
    expect(document.body.textContent).not.toContain('raw server stack trace')

    // Retry undo -> succeeds with SAME undo clientOperationId
    await user.click(getButton('batch-undo-confirm-btn'))
    await waitFor(() => {
      expect(undos).toHaveLength(2)
      expect(screen.queryByTestId('batch-undo-confirm-btn')).toBeNull()
    })
    const firstUndo = undos[0]
    const secondUndo = undos[1]
    expect(firstUndo).toBeDefined()
    expect(secondUndo).toBeDefined()
    if (!firstUndo || !secondUndo) throw new Error('Expected 2 undo calls')
    expect(secondUndo.clientOperationId).toBe(firstUndo.clientOperationId)
    expect(secondUndo.reason).toBe('核对第5行补录条件')
    expect(secondUndo.batchCommitId).toBe('commit-2')
    expect(secondUndo.revisionId).toBe('rev-2')

    // Row 5 restored to uncommitted selectable state!
    expect(getInput('batch-row-select-5').disabled).toBe(false)
    expect(getInput('batch-row-select-5').checked).toBe(true)
  })

  test('overrideExceptions checkbox allows overriding single-row exceptions when explicitly checked', async () => {
    const user = userEvent.setup()
    renderStrict({
      initialText: BATCH_PRESET_AC11_TEXT,
      initialFormat: 'tsv',
      onCommitBatch: vi.fn(async (p) => makeReceipt(p, 1)),
    })

    const row3Temp = getInput('batch-cell-input-3-2')
    await user.clear(row3Temp)
    await user.type(row3Temp, '45 °C')
    await user.type(getInput('batch-common-input-温度'), '35 °C')

    expect(screen.getByTestId('batch-common-preview-summary').textContent).toContain(
      '保留 1 行单行例外',
    )
    await user.click(getInput('batch-common-override-exceptions'))
    expect(screen.getByTestId('batch-common-preview-summary').textContent).toContain(
      '保留 0 行单行例外',
    )
    await user.click(getButton('batch-common-apply-btn'))
    expect(getInput('batch-cell-input-3-2').value).toBe('35 °C')
  })

  test('editing draft or switching rowKind after definite pre-write rejection rotates to a fresh clientOperationId', async () => {
    const user = userEvent.setup()
    const opIds: string[] = []
    let fail = true

    renderStrict({
      initialText: BATCH_PRESET_AC12_TEXT,
      initialFormat: 'tsv',
      onCommitBatch: vi.fn(async (payload) => {
        opIds.push(payload.clientOperationId)
        if (fail) {
          fail = false
          throw { code: 'INVALID_INPUT' }
        }
        return makeReceipt(payload, 1)
      }),
    })

    await user.click(getButton('batch-commit-btn'))
    await screen.findByRole('alert')
    expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull()

    // Change rowKind -> must rotate clientOperationId after definite pre-write rejection
    await user.click(getInput('batch-row-kind-sample'))
    expect(getButton('batch-commit-btn').disabled).toBe(false)
    await user.click(getButton('batch-commit-btn'))

    await waitFor(() => {
      expect(opIds).toHaveLength(2)
    })
    expect(opIds[0]).toBeTruthy()
    expect(opIds[1]).toBeTruthy()
    expect(opIds[1]).not.toBe(opIds[0])
  })

  test('switching rowKind after uncertain NETWORK_INTERRUPTED rejection locks uncertainPendingCommit, blocks implicit key rotation, and requires frozen-key retry', async () => {
    const user = userEvent.setup()
    const payloads: BatchCommitPayload[] = []
    let fail = true

    renderStrict({
      initialText: BATCH_PRESET_AC12_TEXT,
      initialFormat: 'tsv',
      initialRowKind: 'run',
      onCommitBatch: vi.fn(async (payload) => {
        payloads.push(cloneBatchCommitPayload(payload))
        if (fail) {
          fail = false
          throw { code: 'NETWORK_INTERRUPTED' }
        }
        return makeReceipt(payload, 1)
      }),
    })

    await user.click(getButton('batch-commit-btn'))
    await screen.findByTestId('batch-uncertain-commit-banner')

    // Switching rowKind must NOT clear uncertain lock or allow rotating to a fresh key!
    await user.click(getInput('batch-row-kind-sample'))
    expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()
    expect(getButton('batch-commit-btn').disabled).toBe(true)

    // Frozen-key retry verifies the original 'run' payload with the exact same clientOperationId
    await user.click(getButton('batch-retry-uncertain-commit-btn'))
    await waitFor(() => expect(payloads).toHaveLength(2))
    expect(payloads[1]!.clientOperationId).toBe(payloads[0]!.clientOperationId)
    expect(payloads[1]!.batchId).toBe(payloads[0]!.batchId)
    expect(payloads[1]!.rowKind).toBe('run')
    expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull()
    expect(screen.getByTestId('batch-commit-summary')).toBeTruthy()
  })
})

describe('BatchView AC12: three row intents (run / sample / reading) & template hint', () => {
  test('switches run/sample/reading with exact planRowIntentImport counts and respects templateHint', async () => {
    const user = userEvent.setup()
    const committed: BatchCommitPayload[] = []

    renderStrict({
      initialText: BATCH_PRESET_AC12_TEXT,
      initialFormat: 'tsv',
      templateHint: {
        templateId: 'tpl-echem',
        templateName: '电化学极化曲线模板',
        defaultRowKind: 'reading',
      },
      onCommitBatch: vi.fn(async (payload) => {
        committed.push(payload)
        return makeReceipt(payload, committed.length)
      }),
    })

    // Semantic fieldset + legend + 3 visible native radios
    const fieldset = screen.getByRole('group', { name: '每一行代表' })
    expect(fieldset).toBeTruthy()
    expect(getInput('batch-row-kind-reading').checked).toBe(true)
    expect(screen.getByText(/电化学极化曲线模板/)).toBeTruthy()

    // reading: 1 次运行（含 3 条读数）
    expect(screen.getByTestId('batch-intent-summary').textContent).toContain(
      '1 次运行（含 3 条读数）',
    )

    // Switch freely to sample -> 3 个样品（0 次新增运行）
    await user.click(getInput('batch-row-kind-sample'))
    expect(screen.getByTestId('batch-intent-summary').textContent).toContain(
      '3 个样品（0 次新增运行）',
    )

    // Switch freely to run -> 3 次独立运行
    await user.click(getInput('batch-row-kind-run'))
    expect(screen.getByTestId('batch-intent-summary').textContent).toContain('3 次独立运行')

    // Deselect all rows under reading -> 0 次运行（0 条读数）
    await user.click(getInput('batch-row-kind-reading'))
    await user.click(getInput('batch-row-select-2'))
    await user.click(getInput('batch-row-select-3'))
    await user.click(getInput('batch-row-select-4'))
    expect(screen.getByTestId('batch-intent-summary').textContent).toContain(
      '0 次运行（0 条读数）',
    )

    // Re-select all 3 and verify verbatim scientific values (-1.40, −1.40, 0, 0.00, 🧪)
    await user.click(getInput('batch-row-select-2'))
    await user.click(getInput('batch-row-select-3'))
    await user.click(getInput('batch-row-select-4'))
    await user.click(getButton('batch-commit-btn'))

    await waitFor(() => {
      expect(committed).toHaveLength(1)
    })
    const payload = committed[0]
    expect(payload).toBeDefined()
    if (!payload) throw new Error('Expected commit payload')
    expect(payload.rowKind).toBe('reading')
    expect(payload.expectedCounts).toMatchObject({
      addedRuns: 1,
      addedSamples: 0,
      addedReadings: 3,
    })
    expect(payload.rows[0]?.cells.map((c) => c.value)).toEqual([
      'E-017',
      '-1.40',
      '0',
      '0.00',
      'A组基线 🧪',
    ])
    expect(payload.rows[1]?.cells.map((c) => c.value)).toEqual([
      'E-018',
      '−1.40',
      '0',
      '0.00',
      'B组复测 🧪',
    ])
  })
})

describe('BatchView keyboard paste, formula warnings, oversize limit retention, & scroll region', () => {
  test('keyboard paste auto-detects Markdown / CSV / TSV, respects format lock, and shows non-blocking formula warnings', async () => {
    const user = userEvent.setup()
    const committed: BatchCommitPayload[] = []

    renderStrict({
      initialText: '',
      initialFormat: 'tsv',
      onCommitBatch: vi.fn(async (payload) => {
        committed.push(payload)
        return makeReceipt(payload, committed.length)
      }),
    })

    const pasteInput = getTextArea('batch-paste-input')
    const markdownTable = [
      '| 组别 | 电位 | 表达式 |',
      '| --- | --- | --- |',
      '| M-01 | −1.40 V | =SUM(A1:A2) |',
      '| M-02 | -1.20 | 0.00 |',
    ].join('\n')

    fireEvent.paste(pasteInput, {
      clipboardData: {
        getData: () => markdownTable,
      },
    })

    expect(getSelect('batch-format-select').value).toBe('markdown')
    expect(pasteInput.value).toBe(markdownTable)
    // Non-blocking formula warning shown for (2, 3), NOT for negative potentials!
    expect(screen.getByText(/公式前缀安全提示/)).toBeTruthy()
    expect(screen.getByText(/（第 2 行，第 3 列）/)).toBeTruthy()
    expect(screen.queryByText(/（第 2 行，第 2 列）/)).toBeNull()
    expect(screen.queryByText(/（第 3 行，第 2 列）/)).toBeNull()

    // Can still commit valid rows with formula text preserved literally
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => {
      expect(committed).toHaveLength(1)
    })
    expect(committed[0]?.rows[0]?.cells[2]?.value).toBe('=SUM(A1:A2)')

    // Paste CSV -> auto-detects CSV when format not locked
    const csvTable = '编号,温度\nC-01,25 °C\nC-02,-80 °C'
    pasteInput.setSelectionRange(0, pasteInput.value.length)
    fireEvent.paste(pasteInput, {
      clipboardData: {
        getData: () => csvTable,
      },
    })
    expect(getSelect('batch-format-select').value).toBe('csv')
    expect(getInput('batch-cell-input-3-2').value).toBe('-80 °C')

    // Locking format via batch-format-select prevents auto-switch on subsequent paste
    await user.selectOptions(getSelect('batch-format-select'), 'csv')
    pasteInput.setSelectionRange(0, pasteInput.value.length)
    fireEvent.paste(pasteInput, {
      clipboardData: {
        getData: () => '编号\t温度\nT-01\t20 °C',
      },
    })
    expect(getSelect('batch-format-select').value).toBe('csv')
  })

  test('oversize input triggers limit error while retaining caller raw input verbatim', () => {
    // 700,000 CJK chars = 2,100,000 UTF-8 bytes (> 2 MiB maxBytes) while < 1,048,576 maxCodePoints
    const hugeBytesRaw = 'a\tb\n' + '甲'.repeat(700_000)
    renderStrict({
      initialText: '',
      initialFormat: 'tsv',
      onCommitBatch: vi.fn(async (p) => makeReceipt(p, 1)),
    })

    const pasteInput = getTextArea('batch-paste-input')
    fireEvent.paste(pasteInput, {
      clipboardData: {
        getData: () => hugeBytesRaw,
      },
    })

    // Raw text preserved verbatim (NEVER truncated or discarded!)
    expect(pasteInput.value.length).toBe(hugeBytesRaw.length)
    expect(screen.getByRole('alert').textContent).toContain('超出最大字节限制')
    expect(getButton('batch-commit-btn').disabled).toBe(true)

    // 1,050,000 ASCII chars (< 2 MiB bytes, > 1,048,576 maxCodePoints) triggers code-point limit
    const hugeCpRaw = 'a\tb\n' + 'x'.repeat(1_050_000)
    fireEvent.change(pasteInput, { target: { value: '' } })
    fireEvent.paste(pasteInput, {
      clipboardData: {
        getData: () => hugeCpRaw,
      },
    })
    expect(pasteInput.value.length).toBe(hugeCpRaw.length)
    expect(screen.getByRole('alert').textContent).toContain('超出最大字符数限制')
    expect(getButton('batch-commit-btn').disabled).toBe(true)
  })

  test('independent scroll container exposes keyboard focusable region and semantic table structure', () => {
    renderStrict({
      initialText: BATCH_PRESET_AC11_TEXT,
      initialFormat: 'tsv',
      onCommitBatch: vi.fn(async (p) => makeReceipt(p, 1)),
    })

    const scrollRegion = screen.getByTestId('batch-table-scroll')
    expect(scrollRegion.getAttribute('tabindex')).toBe('0')
    expect(scrollRegion.getAttribute('role')).toBe('region')
    expect(scrollRegion.getAttribute('aria-labelledby')).toBeTruthy()

    const table = within(scrollRegion).getByRole('table')
    expect(table.querySelector('caption')).toBeTruthy()
    expect(table.querySelectorAll('thead th[scope="col"]').length).toBe(9)
    expect(table.querySelectorAll('tbody th[scope="row"]').length).toBe(6)
  })
})

describe('BatchView guards: plannedToExecutionMode, readOnly, offline, in-flight double-click, stale async & contextKey reset', () => {
  test('plannedToExecutionMode requires explicit per-row execution confirmation before commit', async () => {
    const user = userEvent.setup()
    const commits: BatchCommitPayload[] = []

    renderStrict({
      initialText: BATCH_PRESET_AC12_TEXT,
      initialFormat: 'tsv',
      plannedToExecutionMode: true,
      onCommitBatch: vi.fn(async (payload) => {
        commits.push(payload)
        return makeReceipt(payload, 1)
      }),
    })

    expect(getButton('batch-commit-btn').disabled).toBe(true)
    await user.click(getInput('batch-row-confirm-exec-2'))
    await user.click(getInput('batch-row-confirm-exec-3'))
    expect(getButton('batch-commit-btn').disabled).toBe(true)
    await user.click(getInput('batch-row-confirm-exec-4'))
    expect(getButton('batch-commit-btn').disabled).toBe(false)

    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => {
      expect(commits).toHaveLength(1)
    })
    expect(commits[0]?.confirmExecutionRowNumbers).toEqual([2, 3, 4])
  })

  test('readOnly and offline guard mutations cleanly', () => {
    const onCommitBatch = vi.fn(async (p: BatchCommitPayload) => makeReceipt(p, 1))
    const { rerender } = renderStrict({
      initialText: BATCH_PRESET_AC12_TEXT,
      initialFormat: 'tsv',
      readOnly: true,
      onCommitBatch,
    })

    expect(getButton('batch-commit-btn').disabled).toBe(true)
    expect(getSelect('batch-format-select').disabled).toBe(true)
    expect(getButton('batch-common-apply-btn').disabled).toBe(true)
    expect(getInput('batch-row-kind-sample').disabled).toBe(true)

    // Switch to offline (not readOnly): local editing stays enabled, commit stays blocked
    rerender(
      <StrictMode>
        <BatchView
          initialText={BATCH_PRESET_AC12_TEXT}
          initialFormat="tsv"
          readOnly={false}
          offline={true}
          onCommitBatch={onCommitBatch}
        />
      </StrictMode>,
    )
    expect(getSelect('batch-format-select').disabled).toBe(false)
    expect(getButton('batch-commit-btn').disabled).toBe(true)
    expect(onCommitBatch).not.toHaveBeenCalled()
  })

  test('in-flight double-click fires commit only once and contextKey switch ignores late stale response', async () => {
    const deferred = createDeferred<BatchCommitReceipt>()
    const onCommitBatch = vi.fn(() => deferred.promise)

    function Host() {
      const [ctx, setCtx] = useState('space-a')
      return (
        <div>
          <button type="button" data-testid="switch-ctx" onClick={() => setCtx('space-b')}>
            切换上下文
          </button>
          <BatchView
            contextKey={ctx}
            initialText={ctx === 'space-a' ? BATCH_PRESET_AC12_TEXT : BATCH_PRESET_AC11_TEXT}
            initialFormat="tsv"
            onCommitBatch={onCommitBatch}
          />
        </div>
      )
    }

    render(
      <StrictMode>
        <Host />
      </StrictMode>,
    )

    const commitBtn = getButton('batch-commit-btn')
    // Synchronous double-click
    fireEvent.click(commitBtn)
    fireEvent.click(commitBtn)
    expect(onCommitBatch).toHaveBeenCalledTimes(1)

    // Switch contextKey while first request is still in-flight!
    fireEvent.click(screen.getByTestId('switch-ctx'))
    expect(screen.getByTestId('batch-row-7')).toBeTruthy()

    // Resolve stale promise from space-a -> MUST be ignored in space-b!
    await act(async () => {
      deferred.resolve({
        batchCommitId: 'stale-commit',
        revisionId: 'stale-rev',
        batchId: 'stale-batch',
        clientOperationId: 'stale-op',
        rowKind: 'run',
        committedRowNumbers: [2, 3, 4],
        skippedInvalidCount: 0,
        expectedCounts: {
          totalDataRows: 3,
          validRows: 3,
          invalidRows: 0,
          selectedValidRows: 3,
          skippedInvalidRows: 0,
          addedRuns: 3,
          addedSamples: 0,
          addedReadings: 0,
        },
      })
      await Promise.resolve()
    })

    expect(screen.queryByTestId('batch-commit-summary')).toBeNull()
    expect(getInput('batch-row-select-2').disabled).toBe(false)
  })

  test('P1 #1: synchronous contextKey reset never leaks Space A dirty draft into Space B onDraftChange', async () => {
    const user = userEvent.setup()
    const spaceADrafts: BatchDraftSnapshot[] = []
    const spaceBDrafts: BatchDraftSnapshot[] = []

    function Host() {
      const [ctx, setCtx] = useState<'space-a' | 'space-b'>('space-a')
      const onDraftChange =
        ctx === 'space-a'
          ? (snap: BatchDraftSnapshot) => spaceADrafts.push(snap)
          : (snap: BatchDraftSnapshot) => spaceBDrafts.push(snap)
      return (
        <div>
          <button type="button" data-testid="switch-space-b" onClick={() => setCtx('space-b')}>
            切换到空间 B
          </button>
          <BatchView
            contextKey={ctx}
            initialText={ctx === 'space-a' ? BATCH_PRESET_AC12_TEXT : BATCH_PRESET_AC11_TEXT}
            initialFormat="tsv"
            onDraftChange={onDraftChange}
          />
        </div>
      )
    }

    render(
      <StrictMode>
        <Host />
      </StrictMode>,
    )

    // Dirty Space A draft with a unique marker
    const spaceACell = getInput('batch-cell-input-2-5')
    await user.clear(spaceACell)
    await user.type(spaceACell, 'SPACE_A_SECRET_DRAFT')
    expect(spaceADrafts.some((s) => s.rawText.includes('SPACE_A_SECRET_DRAFT'))).toBe(true)

    // Switch to Space B -> Space B's onDraftChange must NEVER see Space A's draft!
    await user.click(screen.getByTestId('switch-space-b'))
    expect(spaceBDrafts.length).toBeGreaterThanOrEqual(1)
    for (const snap of spaceBDrafts) {
      expect(snap.rawText).toBe(BATCH_PRESET_AC11_TEXT)
      expect(snap.rawText).not.toContain('SPACE_A_SECRET_DRAFT')
      expect(snap.rawText).not.toContain('E-017')
    }
  })

  test('P1 #2: single-row repair refuses unquoted multi-line split and preserves rawText and committed rows', async () => {
    const user = userEvent.setup()
    let seq = 0

    renderStrict({
      initialText: BATCH_PRESET_AC11_TEXT,
      initialFormat: 'tsv',
      onCommitBatch: vi.fn(async (payload) => {
        seq += 1
        return makeReceipt(payload, seq)
      }),
    })

    // Commit valid rows [2,3,4,6,7] first
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('batch-commit-summary')).toBeTruthy()
    })
    expect(getInput('batch-row-select-2').disabled).toBe(true)
    expect(getInput('batch-row-select-6').disabled).toBe(true)
    expect(getInput('batch-row-select-7').disabled).toBe(true)
    expect(getButton('batch-commit-btn').disabled).toBe(true)

    const rawBefore = getTextArea('batch-paste-input').value

    // Open inline repair for invalid row 5 and paste 2 unquoted lines
    await user.click(getButton('batch-fix-row-btn-5'))
    const fixInput = getTextArea('batch-fix-row-input-5')
    fireEvent.change(fixInput, {
      target: {
        value:
          'G-04a\t25 °C\t2 h\t-1.38 V\tAg/AgCl\t0.1 M KHCO3\t60.1\t拆行一\n' +
          'G-04b\t25 °C\t2 h\t-1.39 V\tAg/AgCl\t0.1 M KHCO3\t60.2\t拆行二',
      },
    })
    await user.click(getButton('batch-fix-row-apply-5'))

    // Refused: inline error hint displayed, editor stays open, rawText & committed rows intact!
    const repairErr = screen.getByTestId('batch-fix-row-error-5')
    expect(repairErr.textContent).toContain('单行纠错结果必须保持为 1 个逻辑行')
    expect(getTextArea('batch-paste-input').value).toBe(rawBefore)
    expect(screen.getByTestId('batch-fix-row-input-5')).toBeTruthy()
    expect(getInput('batch-row-select-2').disabled).toBe(true)
    expect(getInput('batch-row-select-6').disabled).toBe(true)
    expect(getInput('batch-row-select-7').disabled).toBe(true)
    expect(getButton('batch-commit-btn').disabled).toBe(true)
  })

  test('P1 #3: prototype-named headers (constructor, toString, __proto__) stay blank, safe, and never pollute Object.prototype', async () => {
    const user = userEvent.setup()
    const protoCsv = 'constructor,toString,__proto__\n1,2,3\n4,5,6'

    renderStrict({
      initialText: '',
      initialFormat: 'csv',
      onCommitBatch: vi.fn(async (p) => makeReceipt(p, 1)),
    })

    const pasteInput = getTextArea('batch-paste-input')
    fireEvent.paste(pasteInput, {
      clipboardData: {
        getData: () => protoCsv,
      },
    })

    const ctorInput = getInput('batch-common-input-constructor')
    const toStrInput = getInput('batch-common-input-toString')
    const protoInput = getInput('batch-common-input-__proto__')

    expect(ctorInput.value).toBe('')
    expect(toStrInput.value).toBe('')
    expect(protoInput.value).toBe('')
    expect(ctorInput.value).not.toContain('native code')
    expect(toStrInput.value).not.toContain('native code')

    await user.type(protoInput, 'safe-val')
    expect(screen.getByTestId('batch-common-preview-summary').textContent).toContain('将更新 2 行')
    await user.click(getButton('batch-common-apply-btn'))

    expect(getInput('batch-cell-input-2-3').value).toBe('safe-val')
    expect(getInput('batch-cell-input-3-3').value).toBe('safe-val')
    expect(Object.getPrototypeOf({})).toBe(Object.prototype)
    expect(({} as Record<string, unknown>)['safe-val']).toBeUndefined()
  })

  test('P2: lossless Markdown cell encoding accepts foo\\, A|B, A\\\\|B and rejects A\\|B, multiline, and leading/trailing spaces while preserving 1-col empty row', () => {
    // Markdown trailing backslash, literal pipe, and even-backslash pipe round-trip losslessly
    const mdRaw = '|A|B|\n|---|---|\n|x|y|'
    const mdParsed = parseTable(mdRaw, 'markdown')
    const mdRes1 = tryApplyCellPatchesToRawText(mdRaw, mdParsed, 'markdown', [
      { rowNumber: 2, column: 1, nextValue: 'foo\\' },
      { rowNumber: 2, column: 2, nextValue: 'A|B' },
    ])
    expect(mdRes1.ok).toBe(true)
    const mdReparsed1 = parseTable(mdRes1.rawText, 'markdown')
    expect(matchesTableInput(mdRes1.rawText, mdReparsed1)).toBe(true)
    expect(mdReparsed1.issues).toHaveLength(0)
    expect(mdReparsed1.rows[0]?.length).toBe(2)
    expect(mdReparsed1.rows[0]?.[0]?.text).toBe('foo\\')
    expect(mdReparsed1.rows[0]?.[1]?.text).toBe('A|B')

    // Even backslashes before pipe (A\\|B) also round-trip losslessly
    const mdRes2 = tryApplyCellPatchesToRawText(mdRes1.rawText, mdReparsed1, 'markdown', [
      { rowNumber: 2, column: 2, nextValue: 'A\\\\|B' },
    ])
    expect(mdRes2.ok).toBe(true)
    const mdReparsed2 = parseTable(mdRes2.rawText, 'markdown')
    expect(matchesTableInput(mdRes2.rawText, mdReparsed2)).toBe(true)
    expect(mdReparsed2.rows[0]?.[1]?.text).toBe('A\\\\|B')

    // Odd backslashes before pipe (A\|B, A\\\|B), newlines, and leading/trailing spaces MUST be rejected
    for (const unrepresentable of ['A\\|B', 'A\\\\\\|B', 'a\nb', 'a\r\nb', ' leading', 'trailing ']) {
      expect(tryEncodeCellForFormat(unrepresentable, 'markdown').ok).toBe(false)
      expect(() => encodeCellForFormat(unrepresentable, 'markdown')).toThrow(RangeError)
      const rejected = tryApplyCellPatchesToRawText(mdRaw, mdParsed, 'markdown', [
        { rowNumber: 2, column: 2, nextValue: unrepresentable },
      ])
      expect(rejected.ok).toBe(false)
      expect(rejected.rawText).toBe(mdRaw)
      expect(
        applyCellPatchesToRawText(mdRaw, mdParsed, 'markdown', [
          { rowNumber: 2, column: 2, nextValue: unrepresentable },
        ]),
      ).toBe(mdRaw)
    }

    // 1-column TSV clearing the last data row preserves row count
    const oneColTsv = '温度\n25 °C\n30 °C'
    const oneColParsed = parseTable(oneColTsv, 'tsv')
    const oneColPatched = applyCellPatchesToRawText(oneColTsv, oneColParsed, 'tsv', [
      { rowNumber: 3, column: 1, nextValue: '' },
    ])
    const oneColReparsed = parseTable(oneColPatched, 'tsv')
    expect(matchesTableInput(oneColPatched, oneColReparsed)).toBe(true)
    expect(oneColReparsed.rows).toHaveLength(2)
    expect(oneColReparsed.rows[1]?.[0]?.blank).toBe(true)
  })
})

describe('mountBatchViewHarness smoke tests', () => {
  test('mounts presets, updates options, tracks log, and unmounts cleanly', checkBatchHarness)

  test('rejects null, malformed, or foreign BatchCommitReceipt without marking rows committed and preserves retry clientOperationId', async () => {
    let call = 0
    const onCommitBatch = vi.fn(async (payload: BatchCommitPayload): Promise<BatchCommitReceipt> => {
      call += 1
      if (call === 1) {
        return null as unknown as BatchCommitReceipt
      }
      if (call === 2) {
        return {
          batchCommitId: 'commit-foreign',
          revisionId: 'rev-foreign',
          batchId: 'wrong-batch-id',
          clientOperationId: payload.clientOperationId,
          rowKind: payload.rowKind,
          committedRowNumbers: [2, 3, 4],
          skippedInvalidCount: 0,
          expectedCounts: payload.expectedCounts,
          committedAt: '2026-12-25T00:00:00Z',
        }
      }
      return makeReceipt(payload, 3)
    })

    const user = userEvent.setup()
    render(
      <BatchView
        initialText={BATCH_PRESET_AC12_TEXT}
        initialFormat="tsv"
        initialRowKind="run"
        onCommitBatch={onCommitBatch}
      />,
    )

    // 1st attempt: null receipt rejected; rows stay uncommitted & retryable
    await user.click(screen.getByTestId('batch-commit-btn'))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('提交未完成'))
    expect(screen.queryByTestId('batch-commit-summary')).toBeNull()

    // 2nd attempt: foreign batchId rejected; same clientOperationId reused
    await user.click(screen.getByTestId('batch-commit-btn'))
    await waitFor(() => expect(onCommitBatch).toHaveBeenCalledTimes(2))
    expect(onCommitBatch.mock.calls[1]![0]!.clientOperationId).toBe(
      onCommitBatch.mock.calls[0]![0]!.clientOperationId,
    )
    expect(screen.queryByTestId('batch-commit-summary')).toBeNull()

    // 3rd attempt: valid receipt succeeds with the exact same clientOperationId
    await user.click(screen.getByTestId('batch-commit-btn'))
    await waitFor(() => expect(screen.getByTestId('batch-commit-summary')).toBeTruthy())
    expect(onCommitBatch.mock.calls[2]![0]!.clientOperationId).toBe(
      onCommitBatch.mock.calls[0]![0]!.clientOperationId,
    )
  })
})

describe('Codex 0148ec6 regression suite: B1 receipt hardening, B2 raw edit after partial commit, B3 over-column invalid row preservation, B4 lossless Markdown editing', () => {
  test('B1: rejects partial, missing-identity, duplicate-row, forged-counts, sparse-array receipts and freezes snapshot before clearing retry key', async () => {
    const tsv = '组别\t时长\nA\t1\nB\t2'
    let attempt = 0
    const onCommitBatch = vi.fn(async (payload: BatchCommitPayload): Promise<BatchCommitReceipt> => {
      attempt += 1
      if (attempt === 1) {
        // Codex exact repro: missing batchId/clientOperationId/rowKind/expectedCounts & partial [2]
        return {
          batchCommitId: 'C',
          revisionId: 'R',
          committedRowNumbers: [2],
        } as unknown as BatchCommitReceipt
      }
      if (attempt === 2) {
        // Duplicate committedRowNumbers [2, 2]
        return {
          ...makeReceipt(payload, 2),
          committedRowNumbers: [2, 2],
        }
      }
      if (attempt === 3) {
        // Forged addedRuns=999
        return {
          ...makeReceipt(payload, 3),
          expectedCounts: {
            ...payload.expectedCounts,
            addedRuns: 999,
          },
        }
      }
      if (attempt === 4) {
        // Forged skippedInvalidCount
        return {
          ...makeReceipt(payload, 4),
          skippedInvalidCount: 2,
        }
      }
      if (attempt === 5) {
        // Sparse array hole in committedRowNumbers
        const sparse: number[] = [2]
        sparse.length = 2
        return {
          ...makeReceipt(payload, 5),
          committedRowNumbers: sparse,
        }
      }
      if (attempt === 6) {
        // Control char in batchCommitId
        return {
          ...makeReceipt(payload, 6),
          batchCommitId: 'commit\u0000bad',
        }
      }
      return makeReceipt(payload, 7)
    })

    const user = userEvent.setup()
    renderStrict({
      initialText: tsv,
      initialFormat: 'tsv',
      initialRowKind: 'run',
      onCommitBatch,
    })

    for (let i = 1; i <= 6; i += 1) {
      await user.click(getButton('batch-commit-btn'))
      await waitFor(() => expect(onCommitBatch).toHaveBeenCalledTimes(i))
      expect(screen.getByRole('alert').textContent).toContain('提交未完成')
      expect(screen.queryByTestId('batch-commit-summary')).toBeNull()
      expect(getInput('batch-row-select-2').disabled).toBe(false)
      expect(getInput('batch-row-select-3').disabled).toBe(false)
    }

    // 7th attempt returns valid receipt and MUST reuse the exact same batchId & clientOperationId
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(screen.getByTestId('batch-commit-summary')).toBeTruthy())

    const firstPayload = onCommitBatch.mock.calls[0]![0]!
    for (let i = 1; i < 7; i += 1) {
      expect(onCommitBatch.mock.calls[i]![0]!.clientOperationId).toBe(
        firstPayload.clientOperationId,
      )
      expect(onCommitBatch.mock.calls[i]![0]!.batchId).toBe(firstPayload.batchId)
    }
    expect(screen.getByTestId('batch-commit-summary').textContent).toContain('已提交 2 条有效行')
  })

  test('B1 mandate: getter-throwing receipt and two-read mutating receipt are rejected without rotating retry key, and frozen snapshot resists post-return mutation', async () => {
    const tsv = '组别\t时长\nA\t1\nB\t2'
    const undos: BatchUndoPayload[] = []
    let attempt = 0
    const mutableReceiptHolder: { value: Record<string, unknown> | null } = { value: null }

    const onCommitBatch = vi.fn(async (payload: BatchCommitPayload): Promise<BatchCommitReceipt> => {
      attempt += 1
      if (attempt === 1) {
        // Getter throws on read #1
        const throwingReceipt = { ...makeReceipt(payload, 1) }
        Object.defineProperty(throwingReceipt, 'expectedCounts', {
          enumerable: true,
          get() {
            throw new Error('getter exploded on read 1')
          },
        })
        return throwingReceipt as unknown as BatchCommitReceipt
      }
      if (attempt === 2) {
        // Getter succeeds on read #1 and throws on read #2
        let reads = 0
        const secondReadThrow = { ...makeReceipt(payload, 2) }
        Object.defineProperty(secondReadThrow, 'revisionId', {
          enumerable: true,
          get() {
            reads += 1
            if (reads >= 2) {
              throw new Error('getter exploded on read 2')
            }
            return 'rev-2'
          },
        })
        return secondReadThrow as unknown as BatchCommitReceipt
      }
      if (attempt === 3) {
        // Two-read value-changing getter on expectedCounts.addedRuns (2 -> 999)
        let reads = 0
        const mutatingCounts = { ...payload.expectedCounts }
        Object.defineProperty(mutatingCounts, 'addedRuns', {
          enumerable: true,
          get() {
            reads += 1
            return reads === 1 ? payload.expectedCounts.addedRuns : 999
          },
        })
        return {
          ...makeReceipt(payload, 3),
          expectedCounts: mutatingCounts,
        }
      }
      if (attempt === 4) {
        // Two-read value-changing getter on committedRowNumbers element [1] (3 -> 99)
        let elemReads = 0
        const trickyRows = [2, 3]
        Object.defineProperty(trickyRows, 1, {
          enumerable: true,
          configurable: true,
          get() {
            elemReads += 1
            return elemReads === 1 ? 3 : 99
          },
        })
        return {
          ...makeReceipt(payload, 4),
          committedRowNumbers: trickyRows,
        }
      }
      if (attempt === 5) {
        // Two-read value-changing getter on top-level batchCommitId
        let idReads = 0
        const trickyIdReceipt = { ...makeReceipt(payload, 5) }
        Object.defineProperty(trickyIdReceipt, 'batchCommitId', {
          enumerable: true,
          get() {
            idReads += 1
            return idReads === 1 ? 'commit-5' : 'commit-5-mutated'
          },
        })
        return trickyIdReceipt as unknown as BatchCommitReceipt
      }
      // Attempt 6: valid plain receipt that caller mutates right after returning
      const valid = makeReceipt(payload, 6)
      mutableReceiptHolder.value = valid as unknown as Record<string, unknown>
      return valid
    })

    const onUndoBatch = vi.fn(async (payload: BatchUndoPayload) => {
      undos.push(payload)
    })

    const user = userEvent.setup()
    renderStrict({
      initialText: tsv,
      initialFormat: 'tsv',
      initialRowKind: 'run',
      onCommitBatch,
      onUndoBatch,
    })

    // First 5 hostile getter receipts must all fail cleanly without crashing or rotating key
    for (let i = 1; i <= 5; i += 1) {
      await user.click(getButton('batch-commit-btn'))
      await waitFor(() => expect(onCommitBatch).toHaveBeenCalledTimes(i))
      expect(screen.getByRole('alert').textContent).toContain('提交未完成')
      expect(screen.queryByTestId('batch-commit-summary')).toBeNull()
    }

    // Attempt 6 succeeds with the EXACT SAME clientOperationId & batchId
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(screen.getByTestId('batch-commit-summary')).toBeTruthy())

    const firstPayload = onCommitBatch.mock.calls[0]![0]!
    for (let i = 1; i < 6; i += 1) {
      expect(onCommitBatch.mock.calls[i]![0]!.clientOperationId).toBe(
        firstPayload.clientOperationId,
      )
      expect(onCommitBatch.mock.calls[i]![0]!.batchId).toBe(firstPayload.batchId)
    }

    // Mutate caller's original receipt object after acceptance -> frozen snapshot is immune!
    const returnedReceipt = mutableReceiptHolder.value
    expect(returnedReceipt).not.toBeNull()
    if (returnedReceipt !== null) {
      returnedReceipt.batchCommitId = 'TAMPERED_AFTER_RETURN'
      ;(returnedReceipt.committedRowNumbers as number[]).push(999)
      ;(returnedReceipt.expectedCounts as { addedRuns: number }).addedRuns = 777
    }

    // Undo uses the frozen snapshot values, NOT tampered values
    await user.click(getButton('batch-undo-btn'))
    await user.click(getButton('batch-undo-confirm-btn'))
    await waitFor(() => expect(undos).toHaveLength(1))
    expect(undos[0]?.batchCommitId).toBe('commit-6')
    expect(undos[0]?.revisionId).toBe('rev-6')
  })

  test('B1 unit: validateAndSnapshotBatchCommitReceipt returns deeply frozen snapshot and rejects invalid skippedInvalidRowNumbers', () => {
    const payload: BatchCommitPayload = {
      batchId: 'batch-1',
      clientOperationId: 'op-1',
      rowKind: 'run',
      selectedRowNumbers: [2, 3],
      rows: [],
      expectedCounts: {
        totalDataRows: 3,
        validRows: 2,
        invalidRows: 1,
        selectedValidRows: 2,
        skippedInvalidRows: 1,
        addedRuns: 2,
        addedSamples: 0,
        addedReadings: 0,
      },
      explicitClears: [],
    }
    const base = makeReceipt(payload, 1)

    // Wrong skippedInvalidRowNumbers rejected
    expect(
      validateAndSnapshotBatchCommitReceipt(
        { ...base, skippedInvalidRowNumbers: [99] },
        payload,
        [4],
      ),
    ).toBeNull()

    // Duplicate skippedInvalidRowNumbers rejected
    expect(
      validateAndSnapshotBatchCommitReceipt(
        { ...base, skippedInvalidRowNumbers: [4, 4] },
        payload,
        [4],
      ),
    ).toBeNull()

    // Valid snapshot is deeply frozen and normalized
    const frozen = validateAndSnapshotBatchCommitReceipt(
      { ...base, committedRowNumbers: [3, 2], skippedInvalidRowNumbers: [4] },
      payload,
      [4],
    )
    expect(frozen).not.toBeNull()
    expect(Object.isFrozen(frozen)).toBe(true)
    expect(Object.isFrozen(frozen?.committedRowNumbers)).toBe(true)
    expect(Object.isFrozen(frozen?.skippedInvalidRowNumbers)).toBe(true)
    expect(Object.isFrozen(frozen?.expectedCounts)).toBe(true)
    expect(frozen?.committedRowNumbers).toEqual([2, 3])
    expect(frozen?.skippedInvalidRowNumbers).toEqual([4])
    expect(frozen?.skippedInvalidCount).toBe(1)
  })

  test('B2: editing raw textarea to fix invalid row after partial commit keeps receipt/undo and committed row excluded, while altering committed row guards commit until restored, undone, or starting new batch', async () => {
    const initialTsv = '组别\t时长\nA\t1\nB'
    const commits: BatchCommitPayload[] = []
    const undos: BatchUndoPayload[] = []
    let seq = 0

    const onCommitBatch = vi.fn(async (payload: BatchCommitPayload) => {
      commits.push(payload)
      seq += 1
      return makeReceipt(payload, seq)
    })
    const onUndoBatch = vi.fn(async (payload: BatchUndoPayload) => {
      undos.push(payload)
    })

    const user = userEvent.setup()
    renderStrict({
      initialText: initialTsv,
      initialFormat: 'tsv',
      initialRowKind: 'run',
      onCommitBatch,
      onUndoBatch,
    })

    // 1. Commit valid Row 2 (A, 1); Row 3 (B) is skipped as invalid
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(commits).toHaveLength(1))
    expect(commits[0]?.selectedRowNumbers).toEqual([2])
    expect(screen.getByTestId('batch-commit-summary')).toBeTruthy()
    expect(getButton('batch-undo-btn').disabled).toBe(false)
    expect(getButton('batch-new-batch-btn').disabled).toBe(false)
    expect(getInput('batch-row-select-2').disabled).toBe(true)
    expect(getInput('batch-row-select-2').checked).toBe(false)

    // 2. Codex exact repro: fix Row 3 in raw textarea by appending `\t2`
    const rawInput = getTextArea('batch-paste-input')
    fireEvent.change(rawInput, {
      target: { value: '组别\t时长\nA\t1\nB\t2' },
    })

    // Receipt, undo button, and committed Row 2 MUST remain intact; Row 3 becomes auto-selected!
    expect(screen.queryByTestId('batch-new-batch-guard-banner')).toBeNull()
    expect(screen.getByTestId('batch-commit-summary')).toBeTruthy()
    expect(getButton('batch-undo-btn').disabled).toBe(false)
    expect(getInput('batch-row-select-2').disabled).toBe(true)
    expect(getInput('batch-row-select-2').checked).toBe(false)
    expect(getInput('batch-row-select-3').disabled).toBe(false)
    expect(getInput('batch-row-select-3').checked).toBe(true)
    expect(getButton('batch-commit-btn').disabled).toBe(false)

    // 3. Commit again -> sends ONLY Row 3 (NEVER resends committed Row 2!)
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(commits).toHaveLength(2))
    expect(commits[1]?.selectedRowNumbers).toEqual([3])
    expect(commits[1]?.clientOperationId).not.toBe(commits[0]?.clientOperationId)
    expect(getInput('batch-row-select-2').disabled).toBe(true)
    expect(getInput('batch-row-select-3').disabled).toBe(true)

    // 4. Altering a committed row in raw textarea triggers guard banner, keeps receipt/undo, blocks commit
    fireEvent.change(rawInput, {
      target: { value: '组别\t时长\nA-已改\t1\nB\t2' },
    })
    expect(screen.getByTestId('batch-new-batch-guard-banner').getAttribute('role')).toBe('alert')
    expect(getButton('batch-commit-btn').disabled).toBe(true)
    expect(getButton('batch-undo-btn').disabled).toBe(false)
    expect(getButton('batch-new-batch-btn').disabled).toBe(false)

    // 5. Restoring committed rows automatically clears guard banner and resumes in-batch mode
    fireEvent.change(rawInput, {
      target: { value: '组别\t时长\nA\t1\nB\t2\nC\t3' },
    })
    expect(screen.queryByTestId('batch-new-batch-guard-banner')).toBeNull()
    expect(getInput('batch-row-select-2').disabled).toBe(true)
    expect(getInput('batch-row-select-3').disabled).toBe(true)
    expect(getInput('batch-row-select-4').checked).toBe(true)
    expect(getButton('batch-commit-btn').disabled).toBe(false)

    // 6. Pasting a brand-new table triggers guard; clicking 另开新批次 unlocks fresh batch commit
    fireEvent.paste(rawInput, {
      clipboardData: {
        getData: () => '组别\t时长\nX\t9\nY\t8',
      },
    })
    fireEvent.change(rawInput, {
      target: { value: '组别\t时长\nX\t9\nY\t8' },
    })
    expect(screen.getByTestId('batch-new-batch-guard-banner')).toBeTruthy()
    expect(getButton('batch-commit-btn').disabled).toBe(true)
    expect(getButton('batch-undo-btn').disabled).toBe(false)

    await user.click(getButton('batch-new-batch-btn'))
    expect(screen.queryByTestId('batch-new-batch-guard-banner')).toBeNull()
    expect(screen.queryByTestId('batch-commit-summary')).toBeNull()
    expect(getInput('batch-row-select-2').disabled).toBe(false)
    expect(getInput('batch-row-select-2').checked).toBe(true)
    expect(getInput('batch-row-select-3').disabled).toBe(false)
    expect(getInput('batch-row-select-3').checked).toBe(true)
    expect(getButton('batch-commit-btn').disabled).toBe(false)

    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(commits).toHaveLength(3))
    expect(commits[2]?.selectedRowNumbers).toEqual([2, 3])
    expect(commits[2]?.rows[0]?.cells.map((c) => c.value)).toEqual(['X', '9'])

    // 7. Undo also works cleanly even while guarded by a replaced table
    fireEvent.change(rawInput, {
      target: { value: '组别\t时长\nZ\t7' },
    })
    expect(screen.getByTestId('batch-new-batch-guard-banner')).toBeTruthy()
    await user.click(getButton('batch-undo-btn'))
    await user.click(getButton('batch-undo-confirm-btn'))
    await waitFor(() => expect(undos).toHaveLength(1))
    expect(screen.queryByTestId('batch-new-batch-guard-banner')).toBeNull()
    expect(getInput('batch-row-select-2').checked).toBe(true)
    expect(getButton('batch-commit-btn').disabled).toBe(false)
  })

  test('B2 unit: doesParsedTablePreserveCommittedRows detects header/cell/validity changes strictly', () => {
    const eval1 = evaluateRawTable('组别\t时长\nA\t1\nB\t2', 'tsv')
    const anchor = {
      format: 'tsv' as const,
      headers: ['组别', '时长'],
      rowsByNumber: new Map<number, readonly string[]>([[2, ['A', '1']]]),
    }
    expect(doesParsedTablePreserveCommittedRows(eval1.parsed, eval1.validInputMatch, anchor)).toBe(
      true,
    )

    const evalEditedCommitted = evaluateRawTable('组别\t时长\nA2\t1\nB\t2', 'tsv')
    expect(
      doesParsedTablePreserveCommittedRows(
        evalEditedCommitted.parsed,
        evalEditedCommitted.validInputMatch,
        anchor,
      ),
    ).toBe(false)

    const evalRenamedHeader = evaluateRawTable('编号\t时长\nA\t1\nB\t2', 'tsv')
    expect(
      doesParsedTablePreserveCommittedRows(
        evalRenamedHeader.parsed,
        evalRenamedHeader.validInputMatch,
        anchor,
      ),
    ).toBe(false)
  })

  test('B3: appending a common column preserves over-column invalid rows as invalid across TSV, CSV, Markdown and UI without absorbing excess cells', async () => {
    // 1. Pure helper checks for TSV, CSV, and Markdown
    const tsvRaw = '组别\t时长\nA\t1\nB\t2\t1000'
    const tsvParsed = parseTable(tsvRaw, 'tsv')
    const tsvRes = tryAppendNewColumnsToRawText(
      tsvRaw,
      tsvParsed,
      'tsv',
      ['温度'],
      new Map([[2, { 温度: '25' }]]),
    )
    expect(tsvRes.ok).toBe(true)
    expect(tsvRes.rawText).toBe('组别\t时长\t温度\nA\t1\t25\nB\t2\t\t1000')
    const tsvReparsed = parseTable(tsvRes.rawText, 'tsv')
    expect(matchesTableInput(tsvRes.rawText, tsvReparsed)).toBe(true)
    expect(
      tsvReparsed.issues.some((i) => i.row === 3 && i.column === 4 && i.code === 'column-count'),
    ).toBe(true)
    expect(tsvReparsed.rows[1]?.[2]?.text).toBe('')
    expect(tsvReparsed.rows[1]?.[3]?.text).toBe('1000')

    const csvRaw = '组别,时长\nA,1\nB,2,1000'
    const csvRes = tryAppendNewColumnsToRawText(
      csvRaw,
      parseTable(csvRaw, 'csv'),
      'csv',
      ['温度'],
      new Map([[2, { 温度: '25' }]]),
    )
    expect(csvRes.ok).toBe(true)
    expect(csvRes.rawText).toBe('组别,时长,温度\nA,1,25\nB,2,,1000')
    expect(
      parseTable(csvRes.rawText, 'csv').issues.some(
        (i) => i.row === 3 && i.column === 4 && i.code === 'column-count',
      ),
    ).toBe(true)

    const mdRaw = '| 组别 | 时长 |\n| --- | --- |\n| A | 1 |\n| B | 2 | 1000 |'
    const mdRes = tryAppendNewColumnsToRawText(
      mdRaw,
      parseTable(mdRaw, 'markdown'),
      'markdown',
      ['温度'],
      new Map([[2, { 温度: '25' }]]),
    )
    expect(mdRes.ok).toBe(true)
    const mdReparsed = parseTable(mdRes.rawText, 'markdown')
    expect(matchesTableInput(mdRes.rawText, mdReparsed)).toBe(true)
    expect(mdReparsed.rows[0]?.map((c) => c.text)).toEqual(['A', '1', '25'])
    expect(mdReparsed.rows[1]?.map((c) => c.text)).toEqual(['B', '2', '', '1000'])
    expect(
      mdReparsed.issues.some((i) => i.row === 3 && i.column === 4 && i.code === 'column-count'),
    ).toBe(true)

    // Unrepresentable Markdown common value leaves rawText untouched
    const mdBad = tryAppendNewColumnsToRawText(
      mdRaw,
      parseTable(mdRaw, 'markdown'),
      'markdown',
      ['温度'],
      new Map([[2, { 温度: 'A\\|B' }]]),
    )
    expect(mdBad.ok).toBe(false)
    expect(mdBad.rawText).toBe(mdRaw)
    expect(
      appendNewColumnsToRawText(
        mdRaw,
        parseTable(mdRaw, 'markdown'),
        'markdown',
        ['温度'],
        new Map([[2, { 温度: 'A\\|B' }]]),
      ),
    ).toBe(mdRaw)

    // 2. Full BatchView UI reproduction of Codex B3 scenario
    const commits: BatchCommitPayload[] = []
    const user = userEvent.setup()
    renderStrict({
      initialText: tsvRaw,
      initialFormat: 'tsv',
      initialRowKind: 'run',
      commonHeaders: ['温度'],
      onCommitBatch: vi.fn(async (payload) => {
        commits.push(payload)
        return makeReceipt(payload, commits.length)
      }),
    })

    expect(getInput('batch-row-select-3').disabled).toBe(true)
    await user.type(getInput('batch-common-input-温度'), '25')
    await user.click(getButton('batch-common-apply-btn'))

    // Row 2 gets 温度=25; Row 3 MUST stay invalid and disabled with empty 温度 and excess 1000 untouched
    expect(getInput('batch-cell-input-2-3').value).toBe('25')
    expect(getInput('batch-row-select-3').disabled).toBe(true)
    expect(getInput('batch-row-select-3').checked).toBe(false)
    expect(within(screen.getByTestId('batch-row-3')).getByText('无效行（不可提交）')).toBeTruthy()
    expect(getTextArea('batch-paste-input').value).toBe('组别\t时长\t温度\nA\t1\t25\nB\t2\t\t1000')

    // Commit only sends Row 2 and skips invalid Row 3
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(commits).toHaveLength(1))
    expect(commits[0]?.selectedRowNumbers).toEqual([2])
    expect(commits[0]?.expectedCounts.skippedInvalidRows).toBe(1)
  })

  test('B4 UI: Markdown cell edit and common apply explicitly reject A\\|B, multiline paste, and leading/trailing spaces with role="alert" while preserving rawText verbatim', async () => {
    const mdRaw = '| 组别 | 表达式 |\n| --- | --- |\n| M-01 | y |'
    const user = userEvent.setup()
    renderStrict({
      initialText: mdRaw,
      initialFormat: 'markdown',
      commonHeaders: ['表达式'],
      onCommitBatch: vi.fn(async (p) => makeReceipt(p, 1)),
    })

    // First verify rejecting `A\|B` BEFORE any valid edit adds NO stray exception badge and preserves rawText
    fireEvent.change(getInput('batch-cell-input-2-2'), { target: { value: 'A\\|B' } })
    expect(screen.getByRole('alert').textContent).toContain('无法无损表达')
    expect(getTextArea('batch-paste-input').value).toBe(mdRaw)
    expect(getInput('batch-cell-input-2-2').value).toBe('y')
    expect(within(screen.getByTestId('batch-row-2')).queryByText('单行例外')).toBeNull()

    // Lossless edit `A|B` succeeds and clears alert
    fireEvent.change(getInput('batch-cell-input-2-2'), { target: { value: 'A|B' } })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(getInput('batch-cell-input-2-2').value).toBe('A|B')
    const rawAfterValidEdit = getTextArea('batch-paste-input').value
    expect(rawAfterValidEdit).toContain('A\\|B')

    // Unrepresentable literal `A\|B` after valid edit is rejected with role="alert" and rawText preserved verbatim
    fireEvent.change(getInput('batch-cell-input-2-2'), { target: { value: 'A\\|B' } })
    expect(screen.getByRole('alert').textContent).toContain('无法无损表达')
    expect(getTextArea('batch-paste-input').value).toBe(rawAfterValidEdit)
    expect(getInput('batch-cell-input-2-2').value).toBe('A|B')

    // Leading/trailing ASCII spaces in Markdown cell rejected with role="alert" and rawText preserved
    fireEvent.change(getInput('batch-cell-input-2-2'), { target: { value: ' leading' } })
    expect(screen.getByRole('alert').textContent).toContain('首尾空格')
    expect(getTextArea('batch-paste-input').value).toBe(rawAfterValidEdit)

    // Multiline paste `a\nb` into Markdown cell is intercepted & rejected with role="alert" (rawText preserved)
    fireEvent.paste(getInput('batch-cell-input-2-2'), {
      clipboardData: {
        getData: () => 'a\nb',
      },
    })
    expect(screen.getByRole('alert').textContent).toContain('不支持换行符')
    expect(getTextArea('batch-paste-input').value).toBe(rawAfterValidEdit)

    // Common value apply with `A\|B` also rejected without mutating rawText
    fireEvent.change(getInput('batch-common-input-表达式'), { target: { value: 'A\\|B' } })
    await user.click(getInput('batch-common-override-exceptions'))
    await user.click(getButton('batch-common-apply-btn'))
    expect(screen.getByRole('alert').textContent).toContain('无法无损表达')
    expect(getTextArea('batch-paste-input').value).toBe(rawAfterValidEdit)
  })

  test('P1-1: whole-batch undo while requiresNewBatchConfirm clears stale explicitClears, exceptions, and confirmedExecRows on a replaced table', async () => {
    const initialTsv = '组别\t时长\nA\t1\nB\t2'
    const commits: BatchCommitPayload[] = []
    const undos: BatchUndoPayload[] = []
    let seq = 0

    const user = userEvent.setup()
    renderStrict({
      initialText: initialTsv,
      initialFormat: 'tsv',
      initialRowKind: 'run',
      plannedToExecutionMode: true,
      onCommitBatch: vi.fn(async (payload) => {
        commits.push(payload)
        seq += 1
        return makeReceipt(payload, seq)
      }),
      onUndoBatch: vi.fn(async (payload) => {
        undos.push(payload)
      }),
    })

    // 1. Uncheck Row 3, confirm exec on Row 2, and commit Row 2 only
    await user.click(getInput('batch-row-select-3'))
    await user.click(getInput('batch-row-confirm-exec-2'))
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(commits).toHaveLength(1))
    expect(commits[0]?.selectedRowNumbers).toEqual([2])

    // 2. On uncommitted Row 3: mark col 2 explicit clear (also marks single-row exception) AND check confirm-exec
    await user.click(getButton('batch-cell-clear-3-2'))
    await user.click(getInput('batch-row-confirm-exec-3'))
    expect(getButton('batch-cell-clear-3-2').getAttribute('aria-pressed')).toBe('true')
    expect(within(screen.getByTestId('batch-row-3')).getByText('单行例外')).toBeTruthy()
    expect(getInput('batch-row-confirm-exec-3').checked).toBe(true)

    // 3. Replace raw textarea with a brand-new table -> triggers requiresNewBatchConfirm guard
    fireEvent.change(getTextArea('batch-paste-input'), {
      target: { value: '组别\t时长\nX\t9\nY\t8' },
    })
    expect(screen.getByTestId('batch-new-batch-guard-banner')).toBeTruthy()
    expect(getButton('batch-commit-btn').disabled).toBe(true)

    // 4. Whole-batch undo unlocks the replaced table cleanly without leaking stale clears/exceptions/exec-confirms
    await user.click(getButton('batch-undo-btn'))
    await user.click(getButton('batch-undo-confirm-btn'))
    await waitFor(() => expect(undos).toHaveLength(1))

    expect(screen.queryByTestId('batch-new-batch-guard-banner')).toBeNull()
    expect(getInput('batch-cell-input-3-2').value).toBe('8')
    expect(getButton('batch-cell-clear-3-2').getAttribute('aria-pressed')).toBe('false')
    expect(within(screen.getByTestId('batch-row-3')).queryByText('显式清空')).toBeNull()
    expect(within(screen.getByTestId('batch-row-3')).queryByText('单行例外')).toBeNull()
    expect(getInput('batch-row-confirm-exec-2').checked).toBe(false)
    expect(getInput('batch-row-confirm-exec-3').checked).toBe(false)
    expect(getButton('batch-commit-btn').disabled).toBe(true)
  })

  test('P2-1: validateAndSnapshotBatchCommitReceipt and BatchView reject -0 in zero-valued expectedCounts and skippedInvalidCount without rotating retry key', async () => {
    const tsv = '组别\t时长\nA\t1\nB\t2'
    let attempt = 0
    const onCommitBatch = vi.fn(async (payload: BatchCommitPayload): Promise<BatchCommitReceipt> => {
      attempt += 1
      if (attempt === 1) {
        // -0 in expectedCounts.addedSamples
        return {
          ...makeReceipt(payload, 1),
          expectedCounts: {
            ...payload.expectedCounts,
            addedSamples: -0,
          },
        }
      }
      if (attempt === 2) {
        // -0 in skippedInvalidCount
        return {
          ...makeReceipt(payload, 2),
          skippedInvalidCount: -0,
        }
      }
      return makeReceipt(payload, 3)
    })

    const user = userEvent.setup()
    renderStrict({
      initialText: tsv,
      initialFormat: 'tsv',
      initialRowKind: 'run',
      onCommitBatch,
    })

    // 1st attempt (-0 in addedSamples) rejected without rotating key
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(onCommitBatch).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('alert').textContent).toContain('提交未完成')
    expect(screen.queryByTestId('batch-commit-summary')).toBeNull()

    // 2nd attempt (-0 in skippedInvalidCount) rejected with SAME key
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(onCommitBatch).toHaveBeenCalledTimes(2))
    expect(onCommitBatch.mock.calls[1]![0]!.clientOperationId).toBe(
      onCommitBatch.mock.calls[0]![0]!.clientOperationId,
    )
    expect(screen.queryByTestId('batch-commit-summary')).toBeNull()

    // Direct pure-helper assertion for -0
    const samplePayload = onCommitBatch.mock.calls[0]![0]!
    expect(
      validateAndSnapshotBatchCommitReceipt(
        {
          ...makeReceipt(samplePayload, 9),
          expectedCounts: { ...samplePayload.expectedCounts, addedReadings: -0 },
        },
        samplePayload,
        [],
      ),
    ).toBeNull()
    expect(
      validateAndSnapshotBatchCommitReceipt(
        {
          ...makeReceipt(samplePayload, 10),
          skippedInvalidCount: -0,
        },
        samplePayload,
        [],
      ),
    ).toBeNull()

    // 3rd attempt succeeds with exact same clientOperationId & batchId
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(screen.getByTestId('batch-commit-summary')).toBeTruthy())
    expect(onCommitBatch.mock.calls[2]![0]!.clientOperationId).toBe(
      onCommitBatch.mock.calls[0]![0]!.clientOperationId,
    )
    expect(onCommitBatch.mock.calls[2]![0]!.batchId).toBe(
      onCommitBatch.mock.calls[0]![0]!.batchId,
    )
  })

  test('P2-5: same-tick click(commit)+click(new-batch) cannot race in-flight commit, and batch-intent-summary reports 0/blocked while requiresNewBatchConfirm is active', async () => {
    const initialTsv = '组别\t时长\nA\t1\nB\t2'
    const secondCommitDeferred = createDeferred<BatchCommitReceipt>()
    let commitCall = 0
    const commits: BatchCommitPayload[] = []

    const onCommitBatch = vi.fn((payload: BatchCommitPayload) => {
      commits.push(payload)
      commitCall += 1
      if (commitCall === 1) {
        return Promise.resolve(makeReceipt(payload, 1))
      }
      return secondCommitDeferred.promise
    })

    const user = userEvent.setup()
    renderStrict({
      initialText: initialTsv,
      initialFormat: 'tsv',
      initialRowKind: 'run',
      onCommitBatch,
    })

    // 1. Commit Row 2 only so batch-new-batch-btn is mounted and Row 3 remains committable
    await user.click(getInput('batch-row-select-3'))
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(screen.getByTestId('batch-commit-summary')).toBeTruthy())

    // 2. Re-select Row 3 and trigger commit + same-tick new-batch click before React re-renders disabled state
    await user.click(getInput('batch-row-select-3'))
    const commitBtn = getButton('batch-commit-btn')
    const newBatchBtn = getButton('batch-new-batch-btn')

    fireEvent.click(commitBtn)
    fireEvent.click(newBatchBtn)

    // In-flight guard MUST block same-tick new-batch click so receipt #1 and committed Row 2 stay intact!
    expect(commits).toHaveLength(2)
    expect(screen.getByTestId('batch-commit-summary')).toBeTruthy()
    expect(getInput('batch-row-select-2').disabled).toBe(true)

    // Resolve the 2nd commit cleanly
    await act(async () => {
      secondCommitDeferred.resolve(makeReceipt(commits[1]!, 2))
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(getInput('batch-row-select-3').disabled).toBe(true)
    })

    // 3. Replace raw textarea to trigger requiresNewBatchConfirm and verify batch-intent-summary says 0 / blocked
    fireEvent.change(getTextArea('batch-paste-input'), {
      target: { value: '组别\t时长\nX\t9\nY\t8' },
    })
    expect(screen.getByTestId('batch-new-batch-guard-banner')).toBeTruthy()
    const intentSummary = screen.getByTestId('batch-intent-summary')
    expect(intentSummary.textContent).toContain('0 条')
    expect(intentSummary.textContent).toContain('已阻止提交')
    expect(intentSummary.textContent).not.toContain('2 次独立运行')
  })
})

describe('Codex 6ba3e0f regression suite: B1 uncertain commit lock & callback mutation isolation, B2 content-bound planned-to-execution confirmations & row metadata isolation', () => {
  test('B1 unit: deepFreezeBatchCommitPayload, cloneBatchCommitPayload, buildBatchCommitPlan counts/invalidRows fingerprint, and computeBatchRowContentSignature', () => {
    const tsvWithInvalid = '组别\t时长\nA\t1\nB'
    const tsvFixed = '组别\t时长\nA\t1\nB\t2'
    const evalInvalid = evaluateRawTable(tsvWithInvalid, 'tsv')
    const evalFixed = evaluateRawTable(tsvFixed, 'tsv')

    // Same selectedRowNumbers [2], but skippedInvalidRows changed 1 -> 0 and invalidRowNumbers [3] -> []
    const planWithInvalid = buildBatchCommitPlan(
      evalInvalid.parsed,
      'run',
      new Set([2]),
      new Set(),
      new Set(),
      new Set(),
      true,
      new Set([2]),
    )
    const planFixedSameSelected = buildBatchCommitPlan(
      evalFixed.parsed,
      'run',
      new Set([2]),
      new Set(),
      new Set(),
      new Set(),
      true,
      new Set([2]),
    )
    expect(planWithInvalid.submittableRowNumbers).toEqual([2])
    expect(planFixedSameSelected.submittableRowNumbers).toEqual([2])
    expect(planWithInvalid.submittablePlan.counts.skippedInvalidRows).toBe(1)
    expect(planFixedSameSelected.submittablePlan.counts.skippedInvalidRows).toBe(0)
    expect(planFixedSameSelected.fingerprint).not.toBe(planWithInvalid.fingerprint)

    // Deep freeze & deep clone isolation
    const rawPayload: BatchCommitPayload = {
      batchId: 'batch-orig',
      clientOperationId: 'op-orig',
      rowKind: 'run',
      selectedRowNumbers: [2],
      rows: planWithInvalid.rows,
      expectedCounts: planWithInvalid.submittablePlan.counts,
      explicitClears: [{ row: 2, column: 2 }],
      confirmExecutionRowNumbers: [2],
    }
    const frozen = deepFreezeBatchCommitPayload(rawPayload)
    expect(Object.isFrozen(frozen)).toBe(true)
    expect(Object.isFrozen(frozen.selectedRowNumbers)).toBe(true)
    expect(Object.isFrozen(frozen.rows)).toBe(true)
    expect(Object.isFrozen(frozen.rows[0])).toBe(true)
    expect(Object.isFrozen(frozen.rows[0]?.cells)).toBe(true)
    expect(Object.isFrozen(frozen.rows[0]?.cells[0])).toBe(true)
    expect(Object.isFrozen(frozen.expectedCounts)).toBe(true)
    expect(Object.isFrozen(frozen.explicitClears)).toBe(true)
    expect(Object.isFrozen(frozen.explicitClears[0])).toBe(true)
    expect(Object.isFrozen(frozen.confirmExecutionRowNumbers)).toBe(true)

    const mutableCopy = cloneBatchCommitPayload(frozen)
    expect(Object.isFrozen(mutableCopy)).toBe(false)
    expect(mutableCopy).not.toBe(frozen)
    expect(mutableCopy.rows).not.toBe(frozen.rows)
    expect(mutableCopy.rows[0]).not.toBe(frozen.rows[0])
    expect(mutableCopy.rows[0]?.cells[0]).not.toBe(frozen.rows[0]?.cells[0])
    expect(mutableCopy.expectedCounts).not.toBe(frozen.expectedCounts)
    expect(mutableCopy.explicitClears[0]).not.toBe(frozen.explicitClears[0])
    expect(mutableCopy.confirmExecutionRowNumbers).not.toBe(frozen.confirmExecutionRowNumbers)

    ;(mutableCopy.rows as unknown[]).pop()
    ;(mutableCopy.selectedRowNumbers as number[]).pop()
    ;(mutableCopy.expectedCounts as { addedRuns: number }).addedRuns = 999
    expect(frozen.rows).toHaveLength(1)
    expect(frozen.selectedRowNumbers).toEqual([2])
    expect(frozen.expectedCounts.addedRuns).toBe(1)

    // computeBatchRowContentSignature sensitivity
    expect(computeBatchRowContentSignature(evalInvalid.parsed, 3, new Set())).toBeNull()
    expect(computeBatchRowContentSignature(evalInvalid.parsed, 99, new Set())).toBeNull()
    const sigBase = computeBatchRowContentSignature(evalFixed.parsed, 2, new Set())
    const sigCleared = computeBatchRowContentSignature(evalFixed.parsed, 2, new Set(['2:2']))
    const evalRenamedHeader = evaluateRawTable('编号\t时长\nA\t1\nB\t2', 'tsv')
    const sigRenamed = computeBatchRowContentSignature(evalRenamedHeader.parsed, 2, new Set())
    expect(sigBase).not.toBeNull()
    expect(sigCleared).not.toBe(sigBase)
    expect(sigRenamed).not.toBe(sigBase)
  })

  test('B1 Repro ① (inline repair + uncheck check): partial receipt locks original immutable request, preserves B\\t2 draft, prevents duplicate A or key-reuse with changed skippedInvalidRows, and verifies before committing only Row 3', async () => {
    const initialTsv = '组别\t时长\nA\t1\nB'
    const receivedPayloads: BatchCommitPayload[] = []
    const serverWritesByOp = new Map<string, readonly string[]>()
    const allCommittedRowsLog: string[] = []
    let seq = 0

    // Simulate idempotent backend deduplicating by clientOperationId:
    // Attempt 1 writes [2] ('A:1') on server, but returns a partial/corrupt receipt!
    const onCommitBatch = vi.fn(async (payload: BatchCommitPayload): Promise<BatchCommitReceipt> => {
      receivedPayloads.push(cloneBatchCommitPayload(payload))
      const rowLabels = payload.rows.map((r) => r.cells.map((c) => c.value ?? '').join(':'))
      if (!serverWritesByOp.has(payload.clientOperationId)) {
        serverWritesByOp.set(payload.clientOperationId, rowLabels)
        allCommittedRowsLog.push(...rowLabels)
      }
      if (receivedPayloads.length === 1) {
        return {
          batchCommitId: 'C',
          revisionId: 'R',
          committedRowNumbers: [2],
        } as unknown as BatchCommitReceipt
      }
      seq += 1
      return makeReceipt(payload, seq)
    })

    const user = userEvent.setup()
    renderStrict({
      initialText: initialTsv,
      initialFormat: 'tsv',
      initialRowKind: 'run',
      onCommitBatch,
    })

    // 1. Submit valid Row 2 -> backend writes A:1, returns incomplete receipt
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(receivedPayloads).toHaveLength(1))

    const firstOp = receivedPayloads[0]!
    expect(firstOp.selectedRowNumbers).toEqual([2])
    expect(firstOp.expectedCounts.skippedInvalidRows).toBe(1)
    expect(screen.getByTestId('batch-uncertain-commit-banner').getAttribute('role')).toBe('alert')
    expect(screen.queryByTestId('batch-commit-summary')).toBeNull()

    // 2. Repair Row 3 inline via 修正此行 -> B\t2
    await user.click(getButton('batch-fix-row-btn-3'))
    fireEvent.change(getTextArea('batch-fix-row-input-3'), { target: { value: 'B\t2' } })
    await user.click(getButton('batch-fix-row-apply-3'))

    // Edited raw text B\t2 is preserved; normal commit MUST be blocked (cannot send [2,3] with new key!)
    expect(getTextArea('batch-paste-input').value).toBe('组别\t时长\nA\t1\nB\t2')
    expect(getButton('batch-commit-btn').disabled).toBe(true)
    expect(screen.getByTestId('batch-intent-summary').textContent).toContain('0 条')
    expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()
    expect(getButton('batch-retry-uncertain-commit-btn').disabled).toBe(false)
    expect(getButton('batch-discard-uncertain-commit-btn').disabled).toBe(false)

    // 3. Even if user unchecks Row 3 so selectedRowNumbers is [2] again, skippedInvalidRows changed (1 -> 0):
    // batch-commit-btn MUST remain disabled so old key cannot carry mutated skippedInvalidRows=0!
    await user.click(getInput('batch-row-select-3'))
    expect(getInput('batch-row-select-3').checked).toBe(false)
    expect(getButton('batch-commit-btn').disabled).toBe(true)

    // Re-check Row 3 cleanly before verifying Row 2
    await user.click(getInput('batch-row-select-3'))
    expect(getInput('batch-row-select-3').checked).toBe(true)
    expect(getButton('batch-commit-btn').disabled).toBe(true)

    // 4. Click "原样重试核实上次提交" -> sends EXACT immutable [2] (skippedInvalidRows=1, original op key)
    await user.click(getButton('batch-retry-uncertain-commit-btn'))
    await waitFor(() => expect(receivedPayloads).toHaveLength(2))

    const retryOp = receivedPayloads[1]!
    expect(retryOp.clientOperationId).toBe(firstOp.clientOperationId)
    expect(retryOp.batchId).toBe(firstOp.batchId)
    expect(retryOp.selectedRowNumbers).toEqual([2])
    expect(retryOp.expectedCounts.skippedInvalidRows).toBe(1)
    expect(retryOp.rows.map((r) => r.cells.map((c) => c.value))).toEqual([['A', '1']])

    // Valid receipt unlocks reconciliation: Row 2 locked committed, B\t2 preserved, Row 3 auto-selected!
    expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull()
    expect(screen.getByTestId('batch-commit-summary')).toBeTruthy()
    expect(getTextArea('batch-paste-input').value).toBe('组别\t时长\nA\t1\nB\t2')
    expect(getInput('batch-row-select-2').disabled).toBe(true)
    expect(getInput('batch-row-select-2').checked).toBe(false)
    expect(getInput('batch-row-select-3').disabled).toBe(false)
    expect(getInput('batch-row-select-3').checked).toBe(true)
    expect(getButton('batch-commit-btn').disabled).toBe(false)

    // 5. Now commit ONLY Row 3 with a brand-new key -> ZERO duplicate A on server!
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(receivedPayloads).toHaveLength(3))

    const thirdOp = receivedPayloads[2]!
    expect(thirdOp.selectedRowNumbers).toEqual([3])
    expect(thirdOp.expectedCounts.skippedInvalidRows).toBe(0)
    expect(thirdOp.clientOperationId).not.toBe(firstOp.clientOperationId)
    expect(thirdOp.batchId).not.toBe(firstOp.batchId)
    expect(allCommittedRowsLog).toEqual(['A:1', 'B:2'])
  })

  test('B1 Repro ① (raw textarea repair, altered committed row reconciliation, and explicit discard button)', async () => {
    const initialTsv = '组别\t时长\nA\t1\nB'
    const payloads: BatchCommitPayload[] = []
    let failCount = 1
    let seq = 0

    const onCommitBatch = vi.fn(async (payload: BatchCommitPayload): Promise<BatchCommitReceipt> => {
      payloads.push(cloneBatchCommitPayload(payload))
      if (failCount > 0) {
        failCount -= 1
        return {
          batchCommitId: 'C-partial',
          revisionId: 'R-partial',
          committedRowNumbers: [2],
        } as unknown as BatchCommitReceipt
      }
      seq += 1
      return makeReceipt(payload, seq)
    })

    const user = userEvent.setup()

    // Case A: Raw textarea edit fixes Row 3 -> B\t2, verbatim retry verifies [2] and readies ONLY [3]
    const firstRender = renderStrict({
      initialText: initialTsv,
      initialFormat: 'tsv',
      initialRowKind: 'run',
      onCommitBatch,
    })

    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(payloads).toHaveLength(1))
    expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()

    // Edit raw textarea directly to fix Row 3 -> B\t2 (must NOT clear uncertainPendingCommit!)
    fireEvent.change(getTextArea('batch-paste-input'), {
      target: { value: '组别\t时长\nA\t1\nB\t2' },
    })
    expect(getTextArea('batch-paste-input').value).toBe('组别\t时长\nA\t1\nB\t2')
    expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()
    expect(getButton('batch-commit-btn').disabled).toBe(true)

    // Verbatim retry verifies Row 2, keeps B\t2, selects ONLY Row 3
    await user.click(getButton('batch-retry-uncertain-commit-btn'))
    await waitFor(() => expect(payloads).toHaveLength(2))
    expect(payloads[1]!.clientOperationId).toBe(payloads[0]!.clientOperationId)
    expect(payloads[1]!.selectedRowNumbers).toEqual([2])
    expect(payloads[1]!.expectedCounts.skippedInvalidRows).toBe(1)
    expect(getInput('batch-row-select-2').disabled).toBe(true)
    expect(getInput('batch-row-select-3').checked).toBe(true)
    expect(getButton('batch-commit-btn').disabled).toBe(false)

    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(payloads).toHaveLength(3))
    expect(payloads[2]!.selectedRowNumbers).toEqual([3])
    expect(payloads[2]!.clientOperationId).not.toBe(payloads[0]!.clientOperationId)
    firstRender.unmount()

    // Case B: While uncertain, user alters committed Row 2 (A\t1 -> A\t99); verbatim retry verifies A\t1 landed
    // and activates batch-new-batch-guard-banner while preserving raw text and whole-batch undo
    payloads.length = 0
    failCount = 1
    const secondRender = renderStrict({
      initialText: initialTsv,
      initialFormat: 'tsv',
      initialRowKind: 'run',
      onCommitBatch,
      onUndoBatch: vi.fn(async () => undefined),
    })

    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(payloads).toHaveLength(1))
    fireEvent.change(getTextArea('batch-paste-input'), {
      target: { value: '组别\t时长\nA\t99\nB\t2' },
    })
    expect(getButton('batch-commit-btn').disabled).toBe(true)

    await user.click(getButton('batch-retry-uncertain-commit-btn'))
    await waitFor(() => expect(payloads).toHaveLength(2))
    expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull()
    expect(screen.getByTestId('batch-new-batch-guard-banner')).toBeTruthy()
    expect(getTextArea('batch-paste-input').value).toBe('组别\t时长\nA\t99\nB\t2')
    expect(getButton('batch-commit-btn').disabled).toBe(true)
    expect(getButton('batch-undo-btn').disabled).toBe(false)
    secondRender.unmount()

    // Case C: Honest two-step abandon dialog unlocks current draft [2, 3] with a brand-new key
    // without falsely claiming the previous commit was confirmed not persisted
    payloads.length = 0
    failCount = 1
    renderStrict({
      initialText: initialTsv,
      initialFormat: 'tsv',
      initialRowKind: 'run',
      onCommitBatch,
    })

    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(payloads).toHaveLength(1))
    fireEvent.change(getTextArea('batch-paste-input'), {
      target: { value: '组别\t时长\nA\t1\nB\t2' },
    })
    expect(getButton('batch-commit-btn').disabled).toBe(true)

    await user.click(getButton('batch-discard-uncertain-commit-btn'))
    expect(screen.getByTestId('batch-abandon-uncertain-dialog')).toBeTruthy()
    expect(getButton('batch-abandon-uncertain-confirm-btn').disabled).toBe(true)
    await user.click(getInput('batch-abandon-uncertain-ack'))
    expect(getButton('batch-abandon-uncertain-confirm-btn').disabled).toBe(false)
    await user.click(getButton('batch-abandon-uncertain-confirm-btn'))

    expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull()
    expect(screen.queryByTestId('batch-abandon-uncertain-dialog')).toBeNull()
    const abandonNotice = screen.getByTestId('batch-unverified-abandon-notice')
    expect(abandonNotice.getAttribute('role')).toBe('status')
    expect(abandonNotice.textContent).toContain('未确认上次提交是否已落盘')
    expect(document.body.textContent).not.toContain('已核实未落盘')
    expect(document.body.textContent).not.toContain('已确认上次提交未落盘')
    expect(getTextArea('batch-paste-input').value).toBe('组别\t时长\nA\t1\nB\t2')
    expect(getButton('batch-commit-btn').disabled).toBe(false)

    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(payloads).toHaveLength(2))
    expect(payloads[1]!.selectedRowNumbers).toEqual([2, 3])
    expect(payloads[1]!.clientOperationId).not.toBe(payloads[0]!.clientOperationId)
    expect(payloads[1]!.batchId).not.toBe(payloads[0]!.batchId)
    expect(screen.queryByTestId('batch-unverified-abandon-notice')).toBeNull()
  })

  test('B1 callback mutation attack: mutating payload.rows.pop(), selectedRowNumbers.pop(), expectedCounts.addedRuns=999 and echoing mutated fields is rejected without corrupting frozen retry baseline', async () => {
    const tsv = '组别\t时长\nA\t1\nB\t2'
    const snapshotsAtEntry: BatchCommitPayload[] = []
    let attempt = 0

    const onCommitBatch = vi.fn(async (payload: BatchCommitPayload): Promise<BatchCommitReceipt> => {
      attempt += 1
      snapshotsAtEntry.push(cloneBatchCommitPayload(payload))

      if (attempt === 1) {
        // Malicious callback mutates every nested structure in place and echoes mutated values!
        const mutable = payload as unknown as {
          batchId: string
          clientOperationId: string
          selectedRowNumbers: number[]
          rows: unknown[]
          expectedCounts: { addedRuns: number; selectedValidRows: number }
        }
        mutable.rows.pop()
        mutable.selectedRowNumbers.pop()
        mutable.expectedCounts.addedRuns = 999
        mutable.expectedCounts.selectedValidRows = 1
        mutable.batchId = 'mutated-batch-id'
        mutable.clientOperationId = 'mutated-op-id'
        return {
          batchCommitId: 'commit-mutated',
          revisionId: 'rev-mutated',
          batchId: payload.batchId,
          clientOperationId: payload.clientOperationId,
          rowKind: payload.rowKind,
          committedRowNumbers: [...payload.selectedRowNumbers],
          skippedInvalidCount: payload.expectedCounts.skippedInvalidRows,
          expectedCounts: { ...payload.expectedCounts },
          committedAt: '2026-12-25T05:00:00Z',
        }
      }

      return makeReceipt(payload, 2)
    })

    const user = userEvent.setup()
    renderStrict({
      initialText: tsv,
      initialFormat: 'tsv',
      initialRowKind: 'run',
      onCommitBatch,
    })

    // 1st attempt: mutated echo MUST be rejected; rows remain uncommitted; uncertain lock active
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(snapshotsAtEntry).toHaveLength(1))
    expect(screen.getByTestId('batch-uncertain-commit-banner').getAttribute('role')).toBe('alert')
    expect(screen.queryByTestId('batch-commit-summary')).toBeNull()
    expect(getInput('batch-row-select-2').disabled).toBe(false)
    expect(getInput('batch-row-select-3').disabled).toBe(false)

    // 2nd attempt: retry receives an untouched fresh clone of the frozen baseline!
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(screen.getByTestId('batch-commit-summary')).toBeTruthy())
    expect(snapshotsAtEntry).toHaveLength(2)

    const first = snapshotsAtEntry[0]!
    const second = snapshotsAtEntry[1]!
    expect(second.batchId).toBe(first.batchId)
    expect(second.clientOperationId).toBe(first.clientOperationId)
    expect(second.selectedRowNumbers).toEqual([2, 3])
    expect(second.rows).toHaveLength(2)
    expect(second.expectedCounts.addedRuns).toBe(2)
    expect(second.expectedCounts.selectedValidRows).toBe(2)
    expect(screen.getByTestId('batch-commit-summary').textContent).toContain('已提交 2 条有效行')
  })

  test('B2 Repro ②: plannedToExecutionMode clears row confirmation on cell edit, common value modification, and explicit clear toggle, and never resurrects on revert', async () => {
    const tsv = '组别\t时长\nA\t1\nB\t2'
    const commits: BatchCommitPayload[] = []
    const user = userEvent.setup()

    const firstRender = renderStrict({
      initialText: tsv,
      initialFormat: 'tsv',
      initialRowKind: 'run',
      plannedToExecutionMode: true,
      onCommitBatch: vi.fn(async (payload) => {
        commits.push(cloneBatchCommitPayload(payload))
        return makeReceipt(payload, commits.length)
      }),
    })

    // 1. Confirm Row 2
    await user.click(getInput('batch-row-confirm-exec-2'))
    expect(getInput('batch-row-confirm-exec-2').checked).toBe(true)

    // 2. Edit Row 2 from A/1 to C/3 -> Row 2 confirmation MUST immediately clear!
    fireEvent.change(getInput('batch-cell-input-2-1'), { target: { value: 'C' } })
    expect(getInput('batch-row-confirm-exec-2').checked).toBe(false)
    fireEvent.change(getInput('batch-cell-input-2-2'), { target: { value: '3' } })
    expect(getInput('batch-row-confirm-exec-2').checked).toBe(false)

    // 3. Confirm Row 3 -> Row 2 stays unchecked and commit MUST remain disabled!
    await user.click(getInput('batch-row-confirm-exec-3'))
    expect(getInput('batch-row-confirm-exec-3').checked).toBe(true)
    expect(getInput('batch-row-confirm-exec-2').checked).toBe(false)
    expect(getButton('batch-commit-btn').disabled).toBe(true)

    // 4. Reverting C/3 back to A/1 MUST NOT silently resurrect Row 2's old confirmation!
    fireEvent.change(getInput('batch-cell-input-2-1'), { target: { value: 'A' } })
    fireEvent.change(getInput('batch-cell-input-2-2'), { target: { value: '1' } })
    expect(getInput('batch-row-confirm-exec-2').checked).toBe(false)
    expect(getButton('batch-commit-btn').disabled).toBe(true)

    // 5. Explicit clear toggle also invalidates confirmation
    await user.click(getInput('batch-row-confirm-exec-2'))
    expect(getButton('batch-commit-btn').disabled).toBe(false)
    await user.click(getButton('batch-cell-clear-2-2'))
    expect(getInput('batch-row-confirm-exec-2').checked).toBe(false)
    expect(getButton('batch-commit-btn').disabled).toBe(true)
    firstRender.unmount()

    // 6. Common value modification invalidates modified rows while keeping untouched exception rows confirmed
    const commonTsv = '组别\t温度\t时长\nA\t25\t1\nB\t25\t2'
    renderStrict({
      initialText: commonTsv,
      initialFormat: 'tsv',
      initialRowKind: 'run',
      commonHeaders: ['温度', '时长'],
      plannedToExecutionMode: true,
      onCommitBatch: vi.fn(async (payload) => {
        commits.push(cloneBatchCommitPayload(payload))
        return makeReceipt(payload, commits.length)
      }),
    })

    // Make Row 2 a single-row exception on 温度, then confirm BOTH Row 2 and Row 3
    fireEvent.change(getInput('batch-cell-input-2-2'), { target: { value: '40' } })
    await user.click(getInput('batch-row-confirm-exec-2'))
    await user.click(getInput('batch-row-confirm-exec-3'))
    expect(getButton('batch-commit-btn').disabled).toBe(false)

    // Apply common value 温度=50 (preserving Row 2 exception): Row 2 stays confirmed, Row 3 MUST clear!
    fireEvent.change(getInput('batch-common-input-温度'), { target: { value: '50' } })
    await user.click(getButton('batch-common-apply-btn'))
    expect(getInput('batch-cell-input-2-2').value).toBe('40')
    expect(getInput('batch-cell-input-3-2').value).toBe('50')
    expect(getInput('batch-row-confirm-exec-2').checked).toBe(true)
    expect(getInput('batch-row-confirm-exec-3').checked).toBe(false)
    expect(getButton('batch-commit-btn').disabled).toBe(true)

    // Re-confirm Row 3, then apply common value 时长=10 (modifies BOTH rows): BOTH MUST clear!
    await user.click(getInput('batch-row-confirm-exec-3'))
    expect(getButton('batch-commit-btn').disabled).toBe(false)
    fireEvent.change(getInput('batch-common-input-温度'), { target: { value: '' } })
    fireEvent.change(getInput('batch-common-input-时长'), { target: { value: '10' } })
    await user.click(getButton('batch-common-apply-btn'))
    expect(getInput('batch-row-confirm-exec-2').checked).toBe(false)
    expect(getInput('batch-row-confirm-exec-3').checked).toBe(false)
    expect(getButton('batch-commit-btn').disabled).toBe(true)
    expect(commits).toHaveLength(0)
  })

  test('B2 Repro ③ & row swap isolation: raw textarea edit after partial commit clears confirmation on replaced row and clears confirmation/exceptions/clears on swapped rows while preserving untouched rows', async () => {
    const commits: BatchCommitPayload[] = []
    const user = userEvent.setup()

    // Part A: Codex exact Repro ③
    const firstRender = renderStrict({
      initialText: '组别\t时长\nA\t1\nB\t2',
      initialFormat: 'tsv',
      initialRowKind: 'run',
      plannedToExecutionMode: true,
      onCommitBatch: vi.fn(async (payload) => {
        commits.push(cloneBatchCommitPayload(payload))
        return makeReceipt(payload, commits.length)
      }),
    })

    // Commit ONLY Row 2
    await user.click(getInput('batch-row-select-3'))
    await user.click(getInput('batch-row-confirm-exec-2'))
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(commits).toHaveLength(1))
    expect(commits[0]!.selectedRowNumbers).toEqual([2])
    expect(commits[0]!.confirmExecutionRowNumbers).toEqual([2])

    // Select & confirm Row 3 (B\t2)
    await user.click(getInput('batch-row-select-3'))
    await user.click(getInput('batch-row-confirm-exec-3'))
    expect(getInput('batch-row-confirm-exec-3').checked).toBe(true)
    expect(getButton('batch-commit-btn').disabled).toBe(false)

    // Replace B\t2 with C\t3 in raw textarea -> Row 3 confirmation MUST be cleared and commit disabled!
    fireEvent.change(getTextArea('batch-paste-input'), {
      target: { value: '组别\t时长\nA\t1\nC\t3' },
    })
    expect(getInput('batch-row-select-2').disabled).toBe(true)
    expect(getInput('batch-row-confirm-exec-3').checked).toBe(false)
    expect(getButton('batch-commit-btn').disabled).toBe(true)

    // Explicitly re-confirm Row 3 (C\t3) -> commit succeeds with C\t3 and confirm=[3]
    await user.click(getInput('batch-row-confirm-exec-3'))
    expect(getButton('batch-commit-btn').disabled).toBe(false)
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(commits).toHaveLength(2))
    expect(commits[1]!.selectedRowNumbers).toEqual([3])
    expect(commits[1]!.confirmExecutionRowNumbers).toEqual([3])
    expect(commits[1]!.rows[0]?.cells.map((c) => c.value)).toEqual(['C', '3'])
    firstRender.unmount()

    // Part B: Swapping Row 3 and Row 4 after partial commit drops stale confirmation, exceptions, and explicitClears on swapped rows while preserving untouched Row 5
    commits.length = 0
    renderStrict({
      initialText: '组别\t时长\nA\t1\nB\t\nC\t3\nD\t4',
      initialFormat: 'tsv',
      initialRowKind: 'run',
      plannedToExecutionMode: true,
      onCommitBatch: vi.fn(async (payload) => {
        commits.push(cloneBatchCommitPayload(payload))
        return makeReceipt(payload, commits.length)
      }),
    })

    // Commit ONLY Row 2
    await user.click(getInput('batch-row-select-3'))
    await user.click(getInput('batch-row-select-4'))
    await user.click(getInput('batch-row-select-5'))
    await user.click(getInput('batch-row-confirm-exec-2'))
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(commits).toHaveLength(1))

    // Select Rows 3, 4, 5 and set distinct metadata on each
    await user.click(getInput('batch-row-select-3'))
    await user.click(getInput('batch-row-select-4'))
    await user.click(getInput('batch-row-select-5'))

    // Row 3 (B\t): explicit clear on col 2 (also adds single-row exception) + confirm-exec
    await user.click(getButton('batch-cell-clear-3-2'))
    await user.click(getInput('batch-row-confirm-exec-3'))
    // Row 4 (C\t3 -> C\t30): single-row exception + confirm-exec
    fireEvent.change(getInput('batch-cell-input-4-2'), { target: { value: '30' } })
    await user.click(getInput('batch-row-confirm-exec-4'))
    // Row 5 (D\t4 -> D\t40): single-row exception + confirm-exec (will stay untouched!)
    fireEvent.change(getInput('batch-cell-input-5-2'), { target: { value: '40' } })
    await user.click(getInput('batch-row-confirm-exec-5'))

    expect(getButton('batch-cell-clear-3-2').getAttribute('aria-pressed')).toBe('true')
    expect(within(screen.getByTestId('batch-row-3')).getByText('单行例外')).toBeTruthy()
    expect(within(screen.getByTestId('batch-row-4')).getByText('单行例外')).toBeTruthy()
    expect(within(screen.getByTestId('batch-row-5')).getByText('单行例外')).toBeTruthy()
    expect(getButton('batch-commit-btn').disabled).toBe(false)

    // Swap Row 3 & Row 4 in raw textarea (keeping col 2 blank at Row 3 to prove explicitClear does NOT leak by row number!)
    fireEvent.change(getTextArea('batch-paste-input'), {
      target: { value: '组别\t时长\nA\t1\nC\t\nB\t30\nD\t40' },
    })

    // Row 2 remains committed
    expect(getInput('batch-row-select-2').disabled).toBe(true)
    // Swapped Row 3 (now C\t) MUST NOT inherit B's confirmation, exception, or explicit clear!
    expect(getInput('batch-row-confirm-exec-3').checked).toBe(false)
    expect(getButton('batch-cell-clear-3-2').getAttribute('aria-pressed')).toBe('false')
    expect(within(screen.getByTestId('batch-row-3')).queryByText('显式清空')).toBeNull()
    expect(within(screen.getByTestId('batch-row-3')).queryByText('单行例外')).toBeNull()
    // Swapped Row 4 (now B\t30) MUST NOT inherit C's confirmation or exception!
    expect(getInput('batch-row-confirm-exec-4').checked).toBe(false)
    expect(within(screen.getByTestId('batch-row-4')).queryByText('单行例外')).toBeNull()
    // Untouched Row 5 (still D\t40) keeps its confirmation and exception!
    expect(getInput('batch-row-confirm-exec-5').checked).toBe(true)
    expect(within(screen.getByTestId('batch-row-5')).getByText('单行例外')).toBeTruthy()
    // Commit MUST be disabled until swapped rows are re-confirmed
    expect(getButton('batch-commit-btn').disabled).toBe(true)
  })

  test('P2-2 & P2-3: diverged uncertain retry preserves explicitly unchecked Row 4, and batch-undo-btn stays disabled until uncertain commit is verified or discarded', async () => {
    const user = userEvent.setup()

    // Part A (P2-2): Explicitly unchecked Row 4 stays unchecked after diverged uncertain retry succeeds
    const p22Payloads: BatchCommitPayload[] = []
    let failOnce = true
    let seqA = 0
    const firstRender = renderStrict({
      initialText: '组别\t时长\nA\t1\nB\nD\t4',
      initialFormat: 'tsv',
      initialRowKind: 'run',
      onCommitBatch: vi.fn(async (payload) => {
        p22Payloads.push(cloneBatchCommitPayload(payload))
        if (failOnce) {
          failOnce = false
          return {
            batchCommitId: 'C-p22',
            revisionId: 'R-p22',
            committedRowNumbers: [2],
          } as unknown as BatchCommitReceipt
        }
        seqA += 1
        return makeReceipt(payload, seqA)
      }),
    })

    // Uncheck Row 4 before committing Row 2
    await user.click(getInput('batch-row-select-4'))
    expect(getInput('batch-row-select-4').checked).toBe(false)

    // Submit Row 2 -> partial receipt triggers uncertainPendingCommit
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(p22Payloads).toHaveLength(1))
    expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()

    // Repair Row 3 inline -> B\t2 (adds Row 3 to selection while Row 4 stays explicitly unchecked)
    await user.click(getButton('batch-fix-row-btn-3'))
    fireEvent.change(getTextArea('batch-fix-row-input-3'), { target: { value: 'B\t2' } })
    await user.click(getButton('batch-fix-row-apply-3'))
    expect(getInput('batch-row-select-3').checked).toBe(true)
    expect(getInput('batch-row-select-4').checked).toBe(false)
    expect(getButton('batch-commit-btn').disabled).toBe(true)

    // Retry uncertain Row 2 -> succeeds: Row 2 locked, Row 3 selected, Row 4 MUST stay unchecked!
    await user.click(getButton('batch-retry-uncertain-commit-btn'))
    await waitFor(() => expect(p22Payloads).toHaveLength(2))
    expect(getInput('batch-row-select-2').disabled).toBe(true)
    expect(getInput('batch-row-select-3').checked).toBe(true)
    expect(getInput('batch-row-select-4').checked).toBe(false)

    // Committing now sends ONLY Row 3 (NOT explicitly unchecked Row 4!)
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(p22Payloads).toHaveLength(3))
    expect(p22Payloads[2]!.selectedRowNumbers).toEqual([3])
    firstRender.unmount()

    // Part B (P2-3): batch-undo-btn is disabled while uncertainPendingCommit !== null and re-enables on discard or verify
    const p23Payloads: BatchCommitPayload[] = []
    const p23Undos: BatchUndoPayload[] = []
    let callNum = 0
    let seqB = 0
    renderStrict({
      initialText: '组别\t时长\nA\t1\nB\t2\nC\t3',
      initialFormat: 'tsv',
      initialRowKind: 'run',
      onCommitBatch: vi.fn(async (payload) => {
        p23Payloads.push(cloneBatchCommitPayload(payload))
        callNum += 1
        // Call 1 (Row 2): succeeds; Calls 2 & 3 (Row 3): partial receipt; Call 4 (Row 3 retry): succeeds
        if (callNum === 2 || callNum === 3) {
          return {
            batchCommitId: `C-bad-${callNum}`,
            revisionId: `R-bad-${callNum}`,
            committedRowNumbers: [3],
          } as unknown as BatchCommitReceipt
        }
        seqB += 1
        return makeReceipt(payload, seqB)
      }),
      onUndoBatch: vi.fn(async (payload) => {
        p23Undos.push(payload)
      }),
    })

    // Commit Row 2 only -> succeeds, batch-undo-btn enabled
    await user.click(getInput('batch-row-select-3'))
    await user.click(getInput('batch-row-select-4'))
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(screen.getByTestId('batch-commit-summary')).toBeTruthy())
    expect(getButton('batch-undo-btn').disabled).toBe(false)
    expect(getButton('batch-new-batch-btn').disabled).toBe(false)

    // Select Row 3 and commit -> partial receipt locks uncertainPendingCommit -> batch-undo-btn & batch-new-batch-btn MUST be disabled!
    await user.click(getInput('batch-row-select-3'))
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(p23Payloads).toHaveLength(2))
    expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()
    expect(getButton('batch-undo-btn').disabled).toBe(true)
    expect(getButton('batch-new-batch-btn').disabled).toBe(true)

    // Two-step abandon verification dialog re-enables batch-undo-btn & batch-new-batch-btn with honest risk notice
    await user.click(getButton('batch-discard-uncertain-commit-btn'))
    expect(screen.getByTestId('batch-abandon-uncertain-dialog')).toBeTruthy()
    expect(getButton('batch-abandon-uncertain-confirm-btn').disabled).toBe(true)
    await user.click(getInput('batch-abandon-uncertain-ack'))
    await user.click(getButton('batch-abandon-uncertain-confirm-btn'))

    expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull()
    expect(screen.getByTestId('batch-unverified-abandon-notice')).toBeTruthy()
    expect(getButton('batch-undo-btn').disabled).toBe(false)
    expect(getButton('batch-new-batch-btn').disabled).toBe(false)

    // Trigger uncertain commit again on Row 3 -> batch-undo-btn disables again
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(p23Payloads).toHaveLength(3))
    expect(getButton('batch-undo-btn').disabled).toBe(true)
    expect(getButton('batch-new-batch-btn').disabled).toBe(true)

    // Verifying uncertain commit via retry immediately re-enables batch-undo-btn and allows undo
    await user.click(getButton('batch-retry-uncertain-commit-btn'))
    await waitFor(() => expect(p23Payloads).toHaveLength(4))
    expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull()
    expect(getButton('batch-undo-btn').disabled).toBe(false)

    await user.click(getButton('batch-undo-btn'))
    await user.click(getButton('batch-undo-confirm-btn'))
    await waitFor(() => expect(p23Undos).toHaveLength(1))
    expect(p23Undos[0]!.batchCommitId).toBe('commit-2')
  })
})

describe('Codex 60e262e regression suite: G11 post-dispatch uncertain rejection protection & honest two-step abandon dialog', () => {
  test('1. Exact Codex 60e262e repro: TypeError(Failed to fetch) after server persisted A locks original key across inline repair and raw textarea repair, preventing duplicate [[A],[A,B]]', async () => {
    const runRepro = async (repairMode: 'inline' | 'raw') => {
      const initialTsv = '组别\t时长\nA\t1\nB'
      const receivedPayloads: BatchCommitPayload[] = []
      const persistedBatches: string[][] = []
      const receiptByOpId = new Map<string, BatchCommitReceipt>()
      let seq = 0
      let dropFirstResponse = true

      // Deduplicating fake backend keyed by clientOperationId:
      // Persists A on Attempt #1, then throws TypeError('Failed to fetch') simulating
      // server-side persistence followed by response disconnect.
      const onCommitBatch = vi.fn(async (payload: BatchCommitPayload) => {
        receivedPayloads.push(cloneBatchCommitPayload(payload))
        let receipt = receiptByOpId.get(payload.clientOperationId)
        if (receipt === undefined) {
          const groups = payload.rows.map((row) => row.cells[0]?.value ?? '')
          persistedBatches.push(groups)
          seq += 1
          receipt = makeReceipt(payload, seq)
          receiptByOpId.set(payload.clientOperationId, receipt)
        }
        if (dropFirstResponse) {
          dropFirstResponse = false
          throw new TypeError('Failed to fetch')
        }
        return receipt
      })

      const user = userEvent.setup()
      const rendered = renderStrict({
        initialText: initialTsv,
        initialFormat: 'tsv',
        initialRowKind: 'run',
        onCommitBatch,
      })

      try {
        // Attempt #1: server persists ['A'] then disconnects with TypeError('Failed to fetch')
        await user.click(getButton('batch-commit-btn'))
        await waitFor(() => expect(receivedPayloads).toHaveLength(1))

        const firstPayload = receivedPayloads[0]!
        expect(firstPayload.selectedRowNumbers).toEqual([2])
        expect(firstPayload.expectedCounts.skippedInvalidRows).toBe(1)
        expect(persistedBatches).toEqual([['A']])

        const uncertainBanner = screen.getByTestId('batch-uncertain-commit-banner')
        expect(uncertainBanner.getAttribute('role')).toBe('alert')
        expect(uncertainBanner.textContent).not.toContain('Failed to fetch')
        expect(document.body.textContent).not.toContain('Failed to fetch')
        expect(screen.queryByTestId('batch-commit-summary')).toBeNull()

        // Repair Row 3: B -> B\t2 via inline repair OR raw textarea edit
        if (repairMode === 'inline') {
          await user.click(getButton('batch-fix-row-btn-3'))
          fireEvent.change(getTextArea('batch-fix-row-input-3'), { target: { value: 'B\t2' } })
          await user.click(getButton('batch-fix-row-apply-3'))
        } else {
          fireEvent.change(getTextArea('batch-paste-input'), {
            target: { value: '组别\t时长\nA\t1\nB\t2' },
          })
        }

        // B\t2 MUST be preserved, and normal commit MUST be DISABLED (cannot send [2,3] with new key!)
        expect(getTextArea('batch-paste-input').value).toBe('组别\t时长\nA\t1\nB\t2')
        expect(getButton('batch-commit-btn').disabled).toBe(true)
        expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()
        expect(getButton('batch-retry-uncertain-commit-btn').disabled).toBe(false)

        // Frozen-key retry verifies Row 2 with exact same clientOperationId and skippedInvalidRows=1
        await user.click(getButton('batch-retry-uncertain-commit-btn'))
        await waitFor(() => expect(receivedPayloads).toHaveLength(2))

        const retryPayload = receivedPayloads[1]!
        expect(retryPayload.clientOperationId).toBe(firstPayload.clientOperationId)
        expect(retryPayload.batchId).toBe(firstPayload.batchId)
        expect(retryPayload.selectedRowNumbers).toEqual([2])
        expect(retryPayload.expectedCounts.skippedInvalidRows).toBe(1)
        // Server deduplicated by clientOperationId -> still only [['A']]!
        expect(persistedBatches).toEqual([['A']])

        // Row 2 is now locked committed, B\t2 preserved, ONLY Row 3 selected and ready to submit
        expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull()
        expect(screen.getByTestId('batch-commit-summary')).toBeTruthy()
        expect(getTextArea('batch-paste-input').value).toBe('组别\t时长\nA\t1\nB\t2')
        expect(getInput('batch-row-select-2').disabled).toBe(true)
        expect(getInput('batch-row-select-3').disabled).toBe(false)
        expect(getInput('batch-row-select-3').checked).toBe(true)
        expect(getButton('batch-commit-btn').disabled).toBe(false)

        // Commit Row 3 -> fresh clientOperationId, server persists ONLY [['A'], ['B']] (NEVER [['A'], ['A', 'B']]!)
        await user.click(getButton('batch-commit-btn'))
        await waitFor(() => expect(receivedPayloads).toHaveLength(3))

        const thirdPayload = receivedPayloads[2]!
        expect(thirdPayload.selectedRowNumbers).toEqual([3])
        expect(thirdPayload.clientOperationId).not.toBe(firstPayload.clientOperationId)
        expect(thirdPayload.batchId).not.toBe(firstPayload.batchId)
        expect(persistedBatches).toEqual([['A'], ['B']])
      } finally {
        rendered.unmount()
      }
    }

    await runRepro('inline')
    await runRepro('raw')
  })

  test('2. Uncertain rejection matrix: TIMEOUT, TimeoutError, AbortError, SyntaxError, RECEIPT_PARSE_ERROR, TEMPORARY_FAILURE, OFFLINE, and unknown Error all lock uncertainPendingCommit with zero raw error echo', async () => {
    const uncertainCases: readonly {
      readonly label: string
      readonly error: unknown
      readonly forbiddenLeak: string
    }[] = [
      { label: 'TIMEOUT code', error: { code: 'TIMEOUT', message: 'secret-timeout-leak' }, forbiddenLeak: 'secret-timeout-leak' },
      { label: 'DOMException TimeoutError', error: new DOMException('timed out https://secret.local', 'TimeoutError'), forbiddenLeak: 'secret.local' },
      { label: 'DOMException AbortError', error: new DOMException('aborted https://abort.local', 'AbortError'), forbiddenLeak: 'abort.local' },
      { label: 'SyntaxError JSON', error: new SyntaxError('Unexpected end of JSON input https://json.local'), forbiddenLeak: 'Unexpected end of JSON' },
      { label: 'RECEIPT_PARSE_ERROR code', error: { code: 'RECEIPT_PARSE_ERROR', message: 'bad-parse-leak' }, forbiddenLeak: 'bad-parse-leak' },
      { label: 'TEMPORARY_FAILURE code', error: { code: 'TEMPORARY_FAILURE', message: 'temp-fail-leak' }, forbiddenLeak: 'temp-fail-leak' },
      { label: 'OFFLINE code', error: { code: 'OFFLINE', message: 'offline-leak' }, forbiddenLeak: 'offline-leak' },
      { label: 'unknown raw Error', error: new Error('raw secret https://internal'), forbiddenLeak: 'raw secret' },
    ]

    for (const tc of uncertainCases) {
      const payloads: BatchCommitPayload[] = []
      let failOnce = true
      let seq = 0

      const rendered = renderStrict({
        initialText: '组别\t时长\nA\t1\nB',
        initialFormat: 'tsv',
        initialRowKind: 'run',
        onCommitBatch: vi.fn(async (payload) => {
          payloads.push(cloneBatchCommitPayload(payload))
          if (failOnce) {
            failOnce = false
            throw tc.error
          }
          seq += 1
          return makeReceipt(payload, seq)
        }),
      })

      try {
        fireEvent.click(getButton('batch-commit-btn'))
        await waitFor(() => expect(payloads).toHaveLength(1))

        const banner = screen.getByTestId('batch-uncertain-commit-banner')
        expect(banner.getAttribute('role')).toBe('alert')
        expect(banner.textContent).not.toContain(tc.forbiddenLeak)
        expect(document.body.textContent).not.toContain(tc.forbiddenLeak)

        // Repair Row 3 -> normal commit MUST be disabled (refusing silent key rotation!)
        fireEvent.change(getTextArea('batch-paste-input'), {
          target: { value: '组别\t时长\nA\t1\nB\t2' },
        })
        expect(getButton('batch-commit-btn').disabled).toBe(true)

        // Frozen retry verifies Row 2 with original key
        fireEvent.click(getButton('batch-retry-uncertain-commit-btn'))
        await waitFor(() => expect(payloads).toHaveLength(2))
        expect(payloads[1]!.clientOperationId).toBe(payloads[0]!.clientOperationId)
        expect(payloads[1]!.selectedRowNumbers).toEqual([2])
        expect(payloads[1]!.expectedCounts.skippedInvalidRows).toBe(1)

        // Then Row 3 submits alone with fresh key
        expect(getButton('batch-commit-btn').disabled).toBe(false)
        fireEvent.click(getButton('batch-commit-btn'))
        await waitFor(() => expect(payloads).toHaveLength(3))
        expect(payloads[2]!.selectedRowNumbers).toEqual([3])
        expect(payloads[2]!.clientOperationId).not.toBe(payloads[0]!.clientOperationId)
      } finally {
        rendered.unmount()
      }
    }
  })

  test('3. Definite pre-write rejection matrix: INVALID_INPUT, ROW_INVALID, FORBIDDEN, VERSION_CONFLICT, SESSION_EXPIRED on Attempt #1 do NOT lock uncertainPendingCommit and allow immediate repair + rotated-key [2,3] submit', async () => {
    const definiteCodes = [
      'INVALID_INPUT',
      'ROW_INVALID',
      'FORBIDDEN',
      'VERSION_CONFLICT',
      'SESSION_EXPIRED',
    ] as const

    for (const code of definiteCodes) {
      const payloads: BatchCommitPayload[] = []
      let failOnce = true
      let seq = 0

      const rendered = renderStrict({
        initialText: '组别\t时长\nA\t1\nB',
        initialFormat: 'tsv',
        initialRowKind: 'run',
        onCommitBatch: vi.fn(async (payload) => {
          payloads.push(cloneBatchCommitPayload(payload))
          if (failOnce) {
            failOnce = false
            throw { code, message: 'should-not-leak-raw' }
          }
          seq += 1
          return makeReceipt(payload, seq)
        }),
      })

      try {
        fireEvent.click(getButton('batch-commit-btn'))
        await waitFor(() => expect(payloads).toHaveLength(1))

        // Must show safe alert WITHOUT entering uncertainPendingCommit lock
        const alert = screen.getByRole('alert')
        expect(alert.textContent).not.toContain('should-not-leak-raw')
        expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull()

        // Repair Row 3 -> B\t2: batch-commit-btn stays ENABLED and submits [2,3] with rotated key
        fireEvent.change(getTextArea('batch-paste-input'), {
          target: { value: '组别\t时长\nA\t1\nB\t2' },
        })
        expect(getButton('batch-commit-btn').disabled).toBe(false)

        fireEvent.click(getButton('batch-commit-btn'))
        await waitFor(() => expect(payloads).toHaveLength(2))
        expect(payloads[1]!.selectedRowNumbers).toEqual([2, 3])
        expect(payloads[1]!.clientOperationId).not.toBe(payloads[0]!.clientOperationId)
        expect(payloads[1]!.batchId).not.toBe(payloads[0]!.batchId)
        expect(screen.getByTestId('batch-commit-summary')).toBeTruthy()
      } finally {
        rendered.unmount()
      }
    }
  })

  test('4. Retry-after-uncertain stays locked even when subsequent retry throws SESSION_EXPIRED or VERSION_CONFLICT, until frozen-key retry returns valid receipt', async () => {
    const payloads: BatchCommitPayload[] = []
    let attempt = 0
    let seq = 0

    const user = userEvent.setup()
    renderStrict({
      initialText: '组别\t时长\nA\t1\nB',
      initialFormat: 'tsv',
      initialRowKind: 'run',
      onCommitBatch: vi.fn(async (payload) => {
        payloads.push(cloneBatchCommitPayload(payload))
        attempt += 1
        if (attempt === 1) {
          throw new TypeError('Failed to fetch')
        }
        if (attempt === 2) {
          throw { code: 'SESSION_EXPIRED' }
        }
        if (attempt === 3) {
          throw { code: 'VERSION_CONFLICT' }
        }
        seq += 1
        return makeReceipt(payload, seq)
      }),
    })

    // Attempt #1: disconnect after dispatch -> locks uncertainPendingCommit
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(payloads).toHaveLength(1))
    expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()

    // Fix Row 3 -> normal commit disabled
    fireEvent.change(getTextArea('batch-paste-input'), {
      target: { value: '组别\t时长\nA\t1\nB\t2' },
    })
    expect(getButton('batch-commit-btn').disabled).toBe(true)

    // Attempt #2: frozen retry throws SESSION_EXPIRED -> MUST STAY LOCKED!
    await user.click(getButton('batch-retry-uncertain-commit-btn'))
    await waitFor(() => expect(payloads).toHaveLength(2))
    expect(payloads[1]!.clientOperationId).toBe(payloads[0]!.clientOperationId)
    expect(screen.getByTestId('batch-uncertain-commit-banner').textContent).toContain('登录会话已失效')
    expect(getButton('batch-commit-btn').disabled).toBe(true)

    // Attempt #3: frozen retry throws VERSION_CONFLICT -> MUST STILL STAY LOCKED!
    await user.click(getButton('batch-retry-uncertain-commit-btn'))
    await waitFor(() => expect(payloads).toHaveLength(3))
    expect(payloads[2]!.clientOperationId).toBe(payloads[0]!.clientOperationId)
    expect(screen.getByTestId('batch-uncertain-commit-banner').textContent).toContain('版本已变更')
    expect(getButton('batch-commit-btn').disabled).toBe(true)

    // Attempt #4: frozen retry returns valid receipt -> Row 2 locks committed, Row 3 ready
    await user.click(getButton('batch-retry-uncertain-commit-btn'))
    await waitFor(() => expect(payloads).toHaveLength(4))
    expect(payloads[3]!.clientOperationId).toBe(payloads[0]!.clientOperationId)
    expect(payloads[3]!.selectedRowNumbers).toEqual([2])
    expect(payloads[3]!.expectedCounts.skippedInvalidRows).toBe(1)
    expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull()
    expect(getInput('batch-row-select-2').disabled).toBe(true)
    expect(getInput('batch-row-select-3').checked).toBe(true)
    expect(getButton('batch-commit-btn').disabled).toBe(false)

    // Attempt #5: submit ONLY Row 3 with a fresh key
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(payloads).toHaveLength(5))
    expect(payloads[4]!.selectedRowNumbers).toEqual([3])
    expect(payloads[4]!.clientOperationId).not.toBe(payloads[0]!.clientOperationId)
  })

  test('5. Honest two-step abandon dialog requires explicit risk ack, never claims non-persistence, and contextKey switch / unmount resets state and ignores late TypeError(Failed to fetch)', async () => {
    const user = userEvent.setup()

    // Part A: Full two-step dialog interaction, cancel, ack gating, honest notice, and notice clearing
    const payloads: BatchCommitPayload[] = []
    let failFirst = true
    let seq = 0

    const firstRender = renderStrict({
      initialText: '组别\t时长\nA\t1\nB',
      initialFormat: 'tsv',
      initialRowKind: 'run',
      onCommitBatch: vi.fn(async (payload) => {
        payloads.push(cloneBatchCommitPayload(payload))
        if (failFirst) {
          failFirst = false
          throw new TypeError('Failed to fetch')
        }
        seq += 1
        return makeReceipt(payload, seq)
      }),
    })

    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(payloads).toHaveLength(1))

    // Banner button has honest label & zero forbidden wording
    const abandonTrigger = getButton('batch-discard-uncertain-commit-btn')
    expect(abandonTrigger.textContent).toBe('放弃核实（无法证明未落盘）')
    expect(document.body.textContent).not.toContain('已核实未落盘')
    expect(document.body.textContent).not.toContain('已确认上次提交未落盘')

    fireEvent.change(getTextArea('batch-paste-input'), {
      target: { value: '组别\t时长\nA\t1\nB\t2' },
    })
    expect(getButton('batch-commit-btn').disabled).toBe(true)

    // Step 1: clicking banner button opens native Dialog without immediately clearing lock!
    await user.click(abandonTrigger)
    const abandonDialog = screen.getByTestId('batch-abandon-uncertain-dialog')
    expect(abandonDialog.closest('dialog')).toBeTruthy()
    expect(screen.getByText('确认放弃核实原提交（高风险：未确认是否落盘）')).toBeTruthy()
    expect(abandonDialog.textContent).toContain('放弃核实不会也不能证明上次提交')
    // Initial focus goes to Cancel button (safe default!)
    expect(document.activeElement?.textContent).toBe('取消')
    expect(getButton('batch-abandon-uncertain-confirm-btn').disabled).toBe(true)
    expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()

    // Cancelling via Escape after checking ack closes dialog, preserves lock, and resets ack on reopen
    await user.click(getInput('batch-abandon-uncertain-ack'))
    expect(getInput('batch-abandon-uncertain-ack').checked).toBe(true)
    expect(getButton('batch-abandon-uncertain-confirm-btn').disabled).toBe(false)
    await user.keyboard('{Escape}')
    expect(screen.queryByTestId('batch-abandon-uncertain-dialog')).toBeNull()
    expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()
    expect(getButton('batch-commit-btn').disabled).toBe(true)

    // Reopen -> ack must be reset to unchecked; then check ack and cancel via 取消 button
    await user.click(getButton('batch-discard-uncertain-commit-btn'))
    const dialogAfterEsc = screen.getByTestId('batch-abandon-uncertain-dialog')
    expect(getInput('batch-abandon-uncertain-ack').checked).toBe(false)
    expect(getButton('batch-abandon-uncertain-confirm-btn').disabled).toBe(true)
    await user.click(getInput('batch-abandon-uncertain-ack'))
    expect(getButton('batch-abandon-uncertain-confirm-btn').disabled).toBe(false)
    await user.click(within(dialogAfterEsc).getByRole('button', { name: '取消' }))
    expect(screen.queryByTestId('batch-abandon-uncertain-dialog')).toBeNull()
    expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()
    expect(getButton('batch-commit-btn').disabled).toBe(true)

    // Re-open, check ack, confirm abandon -> lock clears, rawText preserved, honest warning shown
    await user.click(getButton('batch-discard-uncertain-commit-btn'))
    expect(getInput('batch-abandon-uncertain-ack').checked).toBe(false)
    expect(getButton('batch-abandon-uncertain-confirm-btn').disabled).toBe(true)
    await user.click(getInput('batch-abandon-uncertain-ack'))
    expect(getButton('batch-abandon-uncertain-confirm-btn').disabled).toBe(false)
    await user.click(getButton('batch-abandon-uncertain-confirm-btn'))

    expect(screen.queryByTestId('batch-abandon-uncertain-dialog')).toBeNull()
    expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull()
    expect(getTextArea('batch-paste-input').value).toBe('组别\t时长\nA\t1\nB\t2')

    const notice = screen.getByTestId('batch-unverified-abandon-notice')
    expect(notice.getAttribute('role')).toBe('status')
    expect(notice.textContent).toContain(payloads[0]!.clientOperationId)
    expect(notice.textContent).toContain('系统未确认上次提交是否已落盘')
    expect(document.body.textContent).not.toContain('已核实未落盘')
    expect(document.body.textContent).not.toContain('已确认上次提交未落盘')

    // Next successful commit clears the unverified abandon notice
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(payloads).toHaveLength(2))
    expect(screen.queryByTestId('batch-unverified-abandon-notice')).toBeNull()

    // Trigger another uncertain commit (after a committed batch exists), abandon it, then verify
    // handleStartNewBatch clears batch-unverified-abandon-notice cleanly
    failFirst = true
    fireEvent.change(getTextArea('batch-paste-input'), {
      target: { value: '组别\t时长\nA\t1\nB\t2\nC\t3' },
    })
    fireEvent.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(payloads).toHaveLength(3))
    expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()
    expect(getButton('batch-new-batch-btn').disabled).toBe(true)

    fireEvent.click(getButton('batch-discard-uncertain-commit-btn'))
    fireEvent.click(getInput('batch-abandon-uncertain-ack'))
    fireEvent.click(getButton('batch-abandon-uncertain-confirm-btn'))
    expect(screen.getByTestId('batch-unverified-abandon-notice')).toBeTruthy()
    expect(getButton('batch-new-batch-btn').disabled).toBe(false)

    fireEvent.click(getButton('batch-new-batch-btn'))
    expect(screen.queryByTestId('batch-unverified-abandon-notice')).toBeNull()
    firstRender.unmount()

    // Part B: contextKey switch clears uncertainPendingCommit, open abandon dialog, & notice,
    // AND ignores a late TypeError('Failed to fetch') rejection from Space A!
    const lateReject = createDeferred<BatchCommitReceipt>()
    let spaceCall = 0
    const onCommitHost = vi.fn((payload: BatchCommitPayload) => {
      spaceCall += 1
      if (spaceCall === 1) {
        return Promise.reject(new TypeError('Failed to fetch'))
      }
      if (spaceCall === 2) {
        return lateReject.promise
      }
      return Promise.resolve(makeReceipt(payload, spaceCall))
    })

    function Host() {
      const [ctx, setCtx] = useState<'space-a' | 'space-b' | 'space-c'>('space-a')
      return (
        <div>
          <button type="button" data-testid="go-b" onClick={() => setCtx('space-b')}>
            B
          </button>
          <button type="button" data-testid="go-c" onClick={() => setCtx('space-c')}>
            C
          </button>
          <BatchView
            contextKey={ctx}
            initialText={'组别\t时长\nA\t1\nB'}
            initialFormat="tsv"
            onCommitBatch={onCommitHost}
          />
        </div>
      )
    }

    const hostRender = render(
      <StrictMode>
        <Host />
      </StrictMode>,
    )

    // Space A: trigger uncertain lock + open abandon dialog + check ack
    fireEvent.click(getButton('batch-commit-btn'))
    await screen.findByTestId('batch-uncertain-commit-banner')
    fireEvent.click(getButton('batch-discard-uncertain-commit-btn'))
    expect(screen.getByTestId('batch-abandon-uncertain-dialog')).toBeTruthy()
    fireEvent.click(getInput('batch-abandon-uncertain-ack'))

    // Switch to Space B -> uncertain banner & dialog MUST reset cleanly!
    fireEvent.click(screen.getByTestId('go-b'))
    expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull()
    expect(screen.queryByTestId('batch-abandon-uncertain-dialog')).toBeNull()
    expect(screen.queryByTestId('batch-unverified-abandon-notice')).toBeNull()

    // Space B: start an in-flight commit, then switch to Space C BEFORE it rejects with TypeError('Failed to fetch')
    fireEvent.click(getButton('batch-commit-btn'))
    expect(onCommitHost).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByTestId('go-c'))

    await act(async () => {
      lateReject.reject(new TypeError('Failed to fetch'))
      await Promise.resolve()
    })

    // Late rejection from Space B MUST be ignored in Space C!
    expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull()
    expect(getButton('batch-commit-btn').disabled).toBe(false)
    hostRender.unmount()

    // Part C: Unmount while in-flight commit rejects late with TypeError('Failed to fetch') -> no crash
    const unmountReject = createDeferred<BatchCommitReceipt>()
    const unmountRender = renderStrict({
      initialText: '组别\t时长\nA\t1',
      initialFormat: 'tsv',
      onCommitBatch: vi.fn(() => unmountReject.promise),
    })
    fireEvent.click(getButton('batch-commit-btn'))
    unmountRender.unmount()
    await act(async () => {
      unmountReject.reject(new TypeError('Failed to fetch'))
      await Promise.resolve()
    })
  })

  test('6. P2-2: plannedToExecutionMode + TypeError(Failed to fetch) preserves confirmExecutionRowNumbers=[2] on frozen retry and requires fresh execution confirmation on repaired Row 3', async () => {
    const payloads: BatchCommitPayload[] = []
    let failFirst = true
    let seq = 0

    const user = userEvent.setup()
    renderStrict({
      initialText: '组别\t时长\nA\t1\nB',
      initialFormat: 'tsv',
      initialRowKind: 'run',
      plannedToExecutionMode: true,
      onCommitBatch: vi.fn(async (payload) => {
        payloads.push(cloneBatchCommitPayload(payload))
        if (failFirst) {
          failFirst = false
          throw new TypeError('Failed to fetch')
        }
        seq += 1
        return makeReceipt(payload, seq)
      }),
    })

    // Confirm Row 2 and submit -> disconnects with TypeError('Failed to fetch')
    expect(getButton('batch-commit-btn').disabled).toBe(true)
    await user.click(getInput('batch-row-confirm-exec-2'))
    expect(getButton('batch-commit-btn').disabled).toBe(false)
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(payloads).toHaveLength(1))
    expect(payloads[0]!.confirmExecutionRowNumbers).toEqual([2])
    expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()

    // Repair Row 3 -> Row 3 selected, execution confirm unchecked, normal commit disabled
    fireEvent.change(getTextArea('batch-paste-input'), {
      target: { value: '组别\t时长\nA\t1\nB\t2' },
    })
    expect(getButton('batch-commit-btn').disabled).toBe(true)
    expect(getInput('batch-row-select-3').checked).toBe(true)
    expect(getInput('batch-row-confirm-exec-3').checked).toBe(false)

    // Frozen retry re-dispatches exact original confirmExecutionRowNumbers=[2] and same clientOperationId
    await user.click(getButton('batch-retry-uncertain-commit-btn'))
    await waitFor(() => expect(payloads).toHaveLength(2))
    expect(payloads[1]!.clientOperationId).toBe(payloads[0]!.clientOperationId)
    expect(payloads[1]!.selectedRowNumbers).toEqual([2])
    expect(payloads[1]!.expectedCounts.skippedInvalidRows).toBe(1)
    expect(payloads[1]!.confirmExecutionRowNumbers).toEqual([2])

    // Row 2 locks committed; Row 3 STILL requires fresh execution confirmation before committing [3]
    expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull()
    expect(getInput('batch-row-select-2').disabled).toBe(true)
    expect(getInput('batch-row-select-3').checked).toBe(true)
    expect(getInput('batch-row-confirm-exec-3').checked).toBe(false)
    expect(getButton('batch-commit-btn').disabled).toBe(true)

    await user.click(getInput('batch-row-confirm-exec-3'))
    expect(getButton('batch-commit-btn').disabled).toBe(false)
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(payloads).toHaveLength(3))
    expect(payloads[2]!.selectedRowNumbers).toEqual([3])
    expect(payloads[2]!.confirmExecutionRowNumbers).toEqual([3])
    expect(payloads[2]!.clientOperationId).not.toBe(payloads[0]!.clientOperationId)
  })

  test('7. P2-2: same-tick retry+abandon cannot open abandon dialog while frozen retry is in flight, and partial-commit + 2nd-commit-uncertain disables batch-new-batch-btn and batch-undo-btn until verified', async () => {
    const payloads: BatchCommitPayload[] = []
    const retryDeferred = createDeferred<BatchCommitReceipt>()
    let call = 0
    let seq = 0

    const user = userEvent.setup()
    renderStrict({
      initialText: '组别\t时长\nA\t1\nB\t2\nC\t3',
      initialFormat: 'tsv',
      initialRowKind: 'run',
      onCommitBatch: vi.fn((payload) => {
        payloads.push(cloneBatchCommitPayload(payload))
        call += 1
        if (call === 1) {
          seq += 1
          return Promise.resolve(makeReceipt(payload, seq))
        }
        if (call === 2) {
          return Promise.reject(new TypeError('Failed to fetch'))
        }
        return retryDeferred.promise
      }),
      onUndoBatch: vi.fn(async () => undefined),
    })

    // 1. Commit Row 2 only -> succeeds; batch-undo-btn & batch-new-batch-btn enabled
    await user.click(getInput('batch-row-select-3'))
    await user.click(getInput('batch-row-select-4'))
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(screen.getByTestId('batch-commit-summary')).toBeTruthy())
    expect(getButton('batch-undo-btn').disabled).toBe(false)
    expect(getButton('batch-new-batch-btn').disabled).toBe(false)

    // 2. Select Row 3 and commit -> disconnects with TypeError('Failed to fetch')
    await user.click(getInput('batch-row-select-3'))
    await user.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(payloads).toHaveLength(2))
    expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()
    expect(getButton('batch-undo-btn').disabled).toBe(true)
    expect(getButton('batch-new-batch-btn').disabled).toBe(true)

    // 3. Same-tick click on retry + abandon -> retry starts in flight, abandon dialog MUST NOT open!
    const retryBtn = getButton('batch-retry-uncertain-commit-btn')
    const abandonBtn = getButton('batch-discard-uncertain-commit-btn')
    fireEvent.click(retryBtn)
    fireEvent.click(abandonBtn)

    expect(payloads).toHaveLength(3)
    expect(payloads[2]!.clientOperationId).toBe(payloads[1]!.clientOperationId)
    expect(screen.queryByTestId('batch-abandon-uncertain-dialog')).toBeNull()
    expect(getButton('batch-undo-btn').disabled).toBe(true)
    expect(getButton('batch-new-batch-btn').disabled).toBe(true)

    // 4. Resolve frozen retry -> banner clears, Row 3 committed, undo & new-batch re-enable
    await act(async () => {
      seq += 1
      retryDeferred.resolve(makeReceipt(payloads[2]!, seq))
      await Promise.resolve()
    })
    await waitFor(() => expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull())
    expect(getInput('batch-row-select-3').disabled).toBe(true)
    expect(getButton('batch-undo-btn').disabled).toBe(false)
    expect(getButton('batch-new-batch-btn').disabled).toBe(false)
  })

  test('8. Rehearsal G11-P1: contradictory nested codes, hostile nested getters, numeric outer codes, string .error, and Error.cause all fail closed to uncertain', async () => {
    const throwingNested = {
      code: 'INVALID_INPUT',
      error: {
        get code() {
          throw new Error('nested getter exploded https://secret')
        },
      },
    }
    let nestedMutate = 0
    const mutatingNested = {
      code: 'INVALID_INPUT',
      error: {
        get code() {
          nestedMutate += 1
          return nestedMutate === 1 ? 'INVALID_INPUT' : 'TIMEOUT'
        },
      },
    }

    const ambiguousCases: readonly unknown[] = [
      { code: 'INVALID_INPUT', error: { code: 'TIMEOUT' } },
      { code: 'SESSION_EXPIRED', error: { code: 'NETWORK_INTERRUPTED' } },
      { code: 'INVALID_INPUT', error: { code: 'FORBIDDEN' } },
      throwingNested,
      mutatingNested,
      { code: 504, error: { code: 'INVALID_INPUT' } },
      Object.assign(new DOMException('net', 'NetworkError'), { error: { code: 'INVALID_INPUT' } }),
      { code: 'INVALID_INPUT', error: 'TIMEOUT' },
      Object.assign(new Error('wrap', { cause: new TypeError('Failed to fetch') }), {
        code: 'INVALID_INPUT',
      }),
      Object.assign(
        new Error('wrap', { cause: new DOMException('aborted', 'AbortError') }),
        { code: 'SESSION_EXPIRED' },
      ),
    ]

    for (const err of ambiguousCases) {
      const classified = classifyBatchCommitError(err)
      expect(classified.outcome).toBe('uncertain')
      expect(classified.presentation.retryable).toBe(true)
      expect(classified.presentation.message).not.toContain('https://')
      expect(classified.presentation.message).not.toContain('Failed to fetch')
    }

    // Matching outer & nested definite codes stay definite_not_persisted
    expect(
      classifyBatchCommitError({ code: 'INVALID_INPUT', error: { code: 'INVALID_INPUT' } }).outcome,
    ).toBe('definite_not_persisted')
  })

  async function runLostReceiptLockCase(tc: {
    readonly error: unknown
    readonly forbiddenLeak?: string | undefined
    readonly expectedBannerSnippet?: string | undefined
    readonly forbiddenBannerSnippet?: string | undefined
    readonly repairMode: 'inline' | 'raw'
  }) {
    const receivedPayloads: BatchCommitPayload[] = []
    const persistedBatches: string[][] = []
    const receiptByOpId = new Map<string, BatchCommitReceipt>()
    let seq = 0
    let dropFirstResponse = true

    const rendered = renderStrict({
      initialText: '组别\t时长\nA\t1\nB',
      initialFormat: 'tsv',
      initialRowKind: 'run',
      onCommitBatch: vi.fn(async (payload: BatchCommitPayload) => {
        receivedPayloads.push(cloneBatchCommitPayload(payload))
        let receipt = receiptByOpId.get(payload.clientOperationId)
        if (receipt === undefined) {
          persistedBatches.push(payload.rows.map((row) => row.cells[0]?.value ?? ''))
          seq += 1
          receipt = makeReceipt(payload, seq)
          receiptByOpId.set(payload.clientOperationId, receipt)
        }
        if (dropFirstResponse) {
          dropFirstResponse = false
          throw tc.error
        }
        return receipt
      }),
    })

    try {
      // Attempt #1: server persists ['A'] then throws ambiguous/deep error
      fireEvent.click(getButton('batch-commit-btn'))
      await waitFor(() => expect(receivedPayloads).toHaveLength(1))
      expect(persistedBatches).toEqual([['A']])

      const banner = screen.getByTestId('batch-uncertain-commit-banner')
      expect(banner.getAttribute('role')).toBe('alert')
      if (tc.forbiddenLeak !== undefined) {
        expect(banner.textContent).not.toContain(tc.forbiddenLeak)
        expect(document.body.textContent).not.toContain(tc.forbiddenLeak)
      }
      if (tc.expectedBannerSnippet !== undefined) {
        expect(banner.textContent).toContain(tc.expectedBannerSnippet)
      }
      if (tc.forbiddenBannerSnippet !== undefined) {
        expect(banner.textContent).not.toContain(tc.forbiddenBannerSnippet)
      }
      expect(document.body.textContent).not.toContain('Failed to fetch')

      // Repair Row 3 -> B\t2
      if (tc.repairMode === 'inline') {
        fireEvent.click(getButton('batch-fix-row-btn-3'))
        fireEvent.change(getTextArea('batch-fix-row-input-3'), { target: { value: 'B\t2' } })
        fireEvent.click(getButton('batch-fix-row-apply-3'))
      } else {
        fireEvent.change(getTextArea('batch-paste-input'), {
          target: { value: '组别\t时长\nA\t1\nB\t2' },
        })
      }

      // Normal commit MUST be disabled while locked
      expect(getTextArea('batch-paste-input').value).toBe('组别\t时长\nA\t1\nB\t2')
      expect(getButton('batch-commit-btn').disabled).toBe(true)

      // Frozen retry verifies [2] with exact same clientOperationId
      fireEvent.click(getButton('batch-retry-uncertain-commit-btn'))
      await waitFor(() => expect(receivedPayloads).toHaveLength(2))
      expect(receivedPayloads[1]!.clientOperationId).toBe(receivedPayloads[0]!.clientOperationId)
      expect(receivedPayloads[1]!.batchId).toBe(receivedPayloads[0]!.batchId)
      expect(receivedPayloads[1]!.selectedRowNumbers).toEqual([2])
      expect(receivedPayloads[1]!.expectedCounts.skippedInvalidRows).toBe(1)
      expect(persistedBatches).toEqual([['A']])

      // Next commit sends ONLY [3] with fresh key -> [['A'], ['B']]
      expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull()
      expect(getInput('batch-row-select-2').disabled).toBe(true)
      expect(getInput('batch-row-select-3').checked).toBe(true)
      expect(getButton('batch-commit-btn').disabled).toBe(false)

      fireEvent.click(getButton('batch-commit-btn'))
      await waitFor(() => expect(receivedPayloads).toHaveLength(3))
      expect(receivedPayloads[2]!.selectedRowNumbers).toEqual([3])
      expect(receivedPayloads[2]!.clientOperationId).not.toBe(
        receivedPayloads[0]!.clientOperationId,
      )
      expect(persistedBatches).toEqual([['A'], ['B']])
    } finally {
      rendered.unmount()
    }
  }

  test('9a. Rehearsal G11-D1 (deep chains): real BatchView lost-receipt locks across error.error.cause, cause.cause, and error.error.error, persisting only [[A],[B]] with zero leak', async () => {
    const deepChainCases: readonly {
      readonly error: unknown
      readonly forbiddenLeak: string
      readonly repairMode: 'inline' | 'raw'
    }[] = [
      {
        error: {
          code: 'INVALID_INPUT',
          error: {
            code: 'INVALID_INPUT',
            cause: { code: 'TIMEOUT', message: 'https://secret.err-err-cause' },
          },
        },
        forbiddenLeak: 'https://secret.err-err-cause',
        repairMode: 'inline',
      },
      {
        error: {
          code: 'INVALID_INPUT',
          error: {
            code: 'INVALID_INPUT',
            cause: {
              get code() {
                throw new Error('https://secret.throwing-cause')
              },
            },
          },
        },
        forbiddenLeak: 'https://secret.throwing-cause',
        repairMode: 'raw',
      },
      {
        error: Object.assign(
          new Error('outer https://secret.cause2-outer', {
            cause: Object.assign(
              new Error('mid', {
                cause: new TypeError('Failed to fetch https://secret.cause2'),
              }),
              { code: 'INVALID_INPUT' },
            ),
          }),
          { code: 'INVALID_INPUT' },
        ),
        forbiddenLeak: 'https://secret.cause2',
        repairMode: 'raw',
      },
      {
        error: {
          code: 'INVALID_INPUT',
          error: {
            code: 'INVALID_INPUT',
            error: { code: 'NETWORK_INTERRUPTED', message: 'https://secret.err3' },
          },
        },
        forbiddenLeak: 'https://secret.err3',
        repairMode: 'raw',
      },
    ]

    for (const tc of deepChainCases) {
      await runLostReceiptLockCase(tc)
    }
  })

  test('9b. Rehearsal G11-D1 (AggregateError, conflicting status/retryable & cycles): real BatchView lost-receipt locks and persists only [[A],[B]] with zero infinite loop or secret leak', async () => {
    const cyclicCause: Record<string, unknown> = {
      code: 'INVALID_INPUT',
      message: 'https://secret.cycle/leak',
    }
    cyclicCause.cause = cyclicCause

    const cyclicError: Record<string, unknown> = {
      code: 'INVALID_INPUT',
      message: 'https://secret.cycle-err/leak',
    }
    cyclicError.error = cyclicError

    let deepChain: Record<string, unknown> = { code: 'INVALID_INPUT' }
    for (let i = 0; i < 9; i += 1) {
      deepChain = { code: 'INVALID_INPUT', cause: deepChain }
    }

    const throwingErrorsGetter = {
      code: 'INVALID_INPUT',
      get errors() {
        throw new Error('https://secret.errors-getter')
      },
    }
    let mutatingStatusReads = 0
    const mutatingStatusGetter = {
      code: 'INVALID_INPUT',
      get status() {
        mutatingStatusReads += 1
        return mutatingStatusReads === 1 ? 400 : 504
      },
    }
    let mutatingRetryableReads = 0
    const mutatingRetryableGetter = {
      code: 'INVALID_INPUT',
      get retryable() {
        mutatingRetryableReads += 1
        return mutatingRetryableReads === 1 ? false : true
      },
    }
    const throwingArrayElem: unknown[] = []
    Object.defineProperty(throwingArrayElem, 0, {
      enumerable: true,
      get() {
        throw new Error('https://secret.array-elem')
      },
    })
    throwingArrayElem.length = 1

    const extraUncertainPureCases: readonly unknown[] = [
      cyclicError,
      deepChain,
      throwingErrorsGetter,
      mutatingStatusGetter,
      mutatingRetryableGetter,
      { code: 'INVALID_INPUT', errors: throwingArrayElem },
      { code: 'INVALID_INPUT', errors: [] },
      { code: 'INVALID_INPUT', errors: {} },
      { code: 'INVALID_INPUT', errors: Array.from({ length: 33 }, () => ({ code: 'INVALID_INPUT' })) },
      { code: 'INVALID_INPUT', errors: [{ message: 'no code' }] },
      { code: 'INVALID_INPUT', status: 500 },
      { code: 'INVALID_INPUT', statusCode: 503 },
      { code: 'INVALID_INPUT', status: 408 },
      { code: 'INVALID_INPUT', status: 429 },
      { code: 'INVALID_INPUT', status: 200 },
      { code: 'INVALID_INPUT', status: 0 },
      { code: 'INVALID_INPUT', status: Number.NaN },
      { code: 'INVALID_INPUT', statusCode: '504' },
      { code: 'INVALID_INPUT', retryable: 'yes' },
      {
        code: 'INVALID_INPUT',
        get statusCode() {
          throw new Error('https://secret.status-code')
        },
      },
      {
        code: 'INVALID_INPUT',
        get retryable() {
          throw new Error('https://secret.retryable-getter')
        },
      },
      { cause: { code: 'INVALID_INPUT' } },
      { errors: [{ code: 'INVALID_INPUT' }] },
      { code: 'INVALID_INPUT', cause: 42 },
      { code: 'INVALID_INPUT', cause: 'TIMEOUT' },
      { code: 'INVALID_INPUT', error: { code: 'INVALID_INPUT', status: 504 } },
      { code: 'INVALID_INPUT', error: { code: 'INVALID_INPUT', retryable: true } },
    ]

    for (const err of extraUncertainPureCases) {
      const classified = classifyBatchCommitError(err)
      expect(classified.outcome).toBe('uncertain')
      expect(classified.presentation.retryable).toBe(true)
      expect(classified.presentation.message).not.toContain('https://secret')
    }

    // Retryable error with matching transport metadata stays retryable & uncertain
    expect(classifyBatchCommitError({ code: 'TIMEOUT', status: 504, retryable: true })).toMatchObject({
      outcome: 'uncertain',
      presentation: { code: 'TIMEOUT', retryable: true },
    })
    expect(mapBatchError({ code: 'RATE_LIMITED', status: 429, retryable: true })).toMatchObject({
      code: 'RATE_LIMITED',
      retryable: true,
    })

    const aggregateStatusAndCycleCases: readonly {
      readonly error: unknown
      readonly forbiddenLeak: string
      readonly repairMode: 'inline' | 'raw'
    }[] = [
      {
        error: Object.assign(
          new AggregateError([new TypeError('Failed to fetch https://secret.agg')], 'multi'),
          { code: 'INVALID_INPUT' },
        ),
        forbiddenLeak: 'https://secret.agg',
        repairMode: 'raw',
      },
      {
        error: { code: 'INVALID_INPUT', status: 504, message: 'https://secret.s504' },
        forbiddenLeak: 'https://secret.s504',
        repairMode: 'raw',
      },
      {
        error: { code: 'INVALID_INPUT', statusCode: 502, message: 'https://secret.s502' },
        forbiddenLeak: 'https://secret.s502',
        repairMode: 'raw',
      },
      {
        error: { code: 'INVALID_INPUT', retryable: true, message: 'https://secret.retryable' },
        forbiddenLeak: 'https://secret.retryable',
        repairMode: 'raw',
      },
      {
        error: cyclicCause,
        forbiddenLeak: 'https://secret.cycle',
        repairMode: 'raw',
      },
    ]

    for (const tc of aggregateStatusAndCycleCases) {
      await runLostReceiptLockCase(tc)
    }
  })

  test('10. Rehearsal G11-D1: poisoned receipt -> frozen retry throwing nested INVALID_INPUT & VERSION_CONFLICT stays locked -> 2-step abandon -> fresh-key 2nd submit locks cleanly on deep nested error -> frozen retry verifies', async () => {
    const payloads: BatchCommitPayload[] = []
    let attempt = 0
    let seq = 0

    renderStrict({
      initialText: '组别\t时长\nA\t1\nB',
      initialFormat: 'tsv',
      initialRowKind: 'run',
      onCommitBatch: vi.fn(async (payload: BatchCommitPayload) => {
        payloads.push(cloneBatchCommitPayload(payload))
        attempt += 1
        if (attempt === 1) {
          // Poisoned receipt: mismatched committedRowNumbers fails receipt validation
          return {
            ...makeReceipt(payload, 99),
            committedRowNumbers: [2, 3],
          }
        }
        if (attempt === 2) {
          throw { code: 'INVALID_INPUT', error: { code: 'INVALID_INPUT' } }
        }
        if (attempt === 3) {
          throw { code: 'VERSION_CONFLICT', status: 409 }
        }
        if (attempt === 4) {
          throw {
            code: 'INVALID_INPUT',
            error: {
              code: 'INVALID_INPUT',
              cause: { code: 'TIMEOUT', message: 'https://secret.second-submit' },
            },
          }
        }
        seq += 1
        return makeReceipt(payload, seq)
      }),
    })

    // Attempt #1: poisoned receipt locks uncertainPendingCommit
    fireEvent.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(payloads).toHaveLength(1))
    const firstOpId = payloads[0]!.clientOperationId
    expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()

    // Repair Row 3 -> normal commit disabled
    fireEvent.change(getTextArea('batch-paste-input'), {
      target: { value: '组别\t时长\nA\t1\nB\t2' },
    })
    expect(getButton('batch-commit-btn').disabled).toBe(true)

    // Attempt #2: frozen retry throws matching nested INVALID_INPUT -> MUST stay locked!
    fireEvent.click(getButton('batch-retry-uncertain-commit-btn'))
    await waitFor(() => expect(payloads).toHaveLength(2))
    expect(payloads[1]!.clientOperationId).toBe(firstOpId)
    expect(payloads[1]!.selectedRowNumbers).toEqual([2])
    expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()
    expect(getButton('batch-commit-btn').disabled).toBe(true)

    // Attempt #3: frozen retry throws VERSION_CONFLICT -> MUST STILL stay locked!
    fireEvent.click(getButton('batch-retry-uncertain-commit-btn'))
    await waitFor(() => expect(payloads).toHaveLength(3))
    expect(payloads[2]!.clientOperationId).toBe(firstOpId)
    expect(payloads[2]!.selectedRowNumbers).toEqual([2])
    expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()
    expect(getButton('batch-commit-btn').disabled).toBe(true)

    // Two-step abandon clears lock with honest notice
    fireEvent.click(getButton('batch-discard-uncertain-commit-btn'))
    expect(screen.getByTestId('batch-abandon-uncertain-dialog')).toBeTruthy()
    expect(getButton('batch-abandon-uncertain-confirm-btn').disabled).toBe(true)
    fireEvent.click(getInput('batch-abandon-uncertain-ack'))
    fireEvent.click(getButton('batch-abandon-uncertain-confirm-btn'))

    expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull()
    expect(screen.getByTestId('batch-unverified-abandon-notice').textContent).toContain(firstOpId)
    expect(getButton('batch-commit-btn').disabled).toBe(false)

    // Attempt #4: subsequent submit rotates fresh clientOperationId & locks cleanly on deep nested error!
    fireEvent.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(payloads).toHaveLength(4))
    const secondOpId = payloads[3]!.clientOperationId
    expect(secondOpId).not.toBe(firstOpId)
    expect(payloads[3]!.batchId).not.toBe(payloads[0]!.batchId)
    expect(payloads[3]!.selectedRowNumbers).toEqual([2, 3])

    const secondBanner = screen.getByTestId('batch-uncertain-commit-banner')
    expect(secondBanner.textContent).toContain(secondOpId)
    expect(secondBanner.textContent).not.toContain('https://secret.second-submit')

    // Diverge draft by appending Row 4 -> normal commit disabled
    fireEvent.change(getTextArea('batch-paste-input'), {
      target: { value: '组别\t时长\nA\t1\nB\t2\nC\t3' },
    })
    expect(getButton('batch-commit-btn').disabled).toBe(true)

    // Attempt #5: frozen retry verifies Attempt #4 cleanly with exact secondOpId and [2, 3]
    fireEvent.click(getButton('batch-retry-uncertain-commit-btn'))
    await waitFor(() => expect(payloads).toHaveLength(5))
    expect(payloads[4]!.clientOperationId).toBe(secondOpId)
    expect(payloads[4]!.selectedRowNumbers).toEqual([2, 3])
    expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull()
    expect(screen.queryByTestId('batch-unverified-abandon-notice')).toBeNull()
    expect(screen.getByTestId('batch-commit-summary')).toBeTruthy()
    expect(getInput('batch-row-select-2').disabled).toBe(true)
    expect(getInput('batch-row-select-3').disabled).toBe(true)
    expect(getInput('batch-row-select-4').disabled).toBe(false)
    expect(getInput('batch-row-select-4').checked).toBe(true)
    expect(getButton('batch-commit-btn').disabled).toBe(false)
  })

  test('11. Rehearsal G11-D1 positive controls: legitimate pre-write HTTP status and retryable: false remain definite_not_persisted on Attempt #1', async () => {
    const purePositiveControls: readonly {
      readonly error: unknown
      readonly code: string
    }[] = [
      { error: { code: 'INVALID_INPUT', status: 400, retryable: false }, code: 'INVALID_INPUT' },
      { error: { code: 'SESSION_EXPIRED', status: 401 }, code: 'SESSION_EXPIRED' },
      { error: { code: 'FORBIDDEN', statusCode: 403, retryable: false }, code: 'FORBIDDEN' },
      { error: { code: 'NOT_FOUND', status: 404 }, code: 'NOT_FOUND' },
      { error: { code: 'VERSION_CONFLICT', status: 409 }, code: 'VERSION_CONFLICT' },
      { error: { code: 'ROW_INVALID', status: 422, retryable: false }, code: 'ROW_INVALID' },
      {
        error: {
          code: 'INVALID_INPUT',
          status: 400,
          retryable: false,
          error: { code: 'INVALID_INPUT', statusCode: 400, retryable: false },
        },
        code: 'INVALID_INPUT',
      },
    ]

    for (const tc of purePositiveControls) {
      const classified = classifyBatchCommitError(tc.error)
      expect(classified.outcome).toBe('definite_not_persisted')
      expect(classified.presentation.code).toBe(tc.code)
    }

    const viewControls: readonly {
      readonly error: unknown
      readonly expectedSnippet: string
    }[] = [
      {
        error: { code: 'INVALID_INPUT', status: 400, retryable: false },
        expectedSnippet: '未通过校验',
      },
      {
        error: { code: 'VERSION_CONFLICT', status: 409 },
        expectedSnippet: '版本已变更',
      },
    ]

    for (const tc of viewControls) {
      const payloads: BatchCommitPayload[] = []
      let failOnce = true
      let seq = 0

      const rendered = renderStrict({
        initialText: '组别\t时长\nA\t1\nB',
        initialFormat: 'tsv',
        initialRowKind: 'run',
        onCommitBatch: vi.fn(async (payload: BatchCommitPayload) => {
          payloads.push(cloneBatchCommitPayload(payload))
          if (failOnce) {
            failOnce = false
            throw tc.error
          }
          seq += 1
          return makeReceipt(payload, seq)
        }),
      })

      try {
        fireEvent.click(getButton('batch-commit-btn'))
        await waitFor(() => expect(payloads).toHaveLength(1))

        expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull()
        expect(screen.getByRole('alert').textContent).toContain(tc.expectedSnippet)

        // Repair Row 3 -> commit stays enabled and rotates fresh key for [2, 3]
        fireEvent.change(getTextArea('batch-paste-input'), {
          target: { value: '组别\t时长\nA\t1\nB\t2' },
        })
        expect(getButton('batch-commit-btn').disabled).toBe(false)

        fireEvent.click(getButton('batch-commit-btn'))
        await waitFor(() => expect(payloads).toHaveLength(2))
        expect(payloads[1]!.selectedRowNumbers).toEqual([2, 3])
        expect(payloads[1]!.clientOperationId).not.toBe(payloads[0]!.clientOperationId)
        expect(payloads[1]!.batchId).not.toBe(payloads[0]!.batchId)
        expect(screen.getByTestId('batch-commit-summary')).toBeTruthy()
      } finally {
        rendered.unmount()
      }
    }
  })

  test('12. Codex 778cb80 G11 repro: ROW_INVALID+status:504 and ROW_INVALID+error.error.code:ETIMEDOUT lock uncertainPendingCommit across B->B\\t2 repair (persisting [[A],[B]]), while ROW_INVALID+status:400+retryable:false stays definite_not_persisted', async () => {
    const status504Payload = { code: 'ROW_INVALID', status: 504 }
    const deepEtimedoutPayload = { code: 'ROW_INVALID', error: { error: { code: 'ETIMEDOUT' } } }
    const definiteRowInvalidPayload = { code: 'ROW_INVALID', status: 400, retryable: false }

    expect(classifyBatchCommitError(status504Payload)).toMatchObject({
      outcome: 'uncertain',
      presentation: { code: 'UNKNOWN_FAILURE', retryable: true },
    })
    expect(classifyBatchCommitError(deepEtimedoutPayload)).toMatchObject({
      outcome: 'uncertain',
      presentation: { code: 'UNKNOWN_FAILURE', retryable: true },
    })
    expect(classifyBatchCommitError(definiteRowInvalidPayload)).toMatchObject({
      outcome: 'definite_not_persisted',
      presentation: { code: 'ROW_INVALID', retryable: false },
    })

    // Exact Codex 778cb80 uncertain repros in real <BatchView /> with deduplicating backend
    await runLostReceiptLockCase({
      error: status504Payload,
      expectedBannerSnippet: '批量操作未能完成',
      forbiddenBannerSnippet: '未通过校验的行',
      repairMode: 'inline',
    })
    await runLostReceiptLockCase({
      error: deepEtimedoutPayload,
      forbiddenLeak: 'ETIMEDOUT',
      expectedBannerSnippet: '批量操作未能完成',
      forbiddenBannerSnippet: '未通过校验的行',
      repairMode: 'raw',
    })

    // Positive control: definite { code: 'ROW_INVALID', status: 400, retryable: false }
    // allows immediate repair B -> B\t2 + fresh rotated clientOperationId for [2, 3]
    const payloads: BatchCommitPayload[] = []
    let failOnce = true
    let seq = 0

    const rendered = renderStrict({
      initialText: '组别\t时长\nA\t1\nB',
      initialFormat: 'tsv',
      initialRowKind: 'run',
      onCommitBatch: vi.fn(async (payload: BatchCommitPayload) => {
        payloads.push(cloneBatchCommitPayload(payload))
        if (failOnce) {
          failOnce = false
          throw definiteRowInvalidPayload
        }
        seq += 1
        return makeReceipt(payload, seq)
      }),
    })

    try {
      fireEvent.click(getButton('batch-commit-btn'))
      await waitFor(() => expect(payloads).toHaveLength(1))
      expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull()
      expect(screen.getByRole('alert').textContent).toContain('未通过校验的行')

      fireEvent.change(getTextArea('batch-paste-input'), {
        target: { value: '组别\t时长\nA\t1\nB\t2' },
      })
      expect(getButton('batch-commit-btn').disabled).toBe(false)

      fireEvent.click(getButton('batch-commit-btn'))
      await waitFor(() => expect(payloads).toHaveLength(2))
      expect(payloads[1]!.selectedRowNumbers).toEqual([2, 3])
      expect(payloads[1]!.clientOperationId).not.toBe(payloads[0]!.clientOperationId)
      expect(payloads[1]!.batchId).not.toBe(payloads[0]!.batchId)
      expect(screen.getByTestId('batch-commit-summary')).toBeTruthy()
    } finally {
      rendered.unmount()
    }
  })

  test('13. Codex 511abe8 G11 repro: nested response/res/httpStatus/ok/data/body/originalError/innerError lock uncertainPendingCommit across B->B\\t2 repair (persisting [[A],[B]]), while verified 4xx response controls stay definite_not_persisted', async () => {
    const cyclicResponse: Record<string, unknown> = { status: 400 }
    cyclicResponse.response = cyclicResponse

    const cyclicOriginalError: Record<string, unknown> = { code: 'ROW_INVALID' }
    cyclicOriginalError.originalError = cyclicOriginalError

    let mutatingOkReads = 0
    const mutatingOkError = {
      code: 'ROW_INVALID',
      response: {
        status: 400,
        get ok() {
          mutatingOkReads += 1
          return mutatingOkReads === 1 ? false : true
        },
      },
    }

    let mutatingHttpStatusReads = 0
    const mutatingHttpStatusError = {
      code: 'ROW_INVALID',
      get httpStatus() {
        mutatingHttpStatusReads += 1
        return mutatingHttpStatusReads === 1 ? 400 : 504
      },
    }

    const throwingResponseGetter = {
      code: 'ROW_INVALID',
      get response() {
        throw new Error('https://secret.resp-getter')
      },
    }
    const throwingResGetter = {
      code: 'ROW_INVALID',
      get res() {
        throw new Error('https://secret.res-getter')
      },
    }
    const throwingDataGetter = {
      code: 'ROW_INVALID',
      response: {
        status: 400,
        get data() {
          throw new Error('https://secret.data-getter')
        },
      },
    }
    const throwingBodyGetter = {
      code: 'ROW_INVALID',
      response: {
        status: 400,
        get body() {
          throw new Error('https://secret.body-getter')
        },
      },
    }
    const throwingOriginalErrorGetter = {
      code: 'ROW_INVALID',
      get originalError() {
        throw new Error('https://secret.orig-getter')
      },
    }
    const throwingInnerErrorGetter = {
      code: 'ROW_INVALID',
      get innerError() {
        throw new Error('https://secret.inner-getter')
      },
    }
    const throwingTopLevelDataGetter = {
      code: 'ROW_INVALID',
      get data() {
        throw new Error('https://secret.top-data-getter')
      },
    }
    const throwingTopLevelBodyGetter = {
      code: 'ROW_INVALID',
      get body() {
        throw new Error('https://secret.top-body-getter')
      },
    }

    const unknownUncertainCases: readonly unknown[] = [
      { code: 'ROW_INVALID', response: { status: 504 } },
      { code: 'ROW_INVALID', response: { statusCode: 502 } },
      { code: 'ROW_INVALID', response: { httpStatus: 503 } },
      { code: 'ROW_INVALID', httpStatus: 504 },
      { code: 'ROW_INVALID', status: 499 },
      { code: 'ROW_INVALID', response: { status: 499 } },
      { code: 'ROW_INVALID', response: { status: 408 } },
      { code: 'ROW_INVALID', response: { status: 429 } },
      { code: 'ROW_INVALID', response: { status: 200 } },
      { code: 'ROW_INVALID', response: { status: 200, ok: true } },
      { code: 'ROW_INVALID', ok: true },
      { code: 'ROW_INVALID', response: { status: 400, ok: true } },
      { code: 'ROW_INVALID', response: { status: 400, ok: 'false' } },
      { code: 'ROW_INVALID', res: { status: 504 } },
      { code: 'ROW_INVALID', res: { httpStatus: 499 } },
      { code: 'ROW_INVALID', response: {} },
      { code: 'ROW_INVALID', res: {} },
      { code: 'ROW_INVALID', response: { data: 'Gateway Timeout' } },
      { code: 'ROW_INVALID', response: { data: { message: 'Gateway Timeout' } } },
      { code: 'ROW_INVALID', response: { status: 400, data: { code: 'TIMEOUT' } } },
      { code: 'ROW_INVALID', response: { status: 400, body: { code: 'ETIMEDOUT' } } },
      { code: 'ROW_INVALID', response: { status: 400, data: { status: 504 } } },
      { code: 'ROW_INVALID', response: { status: 400, data: { httpStatus: 499 } } },
      { code: 'ROW_INVALID', response: { status: 400, data: { ok: true } } },
      { code: 'ROW_INVALID', response: { status: 400, data: { retryable: true } } },
      { code: 'ROW_INVALID', response: { status: 400, data: [{ code: 'TIMEOUT' }] } },
      { code: 'ROW_INVALID', response: { status: 400, data: new Error('opaque') } },
      { code: 'ROW_INVALID', response: new Response('ok', { status: 200 }) },
      { code: 'ROW_INVALID', response: new Response('timeout', { status: 504 }) },
      { code: 'ROW_INVALID', response: '504' },
      { code: 'ROW_INVALID', response: [] },
      { response: { status: 400, code: 'ROW_INVALID' } },
      { code: 'ROW_INVALID', originalError: new TypeError('Failed to fetch https://secret') },
      { code: 'ROW_INVALID', originalError: { status: 504 } },
      { code: 'ROW_INVALID', originalError: { message: 'uncoded' } },
      { originalError: { code: 'ROW_INVALID' } },
      { code: 'ROW_INVALID', innerError: { code: 'NETWORK_INTERRUPTED' } },
      { code: 'ROW_INVALID', innerError: { message: 'uncoded' } },
      { innerError: { code: 'ROW_INVALID' } },
      { code: 'ROW_INVALID', response: cyclicResponse },
      cyclicOriginalError,
      mutatingOkError,
      mutatingHttpStatusError,
      throwingResponseGetter,
      throwingResGetter,
      throwingDataGetter,
      throwingBodyGetter,
      throwingOriginalErrorGetter,
      throwingInnerErrorGetter,
      throwingTopLevelDataGetter,
      throwingTopLevelBodyGetter,
      // P1-1: top-level data/body, nested data.data / data.body / error.data / cause.data, httpStatusCode & status_code
      { code: 'ROW_INVALID', data: { status: 504 } },
      { code: 'ROW_INVALID', data: { code: 'TIMEOUT' } },
      { code: 'ROW_INVALID', data: { retryable: true } },
      { code: 'ROW_INVALID', data: { ok: true } },
      { code: 'ROW_INVALID', data: [1] },
      { code: 'ROW_INVALID', body: { status: 504 } },
      { code: 'ROW_INVALID', body: { code: 'NETWORK_INTERRUPTED' } },
      { code: 'ROW_INVALID', data: new TypeError('Failed to fetch https://secret.top-data') },
      { code: 'ROW_INVALID', response: { status: 400, data: { data: { status: 504 } } } },
      { code: 'ROW_INVALID', response: { status: 400, data: { body: { code: 'TIMEOUT' } } } },
      { code: 'ROW_INVALID', error: { code: 'ROW_INVALID', data: { status: 504 } } },
      { code: 'ROW_INVALID', cause: { code: 'ROW_INVALID', data: { status: 504 } } },
      { code: 'ROW_INVALID', httpStatusCode: 504 },
      { code: 'ROW_INVALID', response: { status: 400, data: { status_code: 504 } } },
      { data: { code: 'ROW_INVALID' } },
    ]

    for (const err of unknownUncertainCases) {
      const classified = classifyBatchCommitError(err)
      expect(classified).toMatchObject({
        outcome: 'uncertain',
        presentation: { code: 'UNKNOWN_FAILURE', retryable: true },
      })
      expect(classified.presentation.message).not.toContain('未通过校验的行')
      expect(classified.presentation.message).not.toContain('https://secret')
    }

    // Specific uncertain signals inside response/data/originalError/innerError map cleanly
    expect(
      classifyBatchCommitError({
        code: 'ROW_INVALID',
        response: { status: 400, data: new SyntaxError('Unexpected JSON https://secret') },
      }),
    ).toMatchObject({
      outcome: 'uncertain',
      presentation: { code: 'RECEIPT_PARSE_ERROR', retryable: true },
    })
    expect(
      classifyBatchCommitError({
        code: 'ROW_INVALID',
        innerError: new DOMException('timed out https://secret', 'TimeoutError'),
      }),
    ).toMatchObject({
      outcome: 'uncertain',
      presentation: { code: 'TIMEOUT', retryable: true },
    })

    // Retryable top-level codes with response metadata keep their retryable presentation
    expect(classifyBatchCommitError({ code: 'TIMEOUT', response: { status: 504 } })).toMatchObject({
      outcome: 'uncertain',
      presentation: { code: 'TIMEOUT', retryable: true },
    })
    expect(classifyBatchCommitError({ code: 'TIMEOUT', response: {} })).toMatchObject({
      outcome: 'uncertain',
      presentation: { code: 'TIMEOUT', retryable: true },
    })
    expect(
      classifyBatchCommitError({ code: 'NETWORK_INTERRUPTED', res: { httpStatus: 499 } }),
    ).toMatchObject({
      outcome: 'uncertain',
      presentation: { code: 'NETWORK_INTERRUPTED', retryable: true },
    })

    // Positive controls MUST remain definite_not_persisted
    const definitePositiveControls: readonly {
      readonly error: unknown
      readonly code: string
    }[] = [
      { error: { code: 'ROW_INVALID' }, code: 'ROW_INVALID' },
      { error: { code: 'ROW_INVALID', status: 400, retryable: false }, code: 'ROW_INVALID' },
      { error: { code: 'ROW_INVALID', response: { status: 400 } }, code: 'ROW_INVALID' },
      {
        error: {
          code: 'ROW_INVALID',
          response: { status: 422, ok: false, data: { code: 'ROW_INVALID', message: 'bad row' } },
        },
        code: 'ROW_INVALID',
      },
      {
        error: {
          code: 'VERSION_CONFLICT',
          response: { status: 409, data: { message: 'stale' } },
        },
        code: 'VERSION_CONFLICT',
      },
      {
        error: {
          code: 'ROW_INVALID',
          response: new Response('bad', { status: 400 }),
        },
        code: 'ROW_INVALID',
      },
      {
        error: {
          code: 'ROW_INVALID',
          response: { status: 400, data: 'Bad Request' },
        },
        code: 'ROW_INVALID',
      },
      {
        error: {
          code: 'ROW_INVALID',
          res: { httpStatus: 422 },
        },
        code: 'ROW_INVALID',
      },
      {
        error: {
          code: 'ROW_INVALID',
          response: { data: { code: 'ROW_INVALID' } },
        },
        code: 'ROW_INVALID',
      },
      {
        error: {
          code: 'ROW_INVALID',
          innerError: { code: 'ROW_INVALID' },
        },
        code: 'ROW_INVALID',
      },
      {
        error: {
          code: 'ROW_INVALID',
          data: { row: 2, field: '电位' },
        },
        code: 'ROW_INVALID',
      },
      {
        error: {
          code: 'ROW_INVALID',
          data: 'bad row',
        },
        code: 'ROW_INVALID',
      },
      {
        error: {
          code: 'ROW_INVALID',
          response: { httpStatusCode: 422 },
        },
        code: 'ROW_INVALID',
      },
      {
        error: {
          code: 'ROW_INVALID',
          response: { status_code: 400 },
        },
        code: 'ROW_INVALID',
      },
    ]

    for (const tc of definitePositiveControls) {
      expect(classifyBatchCommitError(tc.error)).toMatchObject({
        outcome: 'definite_not_persisted',
        presentation: { code: tc.code, retryable: false },
      })
    }

    // Real <BatchView /> lost-receipt lock repros (including exact Codex 511abe8 Repro #1)
    const viewUncertainCases: readonly {
      readonly error: unknown
      readonly forbiddenLeak?: string | undefined
      readonly expectedBannerSnippet: string
      readonly forbiddenBannerSnippet: string
      readonly repairMode: 'inline' | 'raw'
    }[] = [
      {
        error: { code: 'ROW_INVALID', response: { status: 504 } },
        expectedBannerSnippet: '批量操作未能完成',
        forbiddenBannerSnippet: '未通过校验的行',
        repairMode: 'inline',
      },
      {
        error: { code: 'ROW_INVALID', res: { httpStatus: 499, message: 'https://secret.res-499' } },
        forbiddenLeak: 'https://secret.res-499',
        expectedBannerSnippet: '批量操作未能完成',
        forbiddenBannerSnippet: '未通过校验的行',
        repairMode: 'raw',
      },
      {
        error: { code: 'ROW_INVALID', response: { status: 400, ok: true } },
        expectedBannerSnippet: '批量操作未能完成',
        forbiddenBannerSnippet: '未通过校验的行',
        repairMode: 'raw',
      },
      {
        error: { code: 'ROW_INVALID', response: {} },
        expectedBannerSnippet: '批量操作未能完成',
        forbiddenBannerSnippet: '未通过校验的行',
        repairMode: 'raw',
      },
      {
        error: {
          code: 'ROW_INVALID',
          response: {
            status: 400,
            data: { code: 'TIMEOUT', message: 'https://secret.data-timeout' },
          },
        },
        forbiddenLeak: 'https://secret.data-timeout',
        expectedBannerSnippet: '批量操作未能完成',
        forbiddenBannerSnippet: '未通过校验的行',
        repairMode: 'raw',
      },
      {
        error: {
          code: 'ROW_INVALID',
          originalError: new TypeError('Failed to fetch https://secret.orig'),
        },
        forbiddenLeak: 'https://secret.orig',
        expectedBannerSnippet: '批量操作未能完成',
        forbiddenBannerSnippet: '未通过校验的行',
        repairMode: 'raw',
      },
      {
        error: {
          code: 'ROW_INVALID',
          innerError: { status: 502, message: 'https://secret.inner' },
        },
        forbiddenLeak: 'https://secret.inner',
        expectedBannerSnippet: '批量操作未能完成',
        forbiddenBannerSnippet: '未通过校验的行',
        repairMode: 'raw',
      },
      {
        error: {
          code: 'ROW_INVALID',
          data: { status: 504, message: 'https://secret.top-data-504' },
        },
        forbiddenLeak: 'https://secret.top-data-504',
        expectedBannerSnippet: '批量操作未能完成',
        forbiddenBannerSnippet: '未通过校验的行',
        repairMode: 'raw',
      },
      {
        error: {
          code: 'ROW_INVALID',
          response: { status: 400, data: { status_code: 504, message: 'https://secret.status-code' } },
        },
        forbiddenLeak: 'https://secret.status-code',
        expectedBannerSnippet: '批量操作未能完成',
        forbiddenBannerSnippet: '未通过校验的行',
        repairMode: 'raw',
      },
    ]

    for (const tc of viewUncertainCases) {
      await runLostReceiptLockCase(tc)
    }

    // Real <BatchView /> positive controls: verified 4xx response allows immediate repair + rotated key
    const viewPositiveControls: readonly unknown[] = [
      { code: 'ROW_INVALID', response: { status: 400 } },
      { code: 'ROW_INVALID', response: new Response('bad', { status: 400 }) },
    ]

    for (const err of viewPositiveControls) {
      const payloads: BatchCommitPayload[] = []
      let failOnce = true
      let seq = 0

      const rendered = renderStrict({
        initialText: '组别\t时长\nA\t1\nB',
        initialFormat: 'tsv',
        initialRowKind: 'run',
        onCommitBatch: vi.fn(async (payload: BatchCommitPayload) => {
          payloads.push(cloneBatchCommitPayload(payload))
          if (failOnce) {
            failOnce = false
            throw err
          }
          seq += 1
          return makeReceipt(payload, seq)
        }),
      })

      try {
        fireEvent.click(getButton('batch-commit-btn'))
        await waitFor(() => expect(payloads).toHaveLength(1))
        expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull()
        expect(screen.getByRole('alert').textContent).toContain('未通过校验的行')

        fireEvent.change(getTextArea('batch-paste-input'), {
          target: { value: '组别\t时长\nA\t1\nB\t2' },
        })
        expect(getButton('batch-commit-btn').disabled).toBe(false)

        fireEvent.click(getButton('batch-commit-btn'))
        await waitFor(() => expect(payloads).toHaveLength(2))
        expect(payloads[1]!.selectedRowNumbers).toEqual([2, 3])
        expect(payloads[1]!.clientOperationId).not.toBe(payloads[0]!.clientOperationId)
        expect(payloads[1]!.batchId).not.toBe(payloads[0]!.batchId)
        expect(screen.getByTestId('batch-commit-summary')).toBeTruthy()
      } finally {
        rendered.unmount()
      }
    }
  })
})

describe('11996cf Rework Regressions: StrictMode+Suspense render-phase ref isolation & execution confirmation scope', () => {
  const spaceTableText = (key: string) => `样品\t数值\n行甲\t${key}-private`

  function makeSyncReceipt(payload: BatchCommitPayload, seq = 1): BatchCommitReceipt {
    return {
      batchCommitId: `commit-${seq}`,
      revisionId: `rev-${seq}`,
      batchId: payload.batchId,
      clientOperationId: payload.clientOperationId,
      rowKind: payload.rowKind,
      committedRowNumbers: [...payload.selectedRowNumbers],
      skippedInvalidCount: payload.expectedCounts.skippedInvalidRows,
      expectedCounts: { ...payload.expectedCounts },
      committedAt: '2026-12-26T10:30:00Z',
    }
  }

  function mountSuspendedTransitionHost(options?: {
    readonly failFirstCommitUncertain?: boolean
    readonly deferCommit?: boolean
    readonly deferUndo?: boolean
    readonly offlineByCtx?: Readonly<Record<string, boolean>>
    readonly readOnlyByCtx?: Readonly<Record<string, boolean>>
  }) {
    let changeCtx!: (next: string) => void
    let suspendedCount = 0
    const blockForever = new Promise<void>(() => {})
    const commitGate = createDeferred<void>()
    const undoGate = createDeferred<void>()
    const drafts: Array<{ key: string; raw: string }> = []
    const commits: BatchCommitPayload[] = []
    const undos: BatchUndoPayload[] = []
    let commitSeq = 0

    function SuspendGate({ ctx }: { readonly ctx: string }) {
      if (ctx === 'B') {
        suspendedCount += 1
        throw blockForever
      }
      return null
    }

    function Host() {
      const [ctx, setCtx] = useState('A')
      changeCtx = setCtx
      return (
        <Suspense fallback="loading">
          <BatchView
            contextKey={ctx}
            initialText={spaceTableText(ctx)}
            initialFormat="tsv"
            offline={options?.offlineByCtx?.[ctx] ?? false}
            readOnly={options?.readOnlyByCtx?.[ctx] ?? false}
            onDraftChange={(snap) => {
              drafts.push({ key: ctx, raw: snap.rawText })
            }}
            onCommitBatch={async (payload) => {
              commitSeq += 1
              commits.push(cloneBatchCommitPayload(payload))
              if (options?.failFirstCommitUncertain && commitSeq === 1) {
                throw new TypeError('Failed to fetch')
              }
              if (options?.deferCommit && commitSeq === 1) {
                await commitGate.promise
              }
              return makeSyncReceipt(payload, commitSeq)
            }}
            onUndoBatch={async (payload) => {
              undos.push({ ...payload })
              if (options?.deferUndo && undos.length === 1) {
                await undoGate.promise
              }
            }}
          />
          <SuspendGate ctx={ctx} />
        </Suspense>
      )
    }

    render(
      <StrictMode>
        <Host />
      </StrictMode>,
    )

    return {
      drafts,
      commits,
      undos,
      commitGate,
      undoGate,
      async switchTo(key: string) {
        await act(async () => {
          startTransition(() => {
            changeCtx(key)
          })
        })
        if (key === 'B') {
          expect(suspendedCount).toBeGreaterThan(0)
        }
      },
    }
  }

  test.each(['A', 'B', 'C'])(
    'StrictMode+Suspense visible draft isolation while switching to %s (no Space B bleed into Space A)',
    async (key) => {
      const h = mountSuspendedTransitionHost()
      await h.switchTo(key)
      const visible = key === 'C' ? 'C' : 'A'
      expect(getInput('batch-cell-input-2-2').value).toBe(`${visible}-private`)
      fireEvent.change(getInput('batch-cell-input-2-1'), { target: { value: '改后' } })
      const expectedRaw = `样品\t数值\n改后\t${visible}-private`
      expect(h.drafts.at(-1)).toEqual({ key: visible, raw: expectedRaw })
      expect(getInput('batch-cell-input-2-2').value).toBe(`${visible}-private`)
    },
  )

  test.each(['A', 'B', 'C'])(
    'StrictMode+Suspense in-flight commit receipt survives suspended B switch and drops cleanly on committed C switch (%s)',
    async (key) => {
      const h = mountSuspendedTransitionHost({ deferCommit: true })
      fireEvent.click(getButton('batch-commit-btn'))
      expect(h.commits).toHaveLength(1)
      await h.switchTo(key)
      await act(async () => {
        h.commitGate.resolve(undefined)
        await h.commitGate.promise
      })
      if (key === 'B') {
        await h.switchTo('A')
      }
      expect(getButton('batch-commit-btn').textContent).not.toContain('正在提交')
      expect(Boolean(screen.queryByTestId('batch-commit-summary'))).toBe(key !== 'C')
    },
  )

  test.each(['A', 'B', 'C'])(
    'StrictMode+Suspense in-flight undo survives suspended B switch and drops cleanly on committed C switch (%s)',
    async (key) => {
      const h = mountSuspendedTransitionHost({ deferUndo: true })
      fireEvent.click(getButton('batch-commit-btn'))
      await waitFor(() => expect(screen.getByTestId('batch-commit-summary')).toBeTruthy())
      fireEvent.click(getButton('batch-undo-btn'))
      fireEvent.click(getButton('batch-undo-confirm-btn'))
      expect(h.undos).toHaveLength(1)

      await h.switchTo(key)
      await act(async () => {
        h.undoGate.resolve(undefined)
        await h.undoGate.promise
      })
      if (key === 'B') {
        await h.switchTo('A')
      }
      if (key === 'C') {
        expect(screen.queryByTestId('batch-commit-summary')).toBeNull()
        expect(getInput('batch-cell-input-2-2').value).toBe('C-private')
      } else {
        expect(screen.getByTestId('batch-commit-summary').textContent).toContain('已整体撤销 1 条记录')
        expect(screen.queryByTestId('batch-undo-confirm-btn')).toBeNull()
      }
    },
  )

  test('StrictMode+Suspense uncommitted Space B cannot flip offline/readOnly permissions or clear uncertain original-key replay', async () => {
    // 1. Space A is offline=true; suspended Space B has offline=false -> Space A MUST stay blocked from committing
    const offlineHost = mountSuspendedTransitionHost({
      offlineByCtx: { A: true, B: false, C: false },
    })
    await offlineHost.switchTo('B')
    fireEvent.click(getButton('batch-commit-btn'))
    expect(offlineHost.commits).toHaveLength(0)
    cleanup()

    // 2. Space A is readOnly=false, offline=false; suspended Space B has readOnly=true, offline=true -> Space A stays editable & submittable
    const permHost = mountSuspendedTransitionHost({
      readOnlyByCtx: { A: false, B: true, C: true },
      offlineByCtx: { A: false, B: true, C: true },
    })
    await permHost.switchTo('B')
    fireEvent.change(getInput('batch-cell-input-2-1'), { target: { value: '可见修改' } })
    expect(getInput('batch-cell-input-2-1').value).toBe('可见修改')
    fireEvent.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(permHost.commits).toHaveLength(1))
    expect(permHost.commits[0]?.rows[0]?.cells[1]?.text).toBe('A-private')
    cleanup()

    // 3. Space A has an uncertain pending commit; suspended Space B MUST NOT clear uncertainPendingCommitRef -> original-key replay works
    const replayHost = mountSuspendedTransitionHost({ failFirstCommitUncertain: true })
    fireEvent.click(getButton('batch-commit-btn'))
    await screen.findByTestId('batch-uncertain-commit-banner')
    expect(replayHost.commits).toHaveLength(1)
    const originalOpId = replayHost.commits[0]!.clientOperationId

    await replayHost.switchTo('B')
    fireEvent.click(getButton('batch-retry-uncertain-commit-btn'))
    await waitFor(() => expect(replayHost.commits).toHaveLength(2))
    expect(replayHost.commits[1]!.clientOperationId).toBe(originalOpId)
    expect(replayHost.commits[1]!.rows[0]?.cells[1]?.text).toBe('A-private')
    await waitFor(() => expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull())
  })

  test.each(['retain', 'flip', 'kind'] as const)(
    'plannedToExecutionMode + readingContinuation execution confirmation scope: %s',
    async (mode) => {
      const sent: BatchCommitPayload[] = []
      const renderView = (enabled: boolean) => (
        <StrictMode>
          <BatchView
            contextKey="exec-scope"
            initialRowKind="reading"
            initialFormat="tsv"
            initialText={'条目\n合成一\n合成二'}
            plannedToExecutionMode
            readingContinuation={enabled}
            onCommitBatch={async (payload) => {
              sent.push(cloneBatchCommitPayload(payload))
              return makeSyncReceipt(payload, sent.length)
            }}
          />
        </StrictMode>
      )
      const view = render(renderView(true))
      fireEvent.click(getInput('batch-row-select-3'))
      fireEvent.click(getInput('batch-row-confirm-exec-2'))
      fireEvent.click(getButton('batch-commit-btn'))
      await waitFor(() => expect(screen.getByTestId('batch-commit-summary')).toBeTruthy())
      expect(sent[0]?.expectedCounts.addedRuns).toBe(1)

      if (!getInput('batch-row-select-3').checked) {
        fireEvent.click(getInput('batch-row-select-3'))
      }
      fireEvent.click(getInput('batch-row-confirm-exec-3'))
      expect(screen.getByTestId('batch-intent-summary').textContent).toContain('新增运行 0')
      expect(getButton('batch-commit-btn').disabled).toBe(false)

      if (mode === 'flip') {
        view.rerender(renderView(false))
      } else if (mode === 'kind') {
        fireEvent.click(screen.getByTestId('batch-row-kind-run'))
      }

      if (mode !== 'retain') {
        expect(screen.getByTestId('batch-intent-summary').textContent).toContain('新增运行 1')
        expect(getButton('batch-commit-btn').disabled).toBe(true)
        expect(getInput('batch-row-confirm-exec-3').checked).toBe(false)
      }

      await act(async () => {
        fireEvent.click(getButton('batch-commit-btn'))
      })
      expect(sent.map((p) => p.expectedCounts.addedRuns)).toEqual(mode === 'retain' ? [1, 0] : [1])
    },
  )

  test('undoing the last reading run clears continuation execution confirmation, while frozen uncertain retry remains executable across scope changes', async () => {
    // Part A: Undo last reading run clears prior 0-run confirmation even if Row 2 is unselected afterwards
    const sentA: BatchCommitPayload[] = []
    render(
      <StrictMode>
        <BatchView
          contextKey="exec-undo"
          initialRowKind="reading"
          initialFormat="tsv"
          initialText={'条目\n合成一\n合成二'}
          plannedToExecutionMode
          readingContinuation
          onCommitBatch={async (payload) => {
            sentA.push(cloneBatchCommitPayload(payload))
            return makeSyncReceipt(payload, sentA.length)
          }}
          onUndoBatch={async () => undefined}
        />
      </StrictMode>,
    )
    fireEvent.click(getInput('batch-row-select-3'))
    fireEvent.click(getInput('batch-row-confirm-exec-2'))
    fireEvent.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(screen.getByTestId('batch-commit-summary')).toBeTruthy())

    fireEvent.click(getInput('batch-row-select-3'))
    fireEvent.click(getInput('batch-row-confirm-exec-3'))
    expect(screen.getByTestId('batch-intent-summary').textContent).toContain('新增运行 0')
    expect(getButton('batch-commit-btn').disabled).toBe(false)

    // Undo the origin reading group -> reverts to 1 added run -> Row 3 confirmation MUST clear
    fireEvent.click(getButton('batch-undo-btn'))
    fireEvent.click(getButton('batch-undo-confirm-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('batch-commit-summary').textContent).toContain('已整体撤销 1 条记录'),
    )
    expect(screen.getByTestId('batch-intent-summary').textContent).toContain('新增运行 1')
    expect(getInput('batch-row-confirm-exec-3').checked).toBe(false)
    // Even after unselecting Row 2, Row 3 still cannot submit without re-confirming
    fireEvent.click(getInput('batch-row-select-2'))
    expect(getButton('batch-commit-btn').disabled).toBe(true)
    fireEvent.click(getButton('batch-commit-btn'))
    expect(sentA).toHaveLength(1)
    cleanup()

    // Part B: Frozen uncertain continuation retry MUST stay executable even if readingContinuation flips to false
    const sentB: BatchCommitPayload[] = []
    let calls = 0
    const renderFrozen = (enabled: boolean) => (
      <StrictMode>
        <BatchView
          contextKey="exec-frozen"
          initialRowKind="reading"
          initialFormat="tsv"
          initialText={'条目\n合成一\n合成二'}
          plannedToExecutionMode
          readingContinuation={enabled}
          onCommitBatch={async (payload) => {
            calls += 1
            sentB.push(cloneBatchCommitPayload(payload))
            if (calls === 2) {
              throw new TypeError('Failed to fetch')
            }
            return makeSyncReceipt(payload, calls)
          }}
        />
      </StrictMode>
    )
    const viewB = render(renderFrozen(true))
    fireEvent.click(getInput('batch-row-select-3'))
    fireEvent.click(getInput('batch-row-confirm-exec-2'))
    fireEvent.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(screen.getByTestId('batch-commit-summary')).toBeTruthy())

    fireEvent.click(getInput('batch-row-select-3'))
    fireEvent.click(getInput('batch-row-confirm-exec-3'))
    fireEvent.click(getButton('batch-commit-btn'))
    await screen.findByTestId('batch-uncertain-commit-banner')
    const frozenPayload = sentB[1]!
    expect(frozenPayload.expectedCounts.addedRuns).toBe(0)
    expect(frozenPayload.confirmExecutionRowNumbers).toEqual([3])

    // Flip readingContinuation -> false while uncertain commit is locked
    viewB.rerender(renderFrozen(false))
    expect(getButton('batch-commit-btn').disabled).toBe(true)
    expect(getButton('batch-retry-uncertain-commit-btn').disabled).toBe(false)
    fireEvent.click(getButton('batch-retry-uncertain-commit-btn'))
    await waitFor(() => expect(sentB).toHaveLength(3))
    expect(sentB[2]).toStrictEqual(frozenPayload)
    await waitFor(() => expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull())
  })

  test('supplemental REQ-B03-01 interactions: mixed sample+reading receipts until sample undone and late undo after A→B→A', async () => {
    const start = '编号\t读数\nA\t10\nB\nC\t30\nD'
    const firstRepair = '编号\t读数\nA\t10\nB\t20\nC\t30\nD'
    const bothRepaired = `${firstRepair}\t40`

    // 1. Mixed receipts block reading inheritance until intervening sample is undone
    const reqs1: BatchCommitPayload[] = []
    render(
      <StrictMode>
        <BatchView
          contextKey="supp-mixed"
          initialFormat="tsv"
          initialText={start}
          initialRowKind="reading"
          readingContinuation
          onCommitBatch={async (p) => {
            reqs1.push(cloneBatchCommitPayload(p))
            return makeSyncReceipt(p, reqs1.length)
          }}
          onUndoBatch={async () => undefined}
        />
      </StrictMode>,
    )
    fireEvent.click(getButton('batch-commit-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('batch-commit-summary').textContent).toContain('commit-1 · 修订 rev-1'),
    )
    fireEvent.change(getTextArea('batch-paste-input'), { target: { value: firstRepair } })
    fireEvent.click(screen.getByTestId('batch-row-kind-sample'))
    fireEvent.click(getButton('batch-commit-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('batch-commit-summary').textContent).toContain('commit-2 · 修订 rev-2'),
    )
    fireEvent.change(getTextArea('batch-paste-input'), { target: { value: bothRepaired } })
    fireEvent.click(screen.getByTestId('batch-row-kind-reading'))
    expect(screen.getByTestId('batch-intent-summary').textContent).toContain('1 次运行（含 1 条读数）')
    fireEvent.click(getButton('batch-undo-btn'))
    fireEvent.click(getButton('batch-undo-confirm-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('batch-intent-summary').textContent).toContain('原运行补交 2 条读数'),
    )
    fireEvent.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(reqs1).toHaveLength(3))
    expect(reqs1[2]).toMatchObject({
      selectedRowNumbers: [3, 5],
      expectedCounts: { addedRuns: 0, addedReadings: 2 },
    })
    cleanup()

    // 2. Late undo after A -> B -> A cannot erase new Account A reading receipt
    const oldUndo = createDeferred<void>()
    const reqs2: BatchCommitPayload[] = []
    let undoCount = 0
    const renderLate = (ctx: string) => (
      <StrictMode>
        <BatchView
          contextKey={ctx}
          initialFormat="tsv"
          initialText={start}
          initialRowKind="reading"
          readingContinuation
          onCommitBatch={async (p) => {
            reqs2.push(cloneBatchCommitPayload(p))
            return makeSyncReceipt(p, reqs2.length)
          }}
          onUndoBatch={async () => {
            undoCount += 1
            if (undoCount === 1) {
              await oldUndo.promise
            }
          }}
        />
      </StrictMode>
    )
    const view2 = render(renderLate('account-a'))
    fireEvent.click(getButton('batch-commit-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('batch-commit-summary').textContent).toContain('commit-1 · 修订 rev-1'),
    )
    fireEvent.click(getButton('batch-undo-btn'))
    fireEvent.click(getButton('batch-undo-confirm-btn'))
    view2.rerender(renderLate('account-b'))
    view2.rerender(renderLate('account-a'))
    fireEvent.click(getButton('batch-commit-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('batch-commit-summary').textContent).toContain('commit-2 · 修订 rev-2'),
    )
    fireEvent.change(getTextArea('batch-paste-input'), { target: { value: firstRepair } })
    await act(async () => {
      oldUndo.resolve(undefined)
      await oldUndo.promise
    })
    expect(screen.getByTestId('batch-commit-summary').textContent).toContain('commit-2 · 修订 rev-2')
    expect(screen.getByTestId('batch-intent-summary').textContent).toContain('原运行补交 1 条读数')
    fireEvent.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(reqs2).toHaveLength(3))
    expect(reqs2[2]?.expectedCounts).toMatchObject({ addedRuns: 0, addedReadings: 1 })
  })

  test('audit P1: Suspense fallback hide→reappear preserves uncertain lock/original key and never strands in-flight loading state', async () => {
    // Part A: Uncertain lock survives Suspense fallback hide→reappear without bypassing lock or rotating op key
    let setHide!: (hide: boolean) => void
    const suspendGate = createDeferred<void>()
    let suspendedOnce = false
    const commitsA: BatchCommitPayload[] = []

    function Sibling({ hide }: { readonly hide: boolean }) {
      if (hide && !suspendedOnce) {
        throw suspendGate.promise
      }
      return null
    }

    function HostA() {
      const [hide, updateHide] = useState(false)
      setHide = updateHide
      return (
        <Suspense fallback={<div data-testid="suspense-fallback">loading</div>}>
          <BatchView
            contextKey="susp-uncertain"
            initialFormat="tsv"
            initialText={spaceTableText('A')}
            onCommitBatch={async (p) => {
              commitsA.push(cloneBatchCommitPayload(p))
              if (commitsA.length === 1) {
                throw new TypeError('Failed to fetch')
              }
              return makeSyncReceipt(p, commitsA.length)
            }}
          />
          <Sibling hide={hide} />
        </Suspense>
      )
    }

    render(
      <StrictMode>
        <HostA />
      </StrictMode>,
    )

    fireEvent.click(getButton('batch-commit-btn'))
    await screen.findByTestId('batch-uncertain-commit-banner')
    expect(commitsA).toHaveLength(1)
    const originalOpId = commitsA[0]!.clientOperationId
    const originalBatchId = commitsA[0]!.batchId

    // Trigger non-transition Suspense fallback (hides BatchView Offscreen)
    await act(async () => {
      setHide(true)
    })
    expect(screen.getByTestId('suspense-fallback')).toBeTruthy()

    // Resolve Suspense -> BatchView reappears with same contextKey (reappearLayoutEffects runs)
    await act(async () => {
      suspendedOnce = true
      suspendGate.resolve(undefined)
      await suspendGate.promise
    })
    expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()

    // Retry via batch-commit-btn MUST reuse original frozen op key (no duplicate fresh key!)
    fireEvent.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(commitsA).toHaveLength(2))
    expect(commitsA[1]!.clientOperationId).toBe(originalOpId)
    expect(commitsA[1]!.batchId).toBe(originalBatchId)
    await waitFor(() => expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull())
    cleanup()

    // Part B: In-flight commit settled while hidden by Suspense fallback recovers cleanly without stuck "正在提交…"
    let setHideB!: (hide: boolean) => void
    const suspendGateB = createDeferred<void>()
    const commitGateB = createDeferred<void>()
    let suspendedOnceB = false
    const commitsB: BatchCommitPayload[] = []

    function SiblingB({ hide }: { readonly hide: boolean }) {
      if (hide && !suspendedOnceB) {
        throw suspendGateB.promise
      }
      return null
    }

    function HostB() {
      const [hide, updateHide] = useState(false)
      setHideB = updateHide
      return (
        <Suspense fallback={<div data-testid="suspense-fallback-b">loading</div>}>
          <BatchView
            contextKey="susp-inflight"
            initialFormat="tsv"
            initialText={spaceTableText('A')}
            onCommitBatch={async (p) => {
              commitsB.push(cloneBatchCommitPayload(p))
              await commitGateB.promise
              return makeSyncReceipt(p, commitsB.length)
            }}
          />
          <SiblingB hide={hide} />
        </Suspense>
      )
    }

    render(
      <StrictMode>
        <HostB />
      </StrictMode>,
    )

    fireEvent.click(getButton('batch-commit-btn'))
    expect(commitsB).toHaveLength(1)
    expect(getButton('batch-commit-btn').textContent).toContain('正在提交')

    await act(async () => {
      setHideB(true)
    })
    expect(screen.getByTestId('suspense-fallback-b')).toBeTruthy()

    // Settle in-flight promise while hidden, then recover Suspense
    await act(async () => {
      commitGateB.resolve(undefined)
      await commitGateB.promise
    })
    await act(async () => {
      suspendedOnceB = true
      suspendGateB.resolve(undefined)
      await suspendGateB.promise
    })
    expect(getButton('batch-commit-btn').textContent).not.toContain('正在提交')
    // Under React 19 Suspense, passive effects stay alive while hidden so the settled receipt applies cleanly
    expect(screen.getByTestId('batch-commit-summary').textContent).toContain('commit-1 · 修订 rev-1')
    cleanup()

    // Part B2 (A13 audit P1): React 19 <Activity mode="hidden">→"visible" runs useEffect cleanup mid-commit;
    // interrupted in-flight commit MUST promote to uncertainPendingCommit & lock original op key (no silent rotation!)
    let setActivityMode!: (mode: 'visible' | 'hidden') => void
    const commitGateAct = createDeferred<void>()
    const commitsAct: BatchCommitPayload[] = []

    function HostActivity() {
      const [mode, updateMode] = useState<'visible' | 'hidden'>('visible')
      setActivityMode = updateMode
      return (
        <Activity mode={mode}>
          <BatchView
            contextKey="activity-inflight"
            initialFormat="tsv"
            initialText={spaceTableText('A')}
            onCommitBatch={async (p) => {
              commitsAct.push(cloneBatchCommitPayload(p))
              if (commitsAct.length === 1) {
                await commitGateAct.promise
              }
              return makeSyncReceipt(p, commitsAct.length)
            }}
          />
        </Activity>
      )
    }

    render(
      <StrictMode>
        <HostActivity />
      </StrictMode>,
    )

    fireEvent.click(getButton('batch-commit-btn'))
    expect(commitsAct).toHaveLength(1)
    const opAct1 = commitsAct[0]!.clientOperationId
    const batchAct1 = commitsAct[0]!.batchId

    // Hide via <Activity mode="hidden"> (runs useEffect cleanup while preserving fiber state & refs)
    await act(async () => {
      setActivityMode('hidden')
    })
    // Settle in-flight commit while hidden (ignored because cleanup bumped epochRef)
    await act(async () => {
      commitGateAct.resolve(undefined)
      await commitGateAct.promise
    })
    // Reappear via <Activity mode="visible"> -> MUST surface locked uncertain banner, never silently rotate key
    await act(async () => {
      setActivityMode('visible')
    })
    expect(getButton('batch-commit-btn').textContent).not.toContain('正在提交')
    expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()
    fireEvent.click(screen.getByTestId('batch-row-kind-sample'))
    expect(commitsAct).toHaveLength(1)
    expect(screen.getByTestId('batch-uncertain-commit-banner')).toBeTruthy()
    expect(getButton('batch-commit-btn').disabled).toBe(true)
    // Retrying via frozen-key retry button MUST reuse exact original opAct1/batchAct1
    fireEvent.click(getButton('batch-retry-uncertain-commit-btn'))
    await waitFor(() => expect(commitsAct).toHaveLength(2))
    expect(commitsAct[1]!.clientOperationId).toBe(opAct1)
    expect(commitsAct[1]!.batchId).toBe(batchAct1)
    await waitFor(() => expect(screen.queryByTestId('batch-uncertain-commit-banner')).toBeNull())
    cleanup()

    // Part C (A13 audit P2): inline row-repair textarea wires aria-invalid and aria-describedby on error
    render(
      <StrictMode>
        <BatchView
          contextKey="a11y-repair"
          initialFormat="csv"
          initialText={'正文\n坏,行\n甲'}
          onCommitBatch={async (p) => makeSyncReceipt(p, 1)}
        />
      </StrictMode>,
    )
    fireEvent.click(screen.getByTestId('batch-fix-row-btn-2'))
    const repairInput = screen.getByTestId('batch-fix-row-input-2')
    expect(repairInput.getAttribute('aria-invalid')).toBe('false')
    expect(repairInput.getAttribute('aria-describedby')).toBeNull()
    fireEvent.change(repairInput, { target: { value: '坏,仍错' } })
    fireEvent.click(screen.getByTestId('batch-fix-row-apply-2'))
    const repairErr = screen.getByTestId('batch-fix-row-error-2')
    expect(repairErr.id).not.toBe('')
    expect(repairInput.getAttribute('aria-invalid')).toBe('true')
    expect(repairInput.getAttribute('aria-describedby')).toBe(repairErr.id)
  })

  test('audit P2: undoing the latest reading run after true→false→true continuation toggle invalidates Row 4 confirmation and avoids @ delimiter collisions', async () => {
    const sent: BatchCommitPayload[] = []
    const receiptIds: Array<readonly [string, string]> = [
      ['c1@v1', 'r2'],
      ['c1', 'v1@r2'],
    ]
    const renderMultiRun = (enabled: boolean) => (
      <StrictMode>
        <BatchView
          contextKey="exec-latest-run"
          initialRowKind="reading"
          initialFormat="tsv"
          initialText={'条目\n行1\n行2\n行3'}
          plannedToExecutionMode
          readingContinuation={enabled}
          onCommitBatch={async (payload) => {
            const idx = sent.length
            sent.push(cloneBatchCommitPayload(payload))
            const [commitId, revId] = receiptIds[idx] ?? [`commit-${idx + 1}`, `rev-${idx + 1}`]
            return {
              ...makeSyncReceipt(payload, idx + 1),
              batchCommitId: commitId,
              revisionId: revId,
            }
          }}
          onUndoBatch={async () => undefined}
        />
      </StrictMode>
    )

    const view = render(renderMultiRun(true))
    // Commit Row 2 only (R1: c1@v1 / r2, addedRuns=1)
    fireEvent.click(getInput('batch-row-select-3'))
    fireEvent.click(getInput('batch-row-select-4'))
    fireEvent.click(getInput('batch-row-confirm-exec-2'))
    fireEvent.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(sent).toHaveLength(1))

    // Flip readingContinuation=false, commit Row 3 (R2: c1 / v1@r2, addedRuns=1 — same concat "c1@v1@r2"!)
    view.rerender(renderMultiRun(false))
    fireEvent.click(getInput('batch-row-select-3'))
    fireEvent.click(getInput('batch-row-confirm-exec-3'))
    fireEvent.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(sent).toHaveLength(2))

    // Flip readingContinuation=true, confirm Row 4 under R2
    view.rerender(renderMultiRun(true))
    fireEvent.click(getInput('batch-row-select-4'))
    fireEvent.click(getInput('batch-row-confirm-exec-4'))
    expect(getInput('batch-row-confirm-exec-4').checked).toBe(true)

    // Undo R2 -> target run reverts from R2(c1, v1@r2) to R1(c1@v1, r2) -> Row 4 confirmation MUST clear!
    fireEvent.click(getButton('batch-undo-btn'))
    fireEvent.click(getButton('batch-undo-confirm-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('batch-commit-summary').textContent).toContain('批次 c1@v1 · 修订 r2'),
    )
    expect(getInput('batch-row-confirm-exec-4').checked).toBe(false)
    // Unselect restored Row 3 -> Row 4 alone MUST still be blocked until re-confirmed
    fireEvent.click(getInput('batch-row-select-3'))
    expect(getButton('batch-commit-btn').disabled).toBe(true)
  })

  test('9cb8b00/c623541: blocks CSV and TSV row-swallowing single-row repairs while allowing legal quoted multiline and ordinary fixes', async () => {
    for (const [format, badRow] of [
      ['csv', '坏,行'],
      ['tsv', '坏\t行'],
    ] as const) {
      const committed: BatchCommitPayload[] = []
      const initialText = `正文\n${badRow}\n甲\n乙"`
      render(
        <StrictMode>
          <BatchView
            contextKey={`repair-boundary-${format}`}
            initialFormat={format}
            initialText={initialText}
            initialRowKind="run"
            onCommitBatch={async (payload) => {
              committed.push(cloneBatchCommitPayload(payload))
              return makeSyncReceipt(payload, committed.length)
            }}
          />
        </StrictMode>,
      )

      // Initially Row 3 (甲) is selected; Row 2 & Row 4 are invalid
      expect(getInput('batch-row-select-3').checked).toBe(true)

      // Malicious row-swallowing repair: total row count stays 3, but swallows Row 3/4 & hijacks Row 3 selection
      fireEvent.click(getButton('batch-fix-row-btn-2'))
      fireEvent.change(screen.getByTestId('batch-fix-row-input-2'), {
        target: { value: '修\n替\n"开' },
      })
      fireEvent.click(getButton('batch-fix-row-apply-2'))

      expect(screen.getByTestId('batch-fix-row-error-2')).toBeTruthy()
      expect((screen.getByTestId('batch-paste-input') as HTMLTextAreaElement).value).toBe(initialText)
      expect(getInput('batch-row-select-3').checked).toBe(true)

      // Unclosed quote swallowing next row on 3-row table must also be rejected without mutating draft
      fireEvent.change(screen.getByTestId('batch-fix-row-input-2'), {
        target: { value: '"开' },
      })
      fireEvent.click(getButton('batch-fix-row-apply-2'))
      expect(screen.getByTestId('batch-fix-row-error-2')).toBeTruthy()
      expect((screen.getByTestId('batch-paste-input') as HTMLTextAreaElement).value).toBe(initialText)

      // Committing right after rejection submits ONLY original Row 3 (甲)
      fireEvent.click(getButton('batch-commit-btn'))
      await waitFor(() => expect(committed).toHaveLength(1))
      expect(committed[0]?.selectedRowNumbers).toEqual([3])
      expect(committed[0]?.rows.map((r) => r.cells.map((c) => c.text))).toEqual([['甲']])

      // Legal quoted multiline repair (with escaped quote) on Row 2 succeeds without touching committed Row 3
      fireEvent.change(screen.getByTestId('batch-fix-row-input-2'), {
        target: { value: '"修""注\n续"' },
      })
      fireEvent.click(getButton('batch-fix-row-apply-2'))

      expect(screen.queryByTestId('batch-fix-row-error-2')).toBeNull()
      expect((screen.getByTestId('batch-paste-input') as HTMLTextAreaElement).value).toBe(
        `正文\n"修""注\n续"\n甲\n乙"`,
      )
      expect(getInput('batch-row-select-2').checked).toBe(true)

      // Follow-up commit submits ONLY newly repaired Row 2, keeping Row 3 committed
      fireEvent.click(getButton('batch-commit-btn'))
      await waitFor(() => expect(committed).toHaveLength(2))
      expect(committed[1]?.selectedRowNumbers).toEqual([2])
      expect(committed[1]?.rows.map((r) => r.cells.map((c) => c.text))).toEqual([['修"注\n续']])

      cleanup()
    }
  })

  test('9cb8b00: blocks Markdown blank-line/multi-line boundary escapes while preserving legal single-row Markdown repairs', async () => {
    const committed: BatchCommitPayload[] = []
    const initialText = '| 正文 |\n| --- |\n| 坏 | 行 |\n| 甲 |\n| 乙 |'
    render(
      <StrictMode>
        <BatchView
          contextKey="repair-boundary-md"
          initialFormat="markdown"
          initialText={initialText}
          initialRowKind="run"
          onCommitBatch={async (payload) => {
            committed.push(cloneBatchCommitPayload(payload))
            return makeSyncReceipt(payload, committed.length)
          }}
        />
      </StrictMode>,
    )

    expect(getInput('batch-row-select-3').checked).toBe(true)
    expect(getInput('batch-row-select-4').checked).toBe(true)
    fireEvent.click(getButton('batch-fix-row-btn-2'))

    for (const badDraft of ['| 修 |\n   ', '   \n| 修 |', '| 修 |\n| 替 |', '   ', '']) {
      fireEvent.change(screen.getByTestId('batch-fix-row-input-2'), {
        target: { value: badDraft },
      })
      fireEvent.click(getButton('batch-fix-row-apply-2'))
      expect(screen.getByTestId('batch-fix-row-error-2')).toBeTruthy()
      expect((screen.getByTestId('batch-paste-input') as HTMLTextAreaElement).value).toBe(initialText)
      expect(getInput('batch-row-select-3').checked).toBe(true)
      expect(getInput('batch-row-select-4').checked).toBe(true)
    }

    // Legal single-row Markdown repair with escaped pipe & trailing newline succeeds cleanly
    fireEvent.change(screen.getByTestId('batch-fix-row-input-2'), {
      target: { value: '| 修\\|含竖线 |\n' },
    })
    fireEvent.click(getButton('batch-fix-row-apply-2'))
    expect(screen.queryByTestId('batch-fix-row-error-2')).toBeNull()
    expect((screen.getByTestId('batch-paste-input') as HTMLTextAreaElement).value).toBe(
      '| 正文 |\n| --- |\n| 修\\|含竖线 |\n| 甲 |\n| 乙 |',
    )

    fireEvent.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(committed).toHaveLength(1))
    expect(committed[0]?.selectedRowNumbers).toEqual([2, 3, 4])
    expect(committed[0]?.rows[0]?.cells[0]?.text).toBe('修|含竖线')
  })

  test('9cb8b00: rejected and accepted single-row repairs preserve non-target committed rows, explicit clears, exceptions, and planned-to-execution confirmations', async () => {
    const committed: BatchCommitPayload[] = []
    const initialText = '编号,温度,备注\n坏行\nR-1,25,旧注\nR-2,25,已交\nR-3,25,末"'
    render(
      <StrictMode>
        <BatchView
          contextKey="repair-boundary-state-preservation"
          initialFormat="csv"
          initialText={initialText}
          initialRowKind="run"
          plannedToExecutionMode
          onCommitBatch={async (payload) => {
            committed.push(cloneBatchCommitPayload(payload))
            return makeSyncReceipt(payload, committed.length)
          }}
        />
      </StrictMode>,
    )

    // 1. Commit Row 4 (R-2) first so we have a committed row anchor
    fireEvent.click(getInput('batch-row-select-3')) // unselect Row 3 temporarily
    fireEvent.click(getInput('batch-row-confirm-exec-4'))
    fireEvent.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(committed).toHaveLength(1))
    expect(committed[0]?.selectedRowNumbers).toEqual([4])

    // 2. Re-select Row 3, create a single-row exception on 温度, explicit clear on 备注, and confirm execution
    fireEvent.click(getInput('batch-row-select-3'))
    fireEvent.change(screen.getByTestId('batch-cell-input-3-2'), { target: { value: '30' } })
    fireEvent.click(getButton('batch-cell-clear-3-3'))
    fireEvent.click(getInput('batch-row-confirm-exec-3'))
    expect(getInput('batch-row-confirm-exec-3').checked).toBe(true)

    const rawBeforeRepair = (screen.getByTestId('batch-paste-input') as HTMLTextAreaElement).value

    // 3. Attempt row-swallowing CSV repair on Row 2 -> MUST reject without altering rawText, Row 3 clear/exception/confirm, or Row 4 committed anchor
    fireEvent.click(getButton('batch-fix-row-btn-2'))
    fireEvent.change(screen.getByTestId('batch-fix-row-input-2'), {
      target: { value: 'R-0,25,好\n替,25,假\n"开,25,吞' },
    })
    fireEvent.click(getButton('batch-fix-row-apply-2'))

    expect(screen.getByTestId('batch-fix-row-error-2')).toBeTruthy()
    expect((screen.getByTestId('batch-paste-input') as HTMLTextAreaElement).value).toBe(rawBeforeRepair)
    expect(getInput('batch-row-select-3').checked).toBe(true)
    expect(getInput('batch-row-confirm-exec-3').checked).toBe(true)
    expect(screen.queryByTestId('batch-new-batch-guard-banner')).toBeNull()

    // 4. Apply valid quoted multiline single-row repair on Row 2 -> Row 3's exception/clear/confirm & Row 4's committed anchor MUST all stay intact, while Row 2 requires its own fresh execution confirmation
    fireEvent.change(screen.getByTestId('batch-fix-row-input-2'), {
      target: { value: 'R-0,25,"注1\n注2"' },
    })
    fireEvent.click(getButton('batch-fix-row-apply-2'))

    expect(screen.queryByTestId('batch-fix-row-error-2')).toBeNull()
    expect(getInput('batch-row-select-2').checked).toBe(true)
    expect(getInput('batch-row-select-3').checked).toBe(true)
    expect(getInput('batch-row-confirm-exec-3').checked).toBe(true)
    expect(getInput('batch-row-confirm-exec-2').checked).toBe(false)
    // Commit button blocked until newly repaired Row 2 is confirmed
    expect(getButton('batch-commit-btn').disabled).toBe(true)

    // Confirm Row 2 and commit [2, 3]; verify Row 3's explicit clear (row 3, col 3) and exception (30) survived intact
    fireEvent.click(getInput('batch-row-confirm-exec-2'))
    fireEvent.click(getButton('batch-commit-btn'))
    await waitFor(() => expect(committed).toHaveLength(2))
    expect(committed[1]?.selectedRowNumbers).toEqual([2, 3])
    expect(committed[1]?.confirmExecutionRowNumbers).toEqual([2, 3])
    expect(committed[1]?.explicitClears).toEqual([{ row: 3, column: 3 }])
    expect(committed[1]?.rows[0]?.cells.map((c) => c.text)).toEqual(['R-0', '25', '注1\n注2'])
    expect(committed[1]?.rows[1]?.cells.map((c) => c.text)).toEqual(['R-1', '30', ''])
    expect(committed[1]?.rows[1]?.cells[1]?.isException).toBe(true)
  })
})
