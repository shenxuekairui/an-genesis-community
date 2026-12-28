import {
  extractBasenameFromRawName,
  isBrowserFakePath,
  isUnsafePathSegment,
  normalizePathLocator,
  stripMatchingQuotes,
  validatePathTextCharacters,
} from './normalize.ts'
import {
  MAX_PATH_PREVIEW_ENTRIES,
  type AmbiguityResolutionDecision,
  type DirectoryIntakePreview,
  type ParsedPastedPathsResult,
  type PathEntryAvailability,
  type PathHierarchyNode,
  type PathIssue,
  type PathMatchCandidate,
  type PathMatchCandidateRef,
  type PathMatchStatus,
  type PathPreviewLimits,
  type PathSizeBand,
  type PreviewedPathEntry,
  type RawPathFileInput,
} from './types.ts'

const CAPTURE_TIME_RE =
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/u

/**
 * Mirrors contracts/directory.ts `validCaptureTime`: validates ISO-8601 syntax and civil calendar
 * time separately so impossible dates (e.g. Feb 30 or 24:00) are never normalized silently.
 */
export function isValidCaptureTimestamp(value: string): boolean {
  if (!CAPTURE_TIME_RE.test(value)) return false
  const civil = value.slice(0, 19)
  if (!Number.isFinite(Date.parse(value))) return false
  const civilDate = new Date(civil + 'Z')
  return !Number.isNaN(civilDate.getTime()) && civilDate.toISOString().slice(0, 19) === civil
}

/**
 * Mirrors contracts/directory.ts segment-by-segment NFC + toUpperCase + NFC folding for
 * directory manifest collision checks.
 */
export function canonicalDirectoryPathKey(normalizedPath: string): string {
  return normalizedPath
    .split('/')
    .map((part) => part.normalize('NFC').toUpperCase().normalize('NFC'))
    .join('/')
}

export const DEFAULT_PATH_PREVIEW_LIMITS: PathPreviewLimits = {
  promptBytes: 25 * 1024 * 1024,
  maxFileBytes: 100 * 1024 * 1024,
  maxEntries: MAX_PATH_PREVIEW_ENTRIES,
}

export function classifyPathSizeBand(
  bytes: number | null | undefined,
  limits: PathPreviewLimits = DEFAULT_PATH_PREVIEW_LIMITS,
): PathSizeBand {
  if (bytes === null || bytes === undefined) return 'unknown'
  if (!Number.isSafeInteger(bytes) || bytes < 0) return 'unknown'
  if (bytes > limits.maxFileBytes) return 'over_hard_limit'
  if (bytes > limits.promptBytes) return 'over_prompt'
  return 'within_prompt'
}

/**
 * Parses multi-line manually pasted paths (Windows/POSIX/UNC/relative/quoted)
 * as the browser fallback when directory picking or real local paths are unavailable.
 * Each non-empty line becomes an independent external-only RawPathFileInput.
 */
export function parsePastedPathLines(
  rawText: string,
  options: { readonly defaultDevice?: string | undefined } = {},
): ParsedPastedPathsResult {
  const lines = rawText.split(/\r\n|\n|\r/)
  const inputs: RawPathFileInput[] = []
  const issues: PathIssue[] = []
  let skippedBlankLines = 0

  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1
    const rawLine = lines[i] ?? ''
    if (rawLine.trim().length === 0) {
      skippedBlankLines += 1
      continue
    }

    const outerLine = rawLine.trim()
    const wasQuoted =
      outerLine.length >= 2 &&
      ((outerLine[0] === '"' && outerLine[outerLine.length - 1] === '"') ||
        (outerLine[0] === "'" && outerLine[outerLine.length - 1] === "'"))
    const unquoted = stripMatchingQuotes(rawLine)
    // Optional explicit `device::path` shorthand on unquoted lines (avoid confusing Windows drive `C:\...` or quoted literals).
    let device = options.defaultDevice?.trim() || undefined
    let locator = unquoted
    const sepIdx = wasQuoted ? -1 : unquoted.indexOf('::')
    if (sepIdx > 0) {
      const maybeDevice = unquoted.slice(0, sepIdx).trim()
      const maybePath = stripMatchingQuotes(unquoted.slice(sepIdx + 2))
      if (maybeDevice.length > 0 && maybePath.length > 0 && !/[\\/]/.test(maybeDevice)) {
        device = maybeDevice
        locator = maybePath
      }
    }

    const name = extractBasenameFromRawName(locator)
    inputs.push({
      name: name.length > 0 ? name : `line-${lineNum}`,
      locator,
      ...(device !== undefined ? { device } : {}),
      bytes: null,
      hasRealPath: !isBrowserFakePath(locator),
      externalOnly: true,
      origin: 'pasted_text',
      line: lineNum,
    })
  }

  return { inputs, skippedBlankLines, issues }
}

function normalizeTokenForMatch(value: string): string {
  return value.trim().replace(/\\/g, '/').toLowerCase()
}

export function candidateCompositeKey(candidate: PathMatchCandidateRef): string {
  return `${candidate.targetKind}:${candidate.targetId}`
}

