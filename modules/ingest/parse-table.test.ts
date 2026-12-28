import { describe, expect, test, vi } from 'vitest'
import {
  DEFAULT_TABLE_PARSE_LIMITS,
  cellCoordKey,
  classifyCellEdit,
  detectForbiddenTextReason,
  isFormulaLikeText,
  isLegalNegativeNumericText,
  matchesTableInput,
  measureUtf8Bytes,
  normalizeHeaderKey,
  parseTable,
  parseTableWithOptions,
  planRowIntentImport,
  previewCommonValueBatch,
  resolveParseLimits,
  type ParsedTable,
  type RowKind,
  type TableFormat,
} from './index.ts'

describe('limits helpers', () => {
  test('measureUtf8Bytes matches exact UTF-8 byte lengths and short-circuits', () => {
    expect(measureUtf8Bytes('')).toBe(0)
    expect(measureUtf8Bytes('abc')).toBe(3)
    expect(measureUtf8Bytes('é')).toBe(2)
    expect(measureUtf8Bytes('电位')).toBe(6)
    expect(measureUtf8Bytes('🧪')).toBe(4)
    expect(measureUtf8Bytes('\uD800')).toBe(3)
    expect(measureUtf8Bytes('\uDC00')).toBe(3)
    expect(measureUtf8Bytes('\uD800a')).toBe(4)
    expect(measureUtf8Bytes('a\uD83E\uDDEA电位é')).toBe(1 + 4 + 6 + 2)

    const longInput = '电位'.repeat(1000)
    const stopped = measureUtf8Bytes(longInput, 10)
    expect(stopped).toBeGreaterThan(10)
    expect(stopped).toBeLessThanOrEqual(14)
  })

  test('resolveParseLimits validates positive finite integers and safely falls back', () => {
    expect(resolveParseLimits()).toEqual(DEFAULT_TABLE_PARSE_LIMITS)
    expect(
      resolveParseLimits({
        maxBytes: 1024.9,
        maxCodePoints: 0,
        maxColumns: -3,
        maxRows: Number.NaN,
        maxCellCodePoints: Number.POSITIVE_INFINITY,
        maxTotalCells: 50,
      }),
    ).toEqual({
      maxBytes: 1024,
      maxCodePoints: DEFAULT_TABLE_PARSE_LIMITS.maxCodePoints,
      maxColumns: DEFAULT_TABLE_PARSE_LIMITS.maxColumns,
      maxRows: DEFAULT_TABLE_PARSE_LIMITS.maxRows,
      maxCellCodePoints: DEFAULT_TABLE_PARSE_LIMITS.maxCellCodePoints,
      maxTotalCells: 50,
    })
  })
})

describe('diagnostics helpers', () => {
  test('detectForbiddenTextReason detects NUL, lone surrogates, C0/DEL controls, and BiDi controls', () => {
    expect(detectForbiddenTextReason('电位 -1.40 V\t\r\n🧪')).toBeNull()
    expect(detectForbiddenTextReason('abc\u0000def')).toBe('nul')
    expect(detectForbiddenTextReason('a\uD800b')).toBe('lone-surrogate')
    expect(detectForbiddenTextReason('a\uDC00b')).toBe('lone-surrogate')
    expect(detectForbiddenTextReason('\uD800')).toBe('lone-surrogate')
    expect(detectForbiddenTextReason('a\u0007b')).toBe('control-char')
    expect(detectForbiddenTextReason('a\u000Bb')).toBe('control-char')
    expect(detectForbiddenTextReason('a\u000Cb')).toBe('control-char')
    expect(detectForbiddenTextReason('a\u001Fb')).toBe('control-char')
    expect(detectForbiddenTextReason('a\u007Fb')).toBe('control-char')
    expect(detectForbiddenTextReason('a\u202Eb')).toBe('bidi-control')
    expect(detectForbiddenTextReason('a\u2066b')).toBe('bidi-control')
    expect(detectForbiddenTextReason('a\u2069b')).toBe('bidi-control')
  })

  test('normalizeHeaderKey trims and normalizes to NFC', () => {
    expect(normalizeHeaderKey('  e\u0301  ')).toBe('\u00E9')
    expect(normalizeHeaderKey(' 电位 ')).toBe('电位')
  })

  test('legal negative numbers and measurements are exempted while formula prefixes are flagged', () => {
    const legalNegatives = [
      '-1.40',
      '−1.40',
      '-0',
      '-0.00',
      '-.5',
      '-1.4e-3',
      '-1.4E+3',
      '-1,200.50',
      ' -1.40 ',
      '-1.40 V',
      '−1.40 V',
      '-80 °C',
      '-1.5 mV/s',
      '-1.40\u00A0mV·s^-1',
      '-25.0 %',
      '-12.5 µA',
      '-12.5 μA',
      '-100 Ω',
    ]
    for (const sample of legalNegatives) {
      expect(isLegalNegativeNumericText(sample), sample).toBe(true)
      expect(isFormulaLikeText(sample), sample).toBe(false)
    }

    const formulaPayloads = [
      '=SUM(A1)',
      '＝SUM(A1)',
      '+1+2',
      '+1.40',
      '@SUM(1,2)',
      '＠SUM(1,2)',
      '-SUM(A1)',
      '−SUM(A1)',
      '－1.40',
      '\t=1',
      '\t-1.40',
      '\n=cmd',
      '\r\nhello',
      ' =1',
      '-1+2',
      '-1/2',
      '-1*2',
      '-A1',
      '-1.40+CMD',
      "-CMD|' /C calc'!A0",
      '-1.40 V-',
      '-1.40 a//b',
      '-1.40 V--',
      '-1.40 V/',
      '\u200B-1.40',
    ]
    for (const payload of formulaPayloads) {
      expect(isLegalNegativeNumericText(payload), payload).toBe(false)
      expect(isFormulaLikeText(payload), payload).toBe(true)
    }

    expect(isFormulaLikeText('')).toBe(false)
    expect(isFormulaLikeText('   ')).toBe(false)
    expect(isFormulaLikeText('0')).toBe(false)
    expect(isFormulaLikeText('🧪\n甲')).toBe(false)
  })
})

