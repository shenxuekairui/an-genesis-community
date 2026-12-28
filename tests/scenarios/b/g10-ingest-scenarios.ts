import {
  matchesTableInput,
  type ParsedTable,
  type RowKind,
  type TableCell,
  type TableFormat,
  type TableIssue,
} from '../../../contracts/table.ts'
import {
  DEFAULT_TABLE_PARSE_LIMITS,
  type CommonBatchInputRow,
  type CommonBatchPreviewOptions,
  type ForbiddenTextReason,
  type RowIntentCounts,
  type TableParseLimits,
} from '../../../modules/ingest/index.ts'

export const ALL_TABLE_FORMATS: readonly TableFormat[] = ['csv', 'tsv', 'markdown']

export const ALL_ROW_KINDS: readonly RowKind[] = ['run', 'sample', 'reading']

export const ALL_TABLE_ISSUE_CODES: readonly TableIssue['code'][] = [
  'empty',
  'limit',
  'duplicate-header',
  'missing-header',
  'invalid-quote',
  'invalid-separator',
  'column-count',
  'invalid-text',
  'formula-like',
]

export type FormatTextMap = Readonly<Record<TableFormat, string>>

export interface Ac11CommonBatchStep {
  readonly id: string
  readonly description: string
  readonly rows: readonly {
    readonly rowNumber: number
    readonly values: Readonly<Record<string, string | null>>
    readonly exceptionHeaders?: readonly string[]
  }[]
  readonly commonValues: Readonly<Record<string, string>>
  readonly options?: {
    readonly explicitClearHeaders?: readonly string[]
    readonly overrideExceptions?: boolean
  }
  readonly expectedAffectedRowNumbers: readonly number[]
  readonly expectedPreservedExceptionRowNumbers: readonly number[]
}

export interface Ac11SixGroupScenario {
  readonly headers: readonly string[]
  readonly sharedConditionHeaders: readonly string[]
  readonly exceptionRowNumber: number
  readonly invalidRowNumber: number
  readonly invalidRowExpectedColumn: number
  readonly validRowNumbersBeforeFix: readonly number[]
  readonly allRowNumbersAfterFix: readonly number[]
  readonly blankCellCoordinate: { readonly row: number; readonly column: number }
  readonly draftWithInvalidRow: FormatTextMap
  readonly fixedDraft: FormatTextMap
  readonly commonBatchSteps: readonly Ac11CommonBatchStep[]
}

export const AC11_SIX_GROUP_SCENARIO: Ac11SixGroupScenario = {
  headers: ['组别', '编号', 'pH', '电位', '备注'],
  sharedConditionHeaders: ['电解液', '电位', '参比电极', '时长', '温度'],
  exceptionRowNumber: 4, // G-03
  invalidRowNumber: 5, // G-04 missing column 5
  invalidRowExpectedColumn: 5,
  validRowNumbersBeforeFix: [2, 3, 4, 6, 7],
  allRowNumbersAfterFix: [2, 3, 4, 5, 6, 7],
  blankCellCoordinate: { row: 3, column: 5 }, // G-02 blank remark
  draftWithInvalidRow: {
    csv: [
      '组别,编号,pH,电位,备注',
      'G-01,E-101,1.5,-1.40 V,正常',
      'G-02,E-102,2.0,-1.40 V,   ',
      'G-03,E-103,2.5,-1.50 V,单组例外电位',
      'G-04,E-104,3.0,-1.40 V',
      'G-05,E-105,3.5,−1.40 V,0',
      'G-06,E-106,4.2,-1.40 V,待测',
    ].join('\r\n'),
    tsv: [
      '组别\t编号\tpH\t电位\t备注',
      'G-01\tE-101\t1.5\t-1.40 V\t正常',
      'G-02\tE-102\t2.0\t-1.40 V\t   ',
      'G-03\tE-103\t2.5\t-1.50 V\t单组例外电位',
      'G-04\tE-104\t3.0\t-1.40 V',
      'G-05\tE-105\t3.5\t−1.40 V\t0',
      'G-06\tE-106\t4.2\t-1.40 V\t待测',
    ].join('\n'),
    markdown: [
      '| 组别 | 编号 | pH | 电位 | 备注 |',
      '| --- | --- | ---: | ---: | :--- |',
      '| G-01 | E-101 | 1.5 | -1.40 V | 正常 |',
      '| G-02 | E-102 | 2.0 | -1.40 V |     |',
      '| G-03 | E-103 | 2.5 | -1.50 V | 单组例外电位 |',
      '| G-04 | E-104 | 3.0 | -1.40 V |',
      '| G-05 | E-105 | 3.5 | −1.40 V | 0 |',
      '| G-06 | E-106 | 4.2 | -1.40 V | 待测 |',
    ].join('\n'),
  },
  fixedDraft: {
    csv: [
      '组别,编号,pH,电位,备注',
      'G-01,E-101,1.5,-1.40 V,正常',
      'G-02,E-102,2.0,-1.40 V,   ',
      'G-03,E-103,2.5,-1.50 V,单组例外电位',
      'G-04,E-104,3.0,-1.40 V,已补齐备注',
      'G-05,E-105,3.5,−1.40 V,0',
      'G-06,E-106,4.2,-1.40 V,待测',
    ].join('\r\n'),
    tsv: [
      '组别\t编号\tpH\t电位\t备注',
      'G-01\tE-101\t1.5\t-1.40 V\t正常',
      'G-02\tE-102\t2.0\t-1.40 V\t   ',
      'G-03\tE-103\t2.5\t-1.50 V\t单组例外电位',
      'G-04\tE-104\t3.0\t-1.40 V\t已补齐备注',
      'G-05\tE-105\t3.5\t−1.40 V\t0',
      'G-06\tE-106\t4.2\t-1.40 V\t待测',
    ].join('\n'),
    markdown: [
      '| 组别 | 编号 | pH | 电位 | 备注 |',
      '| --- | --- | ---: | ---: | :--- |',
      '| G-01 | E-101 | 1.5 | -1.40 V | 正常 |',
      '| G-02 | E-102 | 2.0 | -1.40 V |     |',
      '| G-03 | E-103 | 2.5 | -1.50 V | 单组例外电位 |',
      '| G-04 | E-104 | 3.0 | -1.40 V | 已补齐备注 |',
      '| G-05 | E-105 | 3.5 | −1.40 V | 0 |',
      '| G-06 | E-106 | 4.2 | -1.40 V | 待测 |',
    ].join('\n'),
  },
  commonBatchSteps: [
    {
      id: 'ac11-fill-five-common-values',
      description: '一次填入五个共同条件到六组，无需逐行重填',
      rows: [
        { rowNumber: 2, values: { 电解液: null, 电位: null, 参比电极: null, 时长: null, 温度: null } },
        { rowNumber: 3, values: { 电解液: null, 电位: null, 参比电极: null, 时长: null, 温度: null } },
        { rowNumber: 4, values: { 电解液: null, 电位: null, 参比电极: null, 时长: null, 温度: null } },
        { rowNumber: 5, values: { 电解液: null, 电位: null, 参比电极: null, 时长: null, 温度: null } },
        { rowNumber: 6, values: { 电解液: null, 电位: null, 参比电极: null, 时长: null, 温度: null } },
        { rowNumber: 7, values: { 电解液: null, 电位: null, 参比电极: null, 时长: null, 温度: null } },
      ],
      commonValues: {
        电解液: '苹果酸',
        电位: '-1.40 V',
        参比电极: 'Ag/AgCl',
        时长: '3 h',
        温度: '25 °C',
      },
      expectedAffectedRowNumbers: [2, 3, 4, 5, 6, 7],
      expectedPreservedExceptionRowNumbers: [],
    },
    {
      id: 'ac11-batch-update-preserves-single-exception',
      description: '单改 G-03（第 4 行）电位例外后，再批改共同电位时默认保留例外行',
      rows: [
        { rowNumber: 2, values: { 电位: '-1.40 V', 备注: '正常' } },
        { rowNumber: 3, values: { 电位: '-1.40 V', 备注: null } },
        { rowNumber: 4, values: { 电位: '-1.50 V', 备注: '单组例外电位' }, exceptionHeaders: ['电位'] },
        { rowNumber: 5, values: { 电位: '-1.40 V', 备注: '已补齐备注' } },
        { rowNumber: 6, values: { 电位: '-1.40 V', 备注: '0' } },
        { rowNumber: 7, values: { 电位: '-1.40 V', 备注: '待测' } },
      ],
      commonValues: {
        电位: '-1.45 V',
      },
      expectedAffectedRowNumbers: [2, 3, 5, 6, 7],
      expectedPreservedExceptionRowNumbers: [4],
    },
    {
      id: 'ac11-blank-common-value-does-not-clear',
      description: '共同值留空或仅空白时不隐式清空已有单元格值',
      rows: [
        { rowNumber: 2, values: { 备注: '正常' } },
        { rowNumber: 3, values: { 备注: '已手填' } },
        { rowNumber: 4, values: { 备注: '单组例外电位' } },
      ],
      commonValues: {
        备注: '   ',
      },
      expectedAffectedRowNumbers: [],
      expectedPreservedExceptionRowNumbers: [],
    },
    {
      id: 'ac11-explicit-clear-respects-exception',
      description: '仅在明确指定清空列时清空非例外行，仍保留例外行',
      rows: [
        { rowNumber: 2, values: { 备注: '旧备注A' } },
        { rowNumber: 3, values: { 备注: '旧备注B' } },
        { rowNumber: 4, values: { 备注: '必须保留的例外备注' }, exceptionHeaders: ['备注'] },
      ],
      commonValues: {
        备注: '',
      },
      options: {
        explicitClearHeaders: ['备注'],
      },
      expectedAffectedRowNumbers: [2, 3],
      expectedPreservedExceptionRowNumbers: [4],
    },
    {
      id: 'ac11-explicit-override-exceptions',
      description: '用户显式确认覆盖例外时，所有六组均被更新',
      rows: [
        { rowNumber: 2, values: { 电位: '-1.40 V' } },
        { rowNumber: 3, values: { 电位: '-1.40 V' } },
        { rowNumber: 4, values: { 电位: '-1.50 V' }, exceptionHeaders: ['电位'] },
        { rowNumber: 5, values: { 电位: '-1.40 V' } },
        { rowNumber: 6, values: { 电位: '-1.40 V' } },
        { rowNumber: 7, values: { 电位: '-1.40 V' } },
      ],
      commonValues: {
        电位: '-1.45 V',
      },
      options: {
        overrideExceptions: true,
      },
      expectedAffectedRowNumbers: [2, 3, 4, 5, 6, 7],
      expectedPreservedExceptionRowNumbers: [],
    },
  ],
}

