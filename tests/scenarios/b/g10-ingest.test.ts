import { fileURLToPath, pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { Check } from '@sinclair/typebox/value'
import { describe, expect, it, vi } from 'vitest'
import {
  matchesTableInput,
  parsedTable,
  rowKind,
  tableFormat,
  type ParsedTable,
  type TableCell,
  type TableFormat,
} from '../../../contracts/table.ts'
import {
  DEFAULT_TABLE_PARSE_LIMITS,
  cellCoordKey,
  classifyCellEdit,
  detectForbiddenTextReason,
  isFormulaLikeText,
  isLegalNegativeNumericText,
  measureUtf8Bytes,
  normalizeHeaderKey,
  parseTable,
  parseTableWithOptions,
  planRowIntentImport,
  previewCommonValueBatch,
  type CellCoordinate,
} from '../../../modules/ingest/index.ts'
import {
  AC11_SIX_GROUP_SCENARIO,
  AC12_THREE_ROW_SCENARIO,
  ALL_ROW_KINDS,
  ALL_SAFE_NUMERIC_VERBATIM_SAMPLES,
  ALL_TABLE_FORMATS,
  ALL_TABLE_ISSUE_CODES,
  COMMON_BATCH_CROSS_MAP_ALIAS_SCENARIO,
  COMMON_BATCH_DUPLICATE_KEY_REJECTION_CASES,
  CUSTOM_LIMIT_BOUNDARY_CASES,
  DENSE_LIMIT_PAYLOAD_CASES,
  EMPTY_INPUT_SAMPLES,
  FORBIDDEN_TEXT_VECTORS,
  FORMULA_LIKE_HEADER_TABLES,
  FORMULA_LIKE_SAMPLES,
  INVALID_HEADER_TEXT_TABLES,
  ISSUE_LOCALIZATION_FIXTURES,
  LEGAL_NEGATIVE_NUMERIC_SAMPLES,
  MARKDOWN_BODY_ROW_ISOLATION_SCENARIO,
  MARKDOWN_HEADER_BLOCKING_SCENARIOS,
  MARKDOWN_OUTER_EMPTY_COLUMNS_SCENARIO,
  REWORK_LEGAL_NEGATIVE_UNIT_SAMPLES,
  REWORK_NEGATIVE_UNIT_FORMULA_LIKE_SAMPLES,
  SECRET_LEAK_PROBES,
  UNICODE_AND_QUOTING_SCENARIOS,
  VERBATIM_NON_NEGATIVE_NUMERIC_SAMPLES,
  buildDefaultOversizeBytePayload,
  buildDefaultOversizeRowPayload,
  buildFormulaRiskTables,
  buildNewlineFloodPayload,
  buildReworkFormulaUnitTables,
  buildReworkLegalNegativeUnitTables,
  buildSafeNumericTables,
  buildTableNegativeMutationCases,
  buildWideHeaderNormalizationReuseCsv,
  findLeakedDecoyInIssues,
  runTableNegativeMutationSuite,
} from './index.ts'

function assertTableContractAndReplay(rawText: string, result: ParsedTable): void {
  expect(Check(parsedTable, result)).toBe(true)
  expect(matchesTableInput(rawText, result)).toBe(true)
  expect('rowKind' in result).toBe(false)

  const codePoints = Array.from(rawText)
  for (const row of [result.columns, ...result.rows]) {
    for (const cell of row) {
      expect('clear' in cell).toBe(false)
      expect(codePoints.slice(cell.start, cell.end).join('')).toBe(cell.raw)
      expect(cell.blank).toBe(cell.text.trim() === '')
    }
  }
}

describe('G10 Stage B · 1. Contract Schema, Limits & Helper Primitives', () => {
  it('validates TableFormat, RowKind, and DEFAULT_TABLE_PARSE_LIMITS sanity', () => {
    for (const format of ALL_TABLE_FORMATS) {
      expect(Check(tableFormat, format)).toBe(true)
    }
    expect(Check(tableFormat, 'html')).toBe(false)

    for (const kind of ALL_ROW_KINDS) {
      expect(Check(rowKind, kind)).toBe(true)
    }
    expect(Check(rowKind, 'auto')).toBe(false)

    expect(DEFAULT_TABLE_PARSE_LIMITS.maxBytes).toBeGreaterThan(0)
    expect(DEFAULT_TABLE_PARSE_LIMITS.maxCodePoints).toBeGreaterThan(0)
    expect(DEFAULT_TABLE_PARSE_LIMITS.maxColumns).toBeGreaterThan(0)
    expect(DEFAULT_TABLE_PARSE_LIMITS.maxRows).toBeGreaterThan(0)
    expect(DEFAULT_TABLE_PARSE_LIMITS.maxCellCodePoints).toBeGreaterThan(0)
    expect(DEFAULT_TABLE_PARSE_LIMITS.maxTotalCells).toBeGreaterThan(0)
  })

  it('measures UTF-8 bytes accurately for ASCII, CJK, and astral emoji, including early stopAfter', () => {
    expect(measureUtf8Bytes('')).toBe(0)
    expect(measureUtf8Bytes('abc')).toBe(3)
    expect(measureUtf8Bytes('苹果酸')).toBe(9)
    expect(measureUtf8Bytes('🧪')).toBe(4)
    expect(measureUtf8Bytes('电位,-1.40,🧪')).toBe(17)
    expect(measureUtf8Bytes('苹果酸', 20)).toBe(9)

    const large = '苹果酸🧪'.repeat(5000)
    const stopped = measureUtf8Bytes(large, 64)
    expect(stopped).toBeGreaterThan(64)
    expect(stopped).toBeLessThan(1000)
  })

  it('normalizes header keys consistently across trimming and NFC combining marks', () => {
    expect(normalizeHeaderKey(' 电位 ')).toBe(normalizeHeaderKey('电位'))
    expect(normalizeHeaderKey('  pH  ')).toBe(normalizeHeaderKey('pH'))
    expect(normalizeHeaderKey('e\u0301')).toBe(normalizeHeaderKey('\u00e9'))
    expect(normalizeHeaderKey('   ')).toBe('')
    expect(normalizeHeaderKey('电位')).not.toBe(normalizeHeaderKey('备注'))
  })

  it('produces deterministic, collision-free coordinate keys via cellCoordKey', () => {
    expect(cellCoordKey(2, 3)).toBe(cellCoordKey(2, 3))
    expect(cellCoordKey(1, 23)).not.toBe(cellCoordKey(12, 3))
    expect(cellCoordKey(2, 5)).not.toBe(cellCoordKey(5, 2))
  })

  it('detects all forbidden text reasons while permitting clean Unicode, tabs, and newlines', () => {
    expect(detectForbiddenTextReason('苹果酸 -1.40 V 🧪⚗️\r\n\t正常')).toBeNull()
    expect(detectForbiddenTextReason('e\u0301 组合符')).toBeNull()

    for (const vector of FORBIDDEN_TEXT_VECTORS) {
      expect(detectForbiddenTextReason(vector.sampleText), vector.id).toBe(vector.reason)
    }
  })

  it('distinguishes legal negative numeric text from formula-like expressions', () => {
    for (const sample of LEGAL_NEGATIVE_NUMERIC_SAMPLES) {
      expect(isLegalNegativeNumericText(sample), `expected legal negative: ${sample}`).toBe(true)
      expect(isFormulaLikeText(sample), `expected non-formula: ${sample}`).toBe(false)
    }

    for (const sample of VERBATIM_NON_NEGATIVE_NUMERIC_SAMPLES) {
      expect(isFormulaLikeText(sample), `expected non-formula zero/id: ${sample}`).toBe(false)
    }

    for (const spec of FORMULA_LIKE_SAMPLES) {
      expect(isLegalNegativeNumericText(spec.text), `must not treat formula as numeric: ${spec.id}`).toBe(false)
      expect(isFormulaLikeText(spec.text), `expected formula-like: ${spec.id}`).toBe(true)
    }
  })
})

describe('G10 Stage B · 2. AC11 6-Group Batch Ingest, Invalid Row Isolation & Common-Value Preview', () => {
  it.each(ALL_TABLE_FORMATS)(
    'isolates invalid row 5 while keeping the other 5 groups selectable and recovers on fix-and-retry (%s)',
    (format) => {
      const draftText = AC11_SIX_GROUP_SCENARIO.draftWithInvalidRow[format]
      const draftParsed = parseTable(draftText, format)

      // Deterministic replay & strict closed contract
      expect(parseTable(draftText, format)).toEqual(draftParsed)
      assertTableContractAndReplay(draftText, draftParsed)

      expect(draftParsed.columns.map((c) => c.text)).toEqual(AC11_SIX_GROUP_SCENARIO.headers)
      expect(draftParsed.rows).toHaveLength(6)

      // Only logical row 5 (G-04) has a column-count error at column 5
      expect(draftParsed.issues).toHaveLength(1)
      expect(draftParsed.issues[0]).toMatchObject({
        row: AC11_SIX_GROUP_SCENARIO.invalidRowNumber,
        column: AC11_SIX_GROUP_SCENARIO.invalidRowExpectedColumn,
        code: 'column-count',
        severity: 'error',
      })

      // Blank cell on G-02 (row 3, col 5) is marked blank: true and NEVER implicitly clears
      const g02Row = draftParsed.rows[1]
      const g02Remark = g02Row?.[4]
      expect(g02Remark).toBeDefined()
      if (!g02Remark) return
      expect(g02Remark.blank).toBe(true)
      expect(g02Remark.text.trim()).toBe('')

      // G-05 (row 6) keeps Unicode minus '−1.40 V' and explicit zero '0' verbatim
      const g05Row = draftParsed.rows[4]
      expect(g05Row?.[3]?.text).toBe('−1.40 V')
      expect(g05Row?.[4]?.text).toBe('0')
      expect(g05Row?.[4]?.blank).toBe(false)

      // Plan with default selection: 5 valid rows selected, invalid row 5 skipped in draft
      const defaultPlan = planRowIntentImport(draftParsed, 'run')
      expect(defaultPlan.rowKind).toBe('run')
      expect(defaultPlan.blockedByTableErrors).toBe(false)
      expect(defaultPlan.tableErrors).toEqual([])
      expect(defaultPlan.validRowNumbers).toEqual(AC11_SIX_GROUP_SCENARIO.validRowNumbersBeforeFix)
      expect(defaultPlan.invalidRowNumbers).toEqual([AC11_SIX_GROUP_SCENARIO.invalidRowNumber])
      expect(defaultPlan.counts).toEqual({
        totalDataRows: 6,
        validRows: 5,
        invalidRows: 1,
        selectedValidRows: 5,
        skippedInvalidRows: 1,
        addedRuns: 5,
        addedSamples: 0,
        addedReadings: 0,
      })

      const invalidPlannedRow = defaultPlan.rows.find(
        (r) => r.rowNumber === AC11_SIX_GROUP_SCENARIO.invalidRowNumber,
      )
      expect(invalidPlannedRow).toBeDefined()
      if (!invalidPlannedRow) return
      expect(invalidPlannedRow.valid).toBe(false)
      expect(invalidPlannedRow.selected).toBe(false)
      expect(invalidPlannedRow.errors).toHaveLength(1)
      expect(invalidPlannedRow.errors[0]?.code).toBe('column-count')

      // Blank G-02 remark produces action: 'keep' (NEVER 'clear')
      const g02PlanRow = defaultPlan.rows.find((r) => r.rowNumber === 3)
      const g02RemarkOp = g02PlanRow?.operations.find((op) => op.column === 5)
      expect(g02RemarkOp).toBeDefined()
      if (!g02RemarkOp) return
      expect(g02RemarkOp.blank).toBe(true)
      expect(g02RemarkOp.action).toBe('keep')
      expect(g02RemarkOp.value).toBeNull()

      // Even if caller tries to include invalid row 5 in selectedRowNumbers, it stays unselected
      const forcedSelectionPlan = planRowIntentImport(draftParsed, 'run', {
        selectedRowNumbers: [2, AC11_SIX_GROUP_SCENARIO.invalidRowNumber],
      })
      expect(forcedSelectionPlan.counts.selectedValidRows).toBe(1)
      expect(forcedSelectionPlan.counts.addedRuns).toBe(1)
      expect(
        forcedSelectionPlan.rows.find(
          (r) => r.rowNumber === AC11_SIX_GROUP_SCENARIO.invalidRowNumber,
        )?.selected,
      ).toBe(false)

      // After fixing invalid row 5 in draft, re-parse has 0 errors and row 5 can be submitted alone
      const fixedText = AC11_SIX_GROUP_SCENARIO.fixedDraft[format]
      const fixedParsed = parseTable(fixedText, format)
      assertTableContractAndReplay(fixedText, fixedParsed)
      expect(fixedParsed.issues).toEqual([])

      const fullFixedPlan = planRowIntentImport(fixedParsed, 'run')
      expect(fullFixedPlan.validRowNumbers).toEqual(AC11_SIX_GROUP_SCENARIO.allRowNumbersAfterFix)
      expect(fullFixedPlan.invalidRowNumbers).toEqual([])
      expect(fullFixedPlan.counts.selectedValidRows).toBe(6)
      expect(fullFixedPlan.counts.addedRuns).toBe(6)

      const retryFixedRowOnlyPlan = planRowIntentImport(fixedParsed, 'run', {
        selectedRowNumbers: [AC11_SIX_GROUP_SCENARIO.invalidRowNumber],
      })
      expect(retryFixedRowOnlyPlan.counts.selectedValidRows).toBe(1)
      expect(retryFixedRowOnlyPlan.counts.addedRuns).toBe(1)
      expect(
        retryFixedRowOnlyPlan.rows.filter((r) => r.selected).map((r) => r.rowNumber),
      ).toEqual([AC11_SIX_GROUP_SCENARIO.invalidRowNumber])
    },
  )

  it('executes AC11 common-value batch preview: 5 shared conditions, exception preservation, blank-vs-clear, and explicit override', () => {
    const [fillFive, preserveException, blankNoClear, explicitClear, overrideException] =
      AC11_SIX_GROUP_SCENARIO.commonBatchSteps

    expect(fillFive).toBeDefined()
    expect(preserveException).toBeDefined()
    expect(blankNoClear).toBeDefined()
    expect(explicitClear).toBeDefined()
    expect(overrideException).toBeDefined()
    if (!fillFive || !preserveException || !blankNoClear || !explicitClear || !overrideException) {
      return
    }

    // 1. Fill 5 common values once across all 6 groups
    const fillPreview = previewCommonValueBatch(fillFive.rows, fillFive.commonValues)
    expect(fillPreview.affectedRowNumbers).toEqual(fillFive.expectedAffectedRowNumbers)
    expect(fillPreview.preservedExceptionRowNumbers).toEqual([])
    expect(fillPreview.cells).toHaveLength(6 * 5)
    for (const cell of fillPreview.cells) {
      expect(cell.action).toBe('set')
      expect(cell.previousValue).toBeNull()
      expect(cell.nextValue).toBe(fillFive.commonValues[cell.header])
      expect(cell.preservedException).toBe(false)
      expect(cell.column).toBeGreaterThanOrEqual(1)
    }

    // 2. Batch update after single-group exception (row 4) preserves exception by default
    const exceptionPreview = previewCommonValueBatch(
      preserveException.rows,
      preserveException.commonValues,
    )
    expect(exceptionPreview.affectedRowNumbers).toEqual(
      preserveException.expectedAffectedRowNumbers,
    )
    expect(exceptionPreview.preservedExceptionRowNumbers).toEqual(
      preserveException.expectedPreservedExceptionRowNumbers,
    )
    const preservedCell = exceptionPreview.cells.find(
      (c) => c.rowNumber === 4 && c.header === '电位',
    )
    expect(preservedCell).toMatchObject({
      rowNumber: 4,
      header: '电位',
      previousValue: '-1.50 V',
      nextValue: '-1.50 V',
      action: 'keep',
      preservedException: true,
    })
    for (const rowNumber of [2, 3, 5, 6, 7]) {
      const updatedCell = exceptionPreview.cells.find(
        (c) => c.rowNumber === rowNumber && c.header === '电位',
      )
      expect(updatedCell).toMatchObject({
        rowNumber,
        header: '电位',
        previousValue: '-1.40 V',
        nextValue: '-1.45 V',
        action: 'set',
        preservedException: false,
      })
    }

    // 3. Blank common value does NOT implicitly clear existing values
    const blankPreview = previewCommonValueBatch(blankNoClear.rows, blankNoClear.commonValues)
    expect(blankPreview.affectedRowNumbers).toEqual([])
    expect(blankPreview.preservedExceptionRowNumbers).toEqual([])
    for (const cell of blankPreview.cells) {
      expect(cell.action).toBe('keep')
      expect(cell.nextValue).toBe(cell.previousValue)
    }

    // 4. Explicit clear clears non-exception rows and preserves exception row
    const clearPreview = previewCommonValueBatch(
      explicitClear.rows,
      explicitClear.commonValues,
      explicitClear.options,
    )
    expect(clearPreview.affectedRowNumbers).toEqual(explicitClear.expectedAffectedRowNumbers)
    expect(clearPreview.preservedExceptionRowNumbers).toEqual(
      explicitClear.expectedPreservedExceptionRowNumbers,
    )
    expect(clearPreview.cells.find((c) => c.rowNumber === 2)).toMatchObject({
      action: 'clear',
      previousValue: '旧备注A',
      nextValue: null,
      preservedException: false,
    })
    expect(clearPreview.cells.find((c) => c.rowNumber === 4)).toMatchObject({
      action: 'keep',
      previousValue: '必须保留的例外备注',
      nextValue: '必须保留的例外备注',
      preservedException: true,
    })

    // 5. Explicit overrideExceptions: true overrides even row 4
    const overridePreview = previewCommonValueBatch(
      overrideException.rows,
      overrideException.commonValues,
      overrideException.options,
    )
    expect(overridePreview.affectedRowNumbers).toEqual(overrideException.expectedAffectedRowNumbers)
    expect(overridePreview.preservedExceptionRowNumbers).toEqual([])
    expect(overridePreview.cells.find((c) => c.rowNumber === 4)).toMatchObject({
      action: 'set',
      previousValue: '-1.50 V',
      nextValue: '-1.45 V',
      preservedException: false,
    })
  })
})

describe('G10 Stage B · 3. AC12 Identical 3-Row Multi-Intent Import (run / sample / reading)', () => {
  it.each(ALL_TABLE_FORMATS)(
    'interprets identical E-017/E-018/E-019 rows as 3 runs, 3 samples + 0 runs, or 1 shared run + 3 readings (%s)',
    (format) => {
      const text = AC12_THREE_ROW_SCENARIO.formats[format]
      const parsed = parseTable(text, format)
      assertTableContractAndReplay(text, parsed)

      expect(parsed.issues).toEqual([])
      expect(parsed.columns.map((c) => c.text)).toEqual(AC12_THREE_ROW_SCENARIO.headers)
      expect(parsed.rows.map((row) => row.map((cell) => cell.text))).toEqual(
        AC12_THREE_ROW_SCENARIO.expectedDecodedRowsByFormat[format],
      )

      // Row 1 (E-017): explicit '0' is non-blank, trailing spaces are blank
      expect(parsed.rows[0]?.[2]?.text).toBe('0')
      expect(parsed.rows[0]?.[2]?.blank).toBe(false)
      expect(parsed.rows[0]?.[3]?.blank).toBe(true)

      // Row 2 (E-018): Unicode minus '−1.40', '0.00', astral emoji '🧪'
      expect(parsed.rows[1]?.[1]?.text).toBe('−1.40')
      expect(parsed.rows[1]?.[2]?.text).toBe('0.00')
      expect(parsed.rows[1]?.[3]?.text).toContain('🧪')

      // Row 3 (E-019): leading zeros '001' preserved verbatim
      expect(parsed.rows[2]?.[2]?.text).toBe('001')

      // Verify all three RowKind plans on the exact same ParsedTable
      for (const kind of ALL_ROW_KINDS) {
        const plan = planRowIntentImport(parsed, kind)
        expect(plan.rowKind).toBe(kind)
        expect(plan.blockedByTableErrors).toBe(false)
        expect(plan.tableErrors).toEqual([])
        expect(plan.validRowNumbers).toEqual(AC12_THREE_ROW_SCENARIO.expectedRowNumbers)
        expect(plan.invalidRowNumbers).toEqual([])
        expect(plan.counts).toEqual(AC12_THREE_ROW_SCENARIO.expectedCountsByKind[kind])
      }

      // Subset selection (rows 2 and 4)
      expect(
        planRowIntentImport(parsed, 'run', { selectedRowNumbers: [2, 4] }).counts,
      ).toMatchObject({ selectedValidRows: 2, addedRuns: 2, addedSamples: 0, addedReadings: 0 })
      expect(
        planRowIntentImport(parsed, 'sample', { selectedRowNumbers: [2, 4] }).counts,
      ).toMatchObject({ selectedValidRows: 2, addedRuns: 0, addedSamples: 2, addedReadings: 0 })
      expect(
        planRowIntentImport(parsed, 'reading', { selectedRowNumbers: [2, 4] }).counts,
      ).toMatchObject({ selectedValidRows: 2, addedRuns: 1, addedSamples: 0, addedReadings: 2 })

      // Zero selected rows creates 0 runs even in 'reading' mode
      expect(
        planRowIntentImport(parsed, 'reading', { selectedRowNumbers: [] }).counts,
      ).toMatchObject({ selectedValidRows: 0, addedRuns: 0, addedSamples: 0, addedReadings: 0 })
    },
  )
})

describe('G10 Stage B · 4. Unicode, BOM, Line Endings, Multiline Quotes & Escaped Pipes', () => {
  it.each(UNICODE_AND_QUOTING_SCENARIOS)(
    '$id: $description',
    (scenario) => {
      const parsed = parseTable(scenario.text, scenario.format)
      assertTableContractAndReplay(scenario.text, parsed)

      expect(parsed.columns.map((c) => c.text)).toEqual(scenario.expectedHeaders)
      expect(parsed.rows.map((r) => r.map((c) => c.text))).toEqual(scenario.expectedRowTexts)

      if (scenario.expectedIssue) {
        expect(parsed.issues).toHaveLength(1)
        expect(parsed.issues[0]).toMatchObject(scenario.expectedIssue)
      } else {
        expect(parsed.issues).toEqual([])
      }
    },
  )

  it('tracks half-open Unicode code point offsets (not UTF-16 code units) across astral emoji', () => {
    const rawCsv = '电位,备注\r\n-1.40,"🧪\n甲"\r\n0,  '
    const parsed = parseTable(rawCsv, 'csv')
    assertTableContractAndReplay(rawCsv, parsed)

    const emojiCell = parsed.rows[0]?.[1]
    const zeroCell = parsed.rows[1]?.[0]
    const spaceCell = parsed.rows[1]?.[1]
    expect(emojiCell).toBeDefined()
    expect(zeroCell).toBeDefined()
    expect(spaceCell).toBeDefined()
    if (!emojiCell || !zeroCell || !spaceCell) return

    // '"🧪\n甲"' has 5 Unicode code points (UTF-16 .length is 6)
    expect(emojiCell.raw).toBe('"🧪\n甲"')
    expect(emojiCell.text).toBe('🧪\n甲')
    expect(emojiCell.end - emojiCell.start).toBe(5)
    expect(emojiCell.start).toBe(13)
    expect(emojiCell.end).toBe(18)

    // Following row starts at code point 20 (after \r\n), NOT UTF-16 offset 21
    expect(zeroCell.start).toBe(20)
    expect(zeroCell.end).toBe(21)
    expect(zeroCell.text).toBe('0')
    expect(zeroCell.blank).toBe(false)

    // Trailing whitespace cell preserves raw & text '  ' with blank: true
    expect(spaceCell.start).toBe(22)
    expect(spaceCell.end).toBe(24)
    expect(spaceCell.raw).toBe('  ')
    expect(spaceCell.text).toBe('  ')
    expect(spaceCell.blank).toBe(true)
  })
})

describe('G10 Stage B · 5. Negative Numbers vs Formula-Like Text Safety', () => {
  const safeTables = buildSafeNumericTables()
  const formulaTables = buildFormulaRiskTables()

  it.each(ALL_TABLE_FORMATS)(
    'preserves all legal negative numbers, units, and leading zeros verbatim with zero warnings (%s)',
    (format) => {
      const text = safeTables[format]
      const parsed = parseTable(text, format)
      assertTableContractAndReplay(text, parsed)

      expect(parsed.issues).toEqual([])
      expect(parsed.rows).toHaveLength(ALL_SAFE_NUMERIC_VERBATIM_SAMPLES.length)
      expect(parsed.rows.map((r) => r[1]?.text)).toEqual(ALL_SAFE_NUMERIC_VERBATIM_SAMPLES)

      const plan = planRowIntentImport(parsed, 'reading')
      expect(plan.blockedByTableErrors).toBe(false)
      expect(plan.counts.validRows).toBe(ALL_SAFE_NUMERIC_VERBATIM_SAMPLES.length)
      expect(plan.counts.invalidRows).toBe(0)
      expect(plan.rows.every((r) => r.warnings.length === 0)).toBe(true)
    },
  )

  it.each(ALL_TABLE_FORMATS)(
    'emits formula-like warnings at exact (row, column) without executing or mutating cells and keeps rows selectable (%s)',
    (format) => {
      const text = formulaTables[format]
      const parsed = parseTable(text, format)
      assertTableContractAndReplay(text, parsed)

      expect(parsed.rows).toHaveLength(FORMULA_LIKE_SAMPLES.length)
      expect(parsed.issues).toHaveLength(FORMULA_LIKE_SAMPLES.length)

      FORMULA_LIKE_SAMPLES.forEach((spec, index) => {
        const expectedRow = index + 2
        const cell = parsed.rows[index]?.[1]
        expect(cell, `${format}:${spec.id}`).toBeDefined()
        if (!cell) return

        // Verbatim unmutated text (no single-quote prefixing, no formula evaluation)
        expect(cell.text.startsWith("'"), `${format}:${spec.id} must not mutate cell with quote guard`).toBe(false)
        if (format === 'markdown') {
          expect(cell.text.trim(), `${format}:${spec.id}`).toBe(spec.expectedMarkdownText)
        } else {
          expect(cell.text, `${format}:${spec.id}`).toBe(spec.text)
        }

        const matchingIssue = parsed.issues.find(
          (issue) => issue.row === expectedRow && issue.column === 2,
        )
        expect(matchingIssue, `missing formula-like warning for ${format}:${spec.id}`).toMatchObject({
          row: expectedRow,
          column: 2,
          code: 'formula-like',
          severity: 'warning',
        })
      })

      // Warnings do NOT invalidate rows; rows remain selectable in planRowIntentImport
      const plan = planRowIntentImport(parsed, 'run')
      expect(plan.blockedByTableErrors).toBe(false)
      expect(plan.counts.validRows).toBe(FORMULA_LIKE_SAMPLES.length)
      expect(plan.counts.invalidRows).toBe(0)
      expect(plan.counts.selectedValidRows).toBe(FORMULA_LIKE_SAMPLES.length)
      expect(plan.counts.addedRuns).toBe(FORMULA_LIKE_SAMPLES.length)
      for (const row of plan.rows) {
        expect(row.valid).toBe(true)
        expect(row.selected).toBe(true)
        expect(row.errors).toEqual([])
        expect(row.warnings).toHaveLength(1)
        expect(row.warnings[0]?.code).toBe('formula-like')
      }
    },
  )

  it.each(ALL_TABLE_FORMATS)(
    'emits formula-like warning on header "=HEADER" at (row: 1, column: 1) without blocking valid rows (%s)',
    (format) => {
      const text = FORMULA_LIKE_HEADER_TABLES[format]
      const parsed = parseTable(text, format)
      assertTableContractAndReplay(text, parsed)

      expect(parsed.columns[0]?.text).toBe('=HEADER')
      expect(parsed.issues).toHaveLength(1)
      expect(parsed.issues[0]).toMatchObject({
        row: 1,
        column: 1,
        code: 'formula-like',
        severity: 'warning',
      })

      const plan = planRowIntentImport(parsed, 'run')
      expect(plan.blockedByTableErrors).toBe(false)
      expect(plan.counts.selectedValidRows).toBe(1)
      expect(plan.counts.addedRuns).toBe(1)
    },
  )
})

describe('G10 Stage B · 6. All 9 Issue Codes & Exact (row, column) Localization', () => {
  it('covers all 9 contract issue codes across our Stage B scenario suite', () => {
    const covered = new Set<string>([
      'empty',
      'limit',
      'invalid-text',
      'formula-like',
      ...ISSUE_LOCALIZATION_FIXTURES.map((f) => f.code),
    ])
    for (const code of ALL_TABLE_ISSUE_CODES) {
      expect(covered.has(code), `missing scenario coverage for issue code: ${code}`).toBe(true)
    }
  })

  it.each(ALL_TABLE_FORMATS)(
    'reports empty error at (1, 1) for empty, whitespace-only, and BOM-only inputs (%s)',
    (format) => {
      for (const sample of EMPTY_INPUT_SAMPLES) {
        const parsed = parseTable(sample.text, format)
        assertTableContractAndReplay(sample.text, parsed)
        expect(parsed.columns, `${format}:${sample.id}`).toEqual([])
        expect(parsed.rows, `${format}:${sample.id}`).toEqual([])
        expect(parsed.issues, `${format}:${sample.id}`).toHaveLength(1)
        expect(parsed.issues[0], `${format}:${sample.id}`).toMatchObject({
          row: 1,
          column: 1,
          code: 'empty',
          severity: 'error',
        })

        const plan = planRowIntentImport(parsed, 'run')
        expect(plan.blockedByTableErrors).toBe(true)
        expect(plan.counts.selectedValidRows).toBe(0)
        expect(plan.counts.addedRuns).toBe(0)
      }
    },
  )

  it.each(ISSUE_LOCALIZATION_FIXTURES)(
    '$id ($format -> $code)',
    (fixture) => {
      const parsed = parseTable(fixture.text, fixture.format)
      assertTableContractAndReplay(fixture.text, parsed)

      const matchingIssues = parsed.issues.filter(
        (issue) => issue.code === fixture.code && issue.severity === fixture.severity,
      )
      expect(matchingIssues.length, `expected ${fixture.code} error on ${fixture.id}`).toBeGreaterThanOrEqual(1)

      if (fixture.expectedRow !== undefined && fixture.expectedColumn !== undefined) {
        expect(matchingIssues).toContainEqual(
          expect.objectContaining({
            row: fixture.expectedRow,
            column: fixture.expectedColumn,
            code: fixture.code,
            severity: fixture.severity,
          }),
        )
      }

      const plan = planRowIntentImport(parsed, 'run')
      if (fixture.expectBlockedTable === true) {
        expect(plan.blockedByTableErrors).toBe(true)
        expect(plan.counts.selectedValidRows).toBe(0)
        expect(plan.counts.addedRuns).toBe(0)
      } else if (fixture.expectBlockedTable === false) {
        expect(plan.blockedByTableErrors).toBe(false)
      }

      if (fixture.expectValidRowNumbers) {
        expect(plan.validRowNumbers).toEqual(fixture.expectValidRowNumbers)
      }
      if (fixture.expectInvalidRowNumbers) {
        expect(plan.invalidRowNumbers).toEqual(fixture.expectInvalidRowNumbers)
      }
    },
  )

  it.each(ALL_TABLE_FORMATS)(
    'localizes all 5 invalid-text vectors (NUL, lone surrogate, C0 control, BiDi override, BiDi isolate) at (2, 2) while keeping row 3 valid (%s)',
    (format) => {
      for (const vector of FORBIDDEN_TEXT_VECTORS) {
        const text = vector.tables[format]
        const parsed = parseTable(text, format)
        assertTableContractAndReplay(text, parsed)

        expect(parsed.issues, `${format}:${vector.id}`).toContainEqual(
          expect.objectContaining({
            row: 2,
            column: 2,
            code: 'invalid-text',
            severity: 'error',
          }),
        )

        const plan = planRowIntentImport(parsed, 'run')
        expect(plan.blockedByTableErrors, `${format}:${vector.id}`).toBe(false)
        expect(plan.invalidRowNumbers, `${format}:${vector.id}`).toEqual([2])
        expect(plan.validRowNumbers, `${format}:${vector.id}`).toEqual([3])
        expect(plan.counts.selectedValidRows).toBe(1)
        expect(plan.counts.addedRuns).toBe(1)
      }

      // Header-level invalid-text blocks the entire table
      const badHeaderText = INVALID_HEADER_TEXT_TABLES[format]
      const badHeaderParsed = parseTable(badHeaderText, format)
      assertTableContractAndReplay(badHeaderText, badHeaderParsed)
      expect(badHeaderParsed.issues).toContainEqual(
        expect.objectContaining({
          row: 1,
          column: 2,
          code: 'invalid-text',
          severity: 'error',
        }),
      )
      const blockedPlan = planRowIntentImport(badHeaderParsed, 'run')
      expect(blockedPlan.blockedByTableErrors).toBe(true)
      expect(blockedPlan.counts.addedRuns).toBe(0)
    },
  )
})

describe('G10 Stage B · 7. Default & Custom Parse Limits (Refusal Without Truncation)', () => {
  it.each(ALL_TABLE_FORMATS)(
    'refuses real default >2 MiB payload cleanly with empty columns/rows and limit error (%s)',
    (format) => {
      const oversizeBytes = buildDefaultOversizeBytePayload(format)
      const parsed = parseTable(oversizeBytes, format)

      expect(Check(parsedTable, parsed)).toBe(true)
      expect(matchesTableInput(oversizeBytes, parsed)).toBe(true)
      expect(parsed.columns).toEqual([])
      expect(parsed.rows).toEqual([])
      expect(parsed.issues).toHaveLength(1)
      expect(parsed.issues[0]).toMatchObject({
        row: 1,
        column: 1,
        code: 'limit',
        severity: 'error',
      })

      const plan = planRowIntentImport(parsed, 'run')
      expect(plan.blockedByTableErrors).toBe(true)
      expect(plan.counts.totalDataRows).toBe(0)
      expect(plan.counts.addedRuns).toBe(0)
    },
  )

  it.each(ALL_TABLE_FORMATS)(
    'refuses real default >5000 rows payload cleanly with empty columns/rows and limit error (%s)',
    (format) => {
      const oversizeRows = buildDefaultOversizeRowPayload(format)
      const parsed = parseTable(oversizeRows, format)

      expect(Check(parsedTable, parsed)).toBe(true)
      expect(matchesTableInput(oversizeRows, parsed)).toBe(true)
      expect(parsed.columns).toEqual([])
      expect(parsed.rows).toEqual([])
      expect(parsed.issues).toHaveLength(1)
      expect(parsed.issues[0]).toMatchObject({
        code: 'limit',
        severity: 'error',
      })
      expect(parsed.issues[0]!.row).toBeGreaterThanOrEqual(1)
      expect(parsed.issues[0]!.column).toBeGreaterThanOrEqual(1)

      const plan = planRowIntentImport(parsed, 'run')
      expect(plan.blockedByTableErrors).toBe(true)
      expect(plan.counts.addedRuns).toBe(0)
    },
  )

  it.each(CUSTOM_LIMIT_BOUNDARY_CASES)(
    '$id enforces $limitKey within/over boundary without partial truncation',
    (boundaryCase) => {
      const within = parseTableWithOptions(boundaryCase.withinLimitText, boundaryCase.format, {
        limits: boundaryCase.limits,
      })
      assertTableContractAndReplay(boundaryCase.withinLimitText, within)
      expect(within.issues).toEqual([])
      expect(within.columns.length).toBeGreaterThan(0)
      expect(within.rows.length).toBeGreaterThan(0)

      const over = parseTableWithOptions(boundaryCase.overLimitText, boundaryCase.format, {
        limits: boundaryCase.limits,
      })
      assertTableContractAndReplay(boundaryCase.overLimitText, over)
      expect(over.columns).toEqual([])
      expect(over.rows).toEqual([])
      expect(over.issues.length).toBeGreaterThanOrEqual(1)
      expect(over.issues).toContainEqual(
        expect.objectContaining({
          code: 'limit',
          severity: 'error',
        }),
      )

      if (boundaryCase.limitKey === 'maxBytes' || boundaryCase.limitKey === 'maxCodePoints') {
        expect(over.issues[0]?.row).toBe(1)
        expect(over.issues[0]?.column).toBe(1)
      }
    },
  )
})

describe('G10 Stage B · 8. Blank vs Explicit Clear & Cell Edit Classification', () => {
  it('classifies empty/whitespace cells as keep, explicit zero as set, and explicitClear as clear', () => {
    const emptyCell: TableCell = { raw: '', text: '', start: 0, end: 0, blank: true }
    const spaceCell: TableCell = { raw: '   ', text: '   ', start: 0, end: 3, blank: true }
    const zeroCell: TableCell = { raw: '0', text: '0', start: 0, end: 1, blank: false }
    const negCell: TableCell = { raw: '-1.40', text: '-1.40', start: 0, end: 5, blank: false }

    expect(classifyCellEdit(emptyCell, 2, 4, '备注')).toEqual({
      row: 2,
      column: 4,
      header: '备注',
      action: 'keep',
      value: null,
      raw: '',
      text: '',
      blank: true,
    })

    expect(classifyCellEdit(spaceCell, 2, 4, '备注')).toEqual({
      row: 2,
      column: 4,
      header: '备注',
      action: 'keep',
      value: null,
      raw: '   ',
      text: '   ',
      blank: true,
    })

    expect(classifyCellEdit(spaceCell, 2, 4, '备注', true)).toEqual({
      row: 2,
      column: 4,
      header: '备注',
      action: 'clear',
      value: null,
      raw: '   ',
      text: '   ',
      blank: true,
    })

    expect(classifyCellEdit(zeroCell, 2, 3, '产率读数')).toEqual({
      row: 2,
      column: 3,
      header: '产率读数',
      action: 'set',
      value: '0',
      raw: '0',
      text: '0',
      blank: false,
    })

    expect(classifyCellEdit(negCell, 2, 2, '电位')).toEqual({
      row: 2,
      column: 2,
      header: '电位',
      action: 'set',
      value: '-1.40',
      raw: '-1.40',
      text: '-1.40',
      blank: false,
    })
  })

  it('supports explicitClears via both ReadonlySet<string> and CellCoordinate[] in planRowIntentImport', () => {
    const text = '编号,电位,备注\nE-017,-1.40,   \nE-018,−1.40,'
    const parsed = parseTable(text, 'csv')
    assertTableContractAndReplay(text, parsed)

    // Without explicitClears, both blank cells remain 'keep'
    const defaultPlan = planRowIntentImport(parsed, 'run')
    expect(defaultPlan.rows[0]?.operations[2]?.action).toBe('keep')
    expect(defaultPlan.rows[1]?.operations[2]?.action).toBe('keep')

    // With ReadonlySet<string> targeting only (2, 3)
    const setClears = new Set<string>([cellCoordKey(2, 3)])
    const setPlan = planRowIntentImport(parsed, 'run', { explicitClears: setClears })
    expect(setPlan.rows[0]?.operations[2]).toMatchObject({ action: 'clear', value: null, blank: true })
    expect(setPlan.rows[1]?.operations[2]).toMatchObject({ action: 'keep', value: null, blank: true })

    // With readonly CellCoordinate[] targeting only (3, 3)
    const coordClears: readonly CellCoordinate[] = [{ row: 3, column: 3 }]
    const coordPlan = planRowIntentImport(parsed, 'run', { explicitClears: coordClears })
    expect(coordPlan.rows[0]?.operations[2]).toMatchObject({ action: 'keep', value: null, blank: true })
    expect(coordPlan.rows[1]?.operations[2]).toMatchObject({ action: 'clear', value: null, blank: true })
  })
})

describe('G10 Stage B · 9. Secret-Leak / Raw-Echo Negative Probe', () => {
  it.each(SECRET_LEAK_PROBES)(
    '$id ($format -> $expectedCode) never echoes synthetic decoy payload in any issue.message',
    (probe) => {
      const parsed = probe.limits
        ? parseTableWithOptions(probe.text, probe.format, { limits: probe.limits })
        : parseTable(probe.text, probe.format)

      assertTableContractAndReplay(probe.text, parsed)
      expect(parsed.issues.some((issue) => issue.code === probe.expectedCode)).toBe(true)

      const leaked = findLeakedDecoyInIssues(parsed.issues, probe.decoyToken)
      expect(leaked, `issue.message echoed secret decoy token ${probe.decoyToken}`).toEqual([])

      // Also verify substrings like "unclosed_" or raw NUL/BiDi characters are not echoed
      for (const issue of parsed.issues) {
        expect(issue.message).not.toContain('unclosed_')
        expect(issue.message).not.toContain('\u0000')
        expect(issue.message).not.toContain('\u202E')
      }
    },
  )
})

describe('G10 Stage B · 10. Negative Mutation Harness & Closed Schema Verification', () => {
  it.each(ALL_TABLE_FORMATS)(
    'catches every contract & offset mutation via matchesTableInput on real parser output (%s)',
    (format: TableFormat) => {
      const sourceText = AC12_THREE_ROW_SCENARIO.formats[format]
      const validParsed = parseTable(sourceText, format)

      expect(matchesTableInput(sourceText, validParsed)).toBe(true)

      const mutationCases = buildTableNegativeMutationCases(sourceText, validParsed)
      expect(mutationCases.length).toBeGreaterThanOrEqual(19)

      const report = runTableNegativeMutationSuite(sourceText, validParsed)
      expect(report.allCaught).toBe(true)
      for (const item of report.results) {
        expect(item.caught, `mutation "${item.id}" (${item.description}) was NOT caught`).toBe(true)
      }
    },
  )
})

describe('G10 Stage B · 11. Rework Item 1 · Body-Row invalid-separator Isolation vs Header Blocking', () => {
  it('isolates 1-column pipeless body row 3 while allowing valid rows 2 and 4 to import cleanly', () => {
    const text = MARKDOWN_BODY_ROW_ISOLATION_SCENARIO.oneColPipelessText
    const parsed = parseTable(text, 'markdown')

    assertTableContractAndReplay(text, parsed)
    expect(matchesTableInput(text, parsed)).toBe(true)
    expect(parsed.columns.map((c) => c.text)).toEqual(['A'])
    expect(parsed.rows).toHaveLength(3)
    expect(parsed.issues).toContainEqual(
      expect.objectContaining({
        row: 3,
        column: 1,
        code: 'invalid-separator',
        severity: 'error',
      }),
    )

    const selectedPlan = planRowIntentImport(parsed, 'sample', {
      selectedRowNumbers: [2, 4],
    })
    expect(selectedPlan.blockedByTableErrors).toBe(false)
    expect(selectedPlan.tableErrors).toEqual([])
    expect(selectedPlan.validRowNumbers).toEqual([2, 4])
    expect(selectedPlan.invalidRowNumbers).toEqual([3])
    expect(selectedPlan.counts).toEqual({
      totalDataRows: 3,
      validRows: 2,
      invalidRows: 1,
      selectedValidRows: 2,
      skippedInvalidRows: 0,
      addedRuns: 0,
      addedSamples: 2,
      addedReadings: 0,
    })

    const defaultPlan = planRowIntentImport(parsed, 'sample')
    expect(defaultPlan.blockedByTableErrors).toBe(false)
    expect(defaultPlan.tableErrors).toEqual([])
    expect(defaultPlan.validRowNumbers).toEqual([2, 4])
    expect(defaultPlan.invalidRowNumbers).toEqual([3])
    expect(defaultPlan.counts).toEqual({
      totalDataRows: 3,
      validRows: 2,
      invalidRows: 1,
      selectedValidRows: 2,
      skippedInvalidRows: 1,
      addedRuns: 0,
      addedSamples: 2,
      addedReadings: 0,
    })
  })

  it('isolates interior blank-line invalid-separator on row 3 while keeping row 2 valid', () => {
    const text = MARKDOWN_BODY_ROW_ISOLATION_SCENARIO.interiorBlankLineText
    const parsed = parseTable(text, 'markdown')

    assertTableContractAndReplay(text, parsed)
    expect(matchesTableInput(text, parsed)).toBe(true)
    expect(parsed.issues).toContainEqual(
      expect.objectContaining({
        row: 3,
        column: 1,
        code: 'invalid-separator',
        severity: 'error',
      }),
    )

    const plan = planRowIntentImport(parsed, 'sample')
    expect(plan.blockedByTableErrors).toBe(false)
    expect(plan.tableErrors).toEqual([])
    expect(plan.validRowNumbers).toEqual([2])
    expect(plan.invalidRowNumbers).toEqual([3])
    expect(plan.counts.selectedValidRows).toBe(1)
    expect(plan.counts.addedSamples).toBe(1)
    expect(plan.counts.skippedInvalidRows).toBe(1)
  })

  it.each(MARKDOWN_HEADER_BLOCKING_SCENARIOS)(
    'still blocks the entire table when row 1 reports $expectedCode ($id)',
    (scenario) => {
      const parsed = parseTable(scenario.text, 'markdown')
      assertTableContractAndReplay(scenario.text, parsed)
      expect(parsed.issues).toContainEqual(
        expect.objectContaining({
          row: 1,
          code: scenario.expectedCode,
          severity: 'error',
        }),
      )

      const samplePlan = planRowIntentImport(parsed, 'sample')
      expect(samplePlan.blockedByTableErrors).toBe(true)
      expect(samplePlan.tableErrors.length).toBeGreaterThanOrEqual(1)
      expect(samplePlan.validRowNumbers).toEqual([])
      expect(samplePlan.counts.addedSamples).toBe(0)
      expect(samplePlan.counts.addedRuns).toBe(0)

      const runPlan = planRowIntentImport(parsed, 'run')
      expect(runPlan.blockedByTableErrors).toBe(true)
      expect(runPlan.validRowNumbers).toEqual([])
      expect(runPlan.counts.addedSamples).toBe(0)
      expect(runPlan.counts.addedRuns).toBe(0)
    },
  )
})

describe('G10 Stage B · 12. Rework Item 2 · Duplicate Normalized Key Rejection & Cross-Map Aliasing', () => {
  it.each(COMMON_BATCH_DUPLICATE_KEY_REJECTION_CASES)(
    '$id: throws RangeError without echoing raw decoy values ($description)',
    (testCase) => {
      let caught: unknown = null
      try {
        previewCommonValueBatch(testCase.rows, testCase.commonValues, testCase.options)
      } catch (error) {
        caught = error
      }

      expect(caught).toBeInstanceOf(RangeError)
      if (caught instanceof Error && testCase.decoyTokens) {
        for (const decoy of testCase.decoyTokens) {
          expect(caught.message).not.toContain(decoy)
        }
      }
    },
  )

  it('preserves cross-map aliasing for exceptionHeaders, NFC/NFD keys, and explicitClearHeaders', () => {
    const aliasStep = COMMON_BATCH_CROSS_MAP_ALIAS_SCENARIO.exceptionAndNfcAlias
    const aliasPreview = previewCommonValueBatch(aliasStep.rows, aliasStep.commonValues)

    expect(aliasPreview.affectedRowNumbers).toEqual([2])
    expect(aliasPreview.preservedExceptionRowNumbers).toEqual([2])
    expect(aliasPreview.cells).toContainEqual(
      expect.objectContaining({
        rowNumber: 2,
        header: '电位',
        previousValue: '-1.50 V',
        nextValue: '-1.50 V',
        action: 'keep',
        preservedException: true,
      }),
    )
    expect(aliasPreview.cells).toContainEqual(
      expect.objectContaining({
        rowNumber: 2,
        header: '\u00E9',
        previousValue: '旧值',
        nextValue: '新值',
        action: 'set',
        preservedException: false,
      }),
    )

    const clearSpaceStep = COMMON_BATCH_CROSS_MAP_ALIAS_SCENARIO.explicitClearWhitespaceAlias
    const clearSpacePreview = previewCommonValueBatch(
      clearSpaceStep.rows,
      clearSpaceStep.commonValues,
      clearSpaceStep.options,
    )
    expect(clearSpacePreview.affectedRowNumbers).toEqual([2])
    expect(clearSpacePreview.preservedExceptionRowNumbers).toEqual([])
    expect(clearSpacePreview.cells).toContainEqual(
      expect.objectContaining({
        rowNumber: 2,
        header: '备注',
        previousValue: '旧备注',
        nextValue: null,
        action: 'clear',
        preservedException: false,
      }),
    )

    const clearNfdStep = COMMON_BATCH_CROSS_MAP_ALIAS_SCENARIO.explicitClearNfdAlias
    const clearNfdPreview = previewCommonValueBatch(
      clearNfdStep.rows,
      clearNfdStep.commonValues,
      clearNfdStep.options,
    )
    expect(clearNfdPreview.affectedRowNumbers).toEqual([2])
    expect(clearNfdPreview.cells).toContainEqual(
      expect.objectContaining({
        rowNumber: 2,
        header: '\u00E9',
        previousValue: '旧值',
        nextValue: null,
        action: 'clear',
        preservedException: false,
      }),
    )
  })
})

describe('G10 Stage B · 13. Rework Item 3 · Column-Level Header Normalization Reuse', () => {
  it('normalizes each column header once (<=10 calls, not 200x10=2000) and shares header identity across all 200 rows', () => {
    const payload = buildWideHeaderNormalizationReuseCsv()
    expect(measureUtf8Bytes(payload.csv)).toBe(payload.expectedUtf8Bytes)

    const parsed = parseTable(payload.csv, 'csv')
    expect(matchesTableInput(payload.csv, parsed)).toBe(true)
    expect(parsed.issues).toEqual([])
    expect(parsed.columns).toHaveLength(payload.columnCount)
    expect(parsed.rows).toHaveLength(payload.rowCount)

    const normalizeSpy = vi.spyOn(String.prototype, 'normalize')
    let plan: ReturnType<typeof planRowIntentImport>
    let normalizeCallCount: number
    try {
      plan = planRowIntentImport(parsed, 'run')
      normalizeCallCount = normalizeSpy.mock.calls.length
    } finally {
      normalizeSpy.mockRestore()
    }

    expect(normalizeCallCount).toBeLessThanOrEqual(payload.columnCount)
    expect(normalizeCallCount).toBe(payload.columnCount)
    expect(plan.blockedByTableErrors).toBe(false)
    expect(plan.counts.selectedValidRows).toBe(payload.rowCount)
    expect(plan.counts.addedRuns).toBe(payload.rowCount)
    expect(plan.rows).toHaveLength(payload.rowCount)

    const firstRow = plan.rows[0]
    const lastRow = plan.rows[payload.rowCount - 1]
    expect(firstRow).toBeDefined()
    expect(lastRow).toBeDefined()
    if (!firstRow || !lastRow) return

    for (let colIdx = 0; colIdx < payload.columnCount; colIdx += 1) {
      const firstHeader = firstRow.operations[colIdx]?.header
      const lastHeader = lastRow.operations[colIdx]?.header
      expect(firstHeader).toBe(payload.expectedNormalizedHeaders[colIdx])
      expect(Object.is(firstHeader, lastHeader)).toBe(true)

      for (let rowIdx = 1; rowIdx < payload.rowCount; rowIdx += 1) {
        const rowHeader = plan.rows[rowIdx]?.operations[colIdx]?.header
        expect(Object.is(firstHeader, rowHeader)).toBe(true)
      }
    }
  })
})

interface BoundedMemoryWorkerOutcome {
  readonly id: string
  readonly parsed: ParsedTable
  readonly matchesInput: boolean | null
}

const BOUNDED_MEMORY_WORKER_SCRIPT = `
import { parentPort, workerData } from 'node:worker_threads'

const { parseTable, matchesTableInput } = await import(workerData.ingestModuleUrl)

const cases = [
  {
    id: 'worker-valid-markdown',
    format: 'markdown',
    checkMatchesInput: true,
    buildText: () => '| 电位 | 备注 |\\n| --- | --- |\\n| -1.40 V | 甲 |\\n| -1.50 V | 乙 |',
  },
  {
    id: 'worker-md-pipe-flood-1m',
    format: 'markdown',
    checkMatchesInput: true,
    buildText: () => '|'.repeat(1_048_576),
  },
  {
    id: 'worker-md-separator-pipe-flood',
    format: 'markdown',
    checkMatchesInput: true,
    buildText: () => '| a |\\n' + '|'.repeat(1_048_570),
  },
  {
    id: 'worker-md-data-row-pipe-flood',
    format: 'markdown',
    checkMatchesInput: true,
    buildText: () => '| a |\\n|---|\\n' + '|'.repeat(1_048_560),
  },
  {
    id: 'worker-md-dense-rows-5001',
    format: 'markdown',
    checkMatchesInput: true,
    buildText: () => '| a |\\n|---|\\n' + '| 1 |\\n'.repeat(5_001),
  },
  {
    id: 'worker-csv-comma-flood-1m',
    format: 'csv',
    checkMatchesInput: true,
    buildText: () => ','.repeat(1_048_576),
  },
  {
    id: 'worker-tsv-tab-flood-1m',
    format: 'tsv',
    checkMatchesInput: true,
    buildText: () => '\\t'.repeat(1_048_576),
  },
  {
    id: 'worker-md-newline-flood-1m',
    format: 'markdown',
    checkMatchesInput: false,
    buildText: () => '\\n'.repeat(1_048_576),
  },
]

const outcomes = []
for (const entry of cases) {
  const text = entry.buildText()
  const parsed = parseTable(text, entry.format)
  outcomes.push({
    id: entry.id,
    parsed,
    matchesInput: entry.checkMatchesInput ? matchesTableInput(text, parsed) : null,
  })
}

parentPort?.postMessage(outcomes)
`

async function runBoundedMemoryWorker(
  ingestModuleUrl: string,
): Promise<readonly BoundedMemoryWorkerOutcome[]> {
  return await new Promise<readonly BoundedMemoryWorkerOutcome[]>((resolve, reject) => {
    const worker = new Worker(BOUNDED_MEMORY_WORKER_SCRIPT, {
      eval: true,
      workerData: { ingestModuleUrl },
      resourceLimits: { maxOldGenerationSizeMb: 64 },
    })

    let settled = false
    let received: readonly BoundedMemoryWorkerOutcome[] | null = null

    worker.on('message', (payload: readonly BoundedMemoryWorkerOutcome[]) => {
      received = payload
    })

    worker.on('error', (error: Error) => {
      if (!settled) {
        settled = true
        reject(error)
      }
    })

    worker.on('exit', (code: number) => {
      if (settled) {
        return
      }
      settled = true
      if (code !== 0) {
        reject(new Error(`Bounded-memory worker exited with non-zero code ${code}`))
        return
      }
      if (received === null) {
        reject(new Error('Bounded-memory worker exited without posting results'))
        return
      }
      resolve(received)
    })
  })
}

describe('G10 Stage B · 14. Rework Item 4 · Bounded Memory & Early Limit Refusal Under 64 MiB Worker', () => {
  it.each(DENSE_LIMIT_PAYLOAD_CASES)(
    '$id ($format) refuses dense payload cleanly with limit error in <250ms',
    (payloadCase) => {
      const text = payloadCase.buildText()
      const startMs = performance.now()
      const parsed = parseTable(text, payloadCase.format)
      const elapsedMs = performance.now() - startMs

      expect(elapsedMs).toBeLessThan(payloadCase.maxElapsedMs)
      expect(Check(parsedTable, parsed)).toBe(true)
      expect(matchesTableInput(text, parsed)).toBe(true)
      expect(parsed.columns).toEqual([])
      expect(parsed.rows).toEqual([])
      expect(parsed.issues).toHaveLength(1)
      expect(parsed.issues[0]).toMatchObject({
        row: 1,
        column: 1,
        code: payloadCase.expectedCode,
        severity: 'error',
      })
    },
  )

  it.each(ALL_TABLE_FORMATS)(
    'handles 1,048,576 bare newlines cleanly as empty error in <250ms (%s)',
    (format) => {
      const text = buildNewlineFloodPayload()
      const startMs = performance.now()
      const parsed = parseTable(text, format)
      const elapsedMs = performance.now() - startMs

      expect(elapsedMs).toBeLessThan(250)
      expect(Check(parsedTable, parsed)).toBe(true)
      expect(matchesTableInput(text, parsed)).toBe(true)
      expect(parsed.columns).toEqual([])
      expect(parsed.rows).toEqual([])
      expect(parsed.issues).toHaveLength(1)
      expect(parsed.issues[0]).toMatchObject({
        row: 1,
        column: 1,
        code: 'empty',
        severity: 'error',
      })
    },
  )

  it('preserves allowed outer empty Markdown columns and leading/trailing blank lines cleanly', () => {
    const outerBlankText = MARKDOWN_OUTER_EMPTY_COLUMNS_SCENARIO.withMissingOuterHeaders
    const outerBlankParsed = parseTable(outerBlankText, 'markdown')
    assertTableContractAndReplay(outerBlankText, outerBlankParsed)

    expect(outerBlankParsed.columns).toHaveLength(3)
    expect(outerBlankParsed.columns.map((c) => c.text)).toEqual(['', 'a', ''])
    expect(outerBlankParsed.columns.map((c) => c.blank)).toEqual([true, false, true])

    expect(outerBlankParsed.rows).toHaveLength(1)
    expect(outerBlankParsed.rows[0]?.map((c) => c.text)).toEqual(['', '1', ''])
    expect(outerBlankParsed.rows[0]?.map((c) => c.blank)).toEqual([true, false, true])

    expect(outerBlankParsed.issues).toHaveLength(2)
    expect(outerBlankParsed.issues[0]).toMatchObject({
      row: 1,
      column: 1,
      code: 'missing-header',
      severity: 'error',
    })
    expect(outerBlankParsed.issues[1]).toMatchObject({
      row: 1,
      column: 3,
      code: 'missing-header',
      severity: 'error',
    })

    const validPaddedText = MARKDOWN_OUTER_EMPTY_COLUMNS_SCENARIO.withValidLeadingTrailingBlanks
    const validPaddedParsed = parseTable(validPaddedText, 'markdown')
    assertTableContractAndReplay(validPaddedText, validPaddedParsed)
    expect(validPaddedParsed.issues).toEqual([])
    expect(validPaddedParsed.columns.map((c) => c.text)).toEqual(['电位', '备注'])
    expect(validPaddedParsed.rows.map((r) => r.map((c) => c.text))).toEqual([['-1.40', '甲']])
  })

  it('executes valid and 1M-dense payloads inside an isolated 64 MiB Node worker with zero OOM', async () => {
    const ingestModuleUrl = pathToFileURL(
      fileURLToPath(new URL('../../../modules/ingest/index.ts', import.meta.url)),
    ).href

    const outcomes = await runBoundedMemoryWorker(ingestModuleUrl)
    expect(outcomes).toHaveLength(8)

    const byId = new Map(outcomes.map((item) => [item.id, item]))

    const validOutcome = byId.get('worker-valid-markdown')
    expect(validOutcome).toBeDefined()
    if (validOutcome) {
      expect(Check(parsedTable, validOutcome.parsed)).toBe(true)
      expect(validOutcome.matchesInput).toBe(true)
      expect(validOutcome.parsed.columns.map((c) => c.text)).toEqual(['电位', '备注'])
      expect(validOutcome.parsed.rows.map((r) => r.map((c) => c.text))).toEqual([
        ['-1.40 V', '甲'],
        ['-1.50 V', '乙'],
      ])
      expect(validOutcome.parsed.issues).toEqual([])
    }

    const expectedLimitIds = [
      'worker-md-pipe-flood-1m',
      'worker-md-separator-pipe-flood',
      'worker-md-data-row-pipe-flood',
      'worker-md-dense-rows-5001',
      'worker-csv-comma-flood-1m',
      'worker-tsv-tab-flood-1m',
    ] as const

    for (const id of expectedLimitIds) {
      const outcome = byId.get(id)
      expect(outcome, `missing worker outcome for ${id}`).toBeDefined()
      if (!outcome) continue
      expect(Check(parsedTable, outcome.parsed), id).toBe(true)
      expect(outcome.matchesInput, id).toBe(true)
      expect(outcome.parsed.columns, id).toEqual([])
      expect(outcome.parsed.rows, id).toEqual([])
      expect(outcome.parsed.issues, id).toHaveLength(1)
      expect(outcome.parsed.issues[0], id).toMatchObject({
        row: 1,
        column: 1,
        code: 'limit',
        severity: 'error',
      })
    }

    const newlineOutcome = byId.get('worker-md-newline-flood-1m')
    expect(newlineOutcome).toBeDefined()
    if (newlineOutcome) {
      expect(Check(parsedTable, newlineOutcome.parsed)).toBe(true)
      expect(newlineOutcome.parsed.columns).toEqual([])
      expect(newlineOutcome.parsed.rows).toEqual([])
      expect(newlineOutcome.parsed.issues).toHaveLength(1)
      expect(newlineOutcome.parsed.issues[0]).toMatchObject({
        row: 1,
        column: 1,
        code: 'empty',
        severity: 'error',
      })
    }
  })
})

describe('G10 Stage B · 15. Rework Item 5 · Negative Unit Formula-Like Warnings vs Legal Measurements', () => {
  const formulaUnitTables = buildReworkFormulaUnitTables()
  const legalUnitTables = buildReworkLegalNegativeUnitTables()

  it('classifies operator/cell-ref negative expressions as formula-like while keeping percent/SI units clean', () => {
    for (const sample of REWORK_NEGATIVE_UNIT_FORMULA_LIKE_SAMPLES) {
      expect(
        isLegalNegativeNumericText(sample),
        `formula expression must not be treated as legal negative unit: ${sample}`,
      ).toBe(false)
      expect(isFormulaLikeText(sample), `expected formula-like warning: ${sample}`).toBe(true)
    }

    for (const sample of REWORK_LEGAL_NEGATIVE_UNIT_SAMPLES) {
      expect(
        isLegalNegativeNumericText(sample),
        `expected legal negative measurement: ${sample}`,
      ).toBe(true)
      expect(isFormulaLikeText(sample), `must not warn on legal measurement: ${sample}`).toBe(false)
    }
  })

  it.each(ALL_TABLE_FORMATS)(
    'emits formula-like warnings for -1 %%/A1, -1 %%^2, -1 %%/A1/B1, -1 %%·A1, -1 V/A1, -1 A1/B1 verbatim while keeping rows selectable (%s)',
    (format) => {
      const text = formulaUnitTables[format]
      const parsed = parseTable(text, format)
      assertTableContractAndReplay(text, parsed)

      expect(parsed.rows).toHaveLength(REWORK_NEGATIVE_UNIT_FORMULA_LIKE_SAMPLES.length)
      expect(parsed.issues).toHaveLength(REWORK_NEGATIVE_UNIT_FORMULA_LIKE_SAMPLES.length)

      REWORK_NEGATIVE_UNIT_FORMULA_LIKE_SAMPLES.forEach((sample, index) => {
        const expectedRow = index + 2
        const cell = parsed.rows[index]?.[1]
        expect(cell, `${format}:${sample}`).toBeDefined()
        if (!cell) return

        expect(cell.text, `${format}:${sample}`).toBe(sample)
        expect(cell.text.startsWith("'"), `${format}:${sample}`).toBe(false)
        expect(parsed.issues).toContainEqual(
          expect.objectContaining({
            row: expectedRow,
            column: 2,
            code: 'formula-like',
            severity: 'warning',
          }),
        )
      })

      const plan = planRowIntentImport(parsed, 'reading')
      expect(plan.blockedByTableErrors).toBe(false)
      expect(plan.counts.validRows).toBe(REWORK_NEGATIVE_UNIT_FORMULA_LIKE_SAMPLES.length)
      expect(plan.counts.invalidRows).toBe(0)
      expect(plan.counts.selectedValidRows).toBe(REWORK_NEGATIVE_UNIT_FORMULA_LIKE_SAMPLES.length)
      expect(plan.counts.addedReadings).toBe(REWORK_NEGATIVE_UNIT_FORMULA_LIKE_SAMPLES.length)
      for (const row of plan.rows) {
        expect(row.valid).toBe(true)
        expect(row.selected).toBe(true)
        expect(row.errors).toEqual([])
        expect(row.warnings).toHaveLength(1)
        expect(row.warnings[0]?.code).toBe('formula-like')
      }
    },
  )

  it.each(ALL_TABLE_FORMATS)(
    'keeps -25%%, -25 %%, −25 %%, permille, degrees, SI units, and thin-space negative values verbatim with zero warnings (%s)',
    (format) => {
      const text = legalUnitTables[format]
      const parsed = parseTable(text, format)
      assertTableContractAndReplay(text, parsed)

      expect(parsed.issues).toEqual([])
      expect(parsed.rows).toHaveLength(REWORK_LEGAL_NEGATIVE_UNIT_SAMPLES.length)
      expect(parsed.rows.map((r) => r[1]?.text)).toEqual(REWORK_LEGAL_NEGATIVE_UNIT_SAMPLES)

      const plan = planRowIntentImport(parsed, 'reading')
      expect(plan.blockedByTableErrors).toBe(false)
      expect(plan.counts.validRows).toBe(REWORK_LEGAL_NEGATIVE_UNIT_SAMPLES.length)
      expect(plan.counts.invalidRows).toBe(0)
      expect(plan.counts.selectedValidRows).toBe(REWORK_LEGAL_NEGATIVE_UNIT_SAMPLES.length)
      expect(plan.rows.every((r) => r.warnings.length === 0)).toBe(true)
    },
  )
})
