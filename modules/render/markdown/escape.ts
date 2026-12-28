// Untrusted plain-text escaping for standalone offline-readable CommonMark/GFM output.

const DISALLOWED_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g
const INLINE_BREAK_OR_TAB = /[\r\n\t\u2028\u2029]+/g
const BLOCK_LINE_BREAK = /\r\n|\r|\u2028|\u2029/g
const MARKDOWN_INLINE_META = /[`*_~[\]()!|]/g
const AUTOLINK_PROTOCOL = /:\/\//g
const AUTOLINK_WWW = /(?<![A-Za-z0-9])(www)\./gi
const AUTOLINK_SCHEME = /(?<![A-Za-z0-9])(mailto|xmpp|javascript|vbscript|data):/gi
const AUTOLINK_EMAIL_AT = /(?<=\S)@(?=\S)/g
const INLINE_LEADING_BLOCK = /^[#\-+=]/
const INLINE_LEADING_ORDERED_LIST = /^(\d+)\.(?=\s|$)/
const INLINE_TRAILING_ATX_HASH = /(^|\s)(#+)$/
const LINE_START_BLOCK = /^([ \t]*)([#\-+=])/
const LINE_START_ORDERED_LIST = /^([ \t]*\d+)\.(?=[ \t]|$)/

function stripLoneSurrogates(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value.slice(i, i + 2)
        i += 1
      }
      continue
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue
    out += value[i] ?? ''
  }
  return out
}

function escapeInlineCore(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(MARKDOWN_INLINE_META, '\\$&')
    .replace(AUTOLINK_PROTOCOL, '\\://')
    .replace(AUTOLINK_WWW, '$1\\.')
    .replace(AUTOLINK_SCHEME, '$1\\:')
    .replace(AUTOLINK_EMAIL_AT, '\\@')
}

function leadingIndent(line: string): { prefixLen: number; columns: number } {
  let columns = 0
  let i = 0
  while (i < line.length) {
    const ch = line[i]
    if (ch === ' ') {
      columns += 1
      i += 1
    } else if (ch === '\t') {
      columns += 4 - (columns % 4)
      i += 1
    } else {
      break
    }
  }
  return { prefixLen: i, columns }
}

function neutralizeLeadingIndent(line: string): string {
  const { prefixLen, columns } = leadingIndent(line)
  if (prefixLen === line.length) return ''
  if (columns < 4) return line
  let escapedPrefix = ''
  for (let i = 0; i < prefixLen; i++) {
    escapedPrefix += line[i] === '\t' ? '&#9;' : '&nbsp;'
  }
  return escapedPrefix + line.slice(prefixLen)
}

export function escapeMarkdownInline(value: string): string {
  const cleaned = stripLoneSurrogates(value)
    .replace(DISALLOWED_CONTROL, '')
    .replace(INLINE_BREAK_OR_TAB, ' ')
    .trim()
  return escapeInlineCore(cleaned)
    .replace(INLINE_LEADING_BLOCK, '\\$&')
    .replace(INLINE_LEADING_ORDERED_LIST, '$1\\.')
    .replace(INLINE_TRAILING_ATX_HASH, (_, space: string, hashes: string) => space + hashes.replace(/#/g, '\\#'))
}

export function escapeMarkdownBlock(value: string): string {
  const normalized = stripLoneSurrogates(value)
    .replace(DISALLOWED_CONTROL, '')
    .replace(BLOCK_LINE_BREAK, '\n')
    .replace(/^\n+|\n+$/g, '')
  if (!normalized) return ''
  return normalized
    .split('\n')
    .map(rawLine => {
      const escaped = escapeInlineCore(rawLine)
        .replace(LINE_START_BLOCK, '$1\\$2')
        .replace(LINE_START_ORDERED_LIST, '$1\\.')
      return neutralizeLeadingIndent(escaped)
    })
    .join('\n')
}
