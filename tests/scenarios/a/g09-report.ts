export const G09_REPORT_FORMAT = 'eln-g09-report/1' as const

export const G09_IN_SCOPE_ACS = [
  'AC01',
  'AC02',
  'AC03',
  'AC04',
  'AC05',
  'AC06',
  'AC07',
  'AC08',
  'AC09',
] as const

export type G09AcId = (typeof G09_IN_SCOPE_ACS)[number]

export type G09AcStatus = 'pass' | 'fail' | 'partial' | 'blocked'

export type G09IssueSeverity = 'P0' | 'P1' | 'P2'

export type G09FailureCategory =
  | 'assertion_error'
  | 'timeout_error'
  | 'network_error'
  | 'page_error'
  | 'protocol_error'
  | 'type_error'
  | 'syntax_error'
  | 'range_error'
  | 'network_audit_violation'
  | 'g02_manifest_violation'
  | 'unknown_error'

export type G09StructuredFailure = {
  readonly category: G09FailureCategory
  readonly stepId: string
  readonly failureCount: number
  readonly detailCode?: string | undefined
  readonly observedCode: string
}

export type G09NetworkObservationScope = {
  readonly observedChannels: readonly string[]
  readonly unobservedChannels: readonly string[]
}

export type G09IssueRecord = {
  readonly id: string
  readonly acRefs: readonly G09AcId[]
  readonly severity: G09IssueSeverity
  readonly owner: 'Codex' | 'Antigravity' | 'Integration'
  readonly summary: string
  readonly stepsToReproduce: readonly string[]
  readonly expected: string
  readonly observed: string
}

export type G09AcResult = {
  readonly ac: G09AcId
  readonly status: G09AcStatus
  readonly attribution: 'codex_blackbox_cross_review' | 'author_self_test' | 'mixed'
  readonly checksPassed: number
  readonly checksFailed: number
  readonly summary: string
  readonly details: readonly string[]
  readonly issueIds: readonly string[]
}

export type G09EnvironmentMeta = {
  readonly date: string
  readonly baseSha: string
  readonly seed: string
  readonly os: string
  readonly nodeVersion: string
  readonly browserChannel: string
  readonly postgresVersion: string
  readonly executionMode: 'live_dual_browser_pg' | 'smoke_edge_dual_context' | 'unit_synthetic'
}

export type G09Report = {
  readonly format: typeof G09_REPORT_FORMAT
  readonly task: 'G09'
  readonly environment: G09EnvironmentMeta
  readonly aiNetworkCallCount: number
  readonly outboundHosts: readonly string[]
  readonly networkObservationScope: G09NetworkObservationScope
  readonly results: readonly G09AcResult[]
  readonly deferred: readonly { readonly ac: string, readonly owner: string, readonly reason: string }[]
  readonly issues: readonly G09IssueRecord[]
  readonly attributionNotice: string
}

const MAX_SANITIZE_DEPTH = 32

const FORBIDDEN_SECRET_KEY_PATTERN =
  /(secret|token|password|passwd|passphrase|cookie|csrf|apikey|bearer|authorization|authheader|credential|sessionid|invitecode|deviceserial|imei|privatekey|accesskey)/i

const SECRET_IDENTIFIER_SOURCE =
  '[A-Za-z0-9_.-]*(?:password|passwd|passphrase|secret|token|cookie|csrf|api[_-]?key|private[_-]?key|access[_-]?key|authorization|auth[_-]?header|credential|session[_-]?id|invite[_-]?code)[A-Za-z0-9_.-]*'

const SECRET_QUERY_PARAM_CHECK = new RegExp(
  `[?&]${SECRET_IDENTIFIER_SOURCE}=(?!\\[REDACTED\\](?:[&#\\s'"<>]|$))[^&#\\s'"<>]+`,
  'i',
)

const SECRET_ESCAPED_JSON_CHECK = new RegExp(
  `\\\\"${SECRET_IDENTIFIER_SOURCE}\\\\"\\s*[:=]\\s*\\\\"(?!\\[REDACTED\\]\\\\")(?:[^"\\\\]|\\\\(?!").)+\\\\"`,
  'i',
)

