export * from './batch-errors.ts'
export * from './batch-receipt.ts'
import {
  cellCoordKey,
  detectForbiddenTextReason,
  matchesTableInput,
  normalizeHeaderKey,
  parseTable,
  planRowIntentImport,
  previewCommonValueBatch,
  type CellCoordinate,
  type CommonBatchInputRow,
  type CommonBatchPreview,
  type ParsedTable,
  type RowIntentCounts,
  type RowIntentImportPlan,
  type RowKind,
  type TableCell,
  type TableFormat,
} from '../../../../modules/ingest/index.ts'
import type {
  BatchCommitCellPayload,
  BatchCommitRowPayload,
} from './types.ts'

export const DEFAULT_COMMON_HEADERS: readonly string[] = [
  '温度',
  '时长',
  '电位',
  '参比电极',
  '电解液',
]

export const BATCH_PRESET_AC11_TEXT: string = [
  '组别\t温度\t时长\t电位\t参比电极\t电解液\t产率读数\t备注',
  'G-01\t25 °C\t2 h\t-1.20 V\tAg/AgCl\t0.1 M KHCO3\t41.2\t基线对照',
  'G-02\t25 °C\t2 h\t-1.25 V\tAg/AgCl\t0.1 M KHCO3\t52.6\t',
  'G-03\t25 °C\t2 h\t-1.35 V\tAg/AgCl\t0.1 M KHCO3\t58.4\t加搅拌',
  'G-04\t25 °C\t2 h\t-1.38 V\tAg/AgCl\t0.1 M KHCO3\t60.1',
  'G-05\t25 °C\t2 h\t−1.40 V\tAg/AgCl\t0.1 M KHCO3\t0\t负电位与零值',
  'G-06\t25 °C\t2 h\t-1.45 V\tAg/AgCl\t0.1 M KHCO3\t63.8\t末组复测',
].join('\n')

export const BATCH_PRESET_AC12_TEXT: string = [
  '编号\t电位(V)\t零值核对\t精密度\t备注',
  'E-017\t-1.40\t0\t0.00\tA组基线 🧪',
  'E-018\t−1.40\t0\t0.00\tB组复测 🧪',
  'E-019\t-1.40\t0\t0.00\tC组对照',
].join('\n')

export const ROW_KIND_OPTIONS: readonly {
  readonly value: RowKind
  readonly label: string
  readonly description: string
  readonly testId: string
}[] = [
  {
    value: 'run',
    label: '独立运行',
    description: '每条有效行创建 1 次独立实验运行',
    testId: 'batch-row-kind-run',
  },
  {
    value: 'sample',
    label: '样品',
    description: '每条有效行登记 1 个样品（0 次新增运行）',
    testId: 'batch-row-kind-sample',
  },
  {
    value: 'reading',
    label: '读数',
    description: '合并为 1 次运行并附带 N 条读数',
    testId: 'batch-row-kind-reading',
  },
]

export const READING_CONTINUATION_DESCRIPTION =
  '延续原批次运行补交读数（0 次新增运行，仅计本次新增读数）'


const MARKDOWN_SEP_LINE_RE = /^[\s|:-]+$/

export function buildBatchContextIdentity(
  contextKey: string | number | null | undefined,
): string {
  return JSON.stringify([
    typeof contextKey,
    Object.is(contextKey, -0) ? '-0' : String(contextKey),
  ])
}

export function rowExceptionKey(rowNumber: number, header: string): string {
  return `${rowNumber}:${normalizeHeaderKey(header)}`
}

export function formatRowKindLabel(kind: RowKind): string {
  switch (kind) {
    case 'run':
      return '独立运行'
    case 'sample':
      return '样品'
    case 'reading':
      return '读数'
  }
}

/**
 * Formats the AC12 live row-intent summary using exact `planRowIntentImport` counts.
 */
export function formatRowIntentSummary(kind: RowKind, counts: RowIntentCounts): string {
  if (kind === 'run') {
    return `${counts.addedRuns} 次独立运行（新增运行 ${counts.addedRuns}、样品 ${counts.addedSamples}、读数 ${counts.addedReadings}）`
  }
  if (kind === 'sample') {
    return `${counts.addedSamples} 个样品（0 次新增运行）（新增运行 ${counts.addedRuns}、样品 ${counts.addedSamples}、读数 ${counts.addedReadings}）`
  }
  if (counts.selectedValidRows > 0) {
    if (counts.addedRuns === 0) {
      return `原运行补交 ${counts.addedReadings} 条读数（0 次新增运行）（新增运行 ${counts.addedRuns}、样品 ${counts.addedSamples}、读数 ${counts.addedReadings}）`
    }
    return `${counts.addedRuns} 次运行（含 ${counts.addedReadings} 条读数）（新增运行 ${counts.addedRuns}、样品 ${counts.addedSamples}、读数 ${counts.addedReadings}）`
  }
  return `0 次运行（0 条读数）（新增运行 ${counts.addedRuns}、样品 ${counts.addedSamples}、读数 ${counts.addedReadings}）`
}

/**
 * Bounded O(1) sniff for clipboard/pasted table format (`markdown` / `tsv` / `csv`).
 * Inspects at most the first 8,192 characters so huge inputs never block the main thread.
 */
export function detectTableFormat(text: string, fallback: TableFormat = 'tsv'): TableFormat {
  const sample = text.length > 8192 ? text.slice(0, 8192) : text
  const stripped = sample.charCodeAt(0) === 0xfeff ? sample.slice(1) : sample
  const rawLines = stripped.split(/\r\n|\r|\n/)
  const nonEmptyLines: string[] = []
  for (const line of rawLines) {
    if (line.trim() !== '') {
      nonEmptyLines.push(line)
      if (nonEmptyLines.length >= 3) {
        break
      }
    }
  }

  const first = nonEmptyLines[0]
  if (first === undefined) {
    return fallback
  }

  const second = nonEmptyLines[1]
  if (
    first.includes('|') &&
    second !== undefined &&
    second.includes('-') &&
    MARKDOWN_SEP_LINE_RE.test(second)
  ) {
    return 'markdown'
  }

  if (first.includes('\t')) {
    return 'tsv'
  }

  if (first.includes(',')) {
    return 'csv'
  }

  if (first.includes('|')) {
    return 'markdown'
  }

  return fallback
}