describe('parseTable CSV and TSV', () => {
  test('matches contracts/table.test.ts golden input with exact deep equality', () => {
    const text = '电位,备注\r\n-1.40,"🧪\n甲"\r\n0,  '
    const expected: ParsedTable = {
      columns: [
        { start: 0, end: 2, raw: '电位', text: '电位', blank: false },
        { start: 3, end: 5, raw: '备注', text: '备注', blank: false },
      ],
      rows: [
        [
          { start: 7, end: 12, raw: '-1.40', text: '-1.40', blank: false },
          { start: 13, end: 18, raw: '"🧪\n甲"', text: '🧪\n甲', blank: false },
        ],
        [
          { start: 20, end: 21, raw: '0', text: '0', blank: false },
          { start: 22, end: 24, raw: '  ', text: '  ', blank: true },
        ],
      ],
      issues: [],
    }

    const parsed = parseTable(text, 'csv')
    expect(parsed).toEqual(expected)
    expect(matchesTableInput(text, parsed)).toBe(true)
  })

  test('handles UTF-8 BOM, CRLF/CR/LF, trailing empty lines, and interior empty lines', () => {
    const bomCsv = '\uFEFF电位,备注\r\n-1.40,甲\r\n\r\n'
    const parsedBom = parseTable(bomCsv, 'csv')
    expect(matchesTableInput(bomCsv, parsedBom)).toBe(true)
    expect(parsedBom.columns[0]?.start).toBe(1)
    expect(parsedBom.rows).toHaveLength(1)
    expect(parsedBom.issues).toEqual([])

    const crCsv = 'a,b\r1,2\r3,4\r'
    const parsedCr = parseTable(crCsv, 'csv')
    expect(matchesTableInput(crCsv, parsedCr)).toBe(true)
    expect(parsedCr.rows).toHaveLength(2)
    expect(parsedCr.issues).toEqual([])

    const interiorBlank = 'a,b\n\n1,2'
    const parsedInterior = parseTable(interiorBlank, 'csv')
    expect(matchesTableInput(interiorBlank, parsedInterior)).toBe(true)
    expect(parsedInterior.rows).toHaveLength(2)
    expect(parsedInterior.rows[0]).toEqual([{ start: 4, end: 4, raw: '', text: '', blank: true }])
    expect(parsedInterior.issues).toMatchObject([
      { row: 2, column: 2, code: 'column-count', severity: 'error' },
    ])
  })

  test('handles RFC-4180 quotes, escaped quotes, and invalid-quote diagnostics', () => {
    const escapedCsv = 'a,b\n"x""y","""""",""'
    const parsedEscaped = parseTable(escapedCsv, 'csv')
    expect(matchesTableInput(escapedCsv, parsedEscaped)).toBe(true)
    expect(parsedEscaped.rows[0]?.[0]?.text).toBe('x"y')
    expect(parsedEscaped.rows[0]?.[1]?.text).toBe('""')
    expect(parsedEscaped.rows[0]?.[2]?.text).toBe('')
    expect(parsedEscaped.rows[0]?.[2]?.blank).toBe(true)
    expect(parsedEscaped.issues).toMatchObject([
      { row: 2, column: 3, code: 'column-count', severity: 'error' },
    ])

    const unclosedCsv = 'a,b\n1,"unclosed\n\n'
    const parsedUnclosed = parseTable(unclosedCsv, 'csv')
    expect(matchesTableInput(unclosedCsv, parsedUnclosed)).toBe(true)
    expect(parsedUnclosed.rows[0]?.[1]?.raw).toBe('"unclosed\n\n')
    expect(parsedUnclosed.issues).toMatchObject([
      { row: 2, column: 2, code: 'invalid-quote', severity: 'error' },
    ])

    const trailingAfterQuote = 'a,b\n"ok"oops,2'
    const parsedTrailing = parseTable(trailingAfterQuote, 'csv')
    expect(matchesTableInput(trailingAfterQuote, parsedTrailing)).toBe(true)
    expect(parsedTrailing.rows[0]?.[0]?.raw).toBe('"ok"oops')
    expect(parsedTrailing.issues).toMatchObject([
      { row: 2, column: 1, code: 'invalid-quote', severity: 'error' },
    ])

    const strayQuote = 'a,b\n1,he"llo'
    const parsedStray = parseTable(strayQuote, 'csv')
    expect(matchesTableInput(strayQuote, parsedStray)).toBe(true)
    expect(parsedStray.rows[0]?.[1]?.raw).toBe('he"llo')
    expect(parsedStray.issues).toMatchObject([
      { row: 2, column: 2, code: 'invalid-quote', severity: 'error' },
    ])
  })

  test('parses TSV with commas in unquoted cells, quoted tabs/newlines, and astral offsets', () => {
    const tsv = '\uFEFF样本\t电位\t备注\r\nS1\t-1.40 V\t"🧪\t甲,乙\n丙"\r\nS2\t−0.80\t  '
    const parsed = parseTable(tsv, 'tsv')
    expect(matchesTableInput(tsv, parsed)).toBe(true)
    expect(parsed.issues).toEqual([])
    expect(parsed.columns.map((c) => c.text)).toEqual(['样本', '电位', '备注'])
    expect(parsed.rows[0]?.[2]?.text).toBe('🧪\t甲,乙\n丙')
    expect(parsed.rows[1]?.[2]?.text).toBe('  ')
    expect(parsed.rows[1]?.[2]?.blank).toBe(true)
  })
})

