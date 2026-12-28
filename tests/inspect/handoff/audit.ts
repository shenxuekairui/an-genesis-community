import { createHash } from 'node:crypto'

export type Entry = readonly [string, Uint8Array]
export type Finding = {
  code: 'INVALID_EXPECTATION' | 'INVALID_ZIP' | 'UNKNOWN_PATH' | 'DUPLICATE_PATH' | 'MISSING' |
    'INVALID_TEXT' | 'INVALID_JSON' | 'NON_CANONICAL' | 'UNEXPECTED' | 'VERSION' | 'MISMATCH' |
    'LEAK' | 'DIGEST' | 'TEMPLATE' | 'DOCUMENT' | 'FORMULA' | 'CSV'
  at: string
}

export function digest(data: Uint8Array) {
  return { bytes: data.byteLength, sha256: createHash('sha256').update(data).digest('hex') }
}

function folded(text: string) {
  // Also inspect Markdown escapes, invisible separators and common HTML encodings.
  return text.replace(/&#(x[\da-f]+|\d+);/gi, (_, code: string) => {
    const n = Number(code.replace(/^x/i, '0x'))
    return n <= 0x10ffff ? String.fromCodePoint(n) : ''
  }).replace(/\\u([\da-f]{4})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .normalize('NFKC').toLowerCase().replace(/[\p{Cf}\s\\]/gu, '')
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export class Audit {
  readonly issues: Finding[] = []
  readonly forbidden: readonly string[]

  constructor(forbidden: readonly string[]) {
    this.forbidden = forbidden.map(folded)
    if (this.forbidden.includes('')) this.fail('INVALID_EXPECTATION', 'forbidden')
  }

  fail(code: Finding['code'], at: string) {
    // Never echo an unexpected name, value or leaked text in diagnostics.
    this.issues.push({ code, at })
  }

  scan(at: string, text: string, extra: readonly string[] = []) {
    const haystack = folded(text)
    if (this.forbidden.some(word => haystack.includes(word)) || extra.some(word => haystack.includes(folded(word)))) {
      this.fail('LEAK', at)
    }
  }

  json(at: string, text: string): unknown {
    try {
      const value: unknown = JSON.parse(text)
      if (JSON.stringify(value, null, 2) + '\n' !== text) this.fail('NON_CANONICAL', at)
      return value
    } catch {
      this.fail('INVALID_JSON', at)
      return undefined
    }
  }

  // Traverse only the pinned tree. A malformed archive cannot supply keys for diagnostic paths.
  compare(at: string, expected: unknown, actual: unknown) {
    if (expected === actual) return
    if (actual === undefined) return this.fail('MISSING', at)
    if (Array.isArray(expected) && Array.isArray(actual)) {
      if (actual.length > expected.length) this.fail('UNEXPECTED', at)
      for (const [index, item] of expected.entries()) this.compare(at + '/' + index, item, actual[index])
    } else if (object(expected) && object(actual)) {
      if (Object.keys(actual).some(k => !Object.hasOwn(expected, k))) this.fail('UNEXPECTED', at)
      for (const [key, item] of Object.entries(expected)) {
        this.compare(at + '/' + key, item, Object.hasOwn(actual, key) ? actual[key] : undefined)
      }
    } else if (/\/(version|formatVersion|methodVersion|asOf|snapshotId)$/.test(at)) this.fail('VERSION', at)
    else if (/\/(bytes|sha256)$/.test(at)) this.fail('DIGEST', at)
    else this.fail('MISMATCH', at)
  }

  members(files: Iterable<Entry>, allowed: readonly string[]) {
    const paths = new Set(allowed)
    const data = new Map<string, Uint8Array>()
    let count = 0
    for (const [name, bytes] of files) {
      const label = 'member/' + (++count)
      this.scan(label, name)
      if (!paths.has(name)) this.fail('UNKNOWN_PATH', label)
      else if (data.has(name)) this.fail('DUPLICATE_PATH', name)
      else data.set(name, bytes)
    }
    for (const name of allowed) if (!data.has(name)) this.fail('MISSING', name)
    return data
  }

  read(at: string, data: Uint8Array, extra: readonly string[] = []) {
    try {
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
      if (!text.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text)) this.fail('INVALID_TEXT', at)
      this.scan(at, text, extra)
      return text
    } catch {
      this.fail('INVALID_TEXT', at)
      return ''
    }
  }
}