export type EvaluatedTableDraft = {
  readonly parsed: ParsedTable
  readonly validInputMatch: boolean
}

export function evaluateRawTable(rawText: string, format: TableFormat): EvaluatedTableDraft {
  const parsed = parseTable(rawText, format)
  const validInputMatch = matchesTableInput(rawText, parsed)
  return { parsed, validInputMatch }
}

/**
 * Builds an exact bijection from Unicode code-point index (matching `Array.from(text)`
 * and `TableCell.start`/`end`) to UTF-16 code-unit index in O(N).
 */
export function buildCodePointToUtf16Map(text: string): Int32Array {
  const len = text.length
  const map = new Int32Array(len + 1)
  let cp = 0
  let u = 0
  while (u < len) {
    map[cp] = u
    const code = text.charCodeAt(u)
    if (code >= 0xd800 && code <= 0xdbff && u + 1 < len) {
      const next = text.charCodeAt(u + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        u += 2
        cp += 1
        continue
      }
    }
    u += 1
    cp += 1
  }
  map[cp] = len
  return map.subarray(0, cp + 1)
}

export function createNullRecord<V>(): Record<string, V> {
  return Object.create(null) as Record<string, V>
}

export function readOwnString(
  record: Readonly<Record<string, string>>,
  key: string,
): string {
  return Object.prototype.hasOwnProperty.call(record, key) ? (record[key] ?? '') : ''
}

const MARKDOWN_ODD_BACKSLASH_PIPE_RE = /(?:^|[^\\])(?:\\\\)*\\\|/
const LEADING_OR_TRAILING_ASCII_HSPACE_RE = /^[ \t]|[ \t]$/
const LINE_BREAK_RE = /[\r\n]/

export type CellEncodeResult =
  | { readonly ok: true; readonly encoded: string }
  | {
      readonly ok: false
      readonly code: 'UNREPRESENTABLE_CELL_VALUE'
      readonly message: string
    }

export type RawTableMutationResult =
  | { readonly ok: true; readonly rawText: string }
  | {
      readonly ok: false
      readonly rawText: string
      readonly code: 'UNREPRESENTABLE_CELL_VALUE'
      readonly message: string
    }

export function tryEncodeCellForFormat(
  value: string,
  format: TableFormat,
  existingRaw?: string,
  columnCount?: number,
): CellEncodeResult {
  if (detectForbiddenTextReason(value) !== null) {
    return {
      ok: false,
      code: 'UNREPRESENTABLE_CELL_VALUE',
      message: '单元格内容包含非法控制字符、NUL、双向控制字符或孤立代理项，已拒绝写入并保留原文。',
    }
  }

  if (format === 'tsv') {
    if (value === '' && columnCount === 1) {
      return { ok: true, encoded: '""' }
    }
    if (
      value.includes('\t') ||
      value.includes('\r') ||
      value.includes('\n') ||
      value.includes('"')
    ) {
      return { ok: true, encoded: `"${value.replaceAll('"', '""')}"` }
    }
    return { ok: true, encoded: value }
  }

  if (format === 'csv') {
    if (value === '' && columnCount === 1) {
      return { ok: true, encoded: '""' }
    }
    if (
      value.includes(',') ||
      value.includes('\r') ||
      value.includes('\n') ||
      value.includes('"')
    ) {
      return { ok: true, encoded: `"${value.replaceAll('"', '""')}"` }
    }
    return { ok: true, encoded: value }
  }

  // Markdown GFM pipe cell: reject anything that cannot round-trip losslessly through
  // `scanMarkdownTable` (line breaks, odd-backslash-before-pipe like `A\|B`, or leading/trailing
  // ASCII space/tab which GFM cell trimming discards).
  if (LINE_BREAK_RE.test(value)) {
    return {
      ok: false,
      code: 'UNREPRESENTABLE_CELL_VALUE',
      message: 'Markdown 表格单元格不支持换行符，无法无损表达，原始文本已完整保留。',
    }
  }
  if (MARKDOWN_ODD_BACKSLASH_PIPE_RE.test(value)) {
    return {
      ok: false,
      code: 'UNREPRESENTABLE_CELL_VALUE',
      message:
        'Markdown 表格单元格无法无损表达奇数个反斜杠紧邻竖线（如 \\|），原始文本已完整保留。',
    }
  }
  if (value !== '' && LEADING_OR_TRAILING_ASCII_HSPACE_RE.test(value)) {
    return {
      ok: false,
      code: 'UNREPRESENTABLE_CELL_VALUE',
      message: 'Markdown 表格单元格会裁剪首尾空格或制表符，无法无损表达，原始文本已完整保留。',
    }
  }

  // Every `|` in `value` is preceded by an even number of backslashes, so replacing each `|`
  // with `\|` yields an odd run of backslashes before `|` (never splits in `scanMarkdownTable`)
  // and unescaping `\|` -> `|` recovers the exact original value losslessly.
  const escaped = value.replaceAll('|', '\\|')
  const shouldPad =
    escaped.endsWith('\\') ||
    existingRaw === undefined ||
    existingRaw.length === 0 ||
    existingRaw.startsWith(' ') ||
    existingRaw.endsWith(' ')
  if (escaped === '') {
    return { ok: true, encoded: shouldPad ? '  ' : '' }
  }
  return { ok: true, encoded: shouldPad ? ` ${escaped} ` : escaped }
}

export function encodeCellForFormat(
  value: string,
  format: TableFormat,
  existingRaw?: string,
  columnCount?: number,
): string {
  const result = tryEncodeCellForFormat(value, format, existingRaw, columnCount)
  if (!result.ok) {
    throw new RangeError(result.message)
  }
  return result.encoded
}

export type CellReplacementPatch = {
  readonly rowNumber: number
  readonly column: number
  readonly nextValue: string
}

function hasTrailingOddBackslashes(text: string, posU: number): boolean {
  let count = 0
  let i = posU - 1
  while (i >= 0 && text.charCodeAt(i) === 0x5c) {
    count += 1
    i -= 1
  }
  return count % 2 === 1
}