export interface Ac12ThreeRowScenario {
  readonly headers: readonly string[]
  readonly formats: FormatTextMap
  readonly expectedRowNumbers: readonly number[]
  readonly expectedCountsByKind: Readonly<Record<RowKind, RowIntentCounts>>
  readonly expectedDecodedRowsByFormat: Readonly<Record<TableFormat, readonly (readonly string[])[]>>
}

export const AC12_THREE_ROW_SCENARIO: Ac12ThreeRowScenario = {
  headers: ['编号', '电位', '产率读数', '备注'],
  formats: {
    csv: [
      '编号,电位,产率读数,备注',
      'E-017,-1.40,0,   ',
      'E-018,−1.40,0.00,"苹果酸 B组\n中途观察到气泡 ""复核"" 🧪"',
      'E-019,-1.40 V,001,待检测',
    ].join('\r\n'),
    tsv: [
      '编号\t电位\t产率读数\t备注',
      'E-017\t-1.40\t0\t   ',
      'E-018\t−1.40\t0.00\t"苹果酸 B组\n中途观察到气泡 ""复核"" 🧪"',
      'E-019\t-1.40 V\t001\t待检测',
    ].join('\n'),
    markdown: [
      '| 编号 | 电位 | 产率读数 | 备注 |',
      '| --- | ---: | ---: | :--- |',
      '| E-017 | -1.40 | 0 |     |',
      '| E-018 | −1.40 | 0.00 | 苹果酸 B组 \\| 中途观察到气泡 "复核" 🧪 |',
      '| E-019 | -1.40 V | 001 | 待检测 |',
    ].join('\n'),
  },
  expectedRowNumbers: [2, 3, 4],
  expectedCountsByKind: {
    run: {
      totalDataRows: 3,
      validRows: 3,
      invalidRows: 0,
      selectedValidRows: 3,
      skippedInvalidRows: 0,
      addedRuns: 3,
      addedSamples: 0,
      addedReadings: 0,
    },
    sample: {
      totalDataRows: 3,
      validRows: 3,
      invalidRows: 0,
      selectedValidRows: 3,
      skippedInvalidRows: 0,
      addedRuns: 0,
      addedSamples: 3,
      addedReadings: 0,
    },
    reading: {
      totalDataRows: 3,
      validRows: 3,
      invalidRows: 0,
      selectedValidRows: 3,
      skippedInvalidRows: 0,
      addedRuns: 1,
      addedSamples: 0,
      addedReadings: 3,
    },
  },
  expectedDecodedRowsByFormat: {
    csv: [
      ['E-017', '-1.40', '0', '   '],
      ['E-018', '−1.40', '0.00', '苹果酸 B组\n中途观察到气泡 "复核" 🧪'],
      ['E-019', '-1.40 V', '001', '待检测'],
    ],
    tsv: [
      ['E-017', '-1.40', '0', '   '],
      ['E-018', '−1.40', '0.00', '苹果酸 B组\n中途观察到气泡 "复核" 🧪'],
      ['E-019', '-1.40 V', '001', '待检测'],
    ],
    markdown: [
      ['E-017', '-1.40', '0', ''],
      ['E-018', '−1.40', '0.00', '苹果酸 B组 | 中途观察到气泡 "复核" 🧪'],
      ['E-019', '-1.40 V', '001', '待检测'],
    ],
  },
}

export interface UnicodeAndQuotingScenario {
  readonly id: string
  readonly description: string
  readonly format: TableFormat
  readonly text: string
  readonly expectedHeaders: readonly string[]
  readonly expectedRowTexts: readonly (readonly string[])[]
  readonly expectedIssue?: {
    readonly row: number
    readonly column: number
    readonly code: TableIssue['code']
    readonly severity: TableIssue['severity']
  }
}

export const UNICODE_AND_QUOTING_SCENARIOS: readonly UnicodeAndQuotingScenario[] = [
  {
    id: 'bom-crlf-csv',
    description: 'UTF-8 BOM 与 CRLF 行尾在 CSV 中解码表头不含 BOM 且偏移精确',
    format: 'csv',
    text: '\uFEFF电位,备注\r\n-1.40,苹果酸 🧪⚗️\r\n0,e\u0301 组合符\r\n',
    expectedHeaders: ['电位', '备注'],
    expectedRowTexts: [
      ['-1.40', '苹果酸 🧪⚗️'],
      ['0', 'e\u0301 组合符'],
    ],
  },
  {
    id: 'bom-lf-tsv',
    description: 'UTF-8 BOM 与 LF 行尾在 TSV 中解码表头不含 BOM 且保留尾随换行不造空行',
    format: 'tsv',
    text: '\uFEFF电位\t备注\n−1.40\t苹果酸 🧪⚗️\n0\te\u0301 组合符\n',
    expectedHeaders: ['电位', '备注'],
    expectedRowTexts: [
      ['−1.40', '苹果酸 🧪⚗️'],
      ['0', 'e\u0301 组合符'],
    ],
  },
  {
    id: 'bom-markdown',
    description: 'UTF-8 BOM 在 Markdown 表头中被去除且不影响分隔行识别',
    format: 'markdown',
    text: '\uFEFF|  电位  |  备注  |\r\n| ---: | :--- |\r\n| -1.40 | 苹果酸 \\| 🧪⚗️ |\r\n| 0 | e\u0301 组合符 |\r\n',
    expectedHeaders: ['电位', '备注'],
    expectedRowTexts: [
      ['-1.40', '苹果酸 | 🧪⚗️'],
      ['0', 'e\u0301 组合符'],
    ],
  },
  {
    id: 'cr-only-csv',
    description: '纯 CR (\\r) 换行在 CSV 中正确切行',
    format: 'csv',
    text: '编号,电位\rE-017,-1.40\rE-018,−1.40',
    expectedHeaders: ['编号', '电位'],
    expectedRowTexts: [
      ['E-017', '-1.40'],
      ['E-018', '−1.40'],
    ],
  },
  {
    id: 'cr-only-tsv',
    description: '纯 CR (\\r) 换行在 TSV 中正确切行',
    format: 'tsv',
    text: '编号\t电位\rE-017\t-1.40\rE-018\t−1.40',
    expectedHeaders: ['编号', '电位'],
    expectedRowTexts: [
      ['E-017', '-1.40'],
      ['E-018', '−1.40'],
    ],
  },
  {
    id: 'cr-only-markdown',
    description: '纯 CR (\\r) 换行在 Markdown 中正确切行',
    format: 'markdown',
    text: '| 编号 | 电位 |\r| --- | ---: |\r| E-017 | -1.40 |\r| E-018 | −1.40 |',
    expectedHeaders: ['编号', '电位'],
    expectedRowTexts: [
      ['E-017', '-1.40'],
      ['E-018', '−1.40'],
    ],
  },
  {
    id: 'csv-multiline-quoted-no-row-drift',
    description: 'CSV 引号内含多行、逗号与转义双引号 "" 时，后续行缺列仍定位到逻辑第 3 行',
    format: 'csv',
    text: '编号,备注,状态\r\nE-018,"第一行,含逗号\n第二行 ""带引号"" 🧪\n第三行",已结束\r\nE-019,仅两列',
    expectedHeaders: ['编号', '备注', '状态'],
    expectedRowTexts: [
      ['E-018', '第一行,含逗号\n第二行 "带引号" 🧪\n第三行', '已结束'],
      ['E-019', '仅两列'],
    ],
    expectedIssue: { row: 3, column: 3, code: 'column-count', severity: 'error' },
  },
  {
    id: 'tsv-multiline-quoted-no-row-drift',
    description: 'TSV 引号内含多行、制表符与转义双引号 "" 时，后续行缺列仍定位到逻辑第 3 行',
    format: 'tsv',
    text: '编号\t备注\t状态\nE-018\t"第一行\t含Tab\n第二行 ""带引号"" ⚗️\n第三行"\t已结束\nE-019\t仅两列',
    expectedHeaders: ['编号', '备注', '状态'],
    expectedRowTexts: [
      ['E-018', '第一行\t含Tab\n第二行 "带引号" ⚗️\n第三行', '已结束'],
      ['E-019', '仅两列'],
    ],
    expectedIssue: { row: 3, column: 3, code: 'column-count', severity: 'error' },
  },
  {
    id: 'markdown-escaped-pipes-and-separator-no-row-drift',
    description: 'Markdown 分隔行不计入逻辑行号，第 2 条数据行缺列定位到逻辑第 3 行，且转义竖线 \\| 正确解码',
    format: 'markdown',
    text: [
      '|  编号  |  条件与备注  |  状态  |',
      '| :---: | :--- | ---: |',
      '| E-018 | Ti/TiOx \\| −1.40 V \\| 🧪 | 已结束 |',
      '| E-019 | 缺第三列 |',
    ].join('\n'),
    expectedHeaders: ['编号', '条件与备注', '状态'],
    expectedRowTexts: [
      ['E-018', 'Ti/TiOx | −1.40 V | 🧪', '已结束'],
      ['E-019', '缺第三列'],
    ],
    expectedIssue: { row: 3, column: 3, code: 'column-count', severity: 'error' },
  },
]