export function matchEntryAgainstCandidates(
  normalizedPath: string | null,
  basename: string,
  candidates: readonly PathMatchCandidate[],
): {
  readonly status: PathMatchStatus
  readonly matched: readonly PathMatchCandidate[]
  readonly selectedCandidate: PathMatchCandidateRef | null
  readonly selectedCandidateKey: string | null
  readonly selectedCandidateId: string | null
} {
  if (candidates.length === 0) {
    return {
      status: 'unmatched',
      matched: [],
      selectedCandidate: null,
      selectedCandidateKey: null,
      selectedCandidateId: null,
    }
  }

  const normPath = normalizedPath ? normalizeTokenForMatch(normalizedPath) : ''
  const normBase = normalizeTokenForMatch(basename)
  const segments = normPath ? normPath.split('/').filter(Boolean) : []

  const matched: PathMatchCandidate[] = []
  const seenKeys = new Set<string>()

  for (const cand of candidates) {
    const compositeKey = candidateCompositeKey(cand)
    if (seenKeys.has(compositeKey)) continue
    let hit = false
    for (const rawTok of cand.matchTokens) {
      const tok = normalizeTokenForMatch(rawTok)
      if (tok.length === 0) continue
      if (normPath && (normPath === tok || normPath.includes(`/${tok}/`) || normPath.startsWith(`${tok}/`) || normPath.endsWith(`/${tok}`))) {
        hit = true
        break
      }
      if (segments.includes(tok)) {
        hit = true
        break
      }
      if (normBase === tok || (tok.length >= 2 && normBase.includes(tok))) {
        hit = true
        break
      }
    }
    if (hit) {
      seenKeys.add(compositeKey)
      matched.push(cand)
    }
  }

  // Deterministic ordering by composite key so candidate list order never alters outcome.
  matched.sort((a, b) => candidateCompositeKey(a).localeCompare(candidateCompositeKey(b)))

  if (matched.length === 1) {
    const winner = matched[0]!
    const selectedCandidate: PathMatchCandidateRef = {
      targetKind: winner.targetKind,
      targetId: winner.targetId,
    }
    return {
      status: 'matched',
      matched,
      selectedCandidate,
      selectedCandidateKey: candidateCompositeKey(selectedCandidate),
      selectedCandidateId: winner.targetId,
    }
  }
  if (matched.length > 1) {
    return {
      status: 'ambiguous',
      matched,
      selectedCandidate: null,
      selectedCandidateKey: null,
      selectedCandidateId: null,
    }
  }
  return {
    status: 'unmatched',
    matched: [],
    selectedCandidate: null,
    selectedCandidateKey: null,
    selectedCandidateId: null,
  }
}

type MutableTreeNode = {
  id: string
  name: string
  fullPath: string
  kind: 'directory' | 'file'
  depth: number
  entryId?: string | undefined
  hasSameNameCollision: boolean
  hasIssues: boolean
  childrenMap: Map<string, MutableTreeNode>
  childrenList: MutableTreeNode[]
}

function extractTreeRootPrefix(normalizedPath: string | null): string | null {
  if (!normalizedPath) return null
  if (normalizedPath.startsWith('//')) {
    const parts = normalizedPath.slice(2).split('/')
    if (parts.length >= 2 && parts[0] && parts[1]) {
      return `//${parts[0]}/${parts[1]}`
    }
    return null
  }
  if (/^[A-Za-z]:\//.test(normalizedPath)) {
    return normalizedPath.slice(0, 2)
  }
  if (normalizedPath.startsWith('/')) {
    return '/'
  }
  return null
}

export function buildPathHierarchyTree(
  entries: readonly PreviewedPathEntry[],
): readonly PathHierarchyNode[] {
  const rootsMap = new Map<string, MutableTreeNode>()
  const rootsList: MutableTreeNode[] = []

  const getOrCreateDir = (
    parentMap: Map<string, MutableTreeNode>,
    parentList: MutableTreeNode[],
    name: string,
    parentFullPath: string,
    depth: number,
  ): MutableTreeNode => {
    const existing = parentMap.get(name)
    if (existing) return existing
    const fullPath =
      parentFullPath === ''
        ? name
        : parentFullPath === '/'
          ? `/${name}`
          : `${parentFullPath}/${name}`
    const created: MutableTreeNode = {
      id: `dir:${fullPath}`,
      name,
      fullPath,
      kind: 'directory',
      depth,
      hasSameNameCollision: false,
      hasIssues: false,
      childrenMap: new Map(),
      childrenList: [],
    }
    parentMap.set(name, created)
    parentList.push(created)
    return created
  }

  for (const entry of entries) {
    const fileLabel = entry.basename || entry.rawName || entry.entryId
    const entryHasIssues = entry.issues.some((iss) => iss.severity === 'error' || iss.severity === 'warning')
    const hasSameName = entry.sameNameGroup !== null
    const rootPrefix = extractTreeRootPrefix(entry.normalizedPath)
    const dirSegments = entry.segments.length > 1 ? entry.segments.slice(0, -1) : []

    if (rootPrefix === null && dirSegments.length === 0) {
      const node: MutableTreeNode = {
        id: `file:${entry.entryId}`,
        name: fileLabel,
        fullPath: entry.normalizedPath ?? fileLabel,
        kind: 'file',
        depth: 0,
        entryId: entry.entryId,
        hasSameNameCollision: hasSameName,
        hasIssues: entryHasIssues,
        childrenMap: new Map(),
        childrenList: [],
      }
      rootsList.push(node)
      continue
    }

    let currentMap = rootsMap
    let currentList = rootsList
    let currentFullPath = ''
    let depth = 0

    if (rootPrefix !== null) {
      const rootDir = getOrCreateDir(currentMap, currentList, rootPrefix, '', depth)
      if (hasSameName) rootDir.hasSameNameCollision = true
      if (entryHasIssues) rootDir.hasIssues = true
      currentMap = rootDir.childrenMap
      currentList = rootDir.childrenList
      currentFullPath = rootDir.fullPath
      depth += 1
    }

    for (let d = 0; d < dirSegments.length; d += 1) {
      const seg = dirSegments[d]!
      const dirNode = getOrCreateDir(currentMap, currentList, seg, currentFullPath, depth)
      if (hasSameName) dirNode.hasSameNameCollision = true
      if (entryHasIssues) dirNode.hasIssues = true
      currentMap = dirNode.childrenMap
      currentList = dirNode.childrenList
      currentFullPath = dirNode.fullPath
      depth += 1
    }

    const fileNode: MutableTreeNode = {
      id: `file:${entry.entryId}`,
      name: fileLabel,
      fullPath:
        entry.normalizedPath ??
        (currentFullPath === '/' ? `/${fileLabel}` : `${currentFullPath}/${fileLabel}`),
      kind: 'file',
      depth,
      entryId: entry.entryId,
      hasSameNameCollision: hasSameName,
      hasIssues: entryHasIssues,
      childrenMap: new Map(),
      childrenList: [],
    }
    currentList.push(fileNode)
  }

  const freeze = (node: MutableTreeNode): PathHierarchyNode => ({
    id: node.id,
    name: node.name,
    fullPath: node.fullPath,
    kind: node.kind,
    depth: node.depth,
    ...(node.entryId !== undefined ? { entryId: node.entryId } : {}),
    hasSameNameCollision: node.hasSameNameCollision,
    hasIssues: node.hasIssues,
    children: node.childrenList.map(freeze),
  })

  return rootsList.map(freeze)
}