describe('parseTable Markdown', () => {
  test('parses GFM pipe tables with BOM, blank padding lines, alignment, escaped pipes, and emoji offsets', () => {
    const md = [
      '\uFEFF   ',
      '  | 电位 | 备注 |  ',
      '  | :--- | :---: |  ',
      '  | -1.40 V | 🧪 A \\| B |  ',
      '  | −0.50 |   |  ',
      '   ',
    ].join('\r\n')

    const parsed = parseTable(md, 'markdown')
    expect(matchesTableInput(md, parsed)).toBe(true)
    expect(parsed.issues).toEqual([])
    expect(parsed.columns.map((c) => c.text)).toEqual(['电位', '备注'])
    expect(parsed.columns[0]?.raw).toBe(' 电位 ')
    expect(parsed.rows[0]?.[0]?.text).toBe('-1.40 V')
    expect(parsed.rows[0]?.[1]?.text).toBe('🧪 A | B')
    expect(parsed.rows[1]?.[1]?.text).toBe('')
    expect(parsed.rows[1]?.[1]?.blank).toBe(true)
  })

  test('parses borderless GFM tables and escaped backslash before pipe delimiter', () => {
    const md = '路径 | 说明\n--- | ---:\nC:\\\\| 右侧'
    const parsed = parseTable(md, 'markdown')
    expect(matchesTableInput(md, parsed)).toBe(true)
    expect(parsed.issues).toEqual([])
    expect(parsed.rows[0]?.[0]?.text).toBe('C:\\\\')
    expect(parsed.rows[0]?.[1]?.text).toBe('右侧')
  })

  test('reports invalid-separator and invalid-text in malformed markdown tables while satisfying matchesTableInput', () => {
    const noPipe = 'plain prose without pipes\n---\n1'
    const parsedNoPipe = parseTable(noPipe, 'markdown')
    expect(matchesTableInput(noPipe, parsedNoPipe)).toBe(true)
    expect(parsedNoPipe.columns).toEqual([])
    expect(parsedNoPipe.issues).toMatchObject([
      { row: 1, column: 1, code: 'invalid-separator', severity: 'error' },
    ])

    const missingSep = '| A | B |'
    const parsedMissingSep = parseTable(missingSep, 'markdown')
    expect(matchesTableInput(missingSep, parsedMissingSep)).toBe(true)
    expect(parsedMissingSep.columns).toHaveLength(2)
    expect(parsedMissingSep.rows).toEqual([])
    expect(parsedMissingSep.issues).toMatchObject([
      { row: 1, column: 1, code: 'invalid-separator', severity: 'error' },
    ])

    const badSepCell = '| A | B |\n| --- | === |\n| 1 | 2 |'
    const parsedBadSep = parseTable(badSepCell, 'markdown')
    expect(matchesTableInput(badSepCell, parsedBadSep)).toBe(true)
    expect(parsedBadSep.issues).toMatchObject([
      { row: 1, column: 2, code: 'invalid-separator', severity: 'error' },
    ])

    const shortSep = '| A | B |\n| --- |\n| 1 | 2 |'
    const parsedShortSep = parseTable(shortSep, 'markdown')
    expect(matchesTableInput(shortSep, parsedShortSep)).toBe(true)
    expect(parsedShortSep.issues).toMatchObject([
      { row: 1, column: 2, code: 'invalid-separator', severity: 'error' },
    ])

    const interiorGap = '| A | B |\n| --- | --- |\n| 1 | 2 |\n\n| 3 | 4 |'
    const parsedGap = parseTable(interiorGap, 'markdown')
    expect(matchesTableInput(interiorGap, parsedGap)).toBe(true)
    expect(parsedGap.rows).toHaveLength(2)
    expect(parsedGap.issues).toMatchObject([
      { row: 3, column: 1, code: 'invalid-separator', severity: 'error' },
    ])

    const sepWithNul = '| A | B |\n| --- | ---\u0000 |\n| 1 | 2 |'
    const parsedSepNul = parseTable(sepWithNul, 'markdown')
    expect(matchesTableInput(sepWithNul, parsedSepNul)).toBe(true)
    expect(parsedSepNul.issues.some((i) => i.code === 'invalid-text' && i.row === 1 && i.column === 2)).toBe(
      true,
    )
    expect(
      parsedSepNul.issues.some((i) => i.code === 'invalid-separator' && i.row === 1 && i.column === 2),
    ).toBe(true)
  })
})

