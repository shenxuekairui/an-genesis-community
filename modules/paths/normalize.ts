import {
  MAX_PATH_LOCATOR_CODE_POINTS,
  type NormalizedPathResult,
  type PathIssue,
} from './types.ts'

const BROWSER_FAKEPATH_RE = /^[A-Za-z]:[\\/]fakepath[\\/]/i
const BROWSER_FAKEPATH_LOOSE_RE = /^[A-Za-z]:[\\/]+(?:\.[\\/]+)*fakepath[\\/]/i
const LEADING_DOT_SLASH_RE = /^(?:\.[\\/])+/
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/
const WINDOWS_DRIVE_RELATIVE_RE = /^[A-Za-z]:(?![\\/])/
const URL_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/
const EXTENDED_DEVICE_RE = /^(?:\\\\|\/\/)[?.](?:[\\/]|$)/
const MIXED_OR_TRIPLE_SLASH_RE = /^(?:\/{3,}|\\{3,}|\/\\|\\\/)/
const SINGLE_BACKSLASH_ROOT_RE = /^\\(?!\\)/
const DOUBLE_SLASH_PREFIX_RE = /^(?:\\\\|\/\/)/
const POSIX_ROOT_RE = /^\/(?!\/|\\)/
const CONTROL_CHAR_RE = /[\u0001-\u001F\u007F-\u009F\u2028\u2029]/
const BIDI_CONTROL_RE = /\p{Bidi_Control}/u
const WINDOWS_RESERVED_SEGMENT_RE =
  /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:[ .]|$)/iu
const FORBIDDEN_SEGMENT_CHAR_RE = /[\\:*?"<>|\u2028\u2029]/u
const VISIBLE_NON_FORMAT_RE = /[^\s\p{Cf}]/u
const MAX_SEGMENT_LENGTH = 255
const MAX_PATH_DEPTH = 128

export function isUnsafePathSegment(
  seg: string,
  options: { readonly enforceDirectoryLimits?: boolean | undefined } = {},
): boolean {
  if (seg.length === 0) return true
  if (options.enforceDirectoryLimits && seg.length > MAX_SEGMENT_LENGTH) return true
  const trimmed = seg.trim()
  if (trimmed.length === 0 || trimmed !== seg) return true
  if (trimmed === '..' || /^\.{2,}$/.test(trimmed)) return true
  if (seg.endsWith('.')) return true
  if (WINDOWS_RESERVED_SEGMENT_RE.test(seg)) return true
  if (FORBIDDEN_SEGMENT_CHAR_RE.test(seg)) return true
  if (!VISIBLE_NON_FORMAT_RE.test(seg)) return true
  return false
}

export function countPathCodePoints(text: string): number {
  let count = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1
      }
    }
    count += 1
  }
  return count
}

export function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : -1
      if (next < 0xdc00 || next > 0xdfff) return true
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

export function validatePathTextCharacters(
  text: string,
  meta: { readonly entryId?: string | undefined, readonly line?: number | undefined } = {},
): readonly PathIssue[] {
  const issues: PathIssue[] = []
  if (text.includes('\u0000')) {
    issues.push({
      code: 'nul_byte',
      severity: 'error',
      ...(meta.entryId !== undefined ? { entryId: meta.entryId } : {}),
      ...(meta.line !== undefined ? { line: meta.line } : {}),
      message: '路径包含非法空字符（NUL），已拒绝该项。',
    })
  }
  if (hasLoneSurrogate(text)) {
    issues.push({
      code: 'lone_surrogate',
      severity: 'error',
      ...(meta.entryId !== undefined ? { entryId: meta.entryId } : {}),
      ...(meta.line !== undefined ? { line: meta.line } : {}),
      message: '路径包含无效 Unicode 代理项字符，请检查输入编码。',
    })
  }
  if (CONTROL_CHAR_RE.test(text)) {
    issues.push({
      code: 'control_char',
      severity: 'error',
      ...(meta.entryId !== undefined ? { entryId: meta.entryId } : {}),
      ...(meta.line !== undefined ? { line: meta.line } : {}),
      message: '路径包含不可见控制字符，请去除后重试。',
    })
  }
  if (BIDI_CONTROL_RE.test(text)) {
    issues.push({
      code: 'bidi_control',
      severity: 'error',
      ...(meta.entryId !== undefined ? { entryId: meta.entryId } : {}),
      ...(meta.line !== undefined ? { line: meta.line } : {}),
      message: '路径包含双向文本控制符，已拒绝以防文件名混淆。',
    })
  }
  const cp = countPathCodePoints(text)
  if (cp > MAX_PATH_LOCATOR_CODE_POINTS) {
    issues.push({
      code: 'locator_too_long',
      severity: 'error',
      ...(meta.entryId !== undefined ? { entryId: meta.entryId } : {}),
      ...(meta.line !== undefined ? { line: meta.line } : {}),
      message: `路径长度（${cp} 个码点）超出上限 ${MAX_PATH_LOCATOR_CODE_POINTS}，已拒绝截断提交。`,
    })
  }
  return issues
}

