export interface TableParseLimits {
  readonly maxBytes: number
  readonly maxCodePoints: number
  readonly maxColumns: number
  readonly maxRows: number
  readonly maxCellCodePoints: number
  readonly maxTotalCells: number
}

export const DEFAULT_TABLE_PARSE_LIMITS: TableParseLimits = Object.freeze({
  maxBytes: 2 * 1024 * 1024,
  maxCodePoints: 1_048_576,
  maxColumns: 200,
  maxRows: 5_000,
  maxCellCodePoints: 16_384,
  maxTotalCells: 200_000,
})

/**
 * Counts UTF-8 encoded byte length directly over UTF-16 code units in O(N) time
 * with zero allocations. Valid surrogate pairs count as 4 bytes; unpaired lone
 * surrogates count as 3 bytes (matching U+FFFD replacement in WHATWG TextEncoder).
 * Short-circuits as soon as `bytes > stopAfter` when `stopAfter` is provided.
 */
export function measureUtf8Bytes(text: string, stopAfter?: number): number {
  let bytes = 0
  const len = text.length
  for (let i = 0; i < len; i += 1) {
    const unit = text.charCodeAt(i)
    if (unit <= 0x7f) {
      bytes += 1
    } else if (unit <= 0x7ff) {
      bytes += 2
    } else if (unit >= 0xd800 && unit <= 0xdbff) {
      if (i + 1 < len) {
        const next = text.charCodeAt(i + 1)
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4
          i += 1
        } else {
          bytes += 3
        }
      } else {
        bytes += 3
      }
    } else {
      // BMP 0x800..0xD7FF, 0xE000..0xFFFF, and lone low surrogates 0xDC00..0xDFFF
      bytes += 3
    }
    if (stopAfter !== undefined && bytes > stopAfter) {
      return bytes
    }
  }
  return bytes
}

export interface ByteAndCodePointCheck {
  readonly exceeded: 'bytes' | 'code-points' | null
  readonly bytes: number
  readonly codePoints: number
}

/**
 * Returns the UTF-16 code-unit step (2 for a valid surrogate pair, 1 otherwise)
 * for the single Unicode code point starting at `utf16Pos`.
 * Matches `Array.from(text)` indexing with exact 1-to-1 bijection, including
 * astral characters and unpaired lone surrogates.
 */
export function stepCodePoint(text: string, utf16Pos: number): number {
  const code = text.charCodeAt(utf16Pos)
  if (code >= 0xd800 && code <= 0xdbff && utf16Pos + 1 < text.length) {
    const next = text.charCodeAt(utf16Pos + 1)
    if (next >= 0xdc00 && next <= 0xdfff) {
      return 2
    }
  }
  return 1
}

/**
 * Single-pass zero-allocation check for both UTF-8 bytes and Unicode code points,
 * short-circuiting as soon as either `maxBytes` or `maxCodePoints` is exceeded so
 * oversized strings are rejected before scanning.
 */
export function checkUtf8BytesAndCodePoints(
  text: string,
  maxBytes: number,
  maxCodePoints: number,
): ByteAndCodePointCheck {
  let bytes = 0
  let codePoints = 0
  const len = text.length
  for (let i = 0; i < len; i += 1) {
    const unit = text.charCodeAt(i)
    if (unit <= 0x7f) {
      bytes += 1
    } else if (unit <= 0x7ff) {
      bytes += 2
    } else if (unit >= 0xd800 && unit <= 0xdbff) {
      if (i + 1 < len) {
        const next = text.charCodeAt(i + 1)
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4
          i += 1
        } else {
          bytes += 3
        }
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
    codePoints += 1
    if (bytes > maxBytes) {
      return { exceeded: 'bytes', bytes, codePoints }
    }
    if (codePoints > maxCodePoints) {
      return { exceeded: 'code-points', bytes, codePoints }
    }
  }
  return { exceeded: null, bytes, codePoints }
}

function normalizeLimit(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback
  }
  const floored = Math.floor(value)
  if (floored < 1) {
    return fallback
  }
  return Math.min(floored, Number.MAX_SAFE_INTEGER)
}

export function resolveParseLimits(overrides?: Partial<TableParseLimits>): TableParseLimits {
  if (overrides === undefined) {
    return DEFAULT_TABLE_PARSE_LIMITS
  }
  return {
    maxBytes: normalizeLimit(overrides.maxBytes, DEFAULT_TABLE_PARSE_LIMITS.maxBytes),
    maxCodePoints: normalizeLimit(overrides.maxCodePoints, DEFAULT_TABLE_PARSE_LIMITS.maxCodePoints),
    maxColumns: normalizeLimit(overrides.maxColumns, DEFAULT_TABLE_PARSE_LIMITS.maxColumns),
    maxRows: normalizeLimit(overrides.maxRows, DEFAULT_TABLE_PARSE_LIMITS.maxRows),
    maxCellCodePoints: normalizeLimit(
      overrides.maxCellCodePoints,
      DEFAULT_TABLE_PARSE_LIMITS.maxCellCodePoints,
    ),
    maxTotalCells: normalizeLimit(overrides.maxTotalCells, DEFAULT_TABLE_PARSE_LIMITS.maxTotalCells),
  }
}