/**
 * Pure directory/file batch previewer for G12 (R10, AC14, AC19, AC20).
 * - Never reads disk or fabricates local absolute paths.
 * - Preserves original selection/paste order (`orderIndex`) and timestamps.
 * - Preserves same-name files in different folders as distinct entries with hierarchy collision flags.
 * - Isolates permission-denied and invalid entries without dropping valid sibling entries.
 */
export function previewDirectoryFiles(
  inputs: readonly RawPathFileInput[],
  options: {
    readonly limits?: PathPreviewLimits | undefined
    readonly candidates?: readonly PathMatchCandidate[] | undefined
  } = {},
): DirectoryIntakePreview {
  const limits: PathPreviewLimits = {
    promptBytes: options.limits?.promptBytes ?? DEFAULT_PATH_PREVIEW_LIMITS.promptBytes,
    maxFileBytes: options.limits?.maxFileBytes ?? DEFAULT_PATH_PREVIEW_LIMITS.maxFileBytes,
    maxEntries: options.limits?.maxEntries ?? DEFAULT_PATH_PREVIEW_LIMITS.maxEntries,
  }
  const maxEntries = limits.maxEntries ?? MAX_PATH_PREVIEW_ENTRIES
  const candidates = options.candidates ?? []

  const globalIssues: PathIssue[] = []
  const truncated = inputs.length > maxEntries
  const boundedInputs = truncated ? inputs.slice(0, maxEntries) : inputs

  if (truncated) {
    globalIssues.push({
      code: 'entry_limit_exceeded',
      severity: 'warning',
      message: `单次预览最多展示 ${maxEntries} 项，已保留前 ${maxEntries} 项，请分批整理剩余 ${inputs.length - maxEntries} 项。`,
    })
  }

  type DraftEntry = {
    entryId: string
    orderIndex: number
    origin: PreviewedPathEntry['origin']
    line?: number | undefined
    rawName: string
    basename: string
    directory: string
    normalizedPath: string | null
    segments: readonly string[]
    device?: string | undefined
    bytes: number | null
    mediaType?: string | undefined
    sha256?: string | undefined
    sizeBand: PathSizeBand
    availability: PathEntryAvailability
    hasRealPath: boolean
    requiresManualLocator: boolean
    permissionDenied: boolean
    externalOnly: boolean
    timestamps?: PreviewedPathEntry['timestamps'] | undefined
    issues: PathIssue[]
  }

  const drafts: DraftEntry[] = []

  // Pre-collect explicit trimmed IDs so generated IDs NEVER collide with explicit IDs
  // (e.g., input a has explicit `path-entry-2` while input b has no ID).
  const reservedExplicitIds = new Set<string>()
  for (const raw of boundedInputs) {
    const explicit = raw.id?.trim()
    if (explicit) reservedExplicitIds.add(explicit)
  }
  const allocatedIds = new Set<string>()
  let autoEntrySeq = 1

  const allocateUniqueEntryId = (
    explicitRaw: string | undefined,
  ): { readonly entryId: string; readonly duplicateExplicit: boolean } => {
    const explicit = explicitRaw?.trim()
    if (explicit && explicit.length > 0) {
      if (!allocatedIds.has(explicit)) {
        allocatedIds.add(explicit)
        return { entryId: explicit, duplicateExplicit: false }
      }
      let dupSuffix = 2
      let candidateId = `${explicit}#dup-${dupSuffix}`
      while (allocatedIds.has(candidateId) || reservedExplicitIds.has(candidateId)) {
        dupSuffix += 1
        candidateId = `${explicit}#dup-${dupSuffix}`
      }
      allocatedIds.add(candidateId)
      return { entryId: candidateId, duplicateExplicit: true }
    }

    let candidateId = `path-entry-${autoEntrySeq}`
    while (allocatedIds.has(candidateId) || reservedExplicitIds.has(candidateId)) {
      autoEntrySeq += 1
      candidateId = `path-entry-${autoEntrySeq}`
    }
    allocatedIds.add(candidateId)
    autoEntrySeq += 1
    return { entryId: candidateId, duplicateExplicit: false }
  }

  for (let i = 0; i < boundedInputs.length; i += 1) {
    const raw = boundedInputs[i]!
    const { entryId, duplicateExplicit } = allocateUniqueEntryId(raw.id)
    const origin = raw.origin ?? 'file_picker'
    const entryIssues: PathIssue[] = []
    if (duplicateExplicit) {
      entryIssues.push({
        code: 'duplicate_entry_id',
        severity: 'warning',
        entryId,
        ...(raw.line !== undefined ? { line: raw.line } : {}),
        message: `检测到重复的显式条目标识「${raw.id?.trim()}」，已自动分配独立键「${entryId}」以防覆盖或串项。`,
      })
    }
    const device = raw.device?.trim() || undefined

    // Validate device string if provided.
    if (device !== undefined) {
      entryIssues.push(...validatePathTextCharacters(device, { entryId, line: raw.line }))
    }

    // Validate bytes if provided.
    let validBytes: number | null = null
    if (raw.bytes !== null && raw.bytes !== undefined) {
      if (!Number.isSafeInteger(raw.bytes) || raw.bytes < 0) {
        entryIssues.push({
          code: 'invalid_size',
          severity: 'error',
          entryId,
          ...(raw.line !== undefined ? { line: raw.line } : {}),
          message: '文件大小不是有效的非负整数。',
        })
      } else {
        validBytes = raw.bytes
      }
    }

    const sizeBand = classifyPathSizeBand(validBytes, limits)
    const isExternalInput = raw.externalOnly === true || sizeBand === 'over_hard_limit'
    let resolvedExternalOnly = isExternalInput

    // Always validate raw.name characters so NUL/bidi/control never slip through.
    const rawNameCharIssues = validatePathTextCharacters(raw.name, { entryId, line: raw.line })

    // Case 1: OS/Browser explicitly reported permission denied on this item.
    if (raw.permissionDenied === true) {
      const candidatePath = raw.locator ?? raw.relativePath ?? raw.name
      const basename =
        rawNameCharIssues.length > 0
          ? ''
          : extractBasenameFromRawName(raw.name || candidatePath)
      const norm = candidatePath
        ? normalizePathLocator(candidatePath, { allowAbsolute: true, entryId, line: raw.line })
        : null
      for (const charIssue of rawNameCharIssues) {
        if (!entryIssues.some((existing) => existing.code === charIssue.code)) {
          entryIssues.push(charIssue)
        }
      }
      entryIssues.push({
        code: 'permission_denied',
        severity: 'error',
        entryId,
        ...(raw.line !== undefined ? { line: raw.line } : {}),
        message: '无权限读取该项目，已跳过内容读取；可改用手工粘贴位置登记或调整权限后重试。',
      })
      drafts.push({
        entryId,
        orderIndex: i,
        origin,
        ...(raw.line !== undefined ? { line: raw.line } : {}),
        rawName: raw.name,
        basename,
        directory: norm?.ok ? norm.directory : '',
        normalizedPath: norm?.ok ? norm.normalized : null,
        segments: norm?.ok ? norm.segments : [],
        ...(device !== undefined ? { device } : {}),
        bytes: validBytes,
        ...(raw.mediaType !== undefined ? { mediaType: raw.mediaType } : {}),
        ...(raw.sha256 !== undefined ? { sha256: raw.sha256.toLowerCase() } : {}),
        sizeBand,
        availability: 'permission_denied',
        hasRealPath: false,
        requiresManualLocator: true,
        permissionDenied: true,
        externalOnly: true,
        ...(raw.timestamps !== undefined ? { timestamps: raw.timestamps } : {}),
        issues: entryIssues,
      })
      continue
    }

    // Determine the authoritative path text without ever inventing a fake absolute path.
    // Preserve non-empty whitespace/control strings so they are validated rather than silently ignored.
    const hasExplicitLocator =
      raw.locator !== null && raw.locator !== undefined && raw.locator.length > 0
    const hasExplicitRelativePath =
      raw.relativePath !== null && raw.relativePath !== undefined && raw.relativePath.length > 0
    const explicitPathCandidate = hasExplicitLocator
      ? raw.locator!
      : hasExplicitRelativePath
        ? raw.relativePath!
        : null

    const browserGaveFakePath =
      (explicitPathCandidate !== null && isBrowserFakePath(explicitPathCandidate)) ||
      isBrowserFakePath(raw.name)

    const hasRealOriginalName =
      rawNameCharIssues.length === 0 &&
      !isBrowserFakePath(raw.name) &&
      raw.name.trim().length > 0 &&
      !/[\\/]/.test(raw.name)

    let hasRealPath =
      raw.hasRealPath === false || browserGaveFakePath
        ? false
        : explicitPathCandidate !== null

    let normalizedPath: string | null = null
    let directory = ''
    let segments: readonly string[] = []
    let basename = rawNameCharIssues.length > 0 ? '' : extractBasenameFromRawName(raw.name)

    const appendRawNameCharIssues = () => {
      for (const charIssue of rawNameCharIssues) {
        if (!entryIssues.some((existing) => existing.code === charIssue.code)) {
          entryIssues.push(charIssue)
        }
      }
    }

    if (explicitPathCandidate !== null) {
      const isFlexibleManualLocator =
        !isExternalInput &&
        !hasExplicitRelativePath &&
        (origin === 'manual_locator' || origin === 'pasted_text')

      if (isExternalInput) {
        const norm = normalizePathLocator(explicitPathCandidate, {
          allowAbsolute: true,
          trimOuterWhitespace: false,
          entryId,
          line: raw.line,
        })
        entryIssues.push(...norm.issues)
        appendRawNameCharIssues()
        if (!norm.ok || norm.isBrowserFakePath) {
          hasRealPath = false
        }
        if (norm.ok) {
          normalizedPath = norm.normalized
          directory = norm.directory
          segments = norm.segments
          basename =
            origin === 'manual_locator' && hasRealOriginalName
              ? raw.name
              : norm.basename || basename
        } else if (norm.isBrowserFakePath) {
          basename = norm.basename || basename
        }
      } else if (isFlexibleManualLocator) {
        // Distinguish absolute external locators (always external_only, never renaming original file)
        // from relative managed directory backfills (must pass strict directory limits + leaf parity).
        const probeNorm = normalizePathLocator(explicitPathCandidate, {
          allowAbsolute: true,
          trimOuterWhitespace: false,
          entryId,
          line: raw.line,
        })
        if (probeNorm.isAbsoluteLike) {
          resolvedExternalOnly = true
          entryIssues.push(...probeNorm.issues)
          appendRawNameCharIssues()
          if (!probeNorm.ok || probeNorm.isBrowserFakePath) {
            hasRealPath = false
          }
          if (probeNorm.ok) {
            normalizedPath = probeNorm.normalized
            directory = probeNorm.directory
            segments = probeNorm.segments
            basename = hasRealOriginalName ? raw.name : probeNorm.basename || basename
          } else if (probeNorm.isBrowserFakePath) {
            basename = probeNorm.basename || basename
          }
        } else {
          const norm = normalizePathLocator(explicitPathCandidate, {
            allowAbsolute: false,
            trimOuterWhitespace: false,
            entryId,
            line: raw.line,
          })
          entryIssues.push(...norm.issues)
          appendRawNameCharIssues()
          if (!norm.ok || norm.isBrowserFakePath) {
            hasRealPath = false
          }
          if (norm.ok) {
            if (!hasRealOriginalName || raw.name !== norm.basename || raw.name.length > 255) {
              entryIssues.push({
                code: 'path_traversal',
                severity: 'error',
                entryId,
                ...(raw.line !== undefined ? { line: raw.line } : {}),
                message: '文件名与相对路径末尾文件名不一致，已拒绝该托管目录项。',
              })
            } else {
              normalizedPath = norm.normalized
              directory = norm.directory
              segments = norm.segments
              basename = norm.basename
            }
          } else if (norm.isBrowserFakePath) {
            basename = norm.basename || basename
          }
        }
      } else {
        const norm = normalizePathLocator(explicitPathCandidate, {
          allowAbsolute: false,
          trimOuterWhitespace: false,
          entryId,
          line: raw.line,
        })
        entryIssues.push(...norm.issues)
        appendRawNameCharIssues()
        if (!norm.ok || norm.isBrowserFakePath) {
          hasRealPath = false
        }
        if (norm.ok) {
          if (raw.name !== norm.basename || raw.name.trim().length === 0 || raw.name.length > 255) {
            entryIssues.push({
              code: 'path_traversal',
              severity: 'error',
              entryId,
              ...(raw.line !== undefined ? { line: raw.line } : {}),
              message: '文件名与相对路径末尾文件名不一致，已拒绝该托管目录项。',
            })
          } else {
            normalizedPath = norm.normalized
            directory = norm.directory
            segments = norm.segments
            basename = norm.basename
          }
        } else if (norm.isBrowserFakePath) {
          basename = norm.basename || basename
        }
      }
    } else {
      // Bare filename only (browser file picker gave File.name with empty webkitRelativePath).
      entryIssues.push(...rawNameCharIssues)
      if (raw.name.trim().length === 0) {
        entryIssues.push({
          code: 'empty_path',
          severity: 'error',
          entryId,
          ...(raw.line !== undefined ? { line: raw.line } : {}),
          message: '文件名为空，无法预览。',
        })
      } else if (browserGaveFakePath) {
        const stripped = normalizePathLocator(raw.name, {
          allowAbsolute: true,
          trimOuterWhitespace: false,
          entryId,
          line: raw.line,
        })
        for (const issue of stripped.issues) {
          if (!entryIssues.some((existing) => existing.code === issue.code)) {
            entryIssues.push(issue)
          }
        }
        basename = stripped.basename || basename
      } else if (
        raw.name !== raw.name.trim() ||
        isUnsafePathSegment(raw.name, { enforceDirectoryLimits: !resolvedExternalOnly }) ||
        /[\\/]/.test(raw.name)
      ) {
        entryIssues.push({
          code: 'path_traversal',
          severity: 'error',
          entryId,
          ...(raw.line !== undefined ? { line: raw.line } : {}),
          message: '原始文件名包含非法分隔符、冒号、越界段或首尾空白/末尾点号，未静默改名，已拒绝该项。',
        })
      } else {
        segments = basename ? [basename] : []
        const isManagedCandidateWithoutPath = !resolvedExternalOnly && validBytes !== null
        if (resolvedExternalOnly || raw.hasRealPath === false) {
          entryIssues.push({
            code: 'no_real_path',
            severity: isManagedCandidateWithoutPath ? 'info' : 'warning',
            entryId,
            ...(raw.line !== undefined ? { line: raw.line } : {}),
            message: isManagedCandidateWithoutPath
              ? '浏览器未提供本机真实路径（系统不会编造绝对路径）；当前可直接暂存托管上传，如需仅登记位置引用请手工补填路径。'
              : '浏览器未提供本机真实路径，请手工填写设备与目录位置，系统不会编造绝对路径。',
          })
        }
      }
    }

    if (
      !resolvedExternalOnly &&
      typeof raw.timestamps?.capturedAt === 'string' &&
      !isValidCaptureTimestamp(raw.timestamps.capturedAt)
    ) {
      entryIssues.push({
        code: 'invalid_timestamp',
        severity: 'error',
        entryId,
        ...(raw.line !== undefined ? { line: raw.line } : {}),
        message: '采集时间（capturedAt）格式无效或日期时间不存在，请提供合法的带时区 ISO-8601 时间戳。',
      })
    }

    if (sizeBand === 'over_hard_limit') {
      entryIssues.push({
        code: 'over_hard_limit',
        severity: 'warning',
        entryId,
        ...(raw.line !== undefined ? { line: raw.line } : {}),
        message: '文件超过托管硬上限，不可托管上传，可选择仅登记位置引用。',
      })
    } else if (sizeBand === 'over_prompt' && !resolvedExternalOnly) {
      entryIssues.push({
        code: 'over_prompt_threshold',
        severity: 'info',
        entryId,
        ...(raw.line !== undefined ? { line: raw.line } : {}),
        message: '文件超过常规同步提示阈值，可选择托管同步或仅登记外部位置。',
      })
    }

    const hasError = entryIssues.some((iss) => iss.severity === 'error')
    const externalOnly = resolvedExternalOnly
    const canStageManagedWithoutRealPath =
      !browserGaveFakePath && !externalOnly && validBytes !== null
    const requiresManualLocator =
      !hasError &&
      (browserGaveFakePath ||
        (externalOnly && !hasRealPath) ||
        (raw.hasRealPath === false && normalizedPath === null && !canStageManagedWithoutRealPath))

    let availability: PathEntryAvailability
    if (hasError) {
      availability = 'invalid'
    } else if (requiresManualLocator) {
      availability = 'needs_manual_locator'
    } else if (externalOnly) {
      availability = 'external_only'
    } else {
      availability = 'managed_candidate'
    }

    drafts.push({
      entryId,
      orderIndex: i,
      origin,
      ...(raw.line !== undefined ? { line: raw.line } : {}),
      rawName: raw.name,
      basename,
      directory,
      normalizedPath,
      segments,
      ...(device !== undefined ? { device } : {}),
      bytes: validBytes,
      ...(raw.mediaType !== undefined ? { mediaType: raw.mediaType } : {}),
      ...(raw.sha256 !== undefined ? { sha256: raw.sha256.toLowerCase() } : {}),
      sizeBand,
      availability,
      hasRealPath,
      requiresManualLocator,
      permissionDenied: false,
      externalOnly,
      ...(raw.timestamps !== undefined ? { timestamps: raw.timestamps } : {}),
      issues: entryIssues,
    })
  }

  // Pass 2: detect exact/NFC-equivalent duplicate paths, file-vs-directory prefix collisions,
  // mixed directory-vs-bare managed batches, same-name files in distinct directories, and duplicate digests.
  // Memoize segment NFC+UPPER+NFC folding and build ancestor prefixes incrementally in O(N*D)
  // without relaxing depth, length, or collision checks.
  const isCollisionEligible = (d: DraftEntry): boolean =>
    d.availability === 'managed_candidate' || d.availability === 'external_only'

  const foldSegmentCache = new Map<string, string>()
  const foldSegment = (part: string): string => {
    const cached = foldSegmentCache.get(part)
    if (cached !== undefined) return cached
    const folded = part.normalize('NFC').toUpperCase().normalize('NFC')
    foldSegmentCache.set(part, folded)
    return folded
  }

  const hasManagedDirectoryEntry = drafts.some(
    (d) =>
      d.availability === 'managed_candidate' &&
      !d.externalOnly &&
      d.normalizedPath !== null,
  )
  const hasManagedBareEntry = drafts.some(
    (d) =>
      d.availability === 'managed_candidate' &&
      !d.externalOnly &&
      d.normalizedPath === null,
  )
  const isMixedManagedDirectoryBatch = hasManagedDirectoryEntry && hasManagedBareEntry

  type CollisionTrieNode = {
    children: Map<string, CollisionTrieNode>
    leafCount: number
    hasDescendant: boolean
  }

  const createTrieNode = (): CollisionTrieNode => ({
    children: new Map(),
    leafCount: 0,
    hasDescendant: false,
  })

  const trieRoots = new Map<string, CollisionTrieNode>()
  const entryCollisionWalk = new Map<
    number,
    { readonly root: CollisionTrieNode; readonly leaf: CollisionTrieNode; readonly ancestors: readonly CollisionTrieNode[] }
  >()
  const digestCount = new Map<string, number>()

  const resolveTrieNamespaceKey = (d: DraftEntry): string => {
    const scope = !d.externalOnly
      ? 'managed'
      : `external::${foldSegment(d.device ?? '')}`
    const rootPrefix = extractTreeRootPrefix(d.normalizedPath)
    if (rootPrefix === null) return `${scope}::rel`
    if (rootPrefix.startsWith('//')) {
      const parts = rootPrefix.slice(2).split('/')
      return `${scope}::unc::${foldSegment(parts[0] ?? '')}/${foldSegment(parts[1] ?? '')}`
    }
    if (rootPrefix === '/') return `${scope}::posix`
    return `${scope}::win::${foldSegment(rootPrefix)}`
  }

  for (let idx = 0; idx < drafts.length; idx += 1) {
    const d = drafts[idx]!
    if (d.normalizedPath && d.segments.length > 0 && isCollisionEligible(d)) {
      const nsKey = resolveTrieNamespaceKey(d)
      let rootNode = trieRoots.get(nsKey)
      if (!rootNode) {
        rootNode = createTrieNode()
        trieRoots.set(nsKey, rootNode)
      }
      let cur = rootNode
      const ancestors: CollisionTrieNode[] = []
      for (let s = 0; s < d.segments.length; s += 1) {
        const folded = foldSegment(d.segments[s]!)
        let child = cur.children.get(folded)
        if (!child) {
          child = createTrieNode()
          cur.children.set(folded, child)
        }
        if (s < d.segments.length - 1) {
          child.hasDescendant = true
          ancestors.push(child)
        }
        cur = child
      }
      cur.leafCount += 1
      entryCollisionWalk.set(idx, { root: rootNode, leaf: cur, ancestors })
    }
    if (d.sha256 && /^[0-9a-f]{64}$/.test(d.sha256)) {
      digestCount.set(d.sha256, (digestCount.get(d.sha256) ?? 0) + 1)
    }
  }

  let duplicatePathCount = 0

  // Pass 2a: apply mixed-directory demotion and exact/prefix collision checks before computing same-name groups.
  const evaluated = drafts.map((d, draftIndex) => {
    const issues = [...d.issues]
    let availability = d.availability
    let requiresManualLocator = d.requiresManualLocator

    if (
      isMixedManagedDirectoryBatch &&
      availability === 'managed_candidate' &&
      !d.externalOnly &&
      d.normalizedPath === null
    ) {
      availability = 'needs_manual_locator'
      requiresManualLocator = true
      for (let idx = issues.length - 1; idx >= 0; idx -= 1) {
        if (issues[idx]?.code === 'no_real_path') {
          issues.splice(idx, 1)
        }
      }
      issues.push({
        code: 'no_real_path',
        severity: 'warning',
        entryId: d.entryId,
        ...(d.line !== undefined ? { line: d.line } : {}),
        message:
          '同批包含带目录层级的托管文件，无相对路径的裸文件不可与目录项混在同一托管清单中，请补充相对路径或分批上传。',
      })
    }

    let duplicatePathGroup: string | null = null
    const walk = entryCollisionWalk.get(draftIndex)
    if (d.normalizedPath && walk !== undefined) {
      const hasExactOrNfcDup = walk.leaf.leafCount > 1
      let hasPrefixCollision = walk.leaf.hasDescendant
      if (!hasPrefixCollision) {
        for (let k = 0; k < walk.ancestors.length; k += 1) {
          if (walk.ancestors[k]!.leafCount > 0) {
            hasPrefixCollision = true
            break
          }
        }
      }
      if (hasExactOrNfcDup || hasPrefixCollision) {
        duplicatePathGroup = d.normalizedPath
        duplicatePathCount += 1
        if (hasPrefixCollision) {
          availability = 'invalid'
          issues.push({
            code: 'duplicate_path',
            severity: 'error',
            entryId: d.entryId,
            ...(d.line !== undefined ? { line: d.line } : {}),
            message: `路径「${d.normalizedPath}」与同批目录/文件层级冲突，已阻止暂存，请调整目录结构。`,
          })
        } else if (!d.externalOnly) {
          availability = 'invalid'
          issues.push({
            code: 'duplicate_path',
            severity: 'error',
            entryId: d.entryId,
            ...(d.line !== undefined ? { line: d.line } : {}),
            message: `托管目录中发现重复或大小写/规范化等价路径「${d.normalizedPath}」，已阻止暂存，请去除重复项后重试。`,
          })
        } else {
          issues.push({
            code: 'duplicate_path',
            severity: 'warning',
            entryId: d.entryId,
            ...(d.line !== undefined ? { line: d.line } : {}),
            message: `发现重复路径「${d.normalizedPath}」，未静默覆盖，请核对是否重复选择。`,
          })
        }
      }
    }

    return {
      draft: d,
      issues,
      availability,
      requiresManualLocator,
      duplicatePathGroup,
    }
  })

  // Pass 2b: compute same-name groups exclusively across surviving non-invalid, non-denied entries.
  const basenameDirs = new Map<string, Set<string>>()
  const basenameEntryCount = new Map<string, number>()
  for (const item of evaluated) {
    const { draft: d, availability } = item
    if (d.basename && availability !== 'invalid' && availability !== 'permission_denied') {
      const baseKey = d.basename.normalize('NFC').toLowerCase()
      basenameEntryCount.set(baseKey, (basenameEntryCount.get(baseKey) ?? 0) + 1)
      let dirSet = basenameDirs.get(baseKey)
      if (!dirSet) {
        dirSet = new Set<string>()
        basenameDirs.set(baseKey, dirSet)
      }
      dirSet.add(d.directory.normalize('NFC').toLowerCase())
    }
  }

  const sameNameGroups = new Set<string>()
  const duplicateDigestGroups = new Set<string>()

  const entries: PreviewedPathEntry[] = evaluated.map((item) => {
    const { draft: d, issues, availability, requiresManualLocator, duplicatePathGroup } = item

    let sameNameGroup: string | null = null
    if (d.basename && availability !== 'invalid' && availability !== 'permission_denied') {
      const baseKey = d.basename.normalize('NFC').toLowerCase()
      const distinctDirs = basenameDirs.get(baseKey)
      const count = basenameEntryCount.get(baseKey) ?? 0
      if (count > 1 && distinctDirs && (distinctDirs.size > 1 || duplicatePathGroup === null)) {
        sameNameGroup = d.basename
        sameNameGroups.add(baseKey)
        issues.push({
          code: 'same_name_different_folder',
          severity: 'info',
          entryId: d.entryId,
          ...(d.line !== undefined ? { line: d.line } : {}),
          message: `存在多个同名文件「${d.basename}」，已按完整目录层级分别保留，绝不互相覆盖。`,
        })
      }
    }

    let duplicateDigestGroup: string | null = null
    if (d.sha256 && (digestCount.get(d.sha256) ?? 0) > 1) {
      duplicateDigestGroup = d.sha256
      duplicateDigestGroups.add(d.sha256)
      issues.push({
        code: 'duplicate_digest',
        severity: 'info',
        entryId: d.entryId,
        ...(d.line !== undefined ? { line: d.line } : {}),
        message: '检测到相同内容摘要的原件，仅提示可复用原件，不会自动合并为同一次实验。',
      })
    }

    const matchResult =
      availability === 'invalid' || availability === 'permission_denied'
        ? {
            status: 'unmatched' as const,
            matched: [] as readonly PathMatchCandidate[],
            selectedCandidate: null,
            selectedCandidateKey: null,
            selectedCandidateId: null,
          }
        : matchEntryAgainstCandidates(d.normalizedPath, d.basename, candidates)

    return {
      entryId: d.entryId,
      orderIndex: d.orderIndex,
      origin: d.origin,
      ...(d.line !== undefined ? { line: d.line } : {}),
      rawName: d.rawName,
      basename: d.basename,
      directory: d.directory,
      normalizedPath: d.normalizedPath,
      segments: d.segments,
      ...(d.device !== undefined ? { device: d.device } : {}),
      bytes: d.bytes,
      ...(d.mediaType !== undefined ? { mediaType: d.mediaType } : {}),
      ...(d.sha256 !== undefined ? { sha256: d.sha256 } : {}),
      sizeBand: d.sizeBand,
      availability,
      hasRealPath: d.hasRealPath,
      requiresManualLocator,
      permissionDenied: d.permissionDenied,
      externalOnly: d.externalOnly,
      duplicatePathGroup,
      sameNameGroup,
      duplicateDigestGroup,
      matchStatus: matchResult.status,
      matchCandidates: matchResult.matched,
      selectedCandidate: matchResult.selectedCandidate,
      selectedCandidateKey: matchResult.selectedCandidateKey,
      selectedCandidateId: matchResult.selectedCandidateId,
      ...(d.timestamps !== undefined ? { timestamps: d.timestamps } : {}),
      issues,
    }
  })

  let validCount = 0
  let managedCandidateCount = 0
  let externalOnlyCount = 0
  let needsManualLocatorCount = 0
  let permissionDeniedCount = 0
  let invalidCount = 0
  let matchedCount = 0
  let ambiguousCount = 0
  let unmatchedCount = 0
  let knownTotalBytes = 0
  let unknownSizeCount = 0
  let overPromptCount = 0
  let overHardLimitCount = 0

  for (const entry of entries) {
    if (entry.availability === 'managed_candidate') {
      validCount += 1
      managedCandidateCount += 1
    } else if (entry.availability === 'external_only') {
      validCount += 1
      externalOnlyCount += 1
    } else if (entry.availability === 'needs_manual_locator') {
      needsManualLocatorCount += 1
    } else if (entry.availability === 'permission_denied') {
      permissionDeniedCount += 1
    } else {
      invalidCount += 1
    }

    if (entry.matchStatus === 'matched') matchedCount += 1
    else if (entry.matchStatus === 'ambiguous') ambiguousCount += 1
    else unmatchedCount += 1

    if (entry.bytes !== null) {
      knownTotalBytes += entry.bytes
    } else {
      unknownSizeCount += 1
    }

    if (entry.sizeBand === 'over_prompt') overPromptCount += 1
    if (entry.sizeBand === 'over_hard_limit') overHardLimitCount += 1
  }

  const allIssues: PathIssue[] = [
    ...globalIssues,
    ...entries.flatMap((entry) => entry.issues),
  ]

  return {
    entries,
    tree: buildPathHierarchyTree(entries),
    summary: {
      totalEntries: entries.length,
      validCount,
      managedCandidateCount,
      externalOnlyCount,
      needsManualLocatorCount,
      permissionDeniedCount,
      invalidCount,
      duplicatePathCount,
      sameNameGroupCount: sameNameGroups.size,
      duplicateDigestGroupCount: duplicateDigestGroups.size,
      matchedCount,
      ambiguousCount,
      unmatchedCount,
      knownTotalBytes,
      unknownSizeCount,
      overPromptCount,
      overHardLimitCount,
      truncated,
    },
    issues: allIssues,
  }
}