export const LEGAL_NEGATIVE_NUMERIC_SAMPLES: readonly string[] = [
  '-1.40',
  '−1.40',
  '-0',
  '-0.00',
  '-.5',
  '-1.4e-3',
  '-1,200.5',
  '-1.40 V',
  '−80 °C',
  '-1.5 mV/s',
]

export const VERBATIM_NON_NEGATIVE_NUMERIC_SAMPLES: readonly string[] = ['0', '0.00', '001']

export const ALL_SAFE_NUMERIC_VERBATIM_SAMPLES: readonly string[] = [
  ...LEGAL_NEGATIVE_NUMERIC_SAMPLES,
  ...VERBATIM_NON_NEGATIVE_NUMERIC_SAMPLES,
]

export interface FormulaLikeSampleSpec {
  readonly id: string
  readonly text: string
  readonly expectedMarkdownText: string
  readonly csvLiteral: string
  readonly tsvLiteral: string
  readonly markdownLiteral: string
}

export const FORMULA_LIKE_SAMPLES: readonly FormulaLikeSampleSpec[] = [
  {
    id: 'formula-equals-sum',
    text: '=SUM(A1:A3)',
    expectedMarkdownText: '=SUM(A1:A3)',
    csvLiteral: '=SUM(A1:A3)',
    tsvLiteral: '=SUM(A1:A3)',
    markdownLiteral: '=SUM(A1:A3)',
  },
  {
    id: 'formula-fullwidth-equals',
    text: '＝1+1',
    expectedMarkdownText: '＝1+1',
    csvLiteral: '＝1+1',
    tsvLiteral: '＝1+1',
    markdownLiteral: '＝1+1',
  },
  {
    id: 'formula-leading-plus',
    text: '+1+2',
    expectedMarkdownText: '+1+2',
    csvLiteral: '+1+2',
    tsvLiteral: '+1+2',
    markdownLiteral: '+1+2',
  },
  {
    id: 'formula-leading-at',
    text: '@SUM(1,2)',
    expectedMarkdownText: '@SUM(1,2)',
    csvLiteral: '"@SUM(1,2)"',
    tsvLiteral: '@SUM(1,2)',
    markdownLiteral: '@SUM(1,2)',
  },
  {
    id: 'formula-minus-function',
    text: '-SUM(A1)',
    expectedMarkdownText: '-SUM(A1)',
    csvLiteral: '-SUM(A1)',
    tsvLiteral: '-SUM(A1)',
    markdownLiteral: '-SUM(A1)',
  },
  {
    id: 'formula-unicode-minus-function',
    text: '−SUM(A1)',
    expectedMarkdownText: '−SUM(A1)',
    csvLiteral: '−SUM(A1)',
    tsvLiteral: '−SUM(A1)',
    markdownLiteral: '−SUM(A1)',
  },
  {
    id: 'formula-minus-arithmetic',
    text: '-1+2',
    expectedMarkdownText: '-1+2',
    csvLiteral: '-1+2',
    tsvLiteral: '-1+2',
    markdownLiteral: '-1+2',
  },
  {
    id: 'formula-minus-dde-cmd',
    text: "-CMD|' /C calc'!A0",
    expectedMarkdownText: "-CMD|' /C calc'!A0",
    csvLiteral: "-CMD|' /C calc'!A0",
    tsvLiteral: "-CMD|' /C calc'!A0",
    markdownLiteral: "-CMD\\|' /C calc'!A0",
  },
  {
    id: 'formula-leading-tab-equals',
    text: '\t=1+1',
    expectedMarkdownText: '=1+1',
    csvLiteral: '"\t=1+1"',
    tsvLiteral: '"\t=1+1"',
    markdownLiteral: '\t=1+1',
  },
  {
    id: 'formula-leading-space-hyperlink',
    text: ' =HYPERLINK("http://example.invalid")',
    expectedMarkdownText: '=HYPERLINK("http://example.invalid")',
    csvLiteral: '" =HYPERLINK(""http://example.invalid"")"',
    tsvLiteral: '" =HYPERLINK(""http://example.invalid"")"',
    markdownLiteral: ' =HYPERLINK("http://example.invalid")',
  },
]

