import type { TableIssue } from '../../contracts/table.ts'

export type ForbiddenTextReason = 'nul' | 'lone-surrogate' | 'control-char' | 'bidi-control'

export type LimitKind =
  | 'bytes'
  | 'code-points'
  | 'columns'
  | 'rows'
  | 'cell-code-points'
  | 'total-cells'

const SPACE_SEPARATOR_CHAR_RE = /^\p{Zs}$/u

const PURE_NEGATIVE_NUMERIC_RE =
  /^[-\u2212](?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/

// Supports compact symbols like `-80°C`, `-25%`, `-0.5‰`, `-45°` as well as spaced
// standalone `%`/`‰` (`-25 %`, `−0.5 ‰`) and spaced scientific compound units like
// `-1.40 V`, `−80 °C`, `-5 °C/min`, `-1.5 mV/s`, `-1.40 mV·s^-1`, `-1.40 mV·s⁻¹`,
// `-1.40 mA·cm⁻²`, `-100 Ω`, `-1.40 kJ/mol`, and SI thin-space `-1.40\u2009V`.
// Disjoint LL(1) token/separator grammar prevents catastrophic backtracking,
// disallows `%`/`‰` inside compound or exponentiated units (`%/A1`, `%^2`, `%²`),
// rejects raw digits glued onto letters (`V/A1`, `A1/B1`), allows at most one `/`,
// and rejects malformed operator chains like `A^^2`, `A..B`, `A/-1`, `A-/B`, or `A1-B1`.
const NEGATIVE_COMPACT_UNIT_RE =
  /^[-\u2212](?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?(?:°[CF]?|[℃℉%‰])$/u

const NEGATIVE_SPACED_UNIT_RE =
  /^[-\u2212](?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?[ \u00A0\u2009]+(?:[%‰]|[A-Za-z°℃℉ΩΩμµ]+(?:\^-?[1-9]\d{0,2}|⁻?[¹²³⁴⁵⁶⁷⁸⁹][⁰¹²³⁴⁵⁶⁷⁸⁹]{0,2})?(?:·[A-Za-z°℃℉ΩΩμµ]+(?:\^-?[1-9]\d{0,2}|⁻?[¹²³⁴⁵⁶⁷⁸⁹][⁰¹²³⁴⁵⁶⁷⁸⁹]{0,2})?)*(?:\/[A-Za-z°℃℉ΩΩμµ]+(?:\^-?[1-9]\d{0,2}|⁻?[¹²³⁴⁵⁶⁷⁸⁹][⁰¹²³⁴⁵⁶⁷⁸⁹]{0,2})?(?:·[A-Za-z°℃℉ΩΩμµ]+(?:\^-?[1-9]\d{0,2}|⁻?[¹²³⁴⁵⁶⁷⁸⁹][⁰¹²³⁴⁵⁶⁷⁸⁹]{0,2})?)*)?)$/u

// Note: `-` is placed at the end of the character class so it is literal (not a range).
const FORMULA_PREFIX_RE = /^[\p{Z}\p{Cc}\p{Cf}]*[=+@\u2212-]/u
const LEADING_LINE_TAB_RE = /^[\p{Z}\p{Cf}]*[\t\r\n]/u

function isOrdinarySpaceChar(text: string, index: number): boolean {
  const code = text.charCodeAt(index)
  if (code === 0x20 || code === 0xa0) {
    return true
  }
  if (code < 0x1680) {
    return false
  }
  return SPACE_SEPARATOR_CHAR_RE.test(text[index] ?? '')
}

/**
 * Detects forbidden characters in table text:
 * - NUL (U+0000)
 * - Unpaired UTF-16 surrogates (U+D800..U+DFFF)
 * - Forbidden C0/DEL/C1 control characters (0x01..0x08, 0x0B, 0x0C, 0x0E..0x1F,
 *   0x7F, 0x80..0x9F), while allowing TAB (0x09), LF (0x0A), and CR (0x0D)
 * - BiDi embedding/override/isolate controls (U+202A..U+202E, U+2066..U+2069)
 */
export function detectForbiddenTextReason(text: string): ForbiddenTextReason | null {
  const len = text.length
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i)
    if (code === 0x0000) {
      return 'nul'
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < len) {
        const next = text.charCodeAt(i + 1)
        if (next >= 0xdc00 && next <= 0xdfff) {
          i += 1
          continue
        }
      }
      return 'lone-surrogate'
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return 'lone-surrogate'
    }
    if (
      (code >= 0x0001 && code <= 0x0008) ||
      code === 0x000b ||
      code === 0x000c ||
      (code >= 0x000e && code <= 0x001f) ||
      (code >= 0x007f && code <= 0x009f)
    ) {
      return 'control-char'
    }
    if (
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return 'bidi-control'
    }
  }
  return null
}

/**
 * Canonical header comparison key matching `contracts/csv.ts`.
 */
export function normalizeHeaderKey(headerText: string): string {
  return headerText.trim().normalize('NFC')
}