/**
 * Losslessly applies one or more cell edits onto `rawText` using exact code-point spans
 * from `parsed`, verifying round-trip equality via `evaluateRawTable`. On any unrepresentable
 * value or round-trip mismatch, returns `{ ok: false, rawText }` leaving `rawText` untouched.
 */
export function tryApplyCellPatchesToRawText(
  rawText: string,
  parsed: ParsedTable,
  format: TableFormat,
  patches: readonly CellReplacementPatch[],
): RawTableMutationResult {
  if (patches.length === 0) {
    return { ok: true, rawText }
  }

  // Validate encoding of every patch first and retain the last patch per cell coordinate.
  const latestByCoord = new Map<string, CellReplacementPatch>()
  const encodedByCoord = new Map<string, string>()

  for (const patch of patches) {
    const row = parsed.rows[patch.rowNumber - 2]
    if (row === undefined) {
      continue
    }
    const cell = row[patch.column - 1]
    if (cell === undefined) {
      continue
    }
    const encodedRes = tryEncodeCellForFormat(
      patch.nextValue,
      format,
      cell.raw,
      parsed.columns.length,
    )
    if (!encodedRes.ok) {
      return {
        ok: false,
        rawText,
        code: encodedRes.code,
        message: encodedRes.message,
      }
    }
    const key = cellCoordKey(patch.rowNumber, patch.column)
    latestByCoord.set(key, patch)
    encodedByCoord.set(key, encodedRes.encoded)
  }

  if (latestByCoord.size === 0) {
    return { ok: true, rawText }
  }

  const cpMap = buildCodePointToUtf16Map(rawText)
  type SpanEdit = {
    readonly startU: number
    readonly endU: number
    readonly replacement: string
    readonly patch: CellReplacementPatch
  }
  const edits: SpanEdit[] = []

  for (const [key, patch] of latestByCoord) {
    const row = parsed.rows[patch.rowNumber - 2]
    const cell = row?.[patch.column - 1]
    const replacement = encodedByCoord.get(key)
    if (cell === undefined || replacement === undefined) {
      continue
    }
    const startU = cpMap[cell.start]
    const endU = cpMap[cell.end]
    if (startU === undefined || endU === undefined || startU > endU) {
      continue
    }
    edits.push({ startU, endU, replacement, patch })
  }

  if (edits.length === 0) {
    return { ok: true, rawText }
  }

  const prevPlan = planRowIntentImport(parsed, 'run')
  const prevInvalidSet = new Set<number>(prevPlan.invalidRowNumbers)

  edits.sort((a, b) => b.startU - a.startU || b.endU - a.endU)
  let candidateText = rawText
  let lastAppliedStart = Number.POSITIVE_INFINITY
  const appliedPatches: CellReplacementPatch[] = []
  const patchedRowSet = new Set<number>()

  for (const edit of edits) {
    if (edit.endU > lastAppliedStart) {
      continue
    }
    candidateText =
      candidateText.slice(0, edit.startU) + edit.replacement + candidateText.slice(edit.endU)
    lastAppliedStart = edit.startU
    appliedPatches.push(edit.patch)
    patchedRowSet.add(edit.patch.rowNumber)
  }

  // Round-trip verification: ensure lossless parse, preserved dimensions, exact cell values,
  // and no previously valid row regressed into invalid.
  const nextEval = evaluateRawTable(candidateText, format)
  if (
    !nextEval.validInputMatch ||
    nextEval.parsed.columns.length !== parsed.columns.length ||
    nextEval.parsed.rows.length !== parsed.rows.length
  ) {
    return {
      ok: false,
      rawText,
      code: 'UNREPRESENTABLE_CELL_VALUE',
      message: '当前格式无法无损保存该单元格修改，原始文本已完整保留。',
    }
  }

  const nextPlan = planRowIntentImport(nextEval.parsed, 'run')
  if (!prevPlan.blockedByTableErrors && nextPlan.blockedByTableErrors) {
    return {
      ok: false,
      rawText,
      code: 'UNREPRESENTABLE_CELL_VALUE',
      message: '当前格式无法无损保存该单元格修改，原始文本已完整保留。',
    }
  }

  const nextInvalidSet = new Set<number>(nextPlan.invalidRowNumbers)
  for (const patch of appliedPatches) {
    const reparsedCell = nextEval.parsed.rows[patch.rowNumber - 2]?.[patch.column - 1]
    if (reparsedCell === undefined || reparsedCell.text !== patch.nextValue) {
      return {
        ok: false,
        rawText,
        code: 'UNREPRESENTABLE_CELL_VALUE',
        message: '当前格式无法无损还原该单元格值，原始文本已完整保留。',
      }
    }
    if (!prevInvalidSet.has(patch.rowNumber) && nextInvalidSet.has(patch.rowNumber)) {
      return {
        ok: false,
        rawText,
        code: 'UNREPRESENTABLE_CELL_VALUE',
        message: '该单元格修改会导致有效行失效，已拒绝写入并保留原始文本。',
      }
    }
  }

  for (const invRow of prevInvalidSet) {
    if (!patchedRowSet.has(invRow) && !nextInvalidSet.has(invRow)) {
      return {
        ok: false,
        rawText,
        code: 'UNREPRESENTABLE_CELL_VALUE',
        message: '单元格修改意外影响了未修正的无效行，已拒绝写入并保留原始文本。',
      }
    }
  }

  return { ok: true, rawText: candidateText }
}

/**
 * Applies one or more cell edits directly onto `rawText` using exact code-point spans
 * from `parsed`, leaving untouched rows (including invalid rows) and astral emoji intact.
 * Returns the original `rawText` unchanged if any patch cannot be represented losslessly.
 */
export function applyCellPatchesToRawText(
  rawText: string,
  parsed: ParsedTable,
  format: TableFormat,
  patches: readonly CellReplacementPatch[],
): string {
  const result = tryApplyCellPatchesToRawText(rawText, parsed, format, patches)
  return result.ok ? result.rawText : rawText
}