function quoteCsvCellIfNeeded(value: string): string {
  if (/[,"\r\n]/.test(value)) {
    return `"${value.replaceAll('"', '""')}"`
  }
  return value
}

export function buildSafeNumericTables(): FormatTextMap {
  const csvLines = ['条目,读数']
  const tsvLines = ['条目\t读数']
  const mdLines = ['| 条目 | 读数 |', '| --- | ---: |']

  ALL_SAFE_NUMERIC_VERBATIM_SAMPLES.forEach((sample, index) => {
    const label = `N-${String(index + 1).padStart(2, '0')}`
    csvLines.push(`${label},${quoteCsvCellIfNeeded(sample)}`)
    tsvLines.push(`${label}\t${sample}`)
    mdLines.push(`| ${label} | ${sample} |`)
  })

  return {
    csv: csvLines.join('\r\n'),
    tsv: tsvLines.join('\n'),
    markdown: mdLines.join('\n'),
  }
}

export function buildFormulaRiskTables(): FormatTextMap {
  const csvLines = ['条目,可疑表达式']
  const tsvLines = ['条目\t可疑表达式']
  const mdLines = ['| 条目 | 可疑表达式 |', '| --- | :--- |']

  FORMULA_LIKE_SAMPLES.forEach((spec, index) => {
    const label = `F-${String(index + 1).padStart(2, '0')}`
    csvLines.push(`${label},${spec.csvLiteral}`)
    tsvLines.push(`${label}\t${spec.tsvLiteral}`)
    mdLines.push(`| ${label} | ${spec.markdownLiteral} |`)
  })

  return {
    csv: csvLines.join('\r\n'),
    tsv: tsvLines.join('\n'),
    markdown: mdLines.join('\n'),
  }
}

export const FORMULA_LIKE_HEADER_TABLES: FormatTextMap = {
  csv: '=HEADER,备注\r\nE-017,正常',
  tsv: '=HEADER\t备注\nE-017\t正常',
  markdown: '| =HEADER | 备注 |\n| --- | --- |\n| E-017 | 正常 |',
}

export interface IssueLocalizationFixture {
  readonly id: string
  readonly code: TableIssue['code']
  readonly severity: TableIssue['severity']
  readonly format: TableFormat
  readonly text: string
  readonly expectedRow?: number
  readonly expectedColumn?: number
  readonly expectBlockedTable?: boolean
  readonly expectValidRowNumbers?: readonly number[]
  readonly expectInvalidRowNumbers?: readonly number[]
}

export interface ForbiddenTextVector {
  readonly id: string
  readonly reason: ForbiddenTextReason
  readonly sampleText: string
  readonly tables: FormatTextMap
}

export const FORBIDDEN_TEXT_VECTORS: readonly ForbiddenTextVector[] = [
  {
    id: 'invalid-text-nul',
    reason: 'nul',
    sampleText: '正常\u0000尾部',
    tables: {
      csv: '编号,备注\nE-017,正常\u0000尾部\nE-018,合法行',
      tsv: '编号\t备注\nE-017\t正常\u0000尾部\nE-018\t合法行',
      markdown: '| 编号 | 备注 |\n| --- | --- |\n| E-017 | 正常\u0000尾部 |\n| E-018 | 合法行 |',
    },
  },
  {
    id: 'invalid-text-lone-surrogate',
    reason: 'lone-surrogate',
    sampleText: '孤立代理\uD800尾部',
    tables: {
      csv: '编号,备注\nE-017,孤立代理\uD800尾部\nE-018,合法行',
      tsv: '编号\t备注\nE-017\t孤立代理\uD800尾部\nE-018\t合法行',
      markdown: '| 编号 | 备注 |\n| --- | --- |\n| E-017 | 孤立代理\uD800尾部 |\n| E-018 | 合法行 |',
    },
  },
  {
    id: 'invalid-text-c0-control',
    reason: 'control-char',
    sampleText: '控制符\u0007尾部',
    tables: {
      csv: '编号,备注\nE-017,控制符\u0007尾部\nE-018,合法行',
      tsv: '编号\t备注\nE-017\t控制符\u0007尾部\nE-018\t合法行',
      markdown: '| 编号 | 备注 |\n| --- | --- |\n| E-017 | 控制符\u0007尾部 |\n| E-018 | 合法行 |',
    },
  },
  {
    id: 'invalid-text-bidi-override',
    reason: 'bidi-control',
    sampleText: '方向覆盖\u202E尾部',
    tables: {
      csv: '编号,备注\nE-017,方向覆盖\u202E尾部\nE-018,合法行',
      tsv: '编号\t备注\nE-017\t方向覆盖\u202E尾部\nE-018\t合法行',
      markdown: '| 编号 | 备注 |\n| --- | --- |\n| E-017 | 方向覆盖\u202E尾部 |\n| E-018 | 合法行 |',
    },
  },
  {
    id: 'invalid-text-bidi-isolate',
    reason: 'bidi-control',
    sampleText: '方向隔离\u2066尾部',
    tables: {
      csv: '编号,备注\nE-017,方向隔离\u2066尾部\nE-018,合法行',
      tsv: '编号\t备注\nE-017\t方向隔离\u2066尾部\nE-018\t合法行',
      markdown: '| 编号 | 备注 |\n| --- | --- |\n| E-017 | 方向隔离\u2066尾部 |\n| E-018 | 合法行 |',
    },
  },
]

export const INVALID_HEADER_TEXT_TABLES: FormatTextMap = {
  csv: '编号,非法\u202E表头\nE-017,正常',
  tsv: '编号\t非法\u202E表头\nE-017\t正常',
  markdown: '| 编号 | 非法\u202E表头 |\n| --- | --- |\n| E-017 | 正常 |',
}

export const EMPTY_INPUT_SAMPLES: readonly { readonly id: string; readonly text: string }[] = [
  { id: 'empty-zero-length', text: '' },
  { id: 'empty-whitespace-crlf', text: '   \r\n  ' },
  { id: 'empty-bom-only', text: '\uFEFF' },
]

export const ISSUE_LOCALIZATION_FIXTURES: readonly IssueLocalizationFixture[] = [
  // missing-header across all 3 formats
  {
    id: 'missing-header-csv',
    code: 'missing-header',
    severity: 'error',
    format: 'csv',
    text: '电位, ,备注\n-1.40,A,正常',
    expectedRow: 1,
    expectedColumn: 2,
    expectBlockedTable: true,
  },
  {
    id: 'missing-header-tsv',
    code: 'missing-header',
    severity: 'error',
    format: 'tsv',
    text: '电位\t \t备注\n-1.40\tA\t正常',
    expectedRow: 1,
    expectedColumn: 2,
    expectBlockedTable: true,
  },
  {
    id: 'missing-header-markdown',
    code: 'missing-header',
    severity: 'error',
    format: 'markdown',
    text: '| 电位 |   | 备注 |\n| --- | --- | --- |\n| -1.40 | A | 正常 |',
    expectedRow: 1,
    expectedColumn: 2,
    expectBlockedTable: true,
  },

  // duplicate-header: exact, NFC combining, whitespace-padded
  {
    id: 'duplicate-header-exact-csv',
    code: 'duplicate-header',
    severity: 'error',
    format: 'csv',
    text: 'pH,备注,pH\n2.5,B组,2.5',
    expectedRow: 1,
    expectedColumn: 3,
    expectBlockedTable: true,
  },
  {
    id: 'duplicate-header-exact-tsv',
    code: 'duplicate-header',
    severity: 'error',
    format: 'tsv',
    text: 'pH\t备注\tpH\n2.5\tB组\t2.5',
    expectedRow: 1,
    expectedColumn: 3,
    expectBlockedTable: true,
  },
  {
    id: 'duplicate-header-exact-markdown',
    code: 'duplicate-header',
    severity: 'error',
    format: 'markdown',
    text: '| pH | 备注 | pH |\n| --- | --- | --- |\n| 2.5 | B组 | 2.5 |',
    expectedRow: 1,
    expectedColumn: 3,
    expectBlockedTable: true,
  },
  {
    id: 'duplicate-header-nfc-csv',
    code: 'duplicate-header',
    severity: 'error',
    format: 'csv',
    text: 'e\u0301,备注,\u00e9\n1,甲,2',
    expectedRow: 1,
    expectedColumn: 3,
    expectBlockedTable: true,
  },
  {
    id: 'duplicate-header-nfc-tsv',
    code: 'duplicate-header',
    severity: 'error',
    format: 'tsv',
    text: 'e\u0301\t备注\t\u00e9\n1\t甲\t2',
    expectedRow: 1,
    expectedColumn: 3,
    expectBlockedTable: true,
  },
  {
    id: 'duplicate-header-nfc-markdown',
    code: 'duplicate-header',
    severity: 'error',
    format: 'markdown',
    text: '| e\u0301 | 备注 | \u00e9 |\n| --- | --- | --- |\n| 1 | 甲 | 2 |',
    expectedRow: 1,
    expectedColumn: 3,
    expectBlockedTable: true,
  },
  {
    id: 'duplicate-header-padded-csv',
    code: 'duplicate-header',
    severity: 'error',
    format: 'csv',
    text: ' 电位 , 电位 \n-1.40,-1.50',
    expectedRow: 1,
    expectedColumn: 2,
    expectBlockedTable: true,
  },
  {
    id: 'duplicate-header-padded-tsv',
    code: 'duplicate-header',
    severity: 'error',
    format: 'tsv',
    text: ' 电位 \t 电位 \n-1.40\t-1.50',
    expectedRow: 1,
    expectedColumn: 2,
    expectBlockedTable: true,
  },
  {
    id: 'duplicate-header-padded-markdown',
    code: 'duplicate-header',
    severity: 'error',
    format: 'markdown',
    text: '|  电位  |  电位  |\n| --- | --- |\n| -1.40 | -1.50 |',
    expectedRow: 1,
    expectedColumn: 2,
    expectBlockedTable: true,
  },

  // invalid-quote: unclosed at EOF, stray quote in unquoted field, trailing garbage after closing quote
  {
    id: 'invalid-quote-unclosed-eof-csv',
    code: 'invalid-quote',
    severity: 'error',
    format: 'csv',
    text: '电位,备注\n-1.40,"未闭合引号',
    expectedRow: 2,
    expectedColumn: 2,
  },
  {
    id: 'invalid-quote-unclosed-eof-tsv',
    code: 'invalid-quote',
    severity: 'error',
    format: 'tsv',
    text: '电位\t备注\n-1.40\t"未闭合引号',
    expectedRow: 2,
    expectedColumn: 2,
  },
  {
    id: 'invalid-quote-stray-unquoted-csv',
    code: 'invalid-quote',
    severity: 'error',
    format: 'csv',
    text: '电位,备注\n-1.40,正常"孤引号',
    expectedRow: 2,
    expectedColumn: 2,
  },
  {
    id: 'invalid-quote-stray-unquoted-tsv',
    code: 'invalid-quote',
    severity: 'error',
    format: 'tsv',
    text: '电位\t备注\n-1.40\t正常"孤引号',
    expectedRow: 2,
    expectedColumn: 2,
  },
  {
    id: 'invalid-quote-trailing-garbage-csv',
    code: 'invalid-quote',
    severity: 'error',
    format: 'csv',
    text: '电位,备注\n-1.40,"已闭合"尾部字符',
    expectedRow: 2,
    expectedColumn: 2,
  },
  {
    id: 'invalid-quote-trailing-garbage-tsv',
    code: 'invalid-quote',
    severity: 'error',
    format: 'tsv',
    text: '电位\t备注\n-1.40\t"已闭合"尾部字符',
    expectedRow: 2,
    expectedColumn: 2,
  },
  {
    id: 'invalid-quote-header-csv',
    code: 'invalid-quote',
    severity: 'error',
    format: 'csv',
    text: '"未闭合表头,备注\n-1.40,正常',
    expectedRow: 1,
    expectedColumn: 1,
    expectBlockedTable: true,
  },

  // invalid-separator (Markdown)
  {
    id: 'invalid-separator-missing-markdown',
    code: 'invalid-separator',
    severity: 'error',
    format: 'markdown',
    text: '| 电位 | 备注 |\n| -1.40 | 正常 |',
  },
  {
    id: 'invalid-separator-malformed-cell-markdown',
    code: 'invalid-separator',
    severity: 'error',
    format: 'markdown',
    text: '| 电位 | 备注 |\n| --- | abc |\n| -1.40 | 正常 |',
  },
  {
    id: 'invalid-separator-column-mismatch-markdown',
    code: 'invalid-separator',
    severity: 'error',
    format: 'markdown',
    text: '| 电位 | 备注 |\n| --- |\n| -1.40 | 正常 |',
  },
  {
    id: 'invalid-separator-prose-without-pipes-markdown',
    code: 'invalid-separator',
    severity: 'error',
    format: 'markdown',
    text: '这是一段普通实验讨论文字\n没有任何 Markdown 表格竖线',
  },
  {
    id: 'invalid-separator-interior-blank-line-markdown',
    code: 'invalid-separator',
    severity: 'error',
    format: 'markdown',
    text: '| 电位 | 备注 |\n| --- | --- |\n| -1.40 | 甲 |\n\n| -1.50 | 乙 |',
  },

  // column-count: short row (row.length + 1) & wide row (columns.length + 1) across all 3 formats
  {
    id: 'column-count-short-csv',
    code: 'column-count',
    severity: 'error',
    format: 'csv',
    text: '编号,电位,备注\nE-017,-1.40\nE-018,−1.40,正常',
    expectedRow: 2,
    expectedColumn: 3,
    expectBlockedTable: false,
    expectValidRowNumbers: [3],
    expectInvalidRowNumbers: [2],
  },
  {
    id: 'column-count-wide-csv',
    code: 'column-count',
    severity: 'error',
    format: 'csv',
    text: '编号,电位,备注\nE-017,-1.40,正常\nE-018,−1.40,正常,多余列',
    expectedRow: 3,
    expectedColumn: 4,
    expectBlockedTable: false,
    expectValidRowNumbers: [2],
    expectInvalidRowNumbers: [3],
  },
  {
    id: 'column-count-short-tsv',
    code: 'column-count',
    severity: 'error',
    format: 'tsv',
    text: '编号\t电位\t备注\nE-017\t-1.40\nE-018\t−1.40\t正常',
    expectedRow: 2,
    expectedColumn: 3,
    expectBlockedTable: false,
    expectValidRowNumbers: [3],
    expectInvalidRowNumbers: [2],
  },
  {
    id: 'column-count-wide-tsv',
    code: 'column-count',
    severity: 'error',
    format: 'tsv',
    text: '编号\t电位\t备注\nE-017\t-1.40\t正常\nE-018\t−1.40\t正常\t多余列',
    expectedRow: 3,
    expectedColumn: 4,
    expectBlockedTable: false,
    expectValidRowNumbers: [2],
    expectInvalidRowNumbers: [3],
  },
  {
    id: 'column-count-short-markdown',
    code: 'column-count',
    severity: 'error',
    format: 'markdown',
    text: '| 编号 | 电位 | 备注 |\n| --- | --- | --- |\n| E-017 | -1.40 |\n| E-018 | −1.40 | 正常 |',
    expectedRow: 2,
    expectedColumn: 3,
    expectBlockedTable: false,
    expectValidRowNumbers: [3],
    expectInvalidRowNumbers: [2],
  },
  {
    id: 'column-count-wide-markdown',
    code: 'column-count',
    severity: 'error',
    format: 'markdown',
    text: '| 编号 | 电位 | 备注 |\n| --- | --- | --- |\n| E-017 | -1.40 | 正常 |\n| E-018 | −1.40 | 正常 | 多余列 |',
    expectedRow: 3,
    expectedColumn: 4,
    expectBlockedTable: false,
    expectValidRowNumbers: [2],
    expectInvalidRowNumbers: [3],
  },
]

export interface CustomLimitBoundaryCase {
  readonly id: string
  readonly limitKey: keyof TableParseLimits
  readonly format: TableFormat
  readonly limits: Partial<TableParseLimits>
  readonly withinLimitText: string
  readonly overLimitText: string
}

export const CUSTOM_LIMIT_BOUNDARY_CASES: readonly CustomLimitBoundaryCase[] = [
  // maxBytes
  {
    id: 'limit-maxBytes-csv',
    limitKey: 'maxBytes',
    format: 'csv',
    limits: { maxBytes: 24 },
    withinLimitText: 'a,b\n1,2',
    overLimitText: '电位,备注\n苹果酸,正常',
  },
  {
    id: 'limit-maxBytes-tsv',
    limitKey: 'maxBytes',
    format: 'tsv',
    limits: { maxBytes: 24 },
    withinLimitText: 'a\tb\n1\t2',
    overLimitText: '电位\t备注\n苹果酸\t正常',
  },
  {
    id: 'limit-maxBytes-markdown',
    limitKey: 'maxBytes',
    format: 'markdown',
    limits: { maxBytes: 40 },
    withinLimitText: '| a | b |\n| - | - |\n| 1 | 2 |',
    overLimitText: '| 电位 | 备注 |\n| --- | --- |\n| 苹果酸 | 正常 |',
  },

  // maxCodePoints (specifically checks Unicode code points vs UTF-16 length using astral emoji)
  {
    id: 'limit-maxCodePoints-csv',
    limitKey: 'maxCodePoints',
    format: 'csv',
    limits: { maxCodePoints: 16, maxBytes: 1000 },
    withinLimitText: 'a,b\n🧪🧪,1\n🧪🧪,2',
    overLimitText: 'a,b\n🧪🧪🧪🧪,1\n🧪🧪🧪🧪,2',
  },
  {
    id: 'limit-maxCodePoints-tsv',
    limitKey: 'maxCodePoints',
    format: 'tsv',
    limits: { maxCodePoints: 16, maxBytes: 1000 },
    withinLimitText: 'a\tb\n🧪🧪\t1\n🧪🧪\t2',
    overLimitText: 'a\tb\n🧪🧪🧪🧪\t1\n🧪🧪🧪🧪\t2',
  },
  {
    id: 'limit-maxCodePoints-markdown',
    limitKey: 'maxCodePoints',
    format: 'markdown',
    limits: { maxCodePoints: 36, maxBytes: 1000 },
    withinLimitText: '| a | b |\n| - | - |\n| 🧪🧪🧪🧪🧪 | 1 |',
    overLimitText: '| a | b |\n| - | - |\n| 🧪🧪🧪🧪🧪🧪🧪🧪🧪 | 1 |',
  },

  // maxColumns
  {
    id: 'limit-maxColumns-csv',
    limitKey: 'maxColumns',
    format: 'csv',
    limits: { maxColumns: 3 },
    withinLimitText: 'c1,c2,c3\n1,2,3',
    overLimitText: 'c1,c2,c3,c4\n1,2,3,4',
  },
  {
    id: 'limit-maxColumns-tsv',
    limitKey: 'maxColumns',
    format: 'tsv',
    limits: { maxColumns: 3 },
    withinLimitText: 'c1\tc2\tc3\n1\t2\t3',
    overLimitText: 'c1\tc2\tc3\tc4\n1\t2\t3\t4',
  },
  {
    id: 'limit-maxColumns-markdown',
    limitKey: 'maxColumns',
    format: 'markdown',
    limits: { maxColumns: 3 },
    withinLimitText: '| c1 | c2 | c3 |\n| --- | --- | --- |\n| 1 | 2 | 3 |',
    overLimitText: '| c1 | c2 | c3 | c4 |\n| --- | --- | --- | --- |\n| 1 | 2 | 3 | 4 |',
  },

  // maxRows
  {
    id: 'limit-maxRows-csv',
    limitKey: 'maxRows',
    format: 'csv',
    limits: { maxRows: 3 },
    withinLimitText: 'c1,c2\n1,2\n3,4',
    overLimitText: 'c1,c2\n1,2\n3,4\n5,6\n7,8',
  },
  {
    id: 'limit-maxRows-tsv',
    limitKey: 'maxRows',
    format: 'tsv',
    limits: { maxRows: 3 },
    withinLimitText: 'c1\tc2\n1\t2\n3\t4',
    overLimitText: 'c1\tc2\n1\t2\n3\t4\n5\t6\n7\t8',
  },
  {
    id: 'limit-maxRows-markdown',
    limitKey: 'maxRows',
    format: 'markdown',
    limits: { maxRows: 3 },
    withinLimitText: '| c1 | c2 |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |',
    overLimitText: '| c1 | c2 |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |\n| 5 | 6 |\n| 7 | 8 |',
  },

  // maxCellCodePoints (5 astral emoji = 5 code points / 7 with Markdown padding, vs 10 UTF-16 code units)
  {
    id: 'limit-maxCellCodePoints-csv',
    limitKey: 'maxCellCodePoints',
    format: 'csv',
    limits: { maxCellCodePoints: 7 },
    withinLimitText: 'a,b\n1,🧪🧪🧪🧪🧪',
    overLimitText: 'a,b\n1,🧪🧪🧪🧪🧪🧪🧪🧪',
  },
  {
    id: 'limit-maxCellCodePoints-tsv',
    limitKey: 'maxCellCodePoints',
    format: 'tsv',
    limits: { maxCellCodePoints: 7 },
    withinLimitText: 'a\tb\n1\t🧪🧪🧪🧪🧪',
    overLimitText: 'a\tb\n1\t🧪🧪🧪🧪🧪🧪🧪🧪',
  },
  {
    id: 'limit-maxCellCodePoints-markdown',
    limitKey: 'maxCellCodePoints',
    format: 'markdown',
    limits: { maxCellCodePoints: 7 },
    withinLimitText: '| a | b |\n| --- | --- |\n| 1 | 🧪🧪🧪🧪🧪 |',
    overLimitText: '| a | b |\n| --- | --- |\n| 1 | 🧪🧪🧪🧪🧪🧪🧪🧪 |',
  },

  // maxTotalCells
  {
    id: 'limit-maxTotalCells-csv',
    limitKey: 'maxTotalCells',
    format: 'csv',
    limits: { maxTotalCells: 8 },
    withinLimitText: 'a,b\n1,2\n3,4',
    overLimitText: 'a,b,c\n1,2,3\n4,5,6\n7,8,9',
  },
  {
    id: 'limit-maxTotalCells-tsv',
    limitKey: 'maxTotalCells',
    format: 'tsv',
    limits: { maxTotalCells: 8 },
    withinLimitText: 'a\tb\n1\t2\n3\t4',
    overLimitText: 'a\tb\tc\n1\t2\t3\n4\t5\t6\n7\t8\t9',
  },
  {
    id: 'limit-maxTotalCells-markdown',
    limitKey: 'maxTotalCells',
    format: 'markdown',
    limits: { maxTotalCells: 8 },
    withinLimitText: '| a | b |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |',
    overLimitText: '| a | b | c |\n| --- | --- | --- |\n| 1 | 2 | 3 |\n| 4 | 5 | 6 |\n| 7 | 8 | 9 |',
  },
]

export function buildDefaultOversizeBytePayload(format: TableFormat): string {
  const targetBytes = Math.max(2 * 1024 * 1024, DEFAULT_TABLE_PARSE_LIMITS.maxBytes) + 1024
  const chunk = 'S'.repeat(1024)
  if (format === 'csv') {
    const row = `E-999,${chunk}\n`
    const repeats = Math.ceil(targetBytes / row.length)
    return `id,payload\n${row.repeat(repeats)}`
  }
  if (format === 'tsv') {
    const row = `E-999\t${chunk}\n`
    const repeats = Math.ceil(targetBytes / row.length)
    return `id\tpayload\n${row.repeat(repeats)}`
  }
  const row = `| E-999 | ${chunk} |\n`
  const repeats = Math.ceil(targetBytes / row.length)
  return `| id | payload |\n| --- | --- |\n${row.repeat(repeats)}`
}

export function buildDefaultOversizeRowPayload(format: TableFormat): string {
  const rowCount = Math.max(5000, DEFAULT_TABLE_PARSE_LIMITS.maxRows) + 25
  if (format === 'csv') {
    return `a,b\n${'1,2\n'.repeat(rowCount)}`
  }
  if (format === 'tsv') {
    return `a\tb\n${'1\t2\n'.repeat(rowCount)}`
  }
  return `| a | b |\n| - | - |\n${'| 1 | 2 |\n'.repeat(rowCount)}`
}

export interface SecretLeakProbeCase {
  readonly id: string
  readonly decoyToken: string
  readonly expectedCode: TableIssue['code']
  readonly format: TableFormat
  readonly text: string
  readonly limits?: Partial<TableParseLimits>
}

export const SECRET_LEAK_PROBES: readonly SecretLeakProbeCase[] = [
  {
    id: 'leak-probe-invalid-text-nul-csv',
    decoyToken: 'SECRET_SYNTHETIC_TOKEN_9981',
    expectedCode: 'invalid-text',
    format: 'csv',
    text: '编号,备注\nE-017,SECRET_SYNTHETIC_TOKEN_9981\u0000',
  },
  {
    id: 'leak-probe-invalid-text-nul-tsv',
    decoyToken: 'SECRET_SYNTHETIC_TOKEN_9981',
    expectedCode: 'invalid-text',
    format: 'tsv',
    text: '编号\t备注\nE-017\tSECRET_SYNTHETIC_TOKEN_9981\u0000',
  },
  {
    id: 'leak-probe-invalid-text-nul-markdown',
    decoyToken: 'SECRET_SYNTHETIC_TOKEN_9981',
    expectedCode: 'invalid-text',
    format: 'markdown',
    text: '| 编号 | 备注 |\n| --- | --- |\n| E-017 | SECRET_SYNTHETIC_TOKEN_9981\u0000 |',
  },
  {
    id: 'leak-probe-invalid-text-bidi-csv',
    decoyToken: 'SECRET_BIDI_DECOY_8831',
    expectedCode: 'invalid-text',
    format: 'csv',
    text: '编号,备注\nE-017,SECRET_BIDI_DECOY_8831\u202E',
  },
  {
    id: 'leak-probe-formula-like-csv',
    decoyToken: 'SECRET_DECOY_7742',
    expectedCode: 'formula-like',
    format: 'csv',
    text: '编号,备注\nE-017,=SECRET_DECOY_7742',
  },
  {
    id: 'leak-probe-formula-like-tsv',
    decoyToken: 'SECRET_DECOY_7742',
    expectedCode: 'formula-like',
    format: 'tsv',
    text: '编号\t备注\nE-017\t=SECRET_DECOY_7742',
  },
  {
    id: 'leak-probe-formula-like-markdown',
    decoyToken: 'SECRET_DECOY_7742',
    expectedCode: 'formula-like',
    format: 'markdown',
    text: '| 编号 | 备注 |\n| --- | --- |\n| E-017 | =SECRET_DECOY_7742 |',
  },
  {
    id: 'leak-probe-invalid-quote-csv',
    decoyToken: 'SECRET_DECOY_5519',
    expectedCode: 'invalid-quote',
    format: 'csv',
    text: '编号,备注\nE-017,"unclosed_SECRET_DECOY_5519',
  },
  {
    id: 'leak-probe-invalid-quote-tsv',
    decoyToken: 'SECRET_DECOY_5519',
    expectedCode: 'invalid-quote',
    format: 'tsv',
    text: '编号\t备注\nE-017\t"unclosed_SECRET_DECOY_5519',
  },
  {
    id: 'leak-probe-column-count-extra-csv',
    decoyToken: 'SECRET_EXTRA_CELL_4412',
    expectedCode: 'column-count',
    format: 'csv',
    text: '编号,备注\nE-017,正常,SECRET_EXTRA_CELL_4412',
  },
  {
    id: 'leak-probe-invalid-separator-markdown',
    decoyToken: 'SECRET_SEP_DECOY_3309',
    expectedCode: 'invalid-separator',
    format: 'markdown',
    text: '| 编号 | 备注 |\n| --- | SECRET_SEP_DECOY_3309 |\n| E-017 | 正常 |',
  },
  {
    id: 'leak-probe-duplicate-header-csv',
    decoyToken: 'SECRET_HEADER_DECOY_6610',
    expectedCode: 'duplicate-header',
    format: 'csv',
    text: 'SECRET_HEADER_DECOY_6610,备注,SECRET_HEADER_DECOY_6610\n1,甲,2',
  },
  {
    id: 'leak-probe-limit-overlong-cell-csv',
    decoyToken: 'SECRET_OVERLONG_DECOY_2208',
    expectedCode: 'limit',
    format: 'csv',
    text: '编号,备注\nE-017,SECRET_OVERLONG_DECOY_2208_EXCEEDS_LIMIT',
    limits: { maxCellCodePoints: 12 },
  },
]

export function findLeakedDecoyInIssues(
  issues: readonly TableIssue[],
  decoyToken: string,
): readonly TableIssue[] {
  return issues.filter((issue) => issue.message.includes(decoyToken))
}

export interface TableNegativeMutationCase {
  readonly id: string
  readonly description: string
  readonly buildMutated: () => unknown
}

export interface TableNegativeMutationReport {
  readonly allCaught: boolean
  readonly results: readonly {
    readonly id: string
    readonly description: string
    readonly caught: boolean
  }[]
}

function cloneTable(table: ParsedTable): ParsedTable {
  return {
    columns: table.columns.map((cell) => ({ ...cell })),
    rows: table.rows.map((row) => row.map((cell) => ({ ...cell }))),
    issues: table.issues.map((issue) => ({ ...issue })),
  }
}

export function buildTableNegativeMutationCases(
  sourceText: string,
  validParsed: ParsedTable,
): readonly TableNegativeMutationCase[] {
  const firstRow = validParsed.rows[0]
  const firstCell = firstRow?.[0]
  const secondCell = firstRow?.[1]
  const blankRowIndex = validParsed.rows.findIndex((row) => row.some((cell) => cell.blank))
  const blankColIndex =
    blankRowIndex >= 0
      ? (validParsed.rows[blankRowIndex]?.findIndex((cell) => cell.blank) ?? -1)
      : -1
  const totalCodePoints = Array.from(sourceText).length

  if (!firstRow || !firstCell || !secondCell) {
    throw new Error('Negative mutation harness requires a valid table with at least 1 row and 2 columns.')
  }

  const cases: TableNegativeMutationCase[] = [
    {
      id: 'tampered-start-offset',
      description: '移动单元格 start 偏移导致与原文切片不一致',
      buildMutated: () => {
        const copy = cloneTable(validParsed)
        const target = copy.rows[0]?.[0]
        if (target) {
          copy.rows[0]![0] = { ...target, start: target.start + 1 }
        }
        return copy
      },
    },
    {
      id: 'tampered-end-offset',
      description: '移动单元格 end 偏移导致与原文切片不一致',
      buildMutated: () => {
        const copy = cloneTable(validParsed)
        const target = copy.rows[0]?.[0]
        if (target) {
          copy.rows[0]![0] = { ...target, end: target.end + 1 }
        }
        return copy
      },
    },
    {
      id: 'inverted-offsets',
      description: 'end 小于 start 的倒置区间被拒绝',
      buildMutated: () => {
        const copy = cloneTable(validParsed)
        const target = copy.rows[0]?.[0]
        if (target) {
          copy.rows[0]![0] = { ...target, start: target.end + 1, end: target.start }
        }
        return copy
      },
    },
    {
      id: 'overlapping-offsets',
      description: '相邻单元格偏移重叠被拒绝',
      buildMutated: () => {
        const copy = cloneTable(validParsed)
        const target = copy.rows[0]?.[0]
        if (target) {
          copy.rows[0]![1] = { ...target }
        }
        return copy
      },
    },
    {
      id: 'out-of-bounds-offset',
      description: '超出原文码点长度的 end 偏移被拒绝',
      buildMutated: () => {
        const copy = cloneTable(validParsed)
        const target = copy.rows[0]?.[0]
        if (target) {
          copy.rows[0]![0] = { ...target, end: totalCodePoints + 1 }
        }
        return copy
      },
    },
    {
      id: 'altered-raw-text',
      description: '篡改 cell.raw 原文片段被拒绝',
      buildMutated: () => {
        const copy = cloneTable(validParsed)
        const target = copy.rows[0]?.[0]
        if (target) {
          const replacement = target.raw === 'X'.repeat(Array.from(target.raw).length)
            ? 'Y'.repeat(Array.from(target.raw).length)
            : 'X'.repeat(Array.from(target.raw).length)
          copy.rows[0]![0] = { ...target, raw: replacement }
        }
        return copy
      },
    },
    {
      id: 'inconsistent-blank-flag-true-on-nonblank',
      description: '非空单元格错误标记 blank: true 被拒绝',
      buildMutated: () => {
        const copy = cloneTable(validParsed)
        const target = copy.rows[0]?.[0]
        if (target) {
          copy.rows[0]![0] = { ...target, blank: true }
        }
        return copy
      },
    },
    {
      id: 'extra-clear-key-on-cell',
      description: 'TableCell 泄漏隐式 clear: true 额外键被闭集 schema 拒绝',
      buildMutated: () => {
        const copy = cloneTable(validParsed)
        const targetRow = blankRowIndex >= 0 ? blankRowIndex : 0
        const targetCol = blankColIndex >= 0 ? blankColIndex : 1
        const targetCell = copy.rows[targetRow]?.[targetCol]
        if (targetCell) {
          const mutatedCell = { ...targetCell, clear: true }
          copy.rows[targetRow]![targetCol] = mutatedCell as TableCell
        }
        return copy
      },
    },
    {
      id: 'extra-rowKind-key-on-table',
      description: 'ParsedTable 泄漏 rowKind 额外键被闭集 schema 拒绝',
      buildMutated: () => ({
        ...cloneTable(validParsed),
        rowKind: 'run',
      }),
    },
    {
      id: 'extra-key-on-issue',
      description: 'TableIssue 泄漏未声明额外字段被闭集 schema 拒绝',
      buildMutated: () => ({
        ...cloneTable(validParsed),
        issues: [
          {
            row: 2,
            column: 1,
            code: 'formula-like',
            severity: 'warning',
            message: '检测到公式样式文本',
            rawEcho: 'leaked',
          },
        ],
      }),
    },
    {
      id: 'unreported-short-row-column-count',
      description: '行缺列但未上报对应行的 column-count 错误被拒绝',
      buildMutated: () => {
        const copy = cloneTable(validParsed)
        copy.rows[0] = copy.rows[0]!.slice(0, -1)
        return copy
      },
    },
    {
      id: 'unreported-wide-row-column-count',
      description: '行多列但未上报对应行的 column-count 错误被拒绝',
      buildMutated: () => {
        const copy = cloneTable(validParsed)
        const lastCell = copy.rows[0]![copy.rows[0]!.length - 1]!
        const emptyTailCell: TableCell = {
          raw: '',
          text: '',
          start: lastCell.end,
          end: lastCell.end,
          blank: true,
        }
        copy.rows[0] = [...copy.rows[0]!, emptyTailCell]
        return copy
      },
    },
    {
      id: 'mislocalized-column-count-row',
      description: 'column-count 报错行号与实际缺列行不符被拒绝',
      buildMutated: () => {
        const copy = cloneTable(validParsed)
        copy.rows[0] = copy.rows[0]!.slice(0, -1)
        copy.issues = [
          ...copy.issues,
          {
            row: 3,
            column: validParsed.columns.length,
            code: 'column-count',
            severity: 'error',
            message: '列数不匹配',
          },
        ]
        return copy
      },
    },
    {
      id: 'warning-severity-column-count',
      description: 'column-count 降级为 warning 仍被拒绝',
      buildMutated: () => {
        const copy = cloneTable(validParsed)
        copy.rows[0] = copy.rows[0]!.slice(0, -1)
        copy.issues = [
          ...copy.issues,
          {
            row: 2,
            column: validParsed.columns.length,
            code: 'column-count',
            severity: 'warning',
            message: '列数不匹配',
          },
        ]
        return copy
      },
    },
    {
      id: 'partial-rows-alongside-limit',
      description: '超限错误 limit 夹带部分行或列冒充成功导入被拒绝',
      buildMutated: () => ({
        ...cloneTable(validParsed),
        issues: [
          {
            row: 1,
            column: 1,
            code: 'limit',
            severity: 'error',
            message: '超出解析限制',
          },
        ],
      }),
    },
    {
      id: 'warning-only-limit',
      description: 'limit 问题缺少 error 严重度被拒绝',
      buildMutated: () => ({
        columns: [],
        rows: [],
        issues: [
          {
            row: 1,
            column: 1,
            code: 'limit',
            severity: 'warning',
            message: '超出解析限制',
          },
        ],
      }),
    },
    {
      id: 'empty-columns-without-errors',
      description: '无表头且无 error 问题被拒绝',
      buildMutated: () => ({
        columns: [],
        rows: [],
        issues: [],
      }),
    },
    {
      id: 'whitespace-only-issue-message',
      description: '空白 issue.message 被 schema 拒绝',
      buildMutated: () => ({
        columns: [],
        rows: [],
        issues: [
          {
            row: 1,
            column: 1,
            code: 'empty',
            severity: 'error',
            message: '   ',
          },
        ],
      }),
    },
  ]

  if (blankRowIndex >= 0 && blankColIndex >= 0) {
    cases.push({
      id: 'inconsistent-blank-flag-false-on-blank',
      description: '空白单元格错误标记 blank: false 被拒绝',
      buildMutated: () => {
        const copy = cloneTable(validParsed)
        const target = copy.rows[blankRowIndex]?.[blankColIndex]
        if (target) {
          copy.rows[blankRowIndex]![blankColIndex] = { ...target, blank: false }
        }
        return copy
      },
    })
  }

  return cases
}

export function runTableNegativeMutationSuite(
  sourceText: string,
  validParsed: ParsedTable,
): TableNegativeMutationReport {
  const mutationCases = buildTableNegativeMutationCases(sourceText, validParsed)
  const results = mutationCases.map((entry) => ({
    id: entry.id,
    description: entry.description,
    caught: !matchesTableInput(sourceText, entry.buildMutated()),
  }))

  return {
    allCaught: results.every((result) => result.caught),
    results,
  }
}

// ============================================================================
// G10 Codex Rework Stage B Regressions (Items 1-5)
// ============================================================================

export interface MarkdownBodyRowIsolationScenario {
  readonly oneColPipelessText: string
  readonly interiorBlankLineText: string
}

export const MARKDOWN_BODY_ROW_ISOLATION_SCENARIO: MarkdownBodyRowIsolationScenario = {
  oneColPipelessText: '| A |\n|---|\n| ok |\npipeless\n| next |',
  interiorBlankLineText: '| 电位 | 备注 |\n| --- | --- |\n| -1.40 | 甲 |\n\n| -1.50 | 乙 |',
}

export interface MarkdownHeaderBlockingScenario {
  readonly id: string
  readonly expectedCode: TableIssue['code']
  readonly text: string
}

export const MARKDOWN_HEADER_BLOCKING_SCENARIOS: readonly MarkdownHeaderBlockingScenario[] = [
  {
    id: 'rework-header-missing-separator',
    expectedCode: 'invalid-separator',
    text: '| 电位 | 备注 |\n| -1.40 | 正常 |',
  },
  {
    id: 'rework-header-malformed-separator-cell',
    expectedCode: 'invalid-separator',
    text: '| 电位 | 备注 |\n| --- | abc |\n| -1.40 | 正常 |',
  },
  {
    id: 'rework-header-separator-column-mismatch',
    expectedCode: 'invalid-separator',
    text: '| 电位 | 备注 |\n| --- |\n| -1.40 | 正常 |',
  },
  {
    id: 'rework-header-duplicate-header',
    expectedCode: 'duplicate-header',
    text: '| pH | 备注 | pH |\n| --- | --- | --- |\n| 2.5 | B组 | 2.5 |',
  },
  {
    id: 'rework-header-missing-header',
    expectedCode: 'missing-header',
    text: '| 电位 |   | 备注 |\n| --- | --- | --- |\n| -1.40 | A | 正常 |',
  },
]

export interface CommonBatchDuplicateKeyCase {
  readonly id: string
  readonly description: string
  readonly rows: readonly CommonBatchInputRow[]
  readonly commonValues: Readonly<Record<string, string | null | undefined>>
  readonly options?: CommonBatchPreviewOptions
  readonly decoyTokens?: readonly string[]
}

export const COMMON_BATCH_DUPLICATE_KEY_REJECTION_CASES: readonly CommonBatchDuplicateKeyCase[] = [
  {
    id: 'common-values-whitespace-collision',
    description: 'commonValues 存在去空白后冲突键时拒绝整个预览',
    rows: [{ rowNumber: 2, values: { 电位: '-1.40 V' } }],
    commonValues: { 电位: '1', ' 电位 ': '2' },
  },
  {
    id: 'common-values-nfd-nfc-collision',
    description: 'commonValues 存在 NFC/NFD 归一化冲突键时拒绝整个预览',
    rows: [{ rowNumber: 2, values: { '\u00E9': '旧值' } }],
    commonValues: { '\u00E9': '1', 'e\u0301': '2' },
  },
  {
    id: 'common-values-identical-value-collision',
    description: 'commonValues 存在值相同但键冲突时仍拒绝整个预览',
    rows: [{ rowNumber: 2, values: { 电位: '-1.40 V' } }],
    commonValues: { 电位: '1', ' 电位 ': '1' },
  },
  {
    id: 'common-values-decoy-no-echo',
    description: 'commonValues 键冲突抛出的 RangeError 不回显合成敏感值',
    rows: [{ rowNumber: 2, values: { 电位: '-1.40 V' } }],
    commonValues: { 电位: 'SECRET_DUP_VAL_8812', ' 电位 ': 'SECRET_DUP_VAL_8813' },
    decoyTokens: ['SECRET_DUP_VAL_8812', 'SECRET_DUP_VAL_8813'],
  },
  {
    id: 'row-values-nfd-nfc-collision',
    description: 'row.values 存在 NFC/NFD 归一化冲突键时拒绝整个预览',
    rows: [{ rowNumber: 2, values: { '\u00E9': '首值', 'e\u0301': '次值' } }],
    commonValues: { '\u00E9': '新值' },
  },
  {
    id: 'row-values-whitespace-collision',
    description: 'row.values 存在去空白后冲突键时拒绝整个预览',
    rows: [{ rowNumber: 2, values: { 电位: '-1.40', ' 电位 ': '-1.50' } }],
    commonValues: { 电位: '-1.45' },
  },
  {
    id: 'row-values-later-row-collision-refuses-entire-preview',
    description: '多行批处理中任意后续行存在重复键时拒绝整个预览且不回显合成敏感值',
    rows: [
      { rowNumber: 2, values: { '\u00E9': '正常首行' } },
      { rowNumber: 3, values: { '\u00E9': 'SECRET_DUP_VAL_8812', 'e\u0301': 'SECRET_ROW_DUP_VAL_8814' } },
    ],
    commonValues: { '\u00E9': '统一新值' },
    decoyTokens: ['SECRET_DUP_VAL_8812', 'SECRET_ROW_DUP_VAL_8814'],
  },
]

export interface CommonBatchCrossMapAliasScenario {
  readonly exceptionAndNfcAlias: {
    readonly rows: readonly CommonBatchInputRow[]
    readonly commonValues: Readonly<Record<string, string>>
  }
  readonly explicitClearWhitespaceAlias: {
    readonly rows: readonly CommonBatchInputRow[]
    readonly commonValues: Readonly<Record<string, string>>
    readonly options: CommonBatchPreviewOptions
  }
  readonly explicitClearNfdAlias: {
    readonly rows: readonly CommonBatchInputRow[]
    readonly commonValues: Readonly<Record<string, string>>
    readonly options: CommonBatchPreviewOptions
  }
}

export const COMMON_BATCH_CROSS_MAP_ALIAS_SCENARIO: CommonBatchCrossMapAliasScenario = {
  exceptionAndNfcAlias: {
    rows: [
      {
        rowNumber: 2,
        values: { 电位: '-1.50 V', '\u00E9': '旧值' },
        exceptionHeaders: ['电位'],
      },
    ],
    commonValues: { ' 电位 ': '-1.45 V', 'e\u0301': '新值' },
  },
  explicitClearWhitespaceAlias: {
    rows: [{ rowNumber: 2, values: { 备注: '旧备注' } }],
    commonValues: {},
    options: { explicitClearHeaders: [' 备注 '] },
  },
  explicitClearNfdAlias: {
    rows: [{ rowNumber: 2, values: { '\u00E9': '旧值' } }],
    commonValues: {},
    options: { explicitClearHeaders: ['e\u0301'] },
  },
}

export interface WideHeaderNormalizationReusePayload {
  readonly csv: string
  readonly columnCount: number
  readonly rowCount: number
  readonly expectedUtf8Bytes: number
  readonly expectedNormalizedHeaders: readonly string[]
}

export function buildWideHeaderNormalizationReuseCsv(): WideHeaderNormalizationReusePayload {
  const columnCount = 10
  const rowCount = 200
  const repeatedStem = '实验'.repeat(2000)
  const rawHeaders = Array.from({ length: columnCount }, (_, colIdx) => `${colIdx}${repeatedStem}e\u0301`)
  const expectedNormalizedHeaders = Array.from(
    { length: columnCount },
    (_, colIdx) => `${colIdx}${repeatedStem}\u00e9`,
  )
  const dataRow = 'a,b,c,d,e,f,g,h,i,j'
  const csv = `${rawHeaders.join(',')}\n${`${dataRow}\n`.repeat(rowCount)}`

  return {
    csv,
    columnCount,
    rowCount,
    expectedUtf8Bytes: 124_050,
    expectedNormalizedHeaders,
  }
}

export interface DenseLimitPayloadCase {
  readonly id: string
  readonly format: TableFormat
  readonly expectedCode: 'limit'
  readonly maxElapsedMs: number
  readonly buildText: () => string
}

export const DENSE_LIMIT_PAYLOAD_CASES: readonly DenseLimitPayloadCase[] = [
  {
    id: 'dense-md-header-pipe-flood-1m',
    format: 'markdown',
    expectedCode: 'limit',
    maxElapsedMs: 250,
    buildText: () => '|'.repeat(1_048_576),
  },
  {
    id: 'dense-md-separator-pipe-flood',
    format: 'markdown',
    expectedCode: 'limit',
    maxElapsedMs: 250,
    buildText: () => `| a |\n${'|'.repeat(1_048_570)}`,
  },
  {
    id: 'dense-md-data-row-pipe-flood',
    format: 'markdown',
    expectedCode: 'limit',
    maxElapsedMs: 250,
    buildText: () => `| a |\n|---|\n${'|'.repeat(1_048_560)}`,
  },
  {
    id: 'dense-md-rows-5001',
    format: 'markdown',
    expectedCode: 'limit',
    maxElapsedMs: 250,
    buildText: () => `| a |\n|---|\n${'| x |\n'.repeat(5_001)}`,
  },
  {
    id: 'dense-csv-comma-flood-1m',
    format: 'csv',
    expectedCode: 'limit',
    maxElapsedMs: 250,
    buildText: () => ','.repeat(1_048_576),
  },
  {
    id: 'dense-tsv-tab-flood-1m',
    format: 'tsv',
    expectedCode: 'limit',
    maxElapsedMs: 250,
    buildText: () => '\t'.repeat(1_048_576),
  },
  {
    id: 'dense-tsv-nonempty-tab-flood-1m',
    format: 'tsv',
    expectedCode: 'limit',
    maxElapsedMs: 250,
    buildText: () => `a${'\t'.repeat(1_048_575)}`,
  },
]

export function buildNewlineFloodPayload(): string {
  return '\n'.repeat(1_048_576)
}

export const MARKDOWN_OUTER_EMPTY_COLUMNS_SCENARIO = {
  withMissingOuterHeaders: '\n\n| | a | |\n| --- | --- | --- |\n| | 1 | |\n\n',
  withValidLeadingTrailingBlanks: '\n\n| 电位 | 备注 |\n| --- | --- |\n| -1.40 | 甲 |\n\n',
} as const

export const REWORK_NEGATIVE_UNIT_FORMULA_LIKE_SAMPLES: readonly string[] = [
  '-1 %/A1',
  '-1 %^2',
  '-1 %/A1/B1',
  '-1 %·A1',
  '-1 V/A1',
  '-1 A1/B1',
]

export const REWORK_LEGAL_NEGATIVE_UNIT_SAMPLES: readonly string[] = [
  '-25%',
  '-25 %',
  '−25 %',
  '-0.5‰',
  '-0.5 ‰',
  '-80°C',
  '-80 °C',
  '-1.40 mV·s⁻¹',
  '-1.40 mA·cm⁻²',
  '-100 Ω',
  '-1.40\u2009V',
]

function buildTwoColumnSampleTables(
  prefix: string,
  samples: readonly string[],
): FormatTextMap {
  const csvLines = ['条目,数值表达']
  const tsvLines = ['条目\t数值表达']
  const mdLines = ['| 条目 | 数值表达 |', '| --- | :--- |']

  samples.forEach((sample, index) => {
    const label = `${prefix}-${String(index + 1).padStart(2, '0')}`
    csvLines.push(`${label},${quoteCsvCellIfNeeded(sample)}`)
    tsvLines.push(`${label}\t${sample}`)
    mdLines.push(`| ${label} | ${sample} |`)
  })

  return {
    csv: csvLines.join('\r\n'),
    tsv: tsvLines.join('\n'),
    markdown: mdLines.join('\n'),
  }
}

export function buildReworkFormulaUnitTables(): FormatTextMap {
  return buildTwoColumnSampleTables('RF', REWORK_NEGATIVE_UNIT_FORMULA_LIKE_SAMPLES)
}

export function buildReworkLegalNegativeUnitTables(): FormatTextMap {
  return buildTwoColumnSampleTables('RL', REWORK_LEGAL_NEGATIVE_UNIT_SAMPLES)
}