describe('validation diagnostics, limits, and secret redaction', () => {
  test('reports empty input and unsupported formats cleanly', () => {
    for (const emptyInput of ['', '   ', '\uFEFF', '\uFEFF\r\n \t \n']) {
      for (const fmt of ['csv', 'tsv', 'markdown'] as const) {
        const parsed = parseTable(emptyInput, fmt)
        expect(matchesTableInput(emptyInput, parsed)).toBe(true)
        expect(parsed.columns).toEqual([])
        expect(parsed.rows).toEqual([])
        expect(parsed.issues).toMatchObject([{ row: 1, column: 1, code: 'empty', severity: 'error' }])
      }
    }

    const badFormat = parseTable('a,b\n1,2', 'html' as TableFormat)
    expect(matchesTableInput('a,b\n1,2', badFormat)).toBe(true)
    expect(badFormat.issues).toMatchObject([
      { row: 1, column: 1, code: 'invalid-text', severity: 'error' },
    ])
  })

  test('reports missing-header, duplicate-header (NFC + trimmed), invalid-text, and formula-like in deterministic order', () => {
    const csv = ' , e\u0301 , \u00E9 ,=HDR\n\u0000,\uD800,\u202Eabc,=SUM(A1)'
    const parsed = parseTable(csv, 'csv')
    expect(matchesTableInput(csv, parsed)).toBe(true)
    expect(parsed.issues.map((i) => ({ row: i.row, column: i.column, code: i.code, severity: i.severity }))).toEqual([
      { row: 1, column: 1, code: 'missing-header', severity: 'error' },
      { row: 1, column: 3, code: 'duplicate-header', severity: 'error' },
      { row: 1, column: 4, code: 'formula-like', severity: 'warning' },
      { row: 2, column: 1, code: 'invalid-text', severity: 'error' },
      { row: 2, column: 2, code: 'invalid-text', severity: 'error' },
      { row: 2, column: 3, code: 'invalid-text', severity: 'error' },
      { row: 2, column: 4, code: 'formula-like', severity: 'warning' },
    ])

    // Control char like VT (\x0B) must NOT be misclassified as empty.
    const vtOnly = '\u000B'
    const parsedVt = parseTable(vtOnly, 'csv')
    expect(matchesTableInput(vtOnly, parsedVt)).toBe(true)
    expect(parsedVt.issues.some((i) => i.code === 'invalid-text')).toBe(true)
    expect(parsedVt.issues.some((i) => i.code === 'empty')).toBe(false)
  })

  test('refuses limit breaches with zero partial columns or rows across all limit dimensions', () => {
    const sampleCsv = 'a,b,c\n1,2,3\n4,5,6'
    const sampleMd = '| a | b | c |\n| --- | --- | --- |\n| 1 | 2 | 3 |\n| 4 | 5 | 6 |'

    const limitCases: Array<{
      readonly text: string
      readonly format: TableFormat
      readonly limits: Parameters<typeof parseTableWithOptions>[2]
    }> = [
      { text: sampleCsv, format: 'csv', limits: { limits: { maxBytes: 8 } } },
      { text: sampleCsv, format: 'csv', limits: { limits: { maxCodePoints: 10 } } },
      { text: sampleCsv, format: 'csv', limits: { limits: { maxColumns: 2 } } },
      { text: sampleCsv, format: 'csv', limits: { limits: { maxRows: 1 } } },
      { text: 'a,abcdef\n1,2', format: 'csv', limits: { limits: { maxCellCodePoints: 4 } } },
      { text: sampleCsv, format: 'csv', limits: { limits: { maxTotalCells: 6 } } },
      { text: sampleMd, format: 'markdown', limits: { limits: { maxColumns: 2 } } },
      { text: sampleMd, format: 'markdown', limits: { limits: { maxRows: 1 } } },
      { text: sampleMd, format: 'markdown', limits: { limits: { maxCellCodePoints: 2 } } },
      { text: sampleMd, format: 'markdown', limits: { limits: { maxTotalCells: 6 } } },
      { text: 'a\tb\tc\n1\t2\t3', format: 'tsv', limits: { limits: { maxColumns: 2 } } },
    ]

    for (const item of limitCases) {
      const parsed = parseTableWithOptions(item.text, item.format, item.limits)
      expect(matchesTableInput(item.text, parsed)).toBe(true)
      expect(parsed.columns).toEqual([])
      expect(parsed.rows).toEqual([])
      expect(parsed.issues).toHaveLength(1)
      expect(parsed.issues[0]).toMatchObject({
        row: 1,
        column: 1,
        code: 'limit',
        severity: 'error',
      })
    }
  })

  test('never echoes raw cell or header payloads in diagnostic messages', () => {
    const secretHeader = 'SECRET_HDR_991'
    const secretPayload = 'SECRET_CELL_882'
    const csv = `${secretHeader},${secretHeader}\n"ok"${secretPayload},=${secretPayload}\u0000\nonlyone`
    const parsedCsv = parseTable(csv, 'csv')
    expect(matchesTableInput(csv, parsedCsv)).toBe(true)
    expect(parsedCsv.issues.length).toBeGreaterThanOrEqual(4)
    for (const issue of parsedCsv.issues) {
      expect(issue.message).not.toContain(secretHeader)
      expect(issue.message).not.toContain(secretPayload)
    }

    const md = `| ${secretHeader} | ${secretHeader} |\n| --- | ${secretPayload} |\n| =${secretPayload} |`
    const parsedMd = parseTable(md, 'markdown')
    expect(matchesTableInput(md, parsedMd)).toBe(true)
    for (const issue of parsedMd.issues) {
      expect(issue.message).not.toContain(secretHeader)
      expect(issue.message).not.toContain(secretPayload)
    }
  })

  test('property matrix: matchesTableInput always holds across varied CSV/TSV/Markdown inputs', () => {
    const corpus = [
      '',
      '   ',
      '\uFEFF',
      'a',
      'a,b\n1,2',
      'a,b\n1',
      'a,b\n1,2,3',
      'a\tb\n1\t2',
      'a\tb\n"1\n2"\t-3.5 V',
      '| a | b |\n| --- | --- |\n| 1 | 2 |',
      '| a | b |\n| --- | --- |\n| 1 |',
      '| a | b |\n| --- | --- |\n| 1 | 2 | 3 |',
      '| a | b |\n\n| 1 | 2 |',
      'a,b\n"unclosed',
      'a,b\n"bad"tail,2',
      'a,b\n🧪,甲\u202E乙',
      'a,b\n-1.40,=CMD',
      'a,a\n1,2',
      ',\n,',
      '\u0000',
    ]

    for (const input of corpus) {
      for (const fmt of ['csv', 'tsv', 'markdown'] as const) {
        const parsed = parseTable(input, fmt)
        expect(matchesTableInput(input, parsed), `${fmt}: ${JSON.stringify(input)}`).toBe(true)
      }
    }
  })
})