function findMarkdownSeparatorInsertOffset(rawText: string, headerEndU: number): number | null {
  const len = rawText.length
  let pos = headerEndU
  while (pos < len) {
    const code = rawText.charCodeAt(pos)
    if (code === 0x0d) {
      pos += pos + 1 < len && rawText.charCodeAt(pos + 1) === 0x0a ? 2 : 1
      break
    }
    if (code === 0x0a) {
      pos += 1
      break
    }
    pos += 1
  }
  if (pos >= len) {
    return null
  }
  let lineEnd = pos
  while (lineEnd < len) {
    const code = rawText.charCodeAt(lineEnd)
    if (code === 0x0d || code === 0x0a) {
      break
    }
    lineEnd += 1
  }
  let contentEnd = lineEnd
  while (contentEnd > pos) {
    const code = rawText.charCodeAt(contentEnd - 1)
    if (code === 0x20 || code === 0x09) {
      contentEnd -= 1
    } else {
      break
    }
  }
  if (contentEnd > pos && rawText.charCodeAt(contentEnd - 1) === 0x7c) {
    return contentEnd - 1
  }
  return lineEnd
}

/**
 * Losslessly appends new columns to the header row and valid data rows of `rawText`, while
 * inserting empty placeholder columns BEFORE excess columns on over-column invalid rows so
 * invalid rows NEVER silently become valid or absorb excess values into new common columns.
 */