export function isBrowserFakePath(raw: string): boolean {
  const trimmed = raw.trim()
  if (BROWSER_FAKEPATH_RE.test(trimmed) || BROWSER_FAKEPATH_LOOSE_RE.test(trimmed)) return true
  if (LEADING_DOT_SLASH_RE.test(trimmed)) {
    const afterDots = trimmed.replace(LEADING_DOT_SLASH_RE, '')
    if (BROWSER_FAKEPATH_RE.test(afterDots) || BROWSER_FAKEPATH_LOOSE_RE.test(afterDots)) return true
  }
  return false
}

function normalizePathCore(
  rawInput: string,
  options: {
    readonly allowAbsolute?: boolean | undefined
    readonly trimOuterWhitespace?: boolean | undefined
    readonly entryId?: string | undefined
    readonly line?: number | undefined
  },
  isReverifyPass: boolean,
): NormalizedPathResult {
  const meta = { entryId: options.entryId, line: options.line }
  const issues: PathIssue[] = [...validatePathTextCharacters(rawInput, meta)]
  const trimmed = rawInput.trim()

  if (trimmed.length === 0) {
    issues.push({
      code: 'empty_path',
      severity: 'error',
      ...(meta.entryId !== undefined ? { entryId: meta.entryId } : {}),
      ...(meta.line !== undefined ? { line: meta.line } : {}),
      message: '路径为空，请填写相对或设备内位置。',
    })
    return {
      ok: false,
      raw: rawInput,
      normalized: '',
      segments: [],
      directory: '',
      basename: '',
      isAbsoluteLike: false,
      isUncPath: false,
      isBrowserFakePath: false,
      codePoints: countPathCodePoints(rawInput),
      issues,
    }
  }

  const candidate = options.trimOuterWhitespace === true ? trimmed : rawInput
  const codePoints = countPathCodePoints(candidate)
  const enforceDirectoryLimits = options.allowAbsolute === false

  if (
    enforceDirectoryLimits &&
    candidate.length > MAX_PATH_LOCATOR_CODE_POINTS &&
    !issues.some((issue) => issue.code === 'locator_too_long')
  ) {
    issues.push({
      code: 'locator_too_long',
      severity: 'error',
      ...(meta.entryId !== undefined ? { entryId: meta.entryId } : {}),
      ...(meta.line !== undefined ? { line: meta.line } : {}),
      message: `路径长度（${candidate.length} 个 UTF-16 字符）超出上限 ${MAX_PATH_LOCATOR_CODE_POINTS}，已拒绝截断提交。`,
    })
  }

  if (options.trimOuterWhitespace !== true && rawInput !== trimmed) {
    issues.push({
      code: 'path_traversal',
      severity: 'error',
      ...(meta.entryId !== undefined ? { entryId: meta.entryId } : {}),
      ...(meta.line !== undefined ? { line: meta.line } : {}),
      message: '路径首尾包含空白字符，未做静默裁剪，已拒绝该路径。',
    })
  }

  if (BROWSER_FAKEPATH_RE.test(candidate)) {
    const rawRemainder = candidate.replace(BROWSER_FAKEPATH_RE, '').replace(/\\/g, '/')
    const fakeRawSegments = rawRemainder.split('/')
    const fakeSegments: string[] = []
    let fakeHasTraversal =
      rawRemainder.startsWith('/') ||
      WINDOWS_DRIVE_RE.test(rawRemainder) ||
      WINDOWS_DRIVE_RELATIVE_RE.test(rawRemainder) ||
      URL_SCHEME_RE.test(rawRemainder)

    for (const seg of fakeRawSegments) {
      if (seg === '' || seg === '.') continue
      if (isUnsafePathSegment(seg)) {
        fakeHasTraversal = true
        continue
      }
      fakeSegments.push(seg)
    }

    if (fakeHasTraversal) {
      issues.push({
        code: 'path_traversal',
        severity: 'error',
        ...(meta.entryId !== undefined ? { entryId: meta.entryId } : {}),
        ...(meta.line !== undefined ? { line: meta.line } : {}),
        message: '浏览器占位路径中包含越界或非法路径段（.. / 协议 / 末尾点号或空白），已拒绝该路径。',
      })
    }
    if (fakeSegments.length === 0) {
      issues.push({
        code: 'empty_path',
        severity: 'error',
        ...(meta.entryId !== undefined ? { entryId: meta.entryId } : {}),
        ...(meta.line !== undefined ? { line: meta.line } : {}),
        message: '浏览器占位路径缺少有效文件名段。',
      })
    }

    issues.push({
      code: 'browser_fakepath',
      severity: 'warning',
      ...(meta.entryId !== undefined ? { entryId: meta.entryId } : {}),
      ...(meta.line !== undefined ? { line: meta.line } : {}),
      message: '浏览器仅返回占位路径（fakepath），未取得真实本机路径，请手工填写设备与位置，系统不会编造绝对路径。',
    })
    const fakeHasError = issues.some((issue) => issue.severity === 'error')
    return {
      ok: false,
      raw: rawInput,
      normalized: '',
      segments: fakeHasError ? [] : fakeSegments,
      directory: '',
      basename: fakeHasError ? '' : (fakeSegments[fakeSegments.length - 1] ?? ''),
      isAbsoluteLike: false,
      isUncPath: false,
      isBrowserFakePath: true,
      codePoints,
      issues,
    }
  }

  // Catch relative `./` prefixes wrapping drive roots, URL schemes, rooted paths, or fakepath.
  if (LEADING_DOT_SLASH_RE.test(candidate)) {
    const afterDots = candidate.replace(LEADING_DOT_SLASH_RE, '')
    if (BROWSER_FAKEPATH_RE.test(afterDots)) {
      issues.push({
        code: 'path_traversal',
        severity: 'error',
        ...(meta.entryId !== undefined ? { entryId: meta.entryId } : {}),
        ...(meta.line !== undefined ? { line: meta.line } : {}),
        message: '路径以相对前缀包装了浏览器占位路径（fakepath），已拒绝，绝不转换为真实外部路径。',
      })
      issues.push({
        code: 'browser_fakepath',
        severity: 'warning',
        ...(meta.entryId !== undefined ? { entryId: meta.entryId } : {}),
        ...(meta.line !== undefined ? { line: meta.line } : {}),
        message: '检测到伪装的浏览器占位路径（fakepath），未取得真实本机路径。',
      })
      return {
        ok: false,
        raw: rawInput,
        normalized: '',
        segments: [],
        directory: '',
        basename: '',
        isAbsoluteLike: false,
        isUncPath: false,
        isBrowserFakePath: true,
        codePoints,
        issues,
      }
    }
    if (
      afterDots.startsWith('/') ||
      afterDots.startsWith('\\') ||
      WINDOWS_DRIVE_RE.test(afterDots) ||
      WINDOWS_DRIVE_RELATIVE_RE.test(afterDots) ||
      URL_SCHEME_RE.test(afterDots) ||
      EXTENDED_DEVICE_RE.test(afterDots)
    ) {
      issues.push({
        code: 'path_traversal',
        severity: 'error',
        ...(meta.entryId !== undefined ? { entryId: meta.entryId } : {}),
        ...(meta.line !== undefined ? { line: meta.line } : {}),
        message: '相对前缀 ./ 后不得拼接盘符、根路径或 URL 协议头，已拒绝该路径。',
      })
      return {
        ok: false,
        raw: rawInput,
        normalized: '',
        segments: [],
        directory: '',
        basename: '',
        isAbsoluteLike: true,
        isUncPath: false,
        isBrowserFakePath: false,
        codePoints,
        issues,
      }
    }
  }

  let hasTraversal = false
  let isUncPath = false
  let isWinDrive = false
  let isPosixRoot = false
  let isAbsoluteLike = false
  let prefix = ''
  let remainder = candidate

  if (WINDOWS_DRIVE_RELATIVE_RE.test(candidate)) {
    isAbsoluteLike = true
    hasTraversal = true
    remainder = ''
  } else if (!WINDOWS_DRIVE_RE.test(candidate) && URL_SCHEME_RE.test(candidate)) {
    isAbsoluteLike = true
    hasTraversal = true
    remainder = ''
  } else if (
    EXTENDED_DEVICE_RE.test(candidate) ||
    MIXED_OR_TRIPLE_SLASH_RE.test(candidate) ||
    SINGLE_BACKSLASH_ROOT_RE.test(candidate)
  ) {
    isAbsoluteLike = true
    hasTraversal = true
    remainder = ''
  } else if (DOUBLE_SLASH_PREFIX_RE.test(candidate)) {
    isUncPath = true
    isAbsoluteLike = true
    const unified = candidate.slice(2).replace(/\\/g, '/')
    const rawParts = unified.split('/')
    const host = rawParts[0] ?? ''
    const share = rawParts[1] ?? ''
    if (
      host.length === 0 ||
      share.length === 0 ||
      host === '.' ||
      host === '?' ||
      share === '.' ||
      host.includes(':') ||
      share.includes(':') ||
      isUnsafePathSegment(host) ||
      isUnsafePathSegment(share)
    ) {
      hasTraversal = true
    }
    prefix = `//${host}/${share}`
    remainder = rawParts.slice(2).join('/')
  } else if (WINDOWS_DRIVE_RE.test(candidate)) {
    isWinDrive = true
    isAbsoluteLike = true
    prefix = candidate.slice(0, 2)
    remainder = candidate.slice(2).replace(/\\/g, '/').replace(/^\/+/, '')
  } else if (POSIX_ROOT_RE.test(candidate)) {
    isPosixRoot = true
    isAbsoluteLike = true
    prefix = '/'
    remainder = candidate.slice(1).replace(/\\/g, '/').replace(/^\/+/, '')
  } else {
    remainder = candidate.replace(/\\/g, '/')
  }

  if (enforceDirectoryLimits && candidate.includes('\\')) {
    hasTraversal = true
  }

  const rawSegments = remainder.split('/')
  const segments: string[] = []

  for (const seg of rawSegments) {
    if (seg === '' || seg === '.') {
      if (enforceDirectoryLimits) {
        hasTraversal = true
      }
      continue
    }
    if (isUnsafePathSegment(seg, { enforceDirectoryLimits })) {
      hasTraversal = true
      continue
    }
    segments.push(seg)
  }

  if (enforceDirectoryLimits && segments.length > MAX_PATH_DEPTH) {
    hasTraversal = true
  }

  if (hasTraversal) {
    issues.push({
      code: 'path_traversal',
      severity: 'error',
      ...(meta.entryId !== undefined ? { entryId: meta.entryId } : {}),
      ...(meta.line !== undefined ? { line: meta.line } : {}),
      message: '路径包含非法协议、冒号段、越界上级段（..）、设备根或末尾点号/空白，已拒绝该路径。',
    })
  }

  if (isAbsoluteLike && options.allowAbsolute === false) {
    issues.push({
      code: 'path_traversal',
      severity: 'error',
      ...(meta.entryId !== undefined ? { entryId: meta.entryId } : {}),
      ...(meta.line !== undefined ? { line: meta.line } : {}),
      message: '此处仅接受相对层级路径，不接受绝对路径。',
    })
  }

  if (segments.length === 0) {
    issues.push({
      code: 'empty_path',
      severity: 'error',
      ...(meta.entryId !== undefined ? { entryId: meta.entryId } : {}),
      ...(meta.line !== undefined ? { line: meta.line } : {}),
      message: '路径缺少有效文件名段。',
    })
  }

  const basename = segments[segments.length - 1] ?? ''
  const dirSegments = segments.slice(0, -1)

  let normalized: string
  let directory: string
  if (isUncPath) {
    normalized = segments.length > 0 ? `${prefix}/${segments.join('/')}` : prefix
    directory = dirSegments.length > 0 ? `${prefix}/${dirSegments.join('/')}` : prefix
  } else if (isWinDrive) {
    normalized = segments.length > 0 ? `${prefix}/${segments.join('/')}` : `${prefix}/`
    directory = dirSegments.length > 0 ? `${prefix}/${dirSegments.join('/')}` : `${prefix}/`
  } else if (isPosixRoot) {
    normalized = `/${segments.join('/')}`
    directory = dirSegments.length > 0 ? `/${dirSegments.join('/')}` : '/'
  } else {
    normalized = segments.join('/')
    directory = dirSegments.join('/')
  }

  const hasError = issues.some((issue) => issue.severity === 'error')
  if (hasError || normalized.length === 0) {
    return {
      ok: false,
      raw: rawInput,
      normalized: '',
      segments: [],
      directory: '',
      basename: '',
      isAbsoluteLike,
      isUncPath,
      isBrowserFakePath: false,
      codePoints,
      issues,
    }
  }

  // Re-verify the final normalized path to guarantee idempotency and prevent smuggling.
  if (!isReverifyPass) {
    if (isBrowserFakePath(normalized)) {
      issues.push({
        code: 'path_traversal',
        severity: 'error',
        ...(meta.entryId !== undefined ? { entryId: meta.entryId } : {}),
        ...(meta.line !== undefined ? { line: meta.line } : {}),
        message: '规范化结果命中浏览器占位路径（fakepath），已拒绝。',
      })
      return {
        ok: false,
        raw: rawInput,
        normalized: '',
        segments: [],
        directory: '',
        basename: '',
        isAbsoluteLike,
        isUncPath,
        isBrowserFakePath: true,
        codePoints,
        issues,
      }
    }
    const recheck = normalizePathCore(
      normalized,
      {
        allowAbsolute: options.allowAbsolute,
        trimOuterWhitespace: false,
        entryId: options.entryId,
        line: options.line,
      },
      true,
    )
    if (
      !recheck.ok ||
      recheck.normalized !== normalized ||
      recheck.isBrowserFakePath ||
      recheck.isAbsoluteLike !== isAbsoluteLike ||
      recheck.isUncPath !== isUncPath
    ) {
      issues.push({
        code: 'path_traversal',
        severity: 'error',
        ...(meta.entryId !== undefined ? { entryId: meta.entryId } : {}),
        ...(meta.line !== undefined ? { line: meta.line } : {}),
        message: '规范化结果未通过幂等安全复验，已拒绝该路径。',
      })
      return {
        ok: false,
        raw: rawInput,
        normalized: '',
        segments: [],
        directory: '',
        basename: '',
        isAbsoluteLike,
        isUncPath,
        isBrowserFakePath: recheck.isBrowserFakePath,
        codePoints,
        issues,
      }
    }
  }

  return {
    ok: true,
    raw: rawInput,
    normalized,
    segments,
    directory,
    basename,
    isAbsoluteLike,
    isUncPath,
    isBrowserFakePath: false,
    codePoints,
    issues,
  }
}