describe('row-intent and common-value batch helpers', () => {
  test('classifyCellEdit separates set, keep (blank), and explicit clear without mutating cells', () => {
    const parsed = parseTable('电位,备注\n-1.40,  ', 'csv')
    const snapshot = structuredClone(parsed)
    const row = parsed.rows[0]
    expect(row).toBeDefined()
    const potentialCell = row?.[0]
    const noteCell = row?.[1]
    expect(potentialCell).toBeDefined()
    expect(noteCell).toBeDefined()

    if (potentialCell !== undefined && noteCell !== undefined) {
      expect(classifyCellEdit(potentialCell, 2, 1, '电位')).toEqual({
        row: 2,
        column: 1,
        header: '电位',
        action: 'set',
        value: '-1.40',
        raw: '-1.40',
        text: '-1.40',
        blank: false,
      })
      expect(classifyCellEdit(noteCell, 2, 2, '备注')).toEqual({
        row: 2,
        column: 2,
        header: '备注',
        action: 'keep',
        value: null,
        raw: '  ',
        text: '  ',
        blank: true,
      })
      expect(classifyCellEdit(noteCell, 2, 2, '备注', true)).toEqual({
        row: 2,
        column: 2,
        header: '备注',
        action: 'clear',
        value: null,
        raw: '  ',
        text: '  ',
        blank: true,
      })
    }

    expect(parsed).toEqual(snapshot)
    expect(matchesTableInput('电位,备注\n-1.40,  ', parsed)).toBe(true)
  })

  test('planRowIntentImport validates RowKind, computes AC12 counts, handles partial errors, and never mutates ParsedTable', () => {
    const text = '电位,备注\n-1.40,  \n=SUM(A1),甲\n-0.80'
    const parsed = parseTable(text, 'csv')
    const before = structuredClone(parsed)

    expect(() => planRowIntentImport(parsed, 'automatic' as RowKind)).toThrow(RangeError)

    const runPlan = planRowIntentImport(parsed, 'run', {
      explicitClears: [{ row: 2, column: 2 }],
    })
    expect(runPlan.rowKind).toBe('run')
    expect(runPlan.blockedByTableErrors).toBe(false)
    expect(runPlan.validRowNumbers).toEqual([2, 3])
    expect(runPlan.invalidRowNumbers).toEqual([4])
    expect(runPlan.counts).toEqual({
      totalDataRows: 3,
      validRows: 2,
      invalidRows: 1,
      selectedValidRows: 2,
      skippedInvalidRows: 1,
      addedRuns: 2,
      addedSamples: 0,
      addedReadings: 0,
    })
    expect(runPlan.rows[0]?.operations[1]).toEqual({
      row: 2,
      column: 2,
      header: '备注',
      action: 'clear',
      value: null,
      raw: '  ',
      text: '  ',
      blank: true,
    })
    expect(runPlan.rows[1]?.valid).toBe(true)
    expect(runPlan.rows[1]?.warnings).toHaveLength(1)
    expect(runPlan.rows[2]?.valid).toBe(false)
    expect(runPlan.rows[2]?.selected).toBe(false)

    const samplePlan = planRowIntentImport(parsed, 'sample', {
      selectedRowNumbers: [2, 4],
      explicitClears: new Set([cellCoordKey(2, 2)]),
    })
    expect(samplePlan.counts).toEqual({
      totalDataRows: 3,
      validRows: 2,
      invalidRows: 1,
      selectedValidRows: 1,
      skippedInvalidRows: 1,
      addedRuns: 0,
      addedSamples: 1,
      addedReadings: 0,
    })

    const readingPlan = planRowIntentImport(parsed, 'reading')
    expect(readingPlan.counts).toEqual({
      totalDataRows: 3,
      validRows: 2,
      invalidRows: 1,
      selectedValidRows: 2,
      skippedInvalidRows: 1,
      addedRuns: 1,
      addedSamples: 0,
      addedReadings: 2,
    })

    const zeroSelectedReadingPlan = planRowIntentImport(parsed, 'reading', {
      selectedRowNumbers: [],
    })
    expect(zeroSelectedReadingPlan.counts.addedRuns).toBe(0)
    expect(zeroSelectedReadingPlan.counts.addedReadings).toBe(0)
    expect(zeroSelectedReadingPlan.counts.skippedInvalidRows).toBe(0)

    // Table-level error blocks all rows.
    const dupHeaderTable = parseTable('电位,电位\n-1.40,-1.20', 'csv')
    const blockedPlan = planRowIntentImport(dupHeaderTable, 'run')
    expect(blockedPlan.blockedByTableErrors).toBe(true)
    expect(blockedPlan.tableErrors).toHaveLength(1)
    expect(blockedPlan.validRowNumbers).toEqual([])
    expect(blockedPlan.invalidRowNumbers).toEqual([2])
    expect(blockedPlan.counts.validRows).toBe(0)
    expect(blockedPlan.counts.selectedValidRows).toBe(0)
    expect(blockedPlan.counts.addedRuns).toBe(0)

    // ParsedTable remains untouched and schema-clean.
    expect(parsed).toEqual(before)
    expect(matchesTableInput(text, parsed)).toBe(true)
  })

  test('previewCommonValueBatch preserves exceptions by default, keeps values on blank inputs, and only clears explicitClearHeaders', () => {
    const rows = [
      {
        rowNumber: 2,
        values: { 电位: '-1.40 V', 备注: '甲' },
        exceptionHeaders: ['电位'],
      },
      {
        rowNumber: 3,
        values: { 电位: null, 备注: '乙' },
      },
    ] as const

    const defaultPreview = previewCommonValueBatch(rows, {
      电位: '-1.20 V',
      备注: '   ',
      温度: '25 °C',
    })

    expect(defaultPreview.affectedRowNumbers).toEqual([2, 3])
    expect(defaultPreview.preservedExceptionRowNumbers).toEqual([2])
    expect(
      defaultPreview.cells.find((c) => c.rowNumber === 2 && c.header === '电位'),
    ).toMatchObject({
      action: 'keep',
      previousValue: '-1.40 V',
      nextValue: '-1.40 V',
      preservedException: true,
    })
    expect(
      defaultPreview.cells.find((c) => c.rowNumber === 2 && c.header === '备注'),
    ).toMatchObject({
      action: 'keep',
      previousValue: '甲',
      nextValue: '甲',
      preservedException: false,
    })
    expect(
      defaultPreview.cells.find((c) => c.rowNumber === 3 && c.header === '电位'),
    ).toMatchObject({
      action: 'set',
      previousValue: null,
      nextValue: '-1.20 V',
      preservedException: false,
    })

    const overrideAndClear = previewCommonValueBatch(
      rows,
      { 电位: '-1.20 V' },
      {
        explicitClearHeaders: ['备注'],
        overrideExceptions: true,
      },
    )
    expect(overrideAndClear.affectedRowNumbers).toEqual([2, 3])
    expect(overrideAndClear.preservedExceptionRowNumbers).toEqual([])
    expect(
      overrideAndClear.cells.find((c) => c.rowNumber === 2 && c.header === '电位'),
    ).toMatchObject({
      action: 'set',
      nextValue: '-1.20 V',
      preservedException: false,
    })
    expect(
      overrideAndClear.cells.filter((c) => c.header === '备注').every((c) => c.action === 'clear' && c.nextValue === null),
    ).toBe(true)
  })

  test('adversarial audit regressions: ReDoS linear time, extended negative units, 1-col pipeless markdown, C1 control, header normalization, and pre-allocation code-point limit', () => {
    // 1. P1 ReDoS fix: 10 rows of 16,384-char interior-space cells finish in linear time (well under 250ms).
    const longSpacedCell = `a${' '.repeat(16_382)}b`
    const redosCsv = `h\n${Array.from({ length: 10 }, () => longSpacedCell).join('\n')}`
    const startMs = performance.now()
    const redosParsed = parseTable(redosCsv, 'csv')
    const elapsedMs = performance.now() - startMs
    expect(redosParsed.issues).toEqual([])
    expect(redosParsed.rows).toHaveLength(10)
    expect(matchesTableInput(redosCsv, redosParsed)).toBe(true)
    expect(elapsedMs).toBeLessThan(250)

    // 2. P2 scientific negative units vs malformed operator chains.
    for (const legal of [
      '-80°C',
      '-25%',
      '-1.40 mV·s⁻¹',
      '-1.40 mA·cm⁻²',
      '-100 Ω',
      '-1.40\u2009V',
    ]) {
      expect(isLegalNegativeNumericText(legal), legal).toBe(true)
      expect(isFormulaLikeText(legal), legal).toBe(false)
    }
    for (const malformed of [
      '-1.40 A^^2',
      '-1.40 A..B',
      '-1.40 A/-1',
      '-1.40 A-/B',
      '-1.40 A1-B1',
    ]) {
      expect(isLegalNegativeNumericText(malformed), malformed).toBe(false)
      expect(isFormulaLikeText(malformed), malformed).toBe(true)
    }

    // 3. P2 1-column Markdown rejects pipeless prose/heading lines.
    const pipelessMd = '| a |\n|---|\n| 1 |\n# Next Heading'
    const pipelessParsed = parseTable(pipelessMd, 'markdown')
    expect(matchesTableInput(pipelessMd, pipelessParsed)).toBe(true)
    expect(pipelessParsed.issues).toContainEqual(
      expect.objectContaining({
        row: 3,
        column: 1,
        code: 'invalid-separator',
        severity: 'error',
      }),
    )

    // 4. P2 C1 control characters (U+0080..U+009F) rejected as invalid-text.
    expect(detectForbiddenTextReason('x\u009By')).toBe('control-char')
    const c1Csv = 'a,b\n1,x\u009By'
    const c1Parsed = parseTable(c1Csv, 'csv')
    expect(matchesTableInput(c1Csv, c1Parsed)).toBe(true)
    expect(c1Parsed.issues).toContainEqual(
      expect.objectContaining({
        row: 2,
        column: 2,
        code: 'invalid-text',
        severity: 'error',
      }),
    )

    // 5. P2 previewCommonValueBatch normalizes whitespace & NFC/NFD headers and stays prototype-safe.
    const normalizedPreview = previewCommonValueBatch(
      [
        {
          rowNumber: 2,
          values: { 电位: '-1.50 V', '\u00E9': '旧值', toString: '原型安全' },
          exceptionHeaders: [' 电位 '],
        },
      ],
      { ' 电位 ': '-1.45 V', 'e\u0301': '新值', toString: '更新值' },
    )
    expect(normalizedPreview.preservedExceptionRowNumbers).toEqual([2])
    expect(normalizedPreview.affectedRowNumbers).toEqual([2])
    expect(
      normalizedPreview.cells.find((c) => c.header === '电位'),
    ).toMatchObject({ action: 'keep', previousValue: '-1.50 V', nextValue: '-1.50 V', preservedException: true })
    expect(
      normalizedPreview.cells.find((c) => c.header === '\u00E9'),
    ).toMatchObject({ action: 'set', previousValue: '旧值', nextValue: '新值', preservedException: false })
    expect(
      normalizedPreview.cells.find((c) => c.header === 'toString'),
    ).toMatchObject({ action: 'set', previousValue: '原型安全', nextValue: '更新值', preservedException: false })

    // 6. P2 zero-allocation code-point refusal (>1,048,576 ASCII chars, <2 MiB bytes).
    const overCp = 'a'.repeat(1_500_000)
    const cpStart = performance.now()
    const cpParsed = parseTable(overCp, 'csv')
    const cpElapsed = performance.now() - cpStart
    expect(cpParsed.columns).toEqual([])
    expect(cpParsed.rows).toEqual([])
    expect(cpParsed.issues).toHaveLength(1)
    expect(cpParsed.issues[0]?.code).toBe('limit')
    expect(matchesTableInput(overCp, cpParsed)).toBe(true)
    expect(cpElapsed).toBeLessThan(250)
  })
})