export function tryAppendNewColumnsToRawText(
  rawText: string,
  parsed: ParsedTable,
  format: TableFormat,
  newHeaders: readonly string[],
  rowValuesByNumber: ReadonlyMap<number, Readonly<Record<string, string>>>,
): RawTableMutationResult {
  const colCount = parsed.columns.length
  const addedCount = newHeaders.length
  if (addedCount === 0 || colCount === 0) {
    return { ok: true, rawText }
  }

  const cpMap = buildCodePointToUtf16Map(rawText)
  const lastHeaderCell = parsed.columns[colCount - 1]
  if (lastHeaderCell === undefined) {
    return { ok: true, rawText }
  }
  const headerInsertU = cpMap[lastHeaderCell.end]
  if (headerInsertU === undefined) {
    return { ok: true, rawText }
  }

  const prevPlan = planRowIntentImport(parsed, 'run')
  const invalidRowSet = new Set<number>(prevPlan.invalidRowNumbers)

  const delimiter = format === 'csv' ? ',' : format === 'tsv' ? '\t' : '|'
  const encodeSegment = (
    values: readonly string[],
    insertPosU: number,
  ): { readonly ok: true; readonly segment: string } | { readonly ok: false; readonly message: string } => {
    const parts: string[] = []
    for (const v of values) {
      const encoded = tryEncodeCellForFormat(v, format, undefined, colCount + addedCount)
      if (!encoded.ok) {
        return { ok: false, message: encoded.message }
      }
      parts.push(`${delimiter}${encoded.encoded}`)
    }
    const prefix =
      format === 'markdown' && hasTrailingOddBackslashes(rawText, insertPosU) ? ' ' : ''
    return { ok: true, segment: prefix + parts.join('') }
  }

  type InsertOp = { readonly posU: number; readonly text: string }
  const ops: InsertOp[] = []

  const headerSeg = encodeSegment(newHeaders, headerInsertU)
  if (!headerSeg.ok) {
    return {
      ok: false,
      rawText,
      code: 'UNREPRESENTABLE_CELL_VALUE',
      message: headerSeg.message,
    }
  }
  ops.push({ posU: headerInsertU, text: headerSeg.segment })

  if (format === 'markdown') {
    const sepInsertU = findMarkdownSeparatorInsertOffset(rawText, headerInsertU)
    if (sepInsertU !== null) {
      const sepText = newHeaders.map(() => '| --- ').join('')
      ops.push({ posU: sepInsertU, text: sepText })
    }
  }

  const expectedValidAppends = new Map<number, readonly string[]>()
  const emptyPlaceholders: readonly string[] = newHeaders.map(() => '')

  for (let idx = 0; idx < parsed.rows.length; idx += 1) {
    const row = parsed.rows[idx]
    if (row === undefined) {
      continue
    }
    const rowNumber = idx + 2

    if (row.length === colCount && !invalidRowSet.has(rowNumber)) {
      const lastCell = row[colCount - 1]
      if (lastCell === undefined) {
        continue
      }
      const rowInsertU = cpMap[lastCell.end]
      if (rowInsertU === undefined) {
        continue
      }
      const rowVals = rowValuesByNumber.get(rowNumber)
      const appendedValues = newHeaders.map((header) =>
        rowVals !== undefined ? readOwnString(rowVals, header) : '',
      )
      const rowSeg = encodeSegment(appendedValues, rowInsertU)
      if (!rowSeg.ok) {
        return {
          ok: false,
          rawText,
          code: 'UNREPRESENTABLE_CELL_VALUE',
          message: rowSeg.message,
        }
      }
      ops.push({ posU: rowInsertU, text: rowSeg.segment })
      expectedValidAppends.set(rowNumber, appendedValues)
    } else if (row.length > colCount) {
      // Over-column invalid row: insert `addedCount` empty placeholders right after column
      // `colCount` (BEFORE the excess columns) so the row stays invalid and excess data is
      // NEVER silently absorbed into the newly appended common column(s).
      const anchorCell = row[colCount - 1]
      if (anchorCell === undefined) {
        continue
      }
      const rowInsertU = cpMap[anchorCell.end]
      if (rowInsertU === undefined) {
        continue
      }
      const placeholderSeg = encodeSegment(emptyPlaceholders, rowInsertU)
      if (!placeholderSeg.ok) {
        return {
          ok: false,
          rawText,
          code: 'UNREPRESENTABLE_CELL_VALUE',
          message: placeholderSeg.message,
        }
      }
      ops.push({ posU: rowInsertU, text: placeholderSeg.segment })
    }
    // Under-column invalid rows (row.length < colCount) and same-column invalid rows
    // (row.length === colCount && invalidRowSet.has(rowNumber)) are intentionally left untouched
    // so they remain invalid and never receive common values.
  }

  ops.sort((a, b) => b.posU - a.posU)
  let candidateText = rawText
  for (const op of ops) {
    candidateText = candidateText.slice(0, op.posU) + op.text + candidateText.slice(op.posU)
  }

  // Post-reparse invariant verification:
  // 1. Input consistency & exact column/row counts
  // 2. Every previously invalid row MUST remain invalid
  // 3. Every new header and valid-row appended value MUST round-trip losslessly
  // 4. Every over-column invalid row keeps empty placeholders & its excess columns intact
  const nextEval = evaluateRawTable(candidateText, format)
  if (
    !nextEval.validInputMatch ||
    nextEval.parsed.columns.length !== colCount + addedCount ||
    nextEval.parsed.rows.length !== parsed.rows.length
  ) {
    return {
      ok: false,
      rawText,
      code: 'UNREPRESENTABLE_CELL_VALUE',
      message: '当前表格格式无法无损新增共同条件列，原始文本已完整保留。',
    }
  }

  for (let j = 0; j < addedCount; j += 1) {
    const headerCol = nextEval.parsed.columns[colCount + j]
    const expectedHeader = newHeaders[j]
    if (
      headerCol === undefined ||
      expectedHeader === undefined ||
      normalizeHeaderKey(headerCol.text) !== normalizeHeaderKey(expectedHeader)
    ) {
      return {
        ok: false,
        rawText,
        code: 'UNREPRESENTABLE_CELL_VALUE',
        message: '新增共同条件表头无法无损解析，原始文本已完整保留。',
      }
    }
  }

  const nextPlan = planRowIntentImport(nextEval.parsed, 'run')
  if (!prevPlan.blockedByTableErrors && nextPlan.blockedByTableErrors) {
    return {
      ok: false,
      rawText,
      code: 'UNREPRESENTABLE_CELL_VALUE',
      message: '新增共同条件列后出现表头或结构错误，原始文本已完整保留。',
    }
  }

  const nextInvalidSet = new Set<number>(nextPlan.invalidRowNumbers)
  for (const invRow of invalidRowSet) {
    if (!nextInvalidSet.has(invRow)) {
      return {
        ok: false,
        rawText,
        code: 'UNREPRESENTABLE_CELL_VALUE',
        message: '新增共同条件列不得将原错误行变为合法行，已拒绝修改并保留原始文本。',
      }
    }
  }

  for (const [rowNumber, appendedValues] of expectedValidAppends) {
    if (nextInvalidSet.has(rowNumber)) {
      return {
        ok: false,
        rawText,
        code: 'UNREPRESENTABLE_CELL_VALUE',
        message: '新增共同条件列导致有效行失效，已拒绝修改并保留原始文本。',
      }
    }
    const nextRow = nextEval.parsed.rows[rowNumber - 2]
    if (nextRow === undefined || nextRow.length !== colCount + addedCount) {
      return {
        ok: false,
        rawText,
        code: 'UNREPRESENTABLE_CELL_VALUE',
        message: '新增共同条件列后有效行列数异常，原始文本已完整保留。',
      }
    }
    for (let j = 0; j < addedCount; j += 1) {
      if (nextRow[colCount + j]?.text !== appendedValues[j]) {
        return {
          ok: false,
          rawText,
          code: 'UNREPRESENTABLE_CELL_VALUE',
          message: '新增共同条件列的值无法无损还原，原始文本已完整保留。',
        }
      }
    }
  }

  for (let idx = 0; idx < parsed.rows.length; idx += 1) {
    const prevRow = parsed.rows[idx]
    if (prevRow === undefined || prevRow.length <= colCount) {
      continue
    }
    const nextRow = nextEval.parsed.rows[idx]
    if (nextRow === undefined || nextRow.length !== prevRow.length + addedCount) {
      return {
        ok: false,
        rawText,
        code: 'UNREPRESENTABLE_CELL_VALUE',
        message: '新增共同条件列未能保留超列错误行的多余数据，原始文本已完整保留。',
      }
    }
    for (let j = 0; j < addedCount; j += 1) {
      if (nextRow[colCount + j]?.text !== '') {
        return {
          ok: false,
          rawText,
          code: 'UNREPRESENTABLE_CELL_VALUE',
          message: '新增共同条件列未能隔离超列错误行的多余数据，原始文本已完整保留。',
        }
      }
    }
    for (let m = colCount; m < prevRow.length; m += 1) {
      if (nextRow[m + addedCount]?.text !== prevRow[m]?.text) {
        return {
          ok: false,
          rawText,
          code: 'UNREPRESENTABLE_CELL_VALUE',
          message: '新增共同条件列改变了超列错误行的多余单元格内容，原始文本已完整保留。',
        }
      }
    }
  }

  return { ok: true, rawText: candidateText }
}

/**
 * Appends new columns to the header row and valid data rows of `rawText` when the user
 * applies common values for shared fields that were not yet present as columns.
 * Returns the original `rawText` unchanged if lossless/invalid-row invariants fail.
 */
export function appendNewColumnsToRawText(
  rawText: string,
  parsed: ParsedTable,
  format: TableFormat,
  newHeaders: readonly string[],
  rowValuesByNumber: ReadonlyMap<number, Readonly<Record<string, string>>>,
): string {
  const result = tryAppendNewColumnsToRawText(
    rawText,
    parsed,
    format,
    newHeaders,
    rowValuesByNumber,
  )
  return result.ok ? result.rawText : rawText
}

function getRowUtf16Bounds(
  rawText: string,
  parsed: ParsedTable,
  format: TableFormat,
  rowNumber: number,
): { readonly startU: number; readonly endU: number } | null {
  const row = parsed.rows[rowNumber - 2]
  if (row === undefined || row.length === 0) {
    return null
  }
  const firstCell = row[0]
  const lastCell = row[row.length - 1]
  if (firstCell === undefined || lastCell === undefined) {
    return null
  }

  const cpMap = buildCodePointToUtf16Map(rawText)
  let startU = cpMap[firstCell.start]
  let endU = cpMap[lastCell.end]
  if (startU === undefined || endU === undefined || startU > endU) {
    return null
  }

  if (format === 'markdown') {
    while (startU > 0) {
      const prev = rawText.charCodeAt(startU - 1)
      if (prev === 0x0a || prev === 0x0d) {
        break
      }
      startU -= 1
    }
    while (endU < rawText.length) {
      const cur = rawText.charCodeAt(endU)
      if (cur === 0x0a || cur === 0x0d) {
        break
      }
      endU += 1
    }
  }

  return { startU, endU }
}