/**
 * Pure path/locator normalizer.
 * - Never fabricates a local absolute path and never silently strips trailing spaces on picker paths.
 * - Rejects NUL, lone surrogates, control/bidi chars, >4096 code points, `..` traversal,
 *   URL schemes, drive-relative paths, colon segments, and `./`-wrapped drive/scheme/fakepath smuggling.
 * - Re-verifies final normalized output for idempotency.
 */
export function normalizePathLocator(
  rawInput: string,
  options: {
    readonly allowAbsolute?: boolean | undefined
    readonly trimOuterWhitespace?: boolean | undefined
    readonly entryId?: string | undefined
    readonly line?: number | undefined
  } = {},
): NormalizedPathResult {
  return normalizePathCore(rawInput, options, false)
}

export function stripMatchingQuotes(raw: string): string {
  const outer = raw.trim()
  if (outer.length >= 2) {
    const first = outer[0]
    const last = outer[outer.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      // Preserve inner whitespace verbatim so `"dir/fid "` is caught instead of silently stripped.
      return outer.slice(1, -1)
    }
  }
  return outer
}

export function extractBasenameFromRawName(rawName: string): string {
  const unified = rawName.replace(/\\/g, '/')
  const parts = unified.split('/').filter((part) => part.length > 0)
  return parts[parts.length - 1] ?? rawName
}