describe('G10 Codex revision regressions', () => {
  test('Revision 1: body-row invalid-separator isolates only that row while row 1 errors still block the table', () => {
    const pipelessMd = '| A |\n|---|\n| ok |\npipeless\n| next |'
    const parsedPipeless = parseTable(pipelessMd, 'markdown')
    expect(matchesTableInput(pipelessMd, parsedPipeless)).toBe(true)
    expect(parsedPipeless.issues).toEqual([
      expect.objectContaining({
        row: 3,
        column: 1,
        code: 'invalid-separator',
        severity: 'error',
      }),
    ])

    const plan = planRowIntentImport(parsedPipeless, 'run')
    expect(plan.blockedByTableErrors).toBe(false)
    expect(plan.tableErrors).toEqual([])
    expect(plan.validRowNumbers).toEqual([2, 4])
    expect(plan.invalidRowNumbers).toEqual([3])
    expect(plan.rows[0]).toMatchObject({ rowNumber: 2, valid: true, selected: true })
    expect(plan.rows[1]).toMatchObject({ rowNumber: 3, valid: false, selected: false })
    expect(plan.rows[2]).toMatchObject({ rowNumber: 4, valid: true, selected: true })
    expect(plan.counts).toEqual({
      totalDataRows: 3,
      validRows: 2,
      invalidRows: 1,
      selectedValidRows: 2,
      skippedInvalidRows: 1,
      addedRuns: 2,
      addedSamples: 0,
      addedReadings: 0,
    })

    // Interior blank line reports invalid-separator on row 3 -> isolates only row 3.
    const interiorBlankMd = '| A | B |\n|---|---|\n| 1 | 2 |\n\n| 3 | 4 |'
    const parsedBlank = parseTable(interiorBlankMd, 'markdown')
    expect(matchesTableInput(interiorBlankMd, parsedBlank)).toBe(true)
    const blankPlan = planRowIntentImport(parsedBlank, 'sample')
    expect(blankPlan.blockedByTableErrors).toBe(false)
    expect(blankPlan.validRowNumbers).toEqual([2])
    expect(blankPlan.invalidRowNumbers).toEqual([3])

    // Header/separator errors (row 1), empty, and limit MUST still block the whole table.
    const blockingCases: ReadonlyArray<readonly [string, TableFormat]> = [
      ['| A | B |', 'markdown'],
      ['| A | B |\n|---|===|\n| 1 | 2 |', 'markdown'],
      ['| A | B |\n|---|\n| 1 | 2 |', 'markdown'],
      ['| A | A |\n|---|---|\n| 1 | 2 |', 'markdown'],
      ['|  | B |\n|---|---|\n| 1 | 2 |', 'markdown'],
      ['"bad"hdr,b\n1,2', 'csv'],
      ['a\u0000,b\n1,2', 'csv'],
      ['', 'csv'],
    ]
    for (const [input, fmt] of blockingCases) {
      const parsed = parseTable(input, fmt)
      const blocked = planRowIntentImport(parsed, 'run')
      expect(blocked.blockedByTableErrors, `${fmt}: ${JSON.stringify(input)}`).toBe(true)
      expect(blocked.validRowNumbers).toEqual([])
      expect(blocked.counts.selectedValidRows).toBe(0)
    }
  })

  test('Revision 2: previewCommonValueBatch rejects duplicate normalized keys within a single map without leaking values while keeping cross-map aliasing', () => {
    const sampleRows = [{ rowNumber: 2, values: { 电位: '-1.50 V', '\u00E9': 'old' } }] as const

    // Duplicate normalized keys in commonValues (whitespace, NFC/NFD, identical values, undefined).
    const badCommonMaps: ReadonlyArray<Record<string, string | null | undefined>> = [
      { 电位: '1', ' 电位 ': '2' },
      { '\u00E9': 'a', 'e\u0301': 'b' },
      { SECRET_KEY: 'SECRET_VAL', ' SECRET_KEY ': 'SECRET_VAL' },
      { 电位: undefined, ' 电位 ': '2' },
    ]
    for (const badCommon of badCommonMaps) {
      let caught: unknown
      try {
        previewCommonValueBatch(sampleRows, badCommon)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(RangeError)
      expect((caught as Error).message).toBe(
        'previewCommonValueBatch: duplicate normalized header key in commonValues',
      )
      expect((caught as Error).message).not.toContain('SECRET_KEY')
      expect((caught as Error).message).not.toContain('SECRET_VAL')
    }

    // Duplicate normalized keys in row.values.
    const badRowCases = [
      { rowNumber: 3, values: { '\u00E9': 'old1', 'e\u0301': 'old2' } },
      { rowNumber: 7, values: { SECRET_HDR: 'SECRET_OLD1', ' SECRET_HDR ': 'SECRET_OLD2' } },
    ] as const
    for (const badRow of badRowCases) {
      let caught: unknown
      try {
        previewCommonValueBatch([badRow], { 电位: '-1.40 V' })
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(RangeError)
      expect((caught as Error).message).toBe(
        `previewCommonValueBatch: duplicate normalized header key in row ${badRow.rowNumber} values`,
      )
      expect((caught as Error).message).not.toContain('SECRET_HDR')
      expect((caught as Error).message).not.toContain('SECRET_OLD')
    }

    // Cross-map aliasing works cleanly across commonValues, row.values, exceptionHeaders, and explicitClearHeaders.
    const crossAlias = previewCommonValueBatch(
      [
        {
          rowNumber: 2,
          values: { 电位: '-1.50 V', '\u00E9': 'old' },
          exceptionHeaders: ['电位'],
        },
        {
          rowNumber: 3,
          values: { 电位: '-1.60 V', '\u00E9': 'old3' },
        },
      ],
      { ' 电位 ': '-1.45 V', 'e\u0301': 'new' },
      { explicitClearHeaders: ['电位'] },
    )
    expect(crossAlias.preservedExceptionRowNumbers).toEqual([2])
    expect(crossAlias.affectedRowNumbers).toEqual([2, 3])
    expect(
      crossAlias.cells.find((c) => c.rowNumber === 2 && c.header === '电位'),
    ).toMatchObject({ action: 'keep', previousValue: '-1.50 V', nextValue: '-1.50 V', preservedException: true })
    expect(
      crossAlias.cells.find((c) => c.rowNumber === 3 && c.header === '电位'),
    ).toMatchObject({ action: 'clear', previousValue: '-1.60 V', nextValue: null, preservedException: false })
    expect(
      crossAlias.cells.find((c) => c.rowNumber === 2 && c.header === '\u00E9'),
    ).toMatchObject({ action: 'set', previousValue: 'old', nextValue: 'new', preservedException: false })
  })

  test('Revision 3: planRowIntentImport normalizes each column header once and shares String references across rows', () => {
    const colCount = 10
    const rowCount = 200
    const nfdPrefix = 'e\u0301'.repeat(2_000)
    const columns = Array.from({ length: colCount }, (_, c) => {
      const text = ` ${nfdPrefix}_${c} `
      return { raw: text, text, start: 0, end: 0, blank: false }
    })
    const rows = Array.from({ length: rowCount }, (_, r) =>
      Array.from({ length: colCount }, (__, c) => {
        const text = `${r}_${c}`
        return { raw: text, text, start: 0, end: 0, blank: false }
      }),
    )
    const table: ParsedTable = { columns, rows, issues: [] }

    const spy = vi.spyOn(String.prototype, 'normalize')
    try {
      const plan = planRowIntentImport(table, 'run')
      expect(spy).toHaveBeenCalledTimes(colCount)
      expect(plan.rows).toHaveLength(rowCount)
      const firstRowOps = plan.rows[0]?.operations
      expect(firstRowOps).toHaveLength(colCount)
      for (let r = 1; r < rowCount; r += 1) {
        const ops = plan.rows[r]?.operations
        for (let c = 0; c < colCount; c += 1) {
          expect(Object.is(firstRowOps?.[c]?.header, ops?.[c]?.header)).toBe(true)
        }
      }
    } finally {
      spy.mockRestore()
    }
  })

  test('Revision 4: streaming scanners refuse dense pipe/delimiter/row/cell payloads immediately and preserve Markdown edge cases', () => {
    // 1. Dense pipe storm (exact Codex OOM repro), comma storm, tab storm, row storm, and oversized cell.
    const storms: ReadonlyArray<readonly [string, TableFormat]> = [
      ['|'.repeat(1_048_576), 'markdown'],
      [','.repeat(1_048_576), 'csv'],
      ['\t'.repeat(1_048_576), 'tsv'],
      ['|\n'.repeat(10_000), 'markdown'],
      ['a\n'.repeat(10_000), 'csv'],
      ['a'.repeat(500_000), 'csv'],
      ['a'.repeat(500_000), 'tsv'],
      ['a'.repeat(500_000), 'markdown'],
      [`| a |\n${'|'.repeat(1_048_500)}`, 'markdown'],
      [`| a |\n|---|\n${'|'.repeat(1_048_500)}`, 'markdown'],
    ]
    for (const [payload, fmt] of storms) {
      const t0 = performance.now()
      const parsed = parseTable(payload, fmt)
      const elapsed = performance.now() - t0
      expect(parsed.columns).toEqual([])
      expect(parsed.rows).toEqual([])
      expect(parsed.issues).toHaveLength(1)
      expect(parsed.issues[0]).toMatchObject({
        row: 1,
        column: 1,
        code: 'limit',
        severity: 'error',
      })
      expect(matchesTableInput(payload, parsed)).toBe(true)
      expect(elapsed).toBeLessThan(500)
    }

    // 2. Markdown pipe-splitting & blank-line edge cases with astral emoji and lone surrogates.
    const mdEdgeCases = [
      '|',
      '||',
      '| |',
      '| | |',
      '  |  ',
      'a |  ',
      '| a | b |   \n| --- | --- |\n| 1 | 2 |   ',
      '  | a | b  \n  | --- | ---  \n  | 1 | 2  ',
      'a | b\n--- | ---\n1 | 2',
      '\\| a | b |\n--- | ---\n\\| 1 | 2 |',
      '| a | b \\|\n| --- | --- |\n| 1 | 2 \\|',
      '| a | b \\\\|\n| --- | --- |\n| 1 | 2 \\\\|',
      '| a \\| b | c |\n| --- | --- |\n| 🧪 \\| 1 | \uD800 |',
      '| | a | |\n| --- | --- | --- |\n| | 🧪 | |',
      '\n   \n| 🧪 | 备注 |\r\n| --- | --- |\r\n| -1.40 V | 甲 |\r\n   \r\n\t\r\n',
    ]
    for (const md of mdEdgeCases) {
      const parsed = parseTable(md, 'markdown')
      expect(matchesTableInput(md, parsed), JSON.stringify(md)).toBe(true)
    }

    const escapedEnd = parseTable('| a | b \\|\n| --- | --- |\n| 1 | 2 \\|', 'markdown')
    expect(escapedEnd.columns.map((c) => c.text)).toEqual(['a', 'b |'])
    expect(escapedEnd.rows[0]?.map((c) => c.text)).toEqual(['1', '2 |'])

    const escapedBackslashEnd = parseTable('| a | b \\\\|\n| --- | --- |\n| 1 | 2 \\\\|', 'markdown')
    expect(escapedBackslashEnd.columns.map((c) => c.text)).toEqual(['a', 'b \\\\'])
    expect(escapedBackslashEnd.rows[0]?.map((c) => c.text)).toEqual(['1', '2 \\\\'])

    const escapedLead = parseTable('\\| a | b |\n--- | ---\n\\| 1 | 2 |', 'markdown')
    expect(escapedLead.columns.map((c) => c.text)).toEqual(['| a', 'b'])
    expect(escapedLead.rows[0]?.map((c) => c.text)).toEqual(['| 1', '2'])

    const emptyOuterCols = parseTable('| | a | |\n| --- | --- | --- |\n| | 🧪 | |', 'markdown')
    expect(emptyOuterCols.columns.map((c) => c.text)).toEqual(['', 'a', ''])
    expect(emptyOuterCols.rows[0]?.map((c) => c.text)).toEqual(['', '🧪', ''])
  })

  test('Revision 5: flags %-compound and cell-ref payloads as formula-like while keeping legal negative measurements warning-free', () => {
    const legalSamples = [
      '-1.40',
      '−1.40',
      '-0',
      '-0.00',
      '-.5',
      '-1.4e-3',
      '-1,200.5',
      '-25%',
      '-25 %',
      '−25 %',
      '-0.5‰',
      '-0.5 ‰',
      '-80°C',
      '-80 °C',
      '−80 °C',
      '-20 ℃',
      '-5 °C/min',
      '-1.40 V',
      '−1.40 V',
      '-1.40\u2009V',
      '-1.5 mV/s',
      '-1.40 mV·s^-1',
      '-1.40 mV·s⁻¹',
      '-1.40 mA·cm⁻²',
      '-100 Ω',
      '-100 Ω',
      '-1.40 kJ/mol',
    ]
    for (const sample of legalSamples) {
      expect(isLegalNegativeNumericText(sample), sample).toBe(true)
      expect(isFormulaLikeText(sample), sample).toBe(false)
      const csv = `val\n"${sample}"`
      const parsed = parseTable(csv, 'csv')
      expect(matchesTableInput(csv, parsed), sample).toBe(true)
      expect(parsed.issues, sample).toEqual([])
      expect(parsed.rows[0]?.[0]?.text).toBe(sample)
    }

    const formulaPayloads = [
      '-1 %/A1',
      '-1 %^2',
      '-1 %/A1/B1',
      '-1 %·A1',
      '-1 %²',
      '-1 %^-1',
      '-1 %·s',
      '-1 V/A1',
      '-1 A1/B1',
      '-1 m/s/s',
      '-1.40 A^^2',
      '-1.40 A..B',
      '-1.40 A/-1',
      '-1.40 A-/B',
      '-1.40 A1-B1',
      '=SUM(A1)',
      '＝1+1',
      '+1+2',
      '@SUM(1,2)',
      '-SUM(A1)',
      '−SUM(A1)',
      '-1+2',
      '\t=1+1',
    ]
    for (const payload of formulaPayloads) {
      expect(isLegalNegativeNumericText(payload), payload).toBe(false)
      expect(isFormulaLikeText(payload), payload).toBe(true)
      const csv = `val\n"${payload}"`
      const parsed = parseTable(csv, 'csv')
      expect(matchesTableInput(csv, parsed), payload).toBe(true)
      expect(parsed.issues, payload).toContainEqual(
        expect.objectContaining({
          row: 2,
          column: 1,
          code: 'formula-like',
          severity: 'warning',
        }),
      )
      expect(parsed.rows[0]?.[0]?.text).toBe(payload)
      expect(parsed.rows[0]?.[0]?.raw).toBe(`"${payload}"`)
    }

    // ASCII printable fast-path skips NFKC normalization for ordinary cells.
    const spy = vi.spyOn(String.prototype, 'normalize')
    try {
      expect(isFormulaLikeText('Sample_01')).toBe(false)
      expect(isFormulaLikeText('1.40 V')).toBe(false)
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })
})