const SECRET_AUTH_SCHEME_CHECK =
  /(?:["']?(?:proxy-)?authorization["']?\s*[:=]\s*)(?:[A-Za-z0-9_-]+\s+)+(?!\[REDACTED\](?:[\s,;'"{}<>&#)\]]|$))[^\s,;'"{}<>&#]+/i

const SECRET_KEY_VALUE_CHECK = new RegExp(
  `(?:["']?${SECRET_IDENTIFIER_SOURCE}["']?)\\s*[:=]\\s*(?:(?:"(?!\\[REDACTED\\]")(?:\\\\.|[^"\\\\])+")|(?:'(?!\\[REDACTED\\]')(?:\\\\.|[^'\\\\])+')|(?!["']|\\[REDACTED\\](?:[)\\]]*(?:[\\s,;'"{}<>&#]|$)))[^\\s,;'"{}<>&#]+)`,
  'i',
)

const SECRET_QUERY_PARAM_REPLACE = new RegExp(
  `([?&]${SECRET_IDENTIFIER_SOURCE}=)(?!\\[REDACTED\\](?:[&#\\s'"<>]|$))[^&#\\s'"<>]+`,
  'gi',
)

const SECRET_ESCAPED_JSON_REPLACE = new RegExp(
  `(\\\\"${SECRET_IDENTIFIER_SOURCE}\\\\"\\s*[:=]\\s*)\\\\"(?:[^"\\\\]|\\\\(?!").)*\\\\"`,
  'gi',
)

const SECRET_AUTH_SCHEME_REPLACE =
  /(["']?(?:proxy-)?authorization["']?\s*[:=]\s*)(?!["'])(?:[A-Za-z0-9_-]+\s+)+[^\s,;'"{}<>&#]+/gi

const SECRET_QUOTED_VALUE_REPLACE = new RegExp(
  `((?:["']?${SECRET_IDENTIFIER_SOURCE}["']?)\\s*[:=]\\s*)("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*')`,
  'gi',
)

const SECRET_UNQUOTED_VALUE_REPLACE = new RegExp(
  `((?:["']?${SECRET_IDENTIFIER_SOURCE}["']?)\\s*[:=]\\s*)(?!["']|\\[REDACTED\\](?:[)\\]]*(?:[\\s,;'"{}<>&#]|$)))[^\\s,;'"{}<>&#]+?(?=[)\\]]*(?:[\\s,;'"{}<>&#]|$))`,
  'gi',
)

const FORBIDDEN_SECRET_VALUE_RULES: readonly { readonly name: string, readonly pattern: RegExp }[] = [
  {
    name: 'pem_private_key',
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i,
  },
  {
    name: 'cookie_value',
    pattern: /__Host-eln\s*=(?!\[REDACTED\](?:[;\s,'"<>]|$))/i,
  },
  {
    name: 'bearer_token',
    pattern: /\bBearer\s+(?!\[REDACTED\](?:[\s,;'"{}<>&#)\]]|$))[^\s,;'"{}<>&#]+/i,
  },
  {
    name: 'basic_auth',
    pattern: /\bBasic\s+(?:(?!\[REDACTED\](?:[\s,;'"{}<>&#)\]]|$))(?:[A-Za-z0-9+/]{8,}={0,2}|\[REDACTED\][^\s,;'"{}<>&#]+))/i,
  },
  {
    name: 'auth_scheme_value',
    pattern: SECRET_AUTH_SCHEME_CHECK,
  },
  {
    name: 'secret_sk_key',
    pattern: /\bsk-[A-Za-z0-9_-]{4,}/,
  },
  {
    name: 'github_token',
    pattern: /\bghp_[A-Za-z0-9]{4,}/,
  },
  {
    name: 'aws_access_key',
    pattern: /\bAKIA[0-9A-Z]{16}\b/,
  },
  {
    name: 'google_api_key',
    pattern: /\bAIza[0-9A-Za-z_-]{10,}\b/,
  },
  {
    name: 'secret_query_param',
    pattern: SECRET_QUERY_PARAM_CHECK,
  },
  {
    name: 'escaped_json_secret_assignment',
    pattern: SECRET_ESCAPED_JSON_CHECK,
  },
  {
    name: 'secret_key_value_assignment',
    pattern: SECRET_KEY_VALUE_CHECK,
  },
  {
    name: 'imei_number',
    pattern: /(?<![0-9A-Fa-f])\b\d{15}\b(?![0-9A-Fa-f])/,
  },
  {
    name: 'windows_absolute_path',
    pattern: /(?<![A-Za-z0-9])[A-Za-z]:[\\/]/,
  },
  {
    name: 'posix_user_path',
    pattern: /(?<![A-Za-z0-9_])\/(?:Users|home)\//,
  },
]

const DEFAULT_DEFERRED_ITEMS: G09Report['deferred'] = [
  {
    ac: 'AC10',
    owner: 'A09',
    reason: '回收站与空空间恢复联调留 A09',
  },
  {
    ac: 'AC33–AC40',
    owner: 'N10 / A09',
    reason: 'Android 真机 APK 与覆盖升级实测另候授权留 N10/A09',
  },
]

const DEFAULT_OBSERVATION_SCOPE: G09NetworkObservationScope = {
  observedChannels: [],
  unobservedChannels: ['unspecified_transport_channels_not_verified'],
}

const DEFAULT_ATTRIBUTION_NOTICE =
  '归属说明：Codex 核心模块（A01–A05、A07）为黑盒交叉复核（codex_blackbox_cross_review）；Antigravity/A06 相关部分为作者自测（author_self_test），需由 Codex 另行开展独立负向复核。网络零 AI 结论仅限报告明列的 observedChannels，unobservedChannels 不得视为已核实。'

const NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
])

function normalizeKeyForSecretCheck(rawKey: string): string {
  return rawKey.replace(/[\s_-]+/g, '').toLowerCase()
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

function sanitizeSafeIdentifier(raw: string, fallback: string, maxLen = 64): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, maxLen)
  if (cleaned.length === 0) return fallback
  if (FORBIDDEN_SECRET_VALUE_RULES.some((rule) => rule.pattern.test(cleaned))) {
    return fallback
  }
  return cleaned
}

/**
 * Classifies an arbitrary thrown error strictly into a closed G09FailureCategory.
 * NEVER reads, echoes, or retains error.message or stack traces.
 */
export function classifyFailureCategory(error: unknown): G09FailureCategory {
  if (error instanceof Error) {
    const code = (error as { readonly code?: unknown }).code
    if (error.name === 'AssertionError' || code === 'ERR_ASSERTION') {
      return 'assertion_error'
    }
    if (error.name === 'TimeoutError' || code === 'ETIMEDOUT') {
      return 'timeout_error'
    }
    if (typeof code === 'string' && NETWORK_ERROR_CODES.has(code)) {
      return 'network_error'
    }
    if (error.name === 'SyntaxError') return 'syntax_error'
    if (error.name === 'TypeError') return 'type_error'
    if (error.name === 'RangeError') return 'range_error'
  }
  return 'unknown_error'
}

/**
 * Classifies a browser `pageerror` strictly into a closed category without ever retaining err.message.
 */
export function classifyPageError(error: unknown): G09FailureCategory {
  const base = classifyFailureCategory(error)
  return base === 'unknown_error' ? 'page_error' : base
}

/**
 * Produces a strictly formatted, free-text-free structured failure diagnostic
 * containing ONLY fixed category, safe step identifier, safe numeric count,
 * and optional safe detail code. Safe across JSON, Markdown, and console output.
 */
export function formatStructuredFailure(params: {
  readonly category: G09FailureCategory
  readonly stepId: string
  readonly failureCount: number
  readonly detailCode?: string | undefined
}): G09StructuredFailure {
  const safeStepId = sanitizeSafeIdentifier(params.stepId, 'unknown_step', 80)
  const safeCount =
    Number.isFinite(params.failureCount) && params.failureCount > 0
      ? Math.trunc(params.failureCount)
      : 1
  const safeDetailCode =
    params.detailCode !== undefined
      ? sanitizeSafeIdentifier(params.detailCode, 'detail', 64)
      : undefined
  const observedCode =
    safeDetailCode !== undefined
      ? `category=${params.category} step=${safeStepId} count=${safeCount} code=${safeDetailCode}`
      : `category=${params.category} step=${safeStepId} count=${safeCount}`

  return {
    category: params.category,
    stepId: safeStepId,
    failureCount: safeCount,
    ...(safeDetailCode !== undefined ? { detailCode: safeDetailCode } : {}),
    observedCode,
  }
}

export function sanitizeDiagnosticText(input: string): string {
  let out = input
  // PEM private key blocks and lone headers
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi,
    '[REDACTED]',
  )
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/gi, '[REDACTED]')
  // Session cookies
  out = out.replace(/__Host-eln\s*=\s*[^;\s,'"<>]*/gi, '[REDACTED]')
  // Bearer & Basic authorization tokens (including tampered [REDACTED]LEAK suffixes)
  out = out.replace(/\bBearer\s+[^\s,;'"{}<>&#]+/gi, '[REDACTED]')
  out = out.replace(
    /\bBasic\s+(?:[A-Za-z0-9+/]{8,}={0,2}|\[REDACTED\][^\s,;'"{}<>&#]*)/gi,
    '[REDACTED]',
  )
  // Multi-token Authorization headers (e.g. Authorization: Token secret999)
  out = out.replace(SECRET_AUTH_SCHEME_REPLACE, '$1[REDACTED]')
  // Common provider / cloud API keys
  out = out.replace(/\bsk-[A-Za-z0-9_-]{4,}/g, '[REDACTED]')
  out = out.replace(/\bghp_[A-Za-z0-9]{4,}/g, '[REDACTED]')
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]')
  out = out.replace(/\bAIza[0-9A-Za-z_-]{10,}\b/g, '[REDACTED]')
  // Query parameter secrets (?token=..., &accessToken=..., &oldPassword=...)
  out = out.replace(SECRET_QUERY_PARAM_REPLACE, '$1[REDACTED]')
  // JSON-escaped quoted compound key-value assignments (e.g. {\"oldPassword\":\"...\"})
  out = out.replace(SECRET_ESCAPED_JSON_REPLACE, '$1\\"[REDACTED]\\"')
  // Quoted / JSON compound key-value secret assignments (including multiline values)
  out = out.replace(
    SECRET_QUOTED_VALUE_REPLACE,
    (_match, prefix: string, quoted: string) => {
      const quote = quoted[0] ?? '"'
      return `${prefix}${quote}[REDACTED]${quote}`
    },
  )
  // Unquoted compound key-value secret assignments (e.g. x-csrf-token: ..., oldPassword=..., accessToken: ...)
  out = out.replace(SECRET_UNQUOTED_VALUE_REPLACE, '$1[REDACTED]')
  // Standalone 15-digit IMEI numbers (without touching hex digests)
  out = out.replace(/(?<![0-9A-Fa-f])\b\d{15}\b(?![0-9A-Fa-f])/g, '[REDACTED]')
  // Quoted absolute Windows drive paths (including spaces in directories or filenames)
  out = out.replace(/(["'])[A-Za-z]:[\\/][^"'\r\n]*\1/g, '$1[REDACTED]$1')
  // Unquoted absolute Windows drive paths (including spaces in directory segments like C:\Program Files\...)
  out = out.replace(
    /(?<![A-Za-z0-9])[A-Za-z]:\\+(?:[^\\/\r\n'"`<>,;:|*?{}[\]]+\\+)*[^\s'"`)\]},;]*/g,
    '[REDACTED]',
  )
  out = out.replace(
    /(?<![A-Za-z0-9])[A-Za-z]:\/+(?:[^\\/\r\n'"`<>,;:|*?{}[\]]+\/+)*[^\s'"`)\]},;]*/g,
    '[REDACTED]',
  )
  // Absolute POSIX user paths (/Users/..., /home/...)
  out = out.replace(/(?<![A-Za-z0-9_])\/(?:Users|home)\/[^\s'"`)\]},;]*/g, '[REDACTED]')
  return out
}

export function assertReportSanitized(
  report: unknown,
): { readonly ok: boolean, readonly violations: readonly string[] } {
  const violations: string[] = []
  const visited = new WeakSet<object>()

  const inspectString = (value: string, fieldPath: string): void => {
    for (const rule of FORBIDDEN_SECRET_VALUE_RULES) {
      if (rule.pattern.test(value)) {
        violations.push(`${fieldPath}: forbidden_secret_value(${rule.name})`)
      }
    }
  }

  const walk = (value: unknown, fieldPath: string, depth: number): void => {
    if (value === null || value === undefined) {
      return
    }
    if (typeof value === 'string') {
      inspectString(value, fieldPath)
      return
    }
    if (typeof value !== 'object') {
      return
    }
    if (value instanceof Uint8Array || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
      return
    }
    if (visited.has(value)) {
      return
    }
    if (depth > MAX_SANITIZE_DEPTH) {
      violations.push(`${fieldPath}: max_depth_exceeded`)
      return
    }
    visited.add(value)

    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        walk(value[i], `${fieldPath}[${i}]`, depth + 1)
      }
      return
    }

    if (value instanceof Map) {
      let idx = 0
      for (const [entryKey, entryVal] of value.entries()) {
        const entryPath = `${fieldPath}.MapEntry[${idx}]`
        if (typeof entryKey === 'string') {
          if (FORBIDDEN_SECRET_KEY_PATTERN.test(normalizeKeyForSecretCheck(entryKey))) {
            violations.push(`${entryPath}.key: forbidden_secret_key`)
          }
          inspectString(entryKey, `${entryPath}.key`)
        } else {
          walk(entryKey, `${entryPath}.key`, depth + 1)
        }
        walk(entryVal, `${entryPath}.value`, depth + 1)
        idx += 1
      }
      return
    }

    if (value instanceof Set) {
      let idx = 0
      for (const item of value.values()) {
        walk(item, `${fieldPath}.SetItem[${idx}]`, depth + 1)
        idx += 1
      }
      return
    }

    if (!isPlainObject(value)) {
      return
    }

    for (const key of Object.keys(value)) {
      const nextPath = fieldPath === 'root' ? key : `${fieldPath}.${key}`
      const normalizedKey = normalizeKeyForSecretCheck(key)
      if (FORBIDDEN_SECRET_KEY_PATTERN.test(normalizedKey)) {
        violations.push(`${nextPath}: forbidden_secret_key`)
      }
      walk(value[key], nextPath, depth + 1)
    }
  }

  walk(report, 'root', 0)

  return {
    ok: violations.length === 0,
    violations,
  }
}

export function createG09Report(params: {
  readonly environment: G09EnvironmentMeta
  readonly aiNetworkCallCount: number
  readonly outboundHosts: readonly string[]
  readonly networkObservationScope?: G09NetworkObservationScope | undefined
  readonly results: readonly G09AcResult[]
  readonly issues?: readonly G09IssueRecord[] | undefined
}): G09Report {
  const scope = params.networkObservationScope ?? DEFAULT_OBSERVATION_SCOPE
  return {
    format: G09_REPORT_FORMAT,
    task: 'G09',
    environment: params.environment,
    aiNetworkCallCount: params.aiNetworkCallCount,
    outboundHosts: [...params.outboundHosts],
    networkObservationScope: {
      observedChannels: [...scope.observedChannels],
      unobservedChannels: [...scope.unobservedChannels],
    },
    results: [...params.results],
    deferred: DEFAULT_DEFERRED_ITEMS.map((item) => ({ ...item })),
    issues: params.issues !== undefined ? [...params.issues] : [],
    attributionNotice: DEFAULT_ATTRIBUTION_NOTICE,
  }
}

export function formatG09ReportMarkdown(report: G09Report): string {
  const lines: string[] = []
  const env = report.environment

  lines.push('# G09 Stage A Verification Report')
  lines.push('')
  lines.push('## Environment')
  lines.push('')
  lines.push(`- **Format**: \`${escapeMarkdownCell(report.format)}\``)
  lines.push(`- **Task**: \`${escapeMarkdownCell(report.task)}\``)
  lines.push(`- **Date**: ${escapeMarkdownCell(env.date)}`)
  lines.push(`- **Base SHA**: \`${escapeMarkdownCell(env.baseSha)}\``)
  lines.push(`- **Seed**: \`${escapeMarkdownCell(env.seed)}\``)
  lines.push(`- **OS**: ${escapeMarkdownCell(env.os)}`)
  lines.push(`- **Node**: ${escapeMarkdownCell(env.nodeVersion)}`)
  lines.push(`- **Browser Channel**: ${escapeMarkdownCell(env.browserChannel)}`)
  lines.push(`- **PostgreSQL**: ${escapeMarkdownCell(env.postgresVersion)}`)
  lines.push(`- **Execution Mode**: \`${escapeMarkdownCell(env.executionMode)}\``)
  lines.push('')

  lines.push('## Attribution Notice')
  lines.push('')
  lines.push(sanitizeDiagnosticText(report.attributionNotice))
  lines.push('')

  lines.push('## Outbound Network & AI-Off Summary')
  lines.push('')
  lines.push(`- **AI Network Calls (Observed Scope)**: ${report.aiNetworkCallCount}`)
  lines.push(
    `- **Outbound Hosts (Observed Scope)**: ${
      report.outboundHosts.length > 0
        ? report.outboundHosts.map((host) => `\`${escapeMarkdownCell(sanitizeDiagnosticText(host))}\``).join(', ')
        : '(none)'
    }`,
  )
  lines.push(
    `- **Observed Channels**: ${
      report.networkObservationScope.observedChannels.length > 0
        ? report.networkObservationScope.observedChannels
            .map((ch) => `\`${escapeMarkdownCell(sanitizeDiagnosticText(ch))}\``)
            .join(', ')
        : '(none)'
    }`,
  )
  lines.push(
    `- **Unobserved Channels (NOT verified)**: ${
      report.networkObservationScope.unobservedChannels.length > 0
        ? report.networkObservationScope.unobservedChannels
            .map((ch) => `\`${escapeMarkdownCell(sanitizeDiagnosticText(ch))}\``)
            .join(', ')
        : '(none)'
    }`,
  )
  lines.push('')

  lines.push('## In-Scope Acceptance Criteria (AC01–AC09)')
  lines.push('')
  lines.push('| AC | Status | Attribution | Checks Passed | Checks Failed | Issues | Summary |')
  lines.push('| --- | --- | --- | ---: | ---: | --- | --- |')

  const resultByAc = new Map<G09AcId, G09AcResult>()
  for (const res of report.results) {
    resultByAc.set(res.ac, res)
  }

  for (const ac of G09_IN_SCOPE_ACS) {
    const res = resultByAc.get(ac)
    if (!res) {
      lines.push(`| ${ac} | blocked | mixed | 0 | 0 | — | Not recorded in report |`)
      continue
    }
    const issueList =
      res.issueIds.length > 0
        ? res.issueIds.map((id) => `\`${escapeMarkdownCell(id)}\``).join(', ')
        : '—'
    lines.push(
      `| ${res.ac} | ${res.status} | \`${res.attribution}\` | ${res.checksPassed} | ${res.checksFailed} | ${issueList} | ${escapeMarkdownCell(sanitizeDiagnosticText(res.summary))} |`,
    )
  }
  lines.push('')

  const detailedResults = report.results.filter((res) => res.details.length > 0)
  if (detailedResults.length > 0) {
    lines.push('### Verification Details')
    lines.push('')
    for (const res of detailedResults) {
      lines.push(`- **${res.ac}** (${res.status}):`)
      for (const detail of res.details) {
        lines.push(`  - ${sanitizeDiagnosticText(detail)}`)
      }
    }
    lines.push('')
  }

  lines.push('## Deferred Items')
  lines.push('')
  lines.push('| AC | Owner | Reason |')
  lines.push('| --- | --- | --- |')
  for (const item of report.deferred) {
    lines.push(
      `| ${escapeMarkdownCell(item.ac)} | ${escapeMarkdownCell(item.owner)} | ${escapeMarkdownCell(sanitizeDiagnosticText(item.reason))} |`,
    )
  }
  lines.push('')

  lines.push('## Issue Tickets')
  lines.push('')
  if (report.issues.length === 0) {
    lines.push('No issues recorded (0 tickets).')
  } else {
    for (const issue of report.issues) {
      lines.push(`### ${escapeMarkdownCell(issue.id)} [${issue.severity}] (${issue.owner})`)
      lines.push('')
      lines.push(`- **AC Refs**: ${issue.acRefs.join(', ')}`)
      lines.push(`- **Summary**: ${sanitizeDiagnosticText(issue.summary)}`)
      lines.push(`- **Expected**: ${sanitizeDiagnosticText(issue.expected)}`)
      lines.push(`- **Observed**: ${sanitizeDiagnosticText(issue.observed)}`)
      lines.push('- **Steps to Reproduce**:')
      for (let i = 0; i < issue.stepsToReproduce.length; i += 1) {
        const step = issue.stepsToReproduce[i]
        if (step !== undefined) {
          lines.push(`  ${i + 1}. ${sanitizeDiagnosticText(step)}`)
        }
      }
      lines.push('')
    }
  }

  return `${lines.join('\n').trimEnd()}\n`
}
