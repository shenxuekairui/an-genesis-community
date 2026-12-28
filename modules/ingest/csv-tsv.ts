import type { TableCell, TableIssue } from '../../contracts/table.ts'
import {
  createTableIssue,
  formatInvalidQuoteMessage,
  formatLimitMessage,
  type LimitKind,
} from './diagnostics.ts'
import { stepCodePoint, type TableParseLimits } from './limits.ts'

export interface ScanTableResult {
  readonly columns: TableCell[]
  readonly rows: TableCell[][]
  readonly issues: TableIssue[]
  readonly limited: boolean
}

function createLimitScanResult(kind: LimitKind): ScanTableResult {
  return {
    columns: [],
    rows: [],
    issues: [createTableIssue(1, 1, 'limit', 'error', formatLimitMessage(kind))],
    limited: true,
  }
}

/**
 * Single-pass O(N) zero-char-array RFC-4180 scanner for CSV (',') and TSV ('\t')
 * streaming directly over UTF-16 indices while tracking exact half-open Unicode
 * code-point offsets and preserving exact cell spaces.
 */
export function scanDelimitedTable(
  text: string,
  delimiter: ',' | '\t',
  limits: TableParseLimits,
): ScanTableResult {
  const delimCode = delimiter.charCodeAt(0)
  const len = text.length
  let u = len > 0 && text.charCodeAt(0) === 0xfeff ? 1 : 0
  let cp = u

  // Precompute where trailing EOF line-break-only lines begin in O(trailing newlines),
  // so outer row iteration skips trailing empty lines in O(1) without truncating
  // newlines inside unclosed quoted fields.
  let trailingLineBreakStartU = len
  while (trailingLineBreakStartU > u) {
    const prev = text.charCodeAt(trailingLineBreakStartU - 1)
    if (prev === 0x0a || prev === 0x0d) {
      trailingLineBreakStartU -= 1
    } else {
      break
    }
  }

  let columns: TableCell[] | null = null
  const rows: TableCell[][] = []
  const issues: TableIssue[] = []
  let totalCells = 0

  while (u < trailingLineBreakStartU) {
    const isHeader = columns === null
    const rowNumber = isHeader ? 1 : rows.length + 2
    if (!isHeader && rows.length >= limits.maxRows) {
      return createLimitScanResult('rows')
    }

    const rowCells: TableCell[] = []
    let colNumber = 0

    while (true) {
      colNumber += 1
      if (colNumber > limits.maxColumns) {
        return createLimitScanResult('columns')
      }
      totalCells += 1
      if (totalCells > limits.maxTotalCells) {
        return createLimitScanResult('total-cells')
      }

      const fieldStartU = u
      const fieldStartCp = cp
      let hasInvalidQuote = false
      let cellText: string

      if (u < len && text.charCodeAt(u) === 0x22) {
        u += 1
        cp += 1
        if (cp - fieldStartCp > limits.maxCellCodePoints) {
          return createLimitScanResult('cell-code-points')
        }

        let segStartU = u
        let decodedParts: string[] | null = null
        let closed = false
        let closingQuoteU = u

        while (u < len) {
          const code = text.charCodeAt(u)
          if (code === 0x22) {
            if (u + 1 < len && text.charCodeAt(u + 1) === 0x22) {
              // Escaped quote `""` -> slice [segStartU, u + 1) includes one decoded `"`
              if (decodedParts === null) {
                decodedParts = [text.slice(segStartU, u + 1)]
              } else {
                decodedParts.push(text.slice(segStartU, u + 1))
              }
              u += 2
              cp += 2
              segStartU = u
              if (cp - fieldStartCp > limits.maxCellCodePoints) {
                return createLimitScanResult('cell-code-points')
              }
            } else {
              closingQuoteU = u
              u += 1
              cp += 1
              if (cp - fieldStartCp > limits.maxCellCodePoints) {
                return createLimitScanResult('cell-code-points')
              }
              closed = true
              break
            }
          } else {
            const step = stepCodePoint(text, u)
            u += step
            cp += 1
            if (cp - fieldStartCp > limits.maxCellCodePoints) {
              return createLimitScanResult('cell-code-points')
            }
          }
        }

        if (!closed) {
          hasInvalidQuote = true
          if (decodedParts === null) {
            cellText = text.slice(segStartU, u)
          } else {
            if (u > segStartU) {
              decodedParts.push(text.slice(segStartU, u))
            }
            cellText = decodedParts.join('')
          }
        } else {
          let tailStartU = u
          let hasTail = false
          if (u < len) {
            const nextCode = text.charCodeAt(u)
            if (nextCode !== delimCode && nextCode !== 0x0d && nextCode !== 0x0a) {
              hasInvalidQuote = true
              hasTail = true
              tailStartU = u
              while (u < len) {
                const extraCode = text.charCodeAt(u)
                if (extraCode === delimCode || extraCode === 0x0d || extraCode === 0x0a) {
                  break
                }
                const step = stepCodePoint(text, u)
                u += step
                cp += 1
                if (cp - fieldStartCp > limits.maxCellCodePoints) {
                  return createLimitScanResult('cell-code-points')
                }
              }
            }
          }

          if (decodedParts === null && !hasTail) {
            cellText = text.slice(segStartU, closingQuoteU)
          } else {
            const parts = decodedParts ?? []
            if (closingQuoteU > segStartU) {
              parts.push(text.slice(segStartU, closingQuoteU))
            }
            if (hasTail) {
              parts.push(text.slice(tailStartU, u))
            }
            cellText = parts.join('')
          }
        }
      } else {
        while (u < len) {
          const code = text.charCodeAt(u)
          if (code === delimCode || code === 0x0d || code === 0x0a) {
            break
          }
          if (code === 0x22) {
            hasInvalidQuote = true
          }
          const step = stepCodePoint(text, u)
          u += step
          cp += 1
          if (cp - fieldStartCp > limits.maxCellCodePoints) {
            return createLimitScanResult('cell-code-points')
          }
        }
        cellText = text.slice(fieldStartU, u)
      }

      const fieldEndU = u
      const fieldEndCp = cp
      const raw = text.slice(fieldStartU, fieldEndU)
      rowCells.push({
        raw,
        text: cellText,
        start: fieldStartCp,
        end: fieldEndCp,
        blank: cellText.trim() === '',
      })

      if (hasInvalidQuote) {
        issues.push(
          createTableIssue(
            rowNumber,
            colNumber,
            'invalid-quote',
            'error',
            formatInvalidQuoteMessage(rowNumber, colNumber),
          ),
        )
      }

      if (u < len && text.charCodeAt(u) === delimCode) {
        u += 1
        cp += 1
        continue
      }

      if (u < len) {
        const lineBreak = text.charCodeAt(u)
        if (lineBreak === 0x0d) {
          u += 1
          cp += 1
          if (u < len && text.charCodeAt(u) === 0x0a) {
            u += 1
            cp += 1
          }
        } else if (lineBreak === 0x0a) {
          u += 1
          cp += 1
        }
      }
      break
    }

    if (isHeader) {
      columns = rowCells
    } else {
      rows.push(rowCells)
    }
  }

  return {
    columns: columns ?? [],
    rows,
    issues,
    limited: false,
  }
}