/**
 * Pure helper to apply an explicit user disambiguation decision to an ambiguous entry
 * without mutating the original preview or silently auto-picking a candidate.
 */
export function applyAmbiguityResolution(
  entry: PreviewedPathEntry,
  decision: AmbiguityResolutionDecision,
): PreviewedPathEntry {
  if (decision.action === 'keep_pending') {
    return {
      ...entry,
      matchStatus: entry.matchCandidates.length > 1 ? 'ambiguous' : entry.matchStatus,
      selectedCandidate: null,
      selectedCandidateKey: null,
      selectedCandidateId: null,
    }
  }
  if (decision.action === 'stage_unlinked') {
    return {
      ...entry,
      matchStatus: 'unmatched',
      selectedCandidate: null,
      selectedCandidateKey: null,
      selectedCandidateId: null,
    }
  }
  const matches = entry.matchCandidates.filter(
    (c) => c.targetKind === decision.candidateKind && c.targetId === decision.candidateId,
  )
  if (matches.length !== 1) {
    return entry
  }
  const found = matches[0]!
  const selectedCandidate: PathMatchCandidateRef = {
    targetKind: found.targetKind,
    targetId: found.targetId,
  }
  return {
    ...entry,
    matchStatus: 'matched',
    selectedCandidate,
    selectedCandidateKey: candidateCompositeKey(selectedCandidate),
    selectedCandidateId: found.targetId,
  }
}