/**
 * Recognizes legitimate negative numeric values (ASCII `-` or Unicode minus `−` U+2212)
 * and negative measurements with safe scientific units in strict O(N) time with zero
 * regex backtracking, rejecting leading/trailing control/format characters, fullwidth
 * minus, and formula operators.
 */
export function isLegalNegativeNumericText(text: string): boolean {
  const len = text.length
  if (len === 0) {
    return false
  }
  let start = 0
  while (start < len && isOrdinarySpaceChar(text, start)) {
    start += 1
  }
  if (start >= len) {
    return false
  }
  const firstCode = text.charCodeAt(start)
  if (firstCode !== 0x2d && firstCode !== 0x2212) {
    return false
  }
  let end = len
  while (end > start && isOrdinarySpaceChar(text, end - 1)) {
    end -= 1
  }
  const trimmed = start === 0 && end === len ? text : text.slice(start, end)
  return (
    PURE_NEGATIVE_NUMERIC_RE.test(trimmed) ||
    NEGATIVE_COMPACT_UNIT_RE.test(trimmed) ||
    NEGATIVE_SPACED_UNIT_RE.test(trimmed)
  )
}

/**
 * Flags spreadsheet formula-injection prefixes (under NFKC compatibility folding)
 * while exempting legal negative numeric literals and measurements.
 */
export function isFormulaLikeText(text: string): boolean {
  if (text.length === 0) {
    return false
  }
  const first = text.charCodeAt(0)
  if (
    first >= 0x21 &&
    first <= 0x7e &&
    first !== 0x3d &&
    first !== 0x2b &&
    first !== 0x40 &&
    first !== 0x2d
  ) {
    return false
  }
  if (isLegalNegativeNumericText(text)) {
    return false
  }
  const nfkc = text.normalize('NFKC')
  return FORMULA_PREFIX_RE.test(nfkc) || LEADING_LINE_TAB_RE.test(nfkc)
}

export function createTableIssue(
  row: number,
  column: number,
  code: TableIssue['code'],
  severity: TableIssue['severity'],
  message: string,
): TableIssue {
  return { row, column, code, severity, message }
}

export function formatEmptyMessage(): string {
  return '表格内容为空'
}

export function formatLimitMessage(kind?: LimitKind): string {
  switch (kind) {
    case 'bytes':
      return '表格大小超出最大字节限制'
    case 'code-points':
      return '表格长度超出最大字符数限制'
    case 'columns':
      return '表格列数超出最大限制'
    case 'rows':
      return '表格行数超出最大限制'
    case 'cell-code-points':
      return '单元格长度超出最大字符数限制'
    case 'total-cells':
      return '表格单元格总数超出最大限制'
    default:
      return '超出解析限制'
  }
}

export function formatMissingHeaderMessage(row: number, column: number): string {
  return `第 ${row} 行第 ${column} 列表头为空`
}

export function formatDuplicateHeaderMessage(
  row: number,
  column: number,
  firstColumn?: number,
): string {
  if (firstColumn !== undefined) {
    return `第 ${row} 行第 ${column} 列表头与第 ${firstColumn} 列重复`
  }
  return `第 ${row} 行第 ${column} 列表头重复`
}

export function formatInvalidQuoteMessage(row: number, column: number): string {
  return `第 ${row} 行第 ${column} 列引号格式无效`
}

export function formatInvalidSeparatorMessage(row: number, column: number): string {
  return `第 ${row} 行第 ${column} 列分隔行格式无效`
}

export function formatInteriorBlankSeparatorMessage(row: number): string {
  return `第 ${row} 行前存在空行，中断了 Markdown 表格结构`
}

export function formatMissingPipeRowMessage(row: number): string {
  return `第 ${row} 行缺少 Markdown 表格竖线分隔符`
}

export function formatColumnCountMessage(
  row: number,
  column: number,
  actualColumns: number,
  expectedColumns: number,
): string {
  if (actualColumns < expectedColumns) {
    return `第 ${row} 行缺第 ${column} 列（当前 ${actualColumns} 列，期望 ${expectedColumns} 列）`
  }
  return `第 ${row} 行超出表头列数，位于第 ${column} 列（当前 ${actualColumns} 列，期望 ${expectedColumns} 列）`
}

export function formatInvalidTextMessage(
  row: number,
  column: number,
  reason?: ForbiddenTextReason,
): string {
  switch (reason) {
    case 'nul':
      return `第 ${row} 行第 ${column} 列包含非法 NUL 字符`
    case 'lone-surrogate':
      return `第 ${row} 行第 ${column} 列包含孤立代理项字符`
    case 'control-char':
      return `第 ${row} 行第 ${column} 列包含非法控制字符`
    case 'bidi-control':
      return `第 ${row} 行第 ${column} 列包含双向控制字符`
    default:
      return `第 ${row} 行第 ${column} 列包含不支持的文本或格式`
  }
}

export function formatFormulaLikeMessage(row: number, column: number): string {
  return `第 ${row} 行第 ${column} 列内容疑似公式前缀，请确认是否按纯文本导入`
}