export function extractRowRawLine(
  rawText: string,
  parsed: ParsedTable,
  format: TableFormat,
  rowNumber: number,
): string {
  const bounds = getRowUtf16Bounds(rawText, parsed, format, rowNumber)
  if (bounds === null) {
    return ''
  }
  return rawText.slice(bounds.startU, bounds.endU)
}

export type ReplacedRowLineResult = {
  readonly nextRawText: string
  readonly startU: number
  readonly expectedEndU: number
  readonly cleanedLine: string
}

/**
 * Replaces ONLY the single logical row line in `rawText` and returns exact UTF-16
 * slice bounds computed in a single O(N) pass, leaving every other row untouched.
 */
export function replaceRowRawLineWithBounds(
  rawText: string,
  parsed: ParsedTable,
  format: TableFormat,
  rowNumber: number,
  replacementLine: string,
): ReplacedRowLineResult | null {
  const bounds = getRowUtf16Bounds(rawText, parsed, format, rowNumber)
  if (bounds === null) {
    return null
  }
  const cleanedLine = replacementLine.replace(/[\r\n]+$/g, '')
  const nextRawText = rawText.slice(0, bounds.startU) + cleanedLine + rawText.slice(bounds.endU)
  return {
    nextRawText,
    startU: bounds.startU,
    expectedEndU: bounds.startU + cleanedLine.length,
    cleanedLine,
  }
}

/**
 * Replaces ONLY the single logical row line in `rawText`, leaving every other row
 * completely untouched.
 */
export function replaceRowRawLine(
  rawText: string,
  parsed: ParsedTable,
  format: TableFormat,
  rowNumber: number,
  replacementLine: string,
): string {
  const replaced = replaceRowRawLineWithBounds(rawText, parsed, format, rowNumber, replacementLine)
  return replaced === null ? rawText : replaced.nextRawText
}

/**
 * Verifies that a single-row repair kept the edited draft strictly within the target
 * logical row boundary across CSV / TSV / Markdown without swallowing or shifting
 * neighboring rows, mutating headers, or introducing issues on non-target rows.
 * Uses only one O(N) offset lookup for `rowNumber` (never rebuilds offset maps per row).
 */
export function isSingleRowRepairBoundaryPreserved(
  prevParsed: ParsedTable,
  nextRawText: string,
  nextEval: EvaluatedTableDraft,
  format: TableFormat,
  rowNumber: number,
  expectedStartU: number,
  expectedEndU: number,
  cleanedDraftLine: string,
): boolean {
  if (!nextEval.validInputMatch) {
    return false
  }
  const nextParsed = nextEval.parsed
  if (
    nextParsed.rows.length !== prevParsed.rows.length ||
    nextParsed.columns.length !== prevParsed.columns.length
  ) {
    return false
  }

  const nextBounds = getRowUtf16Bounds(nextRawText, nextParsed, format, rowNumber)
  if (
    nextBounds === null ||
    nextBounds.startU !== expectedStartU ||
    nextBounds.endU !== expectedEndU ||
    nextRawText.slice(nextBounds.startU, nextBounds.endU) !== cleanedDraftLine
  ) {
    return false
  }

  for (let c = 0; c < prevParsed.columns.length; c += 1) {
    const prevCol = prevParsed.columns[c]
    const nextCol = nextParsed.columns[c]
    if (
      prevCol === undefined ||
      nextCol === undefined ||
      prevCol.raw !== nextCol.raw ||
      prevCol.text !== nextCol.text
    ) {
      return false
    }
  }

  const targetIdx = rowNumber - 2
  for (let idx = 0; idx < prevParsed.rows.length; idx += 1) {
    if (idx === targetIdx) {
      continue
    }
    const prevRow = prevParsed.rows[idx]
    const nextRow = nextParsed.rows[idx]
    if (prevRow === undefined || nextRow === undefined || prevRow.length !== nextRow.length) {
      return false
    }
    for (let c = 0; c < prevRow.length; c += 1) {
      const prevCell = prevRow[c]
      const nextCell = nextRow[c]
      if (
        prevCell === undefined ||
        nextCell === undefined ||
        prevCell.raw !== nextCell.raw ||
        prevCell.text !== nextCell.text
      ) {
        return false
      }
    }
  }

  const prevNonTargetIssues = prevParsed.issues.filter((issue) => issue.row !== rowNumber)
  const nextNonTargetIssues = nextParsed.issues.filter((issue) => issue.row !== rowNumber)
  if (prevNonTargetIssues.length !== nextNonTargetIssues.length) {
    return false
  }
  for (let i = 0; i < prevNonTargetIssues.length; i += 1) {
    const prevIssue = prevNonTargetIssues[i]
    const nextIssue = nextNonTargetIssues[i]
    if (
      prevIssue === undefined ||
      nextIssue === undefined ||
      prevIssue.row !== nextIssue.row ||
      prevIssue.column !== nextIssue.column ||
      prevIssue.code !== nextIssue.code ||
      prevIssue.severity !== nextIssue.severity
    ) {
      return false
    }
  }

  return true
}

export function resolveCommonHeaders(
  parsed: ParsedTable,
  explicitHeaders?: readonly string[] | undefined,
  suggestedHeaders?: readonly string[] | undefined,
): readonly string[] {
  const dedupe = (list: readonly string[]): string[] => {
    const seen = new Set<string>()
    const result: string[] = []
    for (const raw of list) {
      const key = normalizeHeaderKey(raw)
      if (key === '' || seen.has(key)) {
        continue
      }
      seen.add(key)
      result.push(key)
    }
    return result
  }

  if (explicitHeaders !== undefined && explicitHeaders.length > 0) {
    return dedupe(explicitHeaders)
  }
  if (suggestedHeaders !== undefined && suggestedHeaders.length > 0) {
    return dedupe(suggestedHeaders)
  }

  const parsedHeaders = dedupe(parsed.columns.map((col) => col.text))
  const defaultSet = new Set(DEFAULT_COMMON_HEADERS.map((h) => normalizeHeaderKey(h)))
  const overlapsDefault = parsedHeaders.some((h) => defaultSet.has(h))
  if (overlapsDefault || parsedHeaders.length === 0) {
    return DEFAULT_COMMON_HEADERS
  }
  return parsedHeaders.slice(0, 12)
}

export type CommonPreviewResult = {
  readonly preview: CommonBatchPreview
  readonly explicitClearCellCount: number
  readonly setCellCount: number
}

const EMPTY_COMMON_PREVIEW: CommonPreviewResult = {
  preview: {
    affectedRowNumbers: [],
    preservedExceptionRowNumbers: [],
    cells: [],
  },
  explicitClearCellCount: 0,
  setCellCount: 0,
}

/**
 * Computes live AC11 common-value batch preview safely over uncommitted valid rows.
 * Deduplicates headers defensively so malformed tables never throw from `previewCommonValueBatch`.
 */
export function computeCommonBatchPreview(
  parsed: ParsedTable,
  plan: RowIntentImportPlan,
  committedRowNumbers: ReadonlySet<number>,
  exceptions: ReadonlySet<string>,
  explicitClears: ReadonlySet<string>,
  commonHeaders: readonly string[],
  commonValues: Readonly<Record<string, string>>,
  commonClearHeaders: ReadonlySet<string>,
  overrideExceptions: boolean,
): CommonPreviewResult {
  if (plan.blockedByTableErrors || parsed.columns.length === 0) {
    return EMPTY_COMMON_PREVIEW
  }

  // Map normalized header -> first column index (0-based)
  const colIndexByHeader = new Map<string, number>()
  for (let idx = 0; idx < parsed.columns.length; idx += 1) {
    const col = parsed.columns[idx]
    if (col === undefined) continue
    const key = normalizeHeaderKey(col.text)
    if (key !== '' && !colIndexByHeader.has(key)) {
      colIndexByHeader.set(key, idx)
    }
  }

  const inputRows: CommonBatchInputRow[] = []
  for (const plannedRow of plan.rows) {
    if (!plannedRow.valid || committedRowNumbers.has(plannedRow.rowNumber)) {
      continue
    }
    const rawRow = parsed.rows[plannedRow.rowNumber - 2]
    if (rawRow === undefined) continue

    const values: Record<string, string | null> = createNullRecord<string | null>()
    const rowExceptions: string[] = []
    for (const header of commonHeaders) {
      const normalized = normalizeHeaderKey(header)
      if (normalized === '') continue
      const colIdx = colIndexByHeader.get(normalized)
      const cell: TableCell | undefined = colIdx !== undefined ? rawRow[colIdx] : undefined
      const isExplicitlyCleared =
        colIdx !== undefined &&
        explicitClears.has(cellCoordKey(plannedRow.rowNumber, colIdx + 1))

      if (isExplicitlyCleared || cell === undefined || cell.blank) {
        values[normalized] = null
      } else {
        values[normalized] = cell.text
      }

      if (exceptions.has(rowExceptionKey(plannedRow.rowNumber, normalized))) {
        rowExceptions.push(normalized)
      }
    }

    inputRows.push({
      rowNumber: plannedRow.rowNumber,
      values,
      exceptionHeaders: rowExceptions,
    })
  }

  if (inputRows.length === 0) {
    return EMPTY_COMMON_PREVIEW
  }

  const normalizedCommonValues: Record<string, string> = createNullRecord<string>()
  const normalizedClearHeaders: string[] = []
  for (const header of commonHeaders) {
    const normalized = normalizeHeaderKey(header)
    if (normalized === '') continue
    normalizedCommonValues[normalized] = readOwnString(commonValues, normalized)
    if (commonClearHeaders.has(normalized)) {
      normalizedClearHeaders.push(normalized)
    }
  }

  const preview = previewCommonValueBatch(inputRows, normalizedCommonValues, {
    explicitClearHeaders: normalizedClearHeaders,
    overrideExceptions,
  })

  let explicitClearCellCount = 0
  let setCellCount = 0
  for (const cell of preview.cells) {
    if (cell.action === 'clear') {
      explicitClearCellCount += 1
    } else if (cell.action === 'set') {
      setCellCount += 1
    }
  }

  return {
    preview,
    explicitClearCellCount,
    setCellCount,
  }
}

export type BuiltBatchCommitPlan = {
  readonly submittableRowNumbers: readonly number[]
  readonly submittablePlan: RowIntentImportPlan
  readonly rows: readonly BatchCommitRowPayload[]
  readonly explicitClears: readonly CellCoordinate[]
  readonly confirmExecutionRowNumbers?: readonly number[]
  readonly fingerprint: string
}

/**
 * Builds the deterministic valid-only commit plan & idempotency fingerprint.
 * Never admits invalid rows or already-committed rows.
 */
export function buildBatchCommitPlan(
  parsed: ParsedTable,
  rowKind: RowKind,
  selectedRowNumbers: ReadonlySet<number>,
  committedRowNumbers: ReadonlySet<number>,
  exceptions: ReadonlySet<string>,
  explicitClears: ReadonlySet<string>,
  plannedToExecutionMode: boolean,
  confirmedExecRows: ReadonlySet<number>,
  precomputedPlan?: RowIntentImportPlan,
  readingContinuation = false,
): BuiltBatchCommitPlan {
  const basePlan =
    precomputedPlan ??
    planRowIntentImport(parsed, rowKind, {
      selectedRowNumbers,
      explicitClears,
    })

  const submittableRowNumbers: number[] = []
  for (const row of basePlan.rows) {
    if (row.valid && row.selected && !committedRowNumbers.has(row.rowNumber)) {
      submittableRowNumbers.push(row.rowNumber)
    }
  }
  submittableRowNumbers.sort((a, b) => a - b)

  const submittableSet = new Set(submittableRowNumbers)
  const scopedExplicitClears: CellCoordinate[] = []
  for (const key of explicitClears) {
    const sep = key.indexOf(':')
    if (sep <= 0) continue
    const row = Number(key.slice(0, sep))
    const column = Number(key.slice(sep + 1))
    if (
      Number.isInteger(row) &&
      Number.isInteger(column) &&
      row >= 2 &&
      column >= 1 &&
      submittableSet.has(row)
    ) {
      scopedExplicitClears.push({ row, column })
    }
  }
  scopedExplicitClears.sort((a, b) => a.row - b.row || a.column - b.column)

  const selectedValidRows = submittableRowNumbers.length
  const skippedInvalidRows = basePlan.invalidRowNumbers.length
  const continueExistingReadingRun =
    readingContinuation === true && rowKind === 'reading' && committedRowNumbers.size > 0
  const addedRuns =
    rowKind === 'run'
      ? selectedValidRows
      : rowKind === 'reading'
        ? selectedValidRows > 0 && !continueExistingReadingRun
          ? 1
          : 0
        : 0
  const addedSamples = rowKind === 'sample' ? selectedValidRows : 0
  const addedReadings = rowKind === 'reading' ? selectedValidRows : 0

  const submittableRows = basePlan.rows.map((row) => {
    const nextSelected = row.valid && submittableSet.has(row.rowNumber)
    return nextSelected === row.selected ? row : { ...row, selected: nextSelected }
  })

  const submittablePlan: RowIntentImportPlan = {
    rowKind,
    blockedByTableErrors: basePlan.blockedByTableErrors,
    tableErrors: basePlan.tableErrors,
    rows: submittableRows,
    validRowNumbers: basePlan.validRowNumbers,
    invalidRowNumbers: basePlan.invalidRowNumbers,
    counts: {
      totalDataRows: basePlan.counts.totalDataRows,
      validRows: basePlan.counts.validRows,
      invalidRows: basePlan.counts.invalidRows,
      selectedValidRows,
      skippedInvalidRows,
      addedRuns,
      addedSamples,
      addedReadings,
    },
  }

  const rows: BatchCommitRowPayload[] = []
  for (const plannedRow of submittableRows) {
    if (!plannedRow.valid || !plannedRow.selected) {
      continue
    }
    const cells: BatchCommitCellPayload[] = plannedRow.operations.map((op) => ({
      row: op.row,
      column: op.column,
      header: op.header,
      action: op.action,
      value: op.value,
      isException: exceptions.has(rowExceptionKey(op.row, op.header)),
      raw: op.raw,
      text: op.text,
    }))
    rows.push({
      rowNumber: plannedRow.rowNumber,
      cells,
    })
  }

  const confirmedList = plannedToExecutionMode
    ? submittableRowNumbers.filter((n) => confirmedExecRows.has(n))
    : undefined

  const fingerprint = JSON.stringify({
    rowKind,
    selectedRowNumbers: submittableRowNumbers,
    rows,
    expectedCounts: submittablePlan.counts,
    invalidRowNumbers: submittablePlan.invalidRowNumbers,
    explicitClears: scopedExplicitClears,
    plannedToExecutionMode,
    confirmExecutionRowNumbers: confirmedList ?? null,
  })

  return {
    submittableRowNumbers,
    submittablePlan,
    rows,
    explicitClears: scopedExplicitClears,
    ...(confirmedList !== undefined ? { confirmExecutionRowNumbers: confirmedList } : {}),
    fingerprint,
  }
}

export type CommittedBatchAnchor = {
  readonly format: TableFormat
  readonly headers: readonly string[]
  readonly rowsByNumber: ReadonlyMap<number, readonly string[]>
}

/**
 * Computes a deterministic JSON content signature for a data row's exact headers,
 * cell texts, and per-cell explicit-clear flags. Returns `null` if the row does not
 * exist or its column count does not match `parsed.columns`.
 */
export function computeBatchRowContentSignature(
  parsed: ParsedTable,
  rowNumber: number,
  explicitClears: ReadonlySet<string>,
): string | null {
  if (!Number.isInteger(rowNumber) || rowNumber < 2 || parsed.columns.length === 0) {
    return null
  }
  const row = parsed.rows[rowNumber - 2]
  if (row === undefined || row.length !== parsed.columns.length) {
    return null
  }
  const headers = parsed.columns.map((col) => col.text)
  const cells = row.map((cell, colIdx) => ({
    text: cell.text,
    cleared: explicitClears.has(cellCoordKey(rowNumber, colIdx + 1)),
  }))
  return JSON.stringify({ headers, cells })
}

/**
 * Determines whether an updated raw table preserves all previously committed rows
 * verbatim (same headers, valid input consistency, every committed row still valid
 * at the same row number with identical cell texts), distinguishing in-batch repair
 * from starting a new batch.
 */
export function doesParsedTablePreserveCommittedRows(
  parsed: ParsedTable,
  validInputMatch: boolean,
  anchor: CommittedBatchAnchor,
): boolean {
  if (!validInputMatch) {
    return false
  }
  if (parsed.columns.length !== anchor.headers.length) {
    return false
  }
  for (let colIdx = 0; colIdx < anchor.headers.length; colIdx += 1) {
    const col = parsed.columns[colIdx]
    if (col === undefined || normalizeHeaderKey(col.text) !== anchor.headers[colIdx]) {
      return false
    }
  }
  const checkPlan = planRowIntentImport(parsed, 'run')
  if (checkPlan.blockedByTableErrors) {
    return false
  }
  const validRowSet = new Set<number>(checkPlan.validRowNumbers)
  for (const [rowNum, expectedCells] of anchor.rowsByNumber) {
    if (!validRowSet.has(rowNum)) {
      return false
    }
    const row = parsed.rows[rowNum - 2]
    if (row === undefined || row.length !== expectedCells.length) {
      return false
    }
    for (let colIdx = 0; colIdx < expectedCells.length; colIdx += 1) {
      const cell = row[colIdx]
      if (cell === undefined || cell.text !== expectedCells[colIdx]) {
        return false
      }
    }
  }
  return true
}
