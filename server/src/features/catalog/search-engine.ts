import type { Folder } from '../../../../contracts/catalog.ts'
import type { RecordView, SourceRef } from '../../../../contracts/records.ts'
import type { SourcePage } from '../../../../contracts/source-catalog.ts'
import {
  buildOccurredSortKey,
  countCodePoints,
  getExplicitOccurredDate,
  hasForbiddenUnicode,
  invertFixedIsoKey,
  normalizeInstantSortKey,
  parsePlainIsoDate,
} from './date-utils.ts'
import type {
  CatalogAvailability,
  CatalogMatchKind,
  CatalogParsedChip,
  CatalogSearchFilters,
  CatalogSearchHit,
  CatalogSearchItemKind,
  CatalogSearchMode,
} from './types.ts'

export const MAX_QUERY_CODE_POINTS = 512
export const MAX_SNIPPET_CODE_POINTS = 140
const MAX_LABEL_CODE_POINTS = 80

export const MATCH_KIND_PRIORITY: Readonly<Record<CatalogMatchKind, number>> = {
  exact_code: 100,
  filename: 90,
  title: 75,
  tag_or_folder: 70,
  body: 60,
  source_text: 50,
  unfiled_raw: 45,
  thumbnail_visual: 40,
  date: 35,
  related: 20,
}

const ALL_SECTION_KEYS = [
  'purpose',
  'plan',
  'procedure',
  'materials',
  'observation',
  'result',
  'interpretation',
  'todo',
] as const

const LEADING_DISPLAY_CODE_RE =
  /^(?:[【\[（(]\s*|编号\s*[:：]\s*)?([A-Za-z]{1,6}-\d{1,6})(?=$|[\s）)】\]」·,:;：；。，])/
const TOKEN_CODE_RE = /^[A-Za-z]{1,6}-\d{1,6}$/
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g
const IMAGE_MEDIA_RE = /^image\//i
const PH_TERM_RE = /^ph\s+([0-9]+(?:\.[0-9]+)?)$/
const NUMERIC_UNIT_PAIR_RE = /^[-−+]?\d+(?:\.\d+)?$/
const SHORT_UNIT_TOKEN_RE = /^(?:v|mv|kv|ma|a|ua|μa|ml|ul|μl|l|mg|g|kg|mm|m|mol|hz|khz|mhz|nm|um|μm|cm|℃|k|min|h|s|bar|pa|kpa|mpa|rpm|wt%|%)$/i

export function isCountedRunRecord(record: RecordView): boolean {
  return (
    typeof record.runId === 'string' &&
    record.runId.length > 0 &&
    (record.kind === 'experiment' || record.kind === 'plan') &&
    (record.execution === 'running' ||
      record.execution === 'ended' ||
      record.execution === 'aborted')
  )
}

export function normalizeSearchText(input: string): string {
  return input
    .replace(/[\u2212\u2013\u2014\uff0d]/g, '-')
    .replace(/\u3000/g, ' ')
    .replace(CONTROL_CHAR_RE, ' ')
    .toLowerCase()
}

function sanitizeDisplayText(input: string): string {
  return input.replace(CONTROL_CHAR_RE, ' ').replace(/\s+/g, ' ').trim()
}

function sliceCodePoints(input: string, start: number, end: number): string {
  const cps = Array.from(input)
  return cps.slice(Math.max(0, start), Math.min(cps.length, end)).join('')
}

function boundDisplayLabel(input: string, maxCodePoints = MAX_LABEL_CODE_POINTS): string {
  const clean = sanitizeDisplayText(input)
  if (countCodePoints(clean) <= maxCodePoints) return clean
  return `${sliceCodePoints(clean, 0, maxCodePoints - 1)}…`
}

/**
 * Extracts a bounded Unicode-code-point-safe snippet centered around the matched term.
 * Never dumps full raw source text into browser search responses.
 */
export function makeBoundedSnippet(
  rawText: string,
  needle?: string | undefined,
  maxCodePoints = MAX_SNIPPET_CODE_POINTS,
): string {
  const clean = sanitizeDisplayText(rawText)
  if (!clean) return ''
  const cps = Array.from(clean)
  if (cps.length <= maxCodePoints) return clean

  if (needle && needle.trim().length > 0) {
    const normClean = normalizeSearchText(clean)
    const normNeedle = normalizeSearchText(needle.trim())
    const idxUtf16 = normClean.indexOf(normNeedle)
    if (idxUtf16 >= 0) {
      const prefixCps = Array.from(clean.slice(0, idxUtf16)).length
      const needleCps = Array.from(normNeedle).length
      const contextBefore = Math.floor((maxCodePoints - Math.min(needleCps, 32)) / 2)
      const start = Math.max(0, prefixCps - Math.max(12, contextBefore))
      const end = Math.min(cps.length, start + maxCodePoints)
      const adjustedStart = Math.max(0, end - maxCodePoints)
      const core = cps.slice(adjustedStart, end).join('')
      return `${adjustedStart > 0 ? '…' : ''}${core}${end < cps.length ? '…' : ''}`
    }
  }
  return `${sliceCodePoints(clean, 0, maxCodePoints - 1)}…`
}

export function extractRecordDisplayCode(
  record: RecordView,
  resolveCode?: ((record: RecordView) => string | undefined) | undefined,
): string | undefined {
  if (resolveCode) {
    const custom = resolveCode(record)
    if (typeof custom === 'string' && custom.trim().length > 0 && !hasForbiddenUnicode(custom)) {
      return custom.trim()
    }
  }
  const firstLine = (record.body.split(/\r?\n/, 1)[0] ?? '').trim()
  const firstMatch = LEADING_DISPLAY_CODE_RE.exec(firstLine)
  if (firstMatch?.[1]) return firstMatch[1]
  for (const key of ALL_SECTION_KEYS) {
    const field = record.sections[key]
    if (!field) continue
    const m = LEADING_DISPLAY_CODE_RE.exec((field.split(/\r?\n/, 1)[0] ?? '').trim())
    if (m?.[1]) return m[1]
  }
  return undefined
}

export function extractRecordTitle(record: RecordView, code?: string | undefined): string {
  const firstLine = sanitizeDisplayText(record.body.split(/\r?\n/, 1)[0] ?? '')
  if (firstLine.length > 0) {
    return boundDisplayLabel(firstLine, MAX_LABEL_CODE_POINTS)
  }
  for (const key of ALL_SECTION_KEYS) {
    const val = record.sections[key]
    if (!val) continue
    const clean = sanitizeDisplayText(val.split(/\r?\n/, 1)[0] ?? '')
    if (clean.length > 0) {
      return boundDisplayLabel(clean, MAX_LABEL_CODE_POINTS)
    }
  }
  return code ? `${code}（无正文）` : `未命名记录 ${record.recordId.slice(0, 8)}`
}

export function extractRecordSummary(record: RecordView): string {
  const parts: string[] = []
  if (record.body.trim().length > 0) parts.push(record.body)
  for (const key of ALL_SECTION_KEYS) {
    const val = record.sections[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      parts.push(val)
    }
  }
  return makeBoundedSnippet(parts.join(' · '), undefined, 120)
}

export type SourceCatalogEntryLike = SourcePage['items'][number]

export function pinnedSourceKey(sourceId: string, version: number): string {
  return `${sourceId}@${version}`
}

export function collectDeduplicatedRecordSourceRefs(record: RecordView): readonly SourceRef[] {
  const seen = new Set<string>()
  const out: SourceRef[] = []
  const all: SourceRef[] = [...record.sourceRefs]
  for (const ev of record.events) {
    if (ev.sourceRefs) all.push(...ev.sourceRefs)
  }
  for (const ref of all) {
    const key = `${ref.sourceId}@${ref.version}#${ref.locator ? JSON.stringify(ref.locator) : 'whole'}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(ref)
  }
  return out
}

function collectDeduplicatedEventSourceRefs(record: RecordView): readonly SourceRef[] {
  const seen = new Set<string>()
  const out: SourceRef[] = []
  for (const ev of record.events) {
    if (!ev.sourceRefs) continue
    for (const ref of ev.sourceRefs) {
      const key = `${ref.sourceId}@${ref.version}#${ref.locator ? JSON.stringify(ref.locator) : 'whole'}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push(ref)
    }
  }
  return out
}

export function getSourceFilenames(entry: SourceCatalogEntryLike): readonly string[] {
  if (entry.source.kind === 'managed') {
    return entry.source.files.map((f) => f.name)
  }
  if (entry.source.kind === 'external') {
    const out: string[] = []
    if (entry.source.locator) out.push(entry.source.locator)
    const details = entry.source.details
    if (details?.filename) out.push(details.filename)
    const parts = entry.source.locator.split(/[\\/]/).filter(Boolean)
    const base = parts[parts.length - 1]
    if (base && !out.includes(base)) out.push(base)
    return out
  }
  return []
}

export function isManagedImageSource(entry: SourceCatalogEntryLike): boolean {
  return (
    entry.source.kind === 'managed' &&
    entry.source.files.some((file) => IMAGE_MEDIA_RE.test(file.mediaType))
  )
}

export function isUntranscribedSource(entry: SourceCatalogEntryLike): boolean {
  if (!isManagedImageSource(entry)) return false
  const noteText = typeof entry.note === 'string' ? entry.note.trim() : ''
  const titleText = typeof entry.source.title === 'string' ? entry.source.title.trim() : ''
  return noteText.length === 0 && titleText.length === 0
}

export function classifySourceAvailability(entry: SourceCatalogEntryLike): CatalogAvailability {
  if (entry.source.kind === 'external') return 'external'
  if (entry.source.kind === 'managed') {
    if (entry.files.some((f) => f.state !== 'verified')) return 'missing'
    if (isUntranscribedSource(entry)) return 'untranscribed_image'
    return 'managed'
  }
  return 'managed'
}

/**
 * Computes availability strictly from exact pinned (sourceId, version) entries (NEVER falls back
 * to latest version!) and respects page/region locators when inspecting multi-page managed sources.
 */
export function classifyRecordAvailability(
  record: RecordView,
  sourceByPinnedKey: ReadonlyMap<string, SourceCatalogEntryLike>,
  hasSourcePort = true,
): {
  readonly availability?: CatalogAvailability | undefined
  readonly hasUntranscribedImage: boolean
  readonly hasExternalOnly: boolean
  readonly primaryFilename?: string | undefined
  readonly externalDevice?: string | undefined
  readonly externalLocator?: string | undefined
} {
  let hasManaged = false
  let hasMissing = false
  let hasExternal = false
  let hasImageSource = false
  let hasTextSource = false
  let primaryDisplayBound = false
  let primaryFilename: string | undefined
  let externalDevice: string | undefined
  let externalLocator: string | undefined

  const allRefs = collectDeduplicatedRecordSourceRefs(record)

  for (const ref of allRefs) {
    const entry = sourceByPinnedKey.get(pinnedSourceKey(ref.sourceId, ref.version))
    if (!entry) {
      if (hasSourcePort) hasMissing = true
      continue
    }
    if (entry.source.kind === 'managed') {
      hasManaged = true
      if (ref.locator && (ref.locator.kind === 'page' || ref.locator.kind === 'region')) {
        const idx = ref.locator.page - 1
        const meta = entry.source.files[idx]
        const slot = meta
          ? entry.files.find((f) => f.localFileId === meta.localFileId)
          : undefined
        if (!slot || !meta || slot.state !== 'verified') {
          hasMissing = true
        }
        if (meta) {
          if (IMAGE_MEDIA_RE.test(meta.mediaType)) hasImageSource = true
          if (!primaryDisplayBound) {
            primaryFilename = meta.name
            primaryDisplayBound = true
          }
        }
      } else {
        if (entry.files.some((f) => f.state !== 'verified')) hasMissing = true
        if (isManagedImageSource(entry)) hasImageSource = true
        if (!primaryDisplayBound && entry.source.files[0]?.name) {
          primaryFilename = entry.source.files[0].name
          primaryDisplayBound = true
        }
      }
    } else if (entry.source.kind === 'external') {
      hasExternal = true
      // Bind locator, device, and filename atomically from ONE source entry so different sources never mix.
      if (!primaryDisplayBound) {
        externalLocator = entry.source.locator
        externalDevice = entry.source.details?.device ?? entry.source.device
        primaryFilename = entry.source.details?.filename ?? entry.source.locator
        primaryDisplayBound = true
      }
    } else if (entry.source.kind === 'text') {
      hasTextSource = true
    }
  }

  const hasMeaningfulRecordText =
    record.body.trim().length > 0 ||
    Object.values(record.sections).some((v) => typeof v === 'string' && v.trim().length > 0)
  const hasUntranscribedImage = hasImageSource && !hasTextSource && !hasMeaningfulRecordText
  const hasExternalOnly = hasExternal && !hasManaged && !hasTextSource

  let availability: CatalogAvailability | undefined
  if (hasMissing) availability = 'missing'
  else if (hasUntranscribedImage) availability = 'untranscribed_image'
  else if (hasExternalOnly) availability = 'external'
  else if (hasManaged) availability = 'managed'

  return {
    availability,
    hasUntranscribedImage,
    hasExternalOnly,
    primaryFilename,
    externalDevice,
    externalLocator,
  }
}

export type ParsedSmartQuery = {
  readonly rawTrimmed: string
  readonly mode: CatalogSearchMode
  readonly terms: readonly string[]
  readonly chips: readonly CatalogParsedChip[]
  readonly inferredDateFrom?: string | undefined
  readonly inferredDateTo?: string | undefined
  readonly inferredUnfiledOnly: boolean
  readonly inferredUntranscribedOnly: boolean
  readonly inferredTags: readonly string[]
}

export function parseCatalogQuery(rawQuery: string, mode: CatalogSearchMode): ParsedSmartQuery {
  const rawTrimmed = rawQuery.trim()
  if (rawTrimmed.length === 0) {
    return {
      rawTrimmed: '',
      mode,
      terms: [],
      chips: [],
      inferredUnfiledOnly: false,
      inferredUntranscribedOnly: false,
      inferredTags: [],
    }
  }

  if (mode === 'literal') {
    return {
      rawTrimmed,
      mode,
      terms: [rawTrimmed],
      chips: [],
      inferredUnfiledOnly: false,
      inferredUntranscribedOnly: false,
      inferredTags: [],
    }
  }

  const chips: CatalogParsedChip[] = []
  const seenChipIds = new Set<string>()
  const pushChip = (chip: CatalogParsedChip) => {
    if (seenChipIds.has(chip.id)) return
    seenChipIds.add(chip.id)
    chips.push(chip)
  }

  let working = rawTrimmed
  const inferredDates: string[] = []
  let inferredUnfiledOnly = false
  let inferredUntranscribedOnly = false
  const inferredTags: string[] = []
  const extraTerms: string[] = []

  // Extract ONLY standalone whitespace/Chinese-punctuation-delimited ISO dates.
  // Filenames & paths like "2026-12-23.png", "scan-2026-12-23.png", "scan(2026-12-23).png",
  // "[2026-12-23].tif", or "dir/2026-12-23/fid" stay literal terms!
  working = working.replace(
    /(^|[\s，。；,;])(\d{4}-\d{2}-\d{2})(?=$|[\s，。；,;])/g,
    (full, leading: string, dateStr: string) => {
      if (parsePlainIsoDate(dateStr)) {
        if (inferredDates.length < 2) {
          if (!inferredDates.includes(dateStr)) {
            inferredDates.push(dateStr)
          }
          return `${leading} `
        }
      }
      return full
    },
  )

  let inferredDateFrom: string | undefined
  let inferredDateTo: string | undefined
  if (inferredDates.length === 1) {
    inferredDateFrom = inferredDates[0]
    inferredDateTo = inferredDates[0]
    pushChip({
      id: `auto:date:${inferredDates[0]}`,
      kind: 'date_range',
      label: `日期：${inferredDates[0]}`,
      value: inferredDates[0]!,
      autoParsed: true,
      removable: true,
    })
  } else if (inferredDates.length === 2) {
    const sorted = [...inferredDates].sort()
    inferredDateFrom = sorted[0]
    inferredDateTo = sorted[1]
    pushChip({
      id: `auto:date:${sorted[0]}..${sorted[1]}`,
      kind: 'date_range',
      label: `日期：${sorted[0]} 至 ${sorted[1]}`,
      value: `${sorted[0]}..${sorted[1]}`,
      autoParsed: true,
      removable: true,
    })
  }

  // Extract pH <value> pattern ONLY when followed by token boundary (not e.g. pH 2.5+)
  working = working.replace(
    /(?:^|\s)(pH[\s=:：]*([0-9]+(?:\.[0-9]+)?))(?=$|\s|[，。；,;)）\]】])/gi,
    (full, _expr: string, num: string) => {
      const label = `pH ${num}`
      pushChip({
        id: `auto:ph:${num}`,
        kind: 'auto_parsed',
        label,
        value: label,
        autoParsed: true,
        removable: true,
      })
      if (!extraTerms.includes(label)) extraTerms.push(label)
      return /^\s/.test(full) ? ' ' : ''
    },
  )

  // Extract ONLY standalone leading #tag tokens; never strip mid-filename "#" (e.g. "out#2.png")
  // or filename-extension tokens (e.g. "#2.png").
  working = working.replace(
    /(^|[\s，。；,;])#([^\s#]{1,40})(?=$|[\s，。；,;])/g,
    (full, leading: string, tag: string) => {
      if (/\.[A-Za-z0-9]{1,8}$/.test(tag) || /[\\/]/.test(tag)) {
        return full
      }
      if (!inferredTags.includes(tag)) inferredTags.push(tag)
      pushChip({
        id: `auto:tag:${tag}`,
        kind: 'tag',
        label: `标签：${tag}`,
        value: tag,
        autoParsed: true,
        removable: true,
      })
      return `${leading} `
    },
  )

  // Extract unfiled / untranscribed shortcut keywords
  if (/(?:^|\s)未整理(?=$|\s)/.test(working)) {
    inferredUnfiledOnly = true
    working = working.replace(/(?:^|\s)未整理(?=$|\s)/g, ' ')
    pushChip({
      id: 'auto:unfiled',
      kind: 'unfiled_only',
      label: '仅未整理',
      value: 'unfiled',
      autoParsed: true,
      removable: true,
    })
  }
  if (/(?:^|\s)(?:无转写图|无转写)(?=$|\s)/.test(working)) {
    inferredUntranscribedOnly = true
    working = working.replace(/(?:^|\s)(?:无转写图|无转写)(?=$|\s)/g, ' ')
    pushChip({
      id: 'auto:untranscribed',
      kind: 'untranscribed_only',
      label: '仅无转写原图',
      value: 'untranscribed',
      autoParsed: true,
      removable: true,
    })
  }

  const rawTokens = working
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)

  // Keep numeric + unit pairs together (e.g. "-1.40" + "V" -> "-1.40 V")
  const baseTerms: string[] = []
  for (let i = 0; i < rawTokens.length; i += 1) {
    const cur = rawTokens[i]!
    const next = rawTokens[i + 1]
    if (
      next &&
      NUMERIC_UNIT_PAIR_RE.test(cur) &&
      SHORT_UNIT_TOKEN_RE.test(next)
    ) {
      baseTerms.push(`${cur} ${next}`)
      i += 1
    } else {
      baseTerms.push(cur)
    }
  }

  return {
    rawTrimmed,
    mode,
    terms: [...baseTerms, ...extraTerms],
    chips,
    inferredDateFrom,
    inferredDateTo,
    inferredUnfiledOnly,
    inferredUntranscribedOnly,
    inferredTags,
  }
}

function matchesTerm(haystackNorm: string, termNorm: string, mode: CatalogSearchMode): boolean {
  if (termNorm.length === 0) return false
  if (mode === 'smart') {
    const phMatch = PH_TERM_RE.exec(termNorm)
    if (phMatch?.[1]) {
      const escaped = phMatch[1].replace('.', '\\.')
      // Strict digit boundary: "pH 2.5" MUST NOT match "pH 2.55"!
      return new RegExp(`ph[\\s=:：]*${escaped}(?=$|[^0-9.])`).test(haystackNorm)
    }
  }
  return haystackNorm.includes(termNorm)
}

function filenameExactOrBasenameMatch(filenames: readonly string[], queryNorm: string): string | null {
  for (const name of filenames) {
    const norm = normalizeSearchText(name)
    if (norm === queryNorm) return name
    const parts = norm.split(/[\\/]/).filter(Boolean)
    const base = parts[parts.length - 1]
    if (base && base === queryNorm) return name
  }
  return null
}

function filenameContainsMatch(filenames: readonly string[], termNorm: string): string | null {
  for (const name of filenames) {
    if (normalizeSearchText(name).includes(termNorm)) return name
  }
  return null
}

function findMatchedVisibleManagedPages<
  T extends { readonly page: number, readonly file: { readonly name: string } },
>(
  visiblePages: readonly T[],
  filenames: readonly string[],
  rawNorm: string,
  termNorms: readonly string[],
  exactFile: string | null,
  partialFile: string | null,
): readonly T[] {
  if (exactFile) {
    return visiblePages.filter(
      (p) => filenameExactOrBasenameMatch([p.file.name], rawNorm) !== null,
    )
  }
  if (partialFile) {
    const filenameTerms = termNorms.filter((t) => filenameContainsMatch(filenames, t) !== null)
    if (filenameTerms.length === 0) return []
    if (filenameTerms.length === 1) {
      const exactSingle = visiblePages.filter(
        (p) => filenameExactOrBasenameMatch([p.file.name], filenameTerms[0]!) !== null,
      )
      if (exactSingle.length > 0) return exactSingle
    }
    const allTermMatches = visiblePages.filter((p) =>
      filenameTerms.every((t) => filenameContainsMatch([p.file.name], t) !== null),
    )
    if (allTermMatches.length > 0) return allTermMatches
    return visiblePages.filter((p) =>
      filenameTerms.some((t) => filenameContainsMatch([p.file.name], t) !== null),
    )
  }
  return []
}

type RecordFilenameEntry = {
  readonly name: string
  readonly ref: SourceRef
  readonly refKey: string
  readonly page: number | null
}

function deduplicateRecordFilenameEntries(
  entries: readonly RecordFilenameEntry[],
): readonly RecordFilenameEntry[] {
  const seen = new Set<string>()
  const out: RecordFilenameEntry[] = []
  for (const entry of entries) {
    const key = `${entry.refKey}@${entry.page ?? 'any'}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(entry)
  }
  return out
}

function findMatchedRecordFilenameEntries(
  entries: readonly RecordFilenameEntry[],
  filenames: readonly string[],
  rawNorm: string,
  termNorms: readonly string[],
  exactFilename: string | null,
  partialFilename: string | null,
): readonly RecordFilenameEntry[] {
  if (exactFilename) {
    return deduplicateRecordFilenameEntries(
      entries.filter((e) => filenameExactOrBasenameMatch([e.name], rawNorm) !== null),
    )
  }
  if (partialFilename) {
    const filenameTerms = termNorms.filter((t) => filenameContainsMatch(filenames, t) !== null)
    if (filenameTerms.length === 0) return []
    if (filenameTerms.length === 1) {
      const exactSingle = deduplicateRecordFilenameEntries(
        entries.filter((e) => filenameExactOrBasenameMatch([e.name], filenameTerms[0]!) !== null),
      )
      if (exactSingle.length > 0) return exactSingle
    }
    const allTermMatches = deduplicateRecordFilenameEntries(
      entries.filter((e) =>
        filenameTerms.every((t) => filenameContainsMatch([e.name], t) !== null),
      ),
    )
    if (allTermMatches.length > 0) return allTermMatches
    return deduplicateRecordFilenameEntries(
      entries.filter((e) =>
        filenameTerms.some((t) => filenameContainsMatch([e.name], t) !== null),
      ),
    )
  }
  return []
}

function extractRecordedDateCandidates(isoTimestamp: string): readonly string[] {
  const out: string[] = []
  const rawPrefix = isoTimestamp.slice(0, 10)
  if (parsePlainIsoDate(rawPrefix)) {
    out.push(rawPrefix)
  }
  const utcDate = normalizeInstantSortKey(isoTimestamp).slice(0, 10)
  if (parsePlainIsoDate(utcDate) && !out.includes(utcDate)) {
    out.push(utcDate)
  }
  return out
}

function recordMatchesDateRange(
  record: RecordView,
  dateFrom: string | undefined,
  dateTo: string | undefined,
): { readonly matched: boolean, readonly matchedByEntryTime: boolean } {
  if (!dateFrom && !dateTo) return { matched: true, matchedByEntryTime: false }
  if (dateFrom && dateTo && dateFrom > dateTo) return { matched: false, matchedByEntryTime: false }
  const recDate = getExplicitOccurredDate(record.occurred)
  const candidateDates: string[] = []
  if (recDate) candidateDates.push(recDate)
  for (const ev of record.events) {
    const evDate = getExplicitOccurredDate(ev.occurred)
    if (evDate) candidateDates.push(evDate)
  }
  if (
    candidateDates.some(
      (d) => (!dateFrom || d >= dateFrom) && (!dateTo || d <= dateTo),
    )
  ) {
    return { matched: true, matchedByEntryTime: false }
  }
  // Dated records NEVER fall back to createdAt; undated records (recDate === null) remain retrievable
  // by recorded/entry time even if dated follow-up events were later appended (never fabricating occurred!).
  if (recDate === null) {
    const entryDates = extractRecordedDateCandidates(record.createdAt)
    const matched = entryDates.some(
      (d) => (!dateFrom || d >= dateFrom) && (!dateTo || d <= dateTo),
    )
    return { matched, matchedByEntryTime: matched }
  }
  return { matched: false, matchedByEntryTime: false }
}

function sourceMatchesDateRange(
  entry: SourceCatalogEntryLike,
  dateFrom: string | undefined,
  dateTo: string | undefined,
): boolean {
  if (!dateFrom && !dateTo) return true
  if (dateFrom && dateTo && dateFrom > dateTo) return false
  const createdDates = extractRecordedDateCandidates(entry.createdAt)
  if (createdDates.length === 0) return false
  return createdDates.some((d) => (!dateFrom || d >= dateFrom) && (!dateTo || d <= dateTo))
}

type TextInterval = { readonly start: number, readonly end: number }

type SourceVersionCoverage = {
  wholeReferenced: boolean
  partialWholeReferenced: boolean
  readonly textIntervals: TextInterval[]
  readonly referencedPages: Set<number>
  readonly wholeCoveringRecords: RecordView[]
  readonly partialWholeCoveringRecords: RecordView[]
  readonly pageCoveringRecords: Map<number, RecordView[]>
}

function computeUncoveredTextIntervals(
  rawText: string,
  covered: readonly TextInterval[],
  preSplitCodePoints?: readonly string[] | undefined,
): readonly { readonly start: number, readonly end: number, readonly text: string }[] {
  const cps = preSplitCodePoints ?? Array.from(rawText)
  const total = cps.length
  if (total === 0) return []
  const clamped = covered
    .map((iv) => ({
      start: Math.max(0, Math.min(total, iv.start)),
      end: Math.max(0, Math.min(total, iv.end)),
    }))
    .filter((iv) => iv.end > iv.start)
    .sort((a, b) => a.start - b.start || a.end - b.end)

  const merged: TextInterval[] = []
  for (const iv of clamped) {
    const last = merged[merged.length - 1]
    if (!last || iv.start > last.end) {
      merged.push({ start: iv.start, end: iv.end })
    } else if (iv.end > last.end) {
      merged[merged.length - 1] = { start: last.start, end: iv.end }
    }
  }

  const gaps: { readonly start: number, readonly end: number, readonly text: string }[] = []
  const pushTrimmedGap = (rawStart: number, rawEnd: number) => {
    let s = rawStart
    let e = rawEnd
    while (s < e && /\s/.test(cps[s] ?? '')) s += 1
    while (e > s && /\s/.test(cps[e - 1] ?? '')) e -= 1
    if (e > s) {
      gaps.push({ start: s, end: e, text: cps.slice(s, e).join('') })
    }
  }
  let cursor = 0
  for (const iv of merged) {
    if (iv.start > cursor) {
      pushTrimmedGap(cursor, iv.start)
    }
    cursor = Math.max(cursor, iv.end)
  }
  if (cursor < total) {
    pushTrimmedGap(cursor, total)
  }
  return gaps
}

export type ScoredSearchCandidate = {
  readonly hit: CatalogSearchHit
  readonly priority: number
  readonly subScore: number
  readonly sortKey: string
  readonly countsAsRun: boolean
  readonly runId?: string | undefined
}

export function buildSearchSortKey(
  priority: number,
  subScore: number,
  hasExplicitDate: boolean,
  fixed24Recency: string,
  id: string,
): string {
  const invPri = String(999 - Math.min(999, Math.max(0, priority))).padStart(3, '0')
  const invSub = String(999 - Math.min(999, Math.max(0, subScore))).padStart(3, '0')
  // Dated records sort slightly ahead of undated records on identical recency timestamps
  const datedBit = hasExplicitDate ? '0' : '1'
  const invRecency = invertFixedIsoKey(fixed24Recency)
  return `${invPri}|${invSub}|${datedBit}|${invRecency}|${id}`
}

export type ExecuteSearchInput = {
  readonly records: readonly RecordView[]
  readonly folders: readonly Folder[]
  /** Latest sources returned by SourceCatalogPort.list() (for unfiled source search). */
  readonly sources: readonly SourceCatalogEntryLike[]
  /** Optional additional pinned historical sources resolved via SourceCatalogPort.read(). */
  readonly pinnedSources?: readonly SourceCatalogEntryLike[] | undefined
  /** Optional invalidated child record IDs from undone splits (excluded ONLY from unfiled coverage & nested split parentage, never from history). */
  readonly undoneSplitIds?: ReadonlySet<string> | undefined
  readonly hasSourcePort?: boolean | undefined
  readonly query: string
  readonly mode: CatalogSearchMode
  readonly filters: CatalogSearchFilters
  readonly resolveCode?: ((record: RecordView) => string | undefined) | undefined
}

export type ExecuteSearchOutput = {
  readonly candidates: readonly ScoredSearchCandidate[]
  readonly parsedChips: readonly CatalogParsedChip[]
  readonly distinctRunCount: number
  readonly effectiveDateFrom: string | null
  readonly effectiveDateTo: string | null
  readonly effectiveUnfiledOnly: boolean
  readonly effectiveUntranscribedOnly: boolean
}

function pickFirstMatchingTerm(
  haystackNorm: string,
  terms: readonly string[],
  mode: CatalogSearchMode,
): string | undefined {
  for (const term of terms) {
    if (matchesTerm(haystackNorm, normalizeSearchText(term), mode)) {
      return term
    }
  }
  return terms[0]
}

export function executeCatalogSearch(input: ExecuteSearchInput): ExecuteSearchOutput {
  const parsed = parseCatalogQuery(input.query, input.mode)
  const filters = input.filters
  const mode = input.mode

  // Intersect explicit date range with inferred smart-query date range cleanly
  let effectiveDateFrom = filters.dateFrom
  let effectiveDateTo = filters.dateTo
  if (parsed.inferredDateFrom) {
    effectiveDateFrom =
      effectiveDateFrom && effectiveDateFrom > parsed.inferredDateFrom
        ? effectiveDateFrom
        : parsed.inferredDateFrom
  }
  if (parsed.inferredDateTo) {
    effectiveDateTo =
      effectiveDateTo && effectiveDateTo < parsed.inferredDateTo
        ? effectiveDateTo
        : parsed.inferredDateTo
  }

  const effectiveUnfiledOnly = Boolean(filters.unfiledOnly || parsed.inferredUnfiledOnly)
  const effectiveUntranscribedOnly = Boolean(
    filters.untranscribedImagesOnly || parsed.inferredUntranscribedOnly,
  )

  // Merge explicit filters.tag AND smart-parsed #tags (union, both required)
  const activeTagSet = new Set<string>()
  if (filters.tag && filters.tag.trim().length > 0) {
    activeTagSet.add(normalizeSearchText(filters.tag.trim()))
  }
  for (const tag of parsed.inferredTags) {
    if (tag.trim().length > 0) activeTagSet.add(normalizeSearchText(tag.trim()))
  }
  const activeTagFilter = Array.from(activeTagSet)

  const activeFolders = input.folders.filter((f) => !f.removed)
  const foldersByRecordId = new Map<string, Folder[]>()
  for (const folder of activeFolders) {
    for (const rid of folder.recordIds) {
      const list = foldersByRecordId.get(rid)
      if (list) list.push(folder)
      else foldersByRecordId.set(rid, [folder])
    }
  }

  // Strictly keyed by exact (sourceId, version) — NEVER silently fall back to latest version!
  const sourceByPinnedKey = new Map<string, SourceCatalogEntryLike>()
  for (const src of input.sources) {
    sourceByPinnedKey.set(pinnedSourceKey(src.sourceId, src.version), src)
  }
  for (const src of input.pinnedSources ?? []) {
    sourceByPinnedKey.set(pinnedSourceKey(src.sourceId, src.version), src)
  }

  const hasSourcePort = input.hasSourcePort ?? (input.sources.length > 0 || (input.pinnedSources?.length ?? 0) > 0)

  // Track exact per-(sourceId, version) coverage AND sourceIds with any historical reference.
  // In K3 split, the parent record retains the whole sourceRef with filing === 'partial' while
  // child records carry the split sub-locators (relatedIds includes parent.recordId).
  // Only non-partial ('unfiled' | 'archived') whole-source references cover the entire source;
  // partial whole-source parents and partial split-parent text locators allow uncovered remainders
  // to stay searchable as unfiled_source without double-reporting unsplit/archived/undone sources.
  const referencedSourceIds = new Set<string>()
  const coverageByPinnedKey = new Map<string, SourceVersionCoverage>()
  const recordById = new Map<string, RecordView>()
  const refsByRecordId = new Map<string, readonly SourceRef[]>()
  const childrenByParentId = new Map<string, RecordView[]>()
  const undoneSplitIds = input.undoneSplitIds
  const textCodePointsByPinnedKey = new Map<string, readonly string[]>()
  const getTextCodePoints = (pKey: string, rawText: string): readonly string[] => {
    let cps = textCodePointsByPinnedKey.get(pKey)
    if (!cps) {
      cps = Array.from(rawText)
      textCodePointsByPinnedKey.set(pKey, cps)
    }
    return cps
  }
  const isUndoneSplitChild = (rec: RecordView): boolean =>
    undoneSplitIds?.has(rec.recordId) === true && rec.filing === 'archived'

  for (const rec of input.records) {
    recordById.set(rec.recordId, rec)
    refsByRecordId.set(rec.recordId, collectDeduplicatedRecordSourceRefs(rec))
    if (isUndoneSplitChild(rec)) continue
    for (const relId of rec.relatedIds) {
      if (relId === rec.recordId) continue
      const list = childrenByParentId.get(relId)
      if (list) list.push(rec)
      else childrenByParentId.set(relId, [rec])
    }
  }

  for (const rec of input.records) {
    const undone = isUndoneSplitChild(rec)
    // Undone split children exclude ONLY their original split record.sourceRefs from unfiled coverage;
    // any independent follow-up event.sourceRefs appended later MUST remain covered!
    const coverageRefs = undone
      ? collectDeduplicatedEventSourceRefs(rec)
      : (refsByRecordId.get(rec.recordId) ?? [])
    if (coverageRefs.length === 0) continue
    const potentialChildren =
      !undone && rec.filing === 'partial' ? childrenByParentId.get(rec.recordId) : undefined
    for (const ref of coverageRefs) {
      referencedSourceIds.add(ref.sourceId)
      const pKey = pinnedSourceKey(ref.sourceId, ref.version)
      let cov = coverageByPinnedKey.get(pKey)
      if (!cov) {
        cov = {
          wholeReferenced: false,
          partialWholeReferenced: false,
          textIntervals: [],
          referencedPages: new Set<number>(),
          wholeCoveringRecords: [],
          partialWholeCoveringRecords: [],
          pageCoveringRecords: new Map<number, RecordView[]>(),
        }
        coverageByPinnedKey.set(pKey, cov)
      }
      if (!ref.locator) {
        if (rec.filing === 'partial') {
          cov.partialWholeReferenced = true
          if (!cov.partialWholeCoveringRecords.includes(rec)) {
            cov.partialWholeCoveringRecords.push(rec)
          }
        } else {
          cov.wholeReferenced = true
          if (!cov.wholeCoveringRecords.includes(rec)) {
            cov.wholeCoveringRecords.push(rec)
          }
        }
      } else if (ref.locator.kind === 'text') {
        const refStart = ref.locator.start
        const refEnd = ref.locator.end
        const isNestedSplitParent =
          !undone &&
          rec.filing === 'partial' &&
          potentialChildren !== undefined &&
          potentialChildren.some((child) =>
            (refsByRecordId.get(child.recordId) ?? []).some(
              (childRef) =>
                childRef.sourceId === ref.sourceId &&
                childRef.version === ref.version &&
                childRef.locator?.kind === 'text' &&
                refStart <= childRef.locator.start &&
                childRef.locator.end <= refEnd,
            ),
          )
        if (isNestedSplitParent) {
          cov.partialWholeReferenced = true
        } else {
          cov.textIntervals.push({ start: refStart, end: refEnd })
        }
      } else if (ref.locator.kind === 'page' || ref.locator.kind === 'region') {
        cov.referencedPages.add(ref.locator.page)
        const pageList = cov.pageCoveringRecords.get(ref.locator.page)
        if (pageList) {
          if (!pageList.includes(rec)) pageList.push(rec)
        } else {
          cov.pageCoveringRecords.set(ref.locator.page, [rec])
        }
      } else {
        if (rec.filing === 'partial') {
          cov.partialWholeReferenced = true
        } else {
          cov.wholeReferenced = true
          if (!cov.wholeCoveringRecords.includes(rec)) {
            cov.wholeCoveringRecords.push(rec)
          }
        }
      }
    }
  }

  const rawNorm = normalizeSearchText(parsed.rawTrimmed)
  const termNorms = parsed.terms.map(normalizeSearchText).filter((t) => t.length > 0)
  const isSingleCodeQuery =
    parsed.terms.length === 1 &&
    (TOKEN_CODE_RE.test(parsed.terms[0]!) || UUID_V4_RE.test(parsed.terms[0]!))

  const kindSet = filters.kinds && filters.kinds.length > 0 ? new Set(filters.kinds) : null
  const execSet =
    filters.execution && filters.execution.length > 0 ? new Set(filters.execution) : null
  const filingSet = filters.filing && filters.filing.length > 0 ? new Set(filters.filing) : null
  const availSet =
    filters.availability && filters.availability.length > 0 ? new Set(filters.availability) : null
  const folderKindSet =
    filters.folderKinds && filters.folderKinds.length > 0 ? new Set(filters.folderKinds) : null

  const directMatchByRecordId = new Map<
    string,
    { readonly candidate: ScoredSearchCandidate, readonly code?: string | undefined, readonly title: string }
  >()
  const eligibleRecords = new Map<string, RecordView>()

  for (const record of input.records) {
    const recFolders = foldersByRecordId.get(record.recordId) ?? []
    const recTagFolders = recFolders.filter((f) => f.kind === 'tag')
    const recFolderIds = recFolders.map((f) => f.id)
    const recFolderLabels = recFolders.map((f) => f.label)

    if (filters.folderId && !recFolderIds.includes(filters.folderId)) continue
    if (folderKindSet && !recFolders.some((f) => folderKindSet.has(f.kind))) continue
    if (kindSet && !kindSet.has(record.kind)) continue
    if (execSet && !execSet.has(record.execution)) continue
    if (filingSet && !filingSet.has(record.filing)) continue
    if (effectiveUnfiledOnly && record.filing !== 'unfiled') continue
    const dateRangeCheck = recordMatchesDateRange(record, effectiveDateFrom, effectiveDateTo)
    if (!dateRangeCheck.matched) continue
    // Strict tag filter: ONLY match folders with kind === 'tag' (NEVER same-name project/folder/series!)
    if (
      activeTagFilter.length > 0 &&
      !activeTagFilter.every((tagNorm) =>
        recTagFolders.some((tagFolder) => normalizeSearchText(tagFolder.label) === tagNorm),
      )
    ) {
      continue
    }

    const availInfo = classifyRecordAvailability(record, sourceByPinnedKey, hasSourcePort)
    if (effectiveUntranscribedOnly && !availInfo.hasUntranscribedImage) continue
    if (availSet && (!availInfo.availability || !availSet.has(availInfo.availability))) continue

    eligibleRecords.set(record.recordId, record)

    const code = extractRecordDisplayCode(record, input.resolveCode)
    const title = extractRecordTitle(record, code)
    const codeNorm = code ? normalizeSearchText(code) : ''
    const titleNorm = normalizeSearchText(title)
    const bodyText = [
      record.body,
      ...ALL_SECTION_KEYS.map((k) => record.sections[k]).filter(
        (v): v is string => typeof v === 'string' && v.length > 0,
      ),
      ...record.events.map((ev) => ev.body),
    ].join('\n')
    const bodyNorm = normalizeSearchText(bodyText)
    const folderNorm = normalizeSearchText(recFolderLabels.join(' '))

    // Collect pinned source texts, titles, filenames, external locators/devices strictly by exact (sourceId, version)
    const allRefs = collectDeduplicatedRecordSourceRefs(record)
    const refFilenameEntries: RecordFilenameEntry[] = []
    const refTextEntries: {
      readonly ref: SourceRef
      readonly src: SourceCatalogEntryLike
      readonly textNorm: string
    }[] = []
    const refSourceTexts: string[] = []
    const refExternalTexts: string[] = []
    for (const ref of allRefs) {
      const pKey = pinnedSourceKey(ref.sourceId, ref.version)
      const refKey = `${pKey}#${ref.locator ? JSON.stringify(ref.locator) : 'whole'}`
      const src = sourceByPinnedKey.get(pKey)
      if (!src) continue
      const perRefTexts: string[] = []
      if (src.source.kind === 'managed') {
        if (ref.locator && (ref.locator.kind === 'page' || ref.locator.kind === 'region')) {
          const pageFile = src.source.files[ref.locator.page - 1]
          if (pageFile) {
            refFilenameEntries.push({
              name: pageFile.name,
              ref,
              refKey,
              page: ref.locator.page,
            })
          }
        } else {
          for (let i = 0; i < src.source.files.length; i += 1) {
            const f = src.source.files[i]!
            refFilenameEntries.push({
              name: f.name,
              ref,
              refKey,
              page: i + 1,
            })
          }
        }
      } else {
        for (const name of getSourceFilenames(src)) {
          refFilenameEntries.push({ name, ref, refKey, page: null })
        }
      }
      if (typeof src.source.title === 'string' && src.source.title.trim().length > 0) {
        refSourceTexts.push(src.source.title)
        perRefTexts.push(src.source.title)
      }
      if (src.source.kind === 'text') {
        if (ref.locator?.kind === 'text') {
          const cps = getTextCodePoints(pKey, src.source.text)
          const start = Math.max(0, Math.min(cps.length, ref.locator.start))
          const end = Math.max(start, Math.min(cps.length, ref.locator.end))
          const slice = cps.slice(start, end).join('')
          refSourceTexts.push(slice)
          perRefTexts.push(slice)
        } else {
          refSourceTexts.push(src.source.text)
          perRefTexts.push(src.source.text)
        }
      }
      if (src.note && !ref.locator) {
        refSourceTexts.push(src.note)
        perRefTexts.push(src.note)
      }
      if (src.source.kind === 'external') {
        refExternalTexts.push(src.source.locator)
        perRefTexts.push(src.source.locator)
        if (src.source.device) {
          refExternalTexts.push(src.source.device)
          perRefTexts.push(src.source.device)
        }
        if (src.source.details?.device) {
          refExternalTexts.push(src.source.details.device)
          perRefTexts.push(src.source.details.device)
        }
        if (src.source.details?.filename) {
          refExternalTexts.push(src.source.details.filename)
          perRefTexts.push(src.source.details.filename)
        }
        if (src.source.details?.note) {
          refExternalTexts.push(src.source.details.note)
          perRefTexts.push(src.source.details.note)
        }
      }
      if (perRefTexts.length > 0) {
        refTextEntries.push({
          ref,
          src,
          textNorm: normalizeSearchText(perRefTexts.join('\n')),
        })
      }
    }
    const refSourceFilenames = refFilenameEntries.map((e) => e.name)
    const sourceTextCombined = [...refSourceTexts, ...refExternalTexts].join('\n')
    const sourceTextNorm = normalizeSearchText(sourceTextCombined)
    const filenamesNorm = normalizeSearchText(refSourceFilenames.join(' '))
    const recExplicitDate = getExplicitOccurredDate(record.occurred)
    const occurredDateTokens = [
      recExplicitDate ?? '',
      ...record.events.map((ev) => getExplicitOccurredDate(ev.occurred) ?? ''),
    ]
      .filter(Boolean)
      .join(' ')
    const occurredDateNorm = normalizeSearchText(occurredDateTokens)
    const entryDateTokens =
      recExplicitDate === null ? extractRecordedDateCandidates(record.createdAt).join(' ') : ''
    const entryDateNorm = normalizeSearchText(entryDateTokens)

    const fullHaystack = [
      record.recordId.toLowerCase(),
      codeNorm,
      titleNorm,
      folderNorm,
      filenamesNorm,
      bodyNorm,
      sourceTextNorm,
      occurredDateNorm,
      entryDateNorm,
    ].join('\n')

    const occurredSort = buildOccurredSortKey(record.occurred)
    const hasExplicitDate = occurredSort.length > 0
    const fixed24Recency = hasExplicitDate
      ? occurredSort
      : normalizeInstantSortKey(record.modifiedAt)

    // Filter-only search (empty terms)
    if (termNorms.length === 0) {
      const matchKind: CatalogMatchKind = availInfo.hasUntranscribedImage
        ? 'thumbnail_visual'
        : effectiveDateFrom || effectiveDateTo
          ? 'date'
          : filters.folderId || activeTagFilter.length > 0
            ? 'tag_or_folder'
            : 'body'
      const matchReason = availInfo.hasUntranscribedImage
        ? '无转写原图筛选命中'
        : effectiveDateFrom || effectiveDateTo
          ? dateRangeCheck.matchedByEntryTime
            ? `录入时间命中（发生日不详，未填造发生日：${entryDateTokens}）`
            : `日期筛选命中（${getExplicitOccurredDate(record.occurred) ?? '跨日事件'}）`
          : filters.folderId
            ? `目录筛选命中（${recFolderLabels.join('、')}）`
            : activeTagFilter.length > 0
              ? `标签匹配（${recTagFolders.map((f) => f.label).join('、')}）`
              : '筛选条件命中'
      const priority = MATCH_KIND_PRIORITY[matchKind]
      const hit: CatalogSearchHit = {
        kind: record.kind,
        id: record.recordId,
        version: record.version,
        ...(record.runId ? { runId: record.runId } : {}),
        ...(code ? { code } : {}),
        label: title,
        matchKind,
        matchReason,
        snippet: extractRecordSummary(record),
        ...(availInfo.availability ? { availability: availInfo.availability } : {}),
        occurred: record.occurred,
        filing: record.filing,
        execution: record.execution,
        ...(availInfo.primaryFilename ? { filename: boundDisplayLabel(availInfo.primaryFilename, 120) } : {}),
        ...(availInfo.hasUntranscribedImage ? { unTranscribed: true } : {}),
        ...(allRefs.length > 0 ? { sourceRefs: allRefs } : {}),
        ...(recFolderIds.length > 0 ? { folderIds: recFolderIds } : {}),
        ...(recFolderLabels.length > 0 ? { folderLabels: recFolderLabels } : {}),
        updatedAt: record.modifiedAt,
        ...(availInfo.externalDevice ? { externalDevice: availInfo.externalDevice } : {}),
        ...(availInfo.externalLocator ? { externalLocator: availInfo.externalLocator } : {}),
      }
      directMatchByRecordId.set(record.recordId, {
        candidate: {
          hit,
          priority,
          subScore: 50,
          sortKey: buildSearchSortKey(priority, 50, hasExplicitDate, fixed24Recency, `r:${record.recordId}`),
          countsAsRun: isCountedRunRecord(record),
          runId: record.runId,
        },
        code,
        title,
      })
      continue
    }

    const allTermsMatched = termNorms.every((t) => matchesTerm(fullHaystack, t, mode))
    if (!allTermsMatched) continue

    let matchKind: CatalogMatchKind = 'body'
    let matchReason = '正文或记录模块命中'
    let subScore = 50
    let snippetSource = bodyText
    let snippetNeedle = pickFirstMatchingTerm(bodyNorm, parsed.terms, mode)

    const exactIdMatch = record.recordId.toLowerCase() === rawNorm
    const partialIdMatch = !exactIdMatch && termNorms.some((t) => record.recordId.toLowerCase().includes(t))
    const exactCodeMatch =
      codeNorm.length > 0 &&
      (codeNorm === rawNorm || (isSingleCodeQuery && codeNorm === termNorms[0]))
    const exactFilename =
      exactCodeMatch || exactIdMatch
        ? null
        : filenameExactOrBasenameMatch(refSourceFilenames, rawNorm)
    const partialFilename =
      !exactCodeMatch && !exactIdMatch && !exactFilename && termNorms.length > 0
        ? termNorms.map((t) => filenameContainsMatch(refSourceFilenames, t)).find(Boolean) ?? null
        : null
    const matchedRecordFilenameEntries =
      exactFilename || partialFilename
        ? findMatchedRecordFilenameEntries(
            refFilenameEntries,
            refSourceFilenames,
            rawNorm,
            termNorms,
            exactFilename,
            partialFilename,
          )
        : []
    const distinctMatchedNormNames = new Set(
      matchedRecordFilenameEntries.map((e) => normalizeSearchText(e.name)),
    )
    const isAmbiguousDistinctRecordFilename =
      matchedRecordFilenameEntries.length > 1 && distinctMatchedNormNames.size > 1
    const effectivePartialFilename =
      !exactFilename &&
      matchedRecordFilenameEntries.length > 0 &&
      distinctMatchedNormNames.size === 1
        ? matchedRecordFilenameEntries[0]!.name
        : partialFilename
    const recordMultiMatchSuffix =
      matchedRecordFilenameEntries.length > 1
        ? `（命中 ${matchedRecordFilenameEntries.length} 处）`
        : ''
    const ambiguousNamesPreview = isAmbiguousDistinctRecordFilename
      ? boundDisplayLabel(
          Array.from(new Set(matchedRecordFilenameEntries.map((e) => e.name))).join('、'),
          80,
        )
      : null

    if (exactCodeMatch || exactIdMatch) {
      matchKind = 'exact_code'
      matchReason = exactCodeMatch ? `精确编号命中：${code}` : `精确标识命中：${record.recordId}`
      subScore = exactCodeMatch ? 100 : 95
    } else if (exactFilename) {
      matchKind = 'filename'
      matchReason = `精确文件名/位置命中：${boundDisplayLabel(exactFilename, 80)}${recordMultiMatchSuffix}`
      subScore = 95
      snippetSource = sourceTextCombined || bodyText
      snippetNeedle = exactFilename
    } else if (codeNorm.length > 0 && termNorms.some((t) => t === codeNorm)) {
      matchKind = 'exact_code'
      matchReason = `编号与正文组合命中：${code}`
      subScore = 88
    } else if (
      effectivePartialFilename &&
      termNorms.every((t) => filenameContainsMatch(refSourceFilenames, t) !== null)
    ) {
      matchKind = 'filename'
      matchReason = ambiguousNamesPreview
        ? `文件名/位置命中（命中 ${matchedRecordFilenameEntries.length} 处：${ambiguousNamesPreview}）`
        : `文件名/位置命中：${boundDisplayLabel(effectivePartialFilename, 80)}${recordMultiMatchSuffix}`
      subScore = 75
      snippetSource = sourceTextCombined || bodyText
      snippetNeedle = pickFirstMatchingTerm(sourceTextNorm, parsed.terms, mode)
    } else if (termNorms.every((t) => matchesTerm(titleNorm, t, mode))) {
      matchKind = 'title'
      matchReason = '标题命中'
      subScore = titleNorm.includes(rawNorm) ? 85 : 70
      snippetNeedle = pickFirstMatchingTerm(titleNorm, parsed.terms, mode)
    } else if (
      recFolderLabels.length > 0 &&
      termNorms.every((t) => matchesTerm(folderNorm, t, mode))
    ) {
      matchKind = 'tag_or_folder'
      matchReason = `目录/标签命中：${recFolderLabels.join('、')}`
      subScore = recFolderLabels.some((l) => normalizeSearchText(l) === rawNorm) ? 90 : 70
    } else if (termNorms.some((t) => matchesTerm(bodyNorm, t, mode))) {
      matchKind = 'body'
      matchReason = bodyNorm.includes(rawNorm) ? '正文精确片段命中' : '正文与记录模块命中'
      subScore = bodyNorm.includes(rawNorm) ? 80 : 60
      snippetSource = bodyText
      snippetNeedle = pickFirstMatchingTerm(bodyNorm, parsed.terms, mode)
    } else if (termNorms.some((t) => matchesTerm(sourceTextNorm, t, mode))) {
      matchKind = 'source_text'
      matchReason = '关联来源原文/外链说明命中'
      subScore = sourceTextNorm.includes(rawNorm) ? 75 : 55
      snippetSource = sourceTextCombined
      snippetNeedle = pickFirstMatchingTerm(sourceTextNorm, parsed.terms, mode)
    } else if (availInfo.hasUntranscribedImage && effectivePartialFilename) {
      matchKind = 'thumbnail_visual'
      matchReason = ambiguousNamesPreview
        ? `无转写原图文件名命中（命中 ${matchedRecordFilenameEntries.length} 处：${ambiguousNamesPreview}）`
        : `无转写原图文件名命中：${boundDisplayLabel(effectivePartialFilename, 80)}${recordMultiMatchSuffix}`
      subScore = 65
    } else if (effectivePartialFilename) {
      matchKind = 'filename'
      matchReason = ambiguousNamesPreview
        ? `文件名与关联元数据组合命中（命中 ${matchedRecordFilenameEntries.length} 处：${ambiguousNamesPreview}）`
        : `文件名与关联元数据组合命中：${boundDisplayLabel(effectivePartialFilename, 80)}${recordMultiMatchSuffix}`
      subScore = 62
      snippetSource = sourceTextCombined || bodyText
    } else if (recFolderLabels.length > 0 && termNorms.some((t) => matchesTerm(folderNorm, t, mode))) {
      matchKind = 'tag_or_folder'
      matchReason = `目录/标签组合命中：${recFolderLabels.join('、')}`
      subScore = 58
    } else if (termNorms.some((t) => matchesTerm(occurredDateNorm, t, mode))) {
      matchKind = 'date'
      matchReason = `发生或回传日期命中：${occurredDateTokens}`
      subScore = 50
    } else if (entryDateNorm.length > 0 && termNorms.some((t) => matchesTerm(entryDateNorm, t, mode))) {
      matchKind = 'date'
      matchReason = `录入时间命中（发生日不详，未填造发生日：${entryDateTokens}）`
      subScore = 48
    } else if (partialIdMatch) {
      matchKind = 'exact_code'
      matchReason = `标识片段命中：${record.recordId.slice(0, 8)}`
      subScore = 40
    }

    // For multi-ref records with filename matches, promote matched ref(s) ahead of non-matching refs
    // while keeping all record refs intact and preserving multi-match ambiguity.
    let recordSourceRefsOut: readonly SourceRef[] = allRefs
    if (matchedRecordFilenameEntries.length > 0 && allRefs.length > 1) {
      const matchedRefSet = new Set(matchedRecordFilenameEntries.map((e) => e.ref))
      if (matchedRefSet.size < allRefs.length) {
        const promoted: SourceRef[] = []
        const rest: SourceRef[] = []
        for (const r of allRefs) {
          if (matchedRefSet.has(r)) promoted.push(r)
          else rest.push(r)
        }
        recordSourceRefsOut = [...promoted, ...rest]
      }
    }

    const priority = MATCH_KIND_PRIORITY[matchKind]
    const matchedRecordFilename = isAmbiguousDistinctRecordFilename
      ? null
      : (exactFilename ?? effectivePartialFilename)

    // Keep (filename, externalLocator, externalDevice) strictly paired to ONE source (never mixing A & B!).
    let displayFilename: string | undefined
    let hitExternalLocator: string | undefined
    let hitExternalDevice: string | undefined

    if (matchedRecordFilenameEntries.length > 0) {
      displayFilename = isAmbiguousDistinctRecordFilename
        ? undefined
        : (matchedRecordFilename ?? undefined)
      const matchedPinnedKeys = new Set(
        matchedRecordFilenameEntries.map((e) => pinnedSourceKey(e.ref.sourceId, e.ref.version)),
      )
      if (matchedPinnedKeys.size === 1) {
        const onlyRef = matchedRecordFilenameEntries[0]!.ref
        const matchedSrc = sourceByPinnedKey.get(pinnedSourceKey(onlyRef.sourceId, onlyRef.version))
        if (matchedSrc?.source.kind === 'external') {
          hitExternalLocator = matchedSrc.source.locator
          hitExternalDevice = matchedSrc.source.details?.device ?? matchedSrc.source.device
        }
      }
    } else if (matchKind === 'source_text') {
      const matchedTextEntries = refTextEntries.filter((e) =>
        termNorms.every((t) => matchesTerm(e.textNorm, t, mode)),
      )
      const matchedTextPinnedKeys = new Set(
        matchedTextEntries.map((e) => pinnedSourceKey(e.ref.sourceId, e.ref.version)),
      )
      if (matchedTextPinnedKeys.size === 1) {
        const onlyTextEntry = matchedTextEntries[0]!
        if (allRefs.length > 1) {
          const idx = recordSourceRefsOut.indexOf(onlyTextEntry.ref)
          if (idx > 0) {
            recordSourceRefsOut = [
              onlyTextEntry.ref,
              ...recordSourceRefsOut.filter((_, i) => i !== idx),
            ]
          }
        }
        if (onlyTextEntry.src.source.kind === 'external') {
          hitExternalLocator = onlyTextEntry.src.source.locator
          hitExternalDevice =
            onlyTextEntry.src.source.details?.device ?? onlyTextEntry.src.source.device
          displayFilename =
            onlyTextEntry.src.source.details?.filename ?? onlyTextEntry.src.source.locator
        } else if (onlyTextEntry.src.source.kind === 'managed') {
          const pageIdx =
            onlyTextEntry.ref.locator &&
            (onlyTextEntry.ref.locator.kind === 'page' ||
              onlyTextEntry.ref.locator.kind === 'region')
              ? onlyTextEntry.ref.locator.page - 1
              : 0
          displayFilename = onlyTextEntry.src.source.files[pageIdx]?.name
        }
      }
    } else {
      displayFilename = availInfo.primaryFilename
      hitExternalLocator = availInfo.externalLocator
      hitExternalDevice = availInfo.externalDevice
    }

    const effectiveSnippetSource = snippetSource || matchedRecordFilename || ambiguousNamesPreview || title
    const hit: CatalogSearchHit = {
      kind: record.kind,
      id: record.recordId,
      version: record.version,
      ...(record.runId ? { runId: record.runId } : {}),
      ...(code ? { code } : {}),
      label: title,
      matchKind,
      matchReason,
      snippet: makeBoundedSnippet(effectiveSnippetSource, snippetNeedle),
      ...(availInfo.availability ? { availability: availInfo.availability } : {}),
      occurred: record.occurred,
      filing: record.filing,
      execution: record.execution,
      ...(displayFilename ? { filename: boundDisplayLabel(displayFilename, 120) } : {}),
      ...(availInfo.hasUntranscribedImage ? { unTranscribed: true } : {}),
      ...(recordSourceRefsOut.length > 0 ? { sourceRefs: recordSourceRefsOut } : {}),
      ...(recFolderIds.length > 0 ? { folderIds: recFolderIds } : {}),
      ...(recFolderLabels.length > 0 ? { folderLabels: recFolderLabels } : {}),
      updatedAt: record.modifiedAt,
      ...(hitExternalDevice ? { externalDevice: hitExternalDevice } : {}),
      ...(hitExternalLocator ? { externalLocator: hitExternalLocator } : {}),
    }
    directMatchByRecordId.set(record.recordId, {
      candidate: {
        hit,
        priority,
        subScore,
        sortKey: buildSearchSortKey(priority, subScore, hasExplicitDate, fixed24Recency, `r:${record.recordId}`),
        countsAsRun: isCountedRunRecord(record),
        runId: record.runId,
      },
      code,
      title,
    })
  }

  const allCandidates: ScoredSearchCandidate[] = []
  for (const entry of directMatchByRecordId.values()) {
    allCandidates.push(entry.candidate)
  }

  // O(N + E) related hit expansion — strictly enabled ONLY in smart mode (never in literal mode!)
  if (mode === 'smart' && termNorms.length > 0) {
    const reverseDirectNeighbors = new Map<string, string[]>()
    for (const [directId, directEntry] of directMatchByRecordId) {
      if (directEntry.candidate.priority < 60) continue
      const directRec = recordById.get(directId)
      if (!directRec) continue
      const outgoing = new Set<string>([
        ...directRec.relatedIds,
        ...directRec.mergedIds,
        ...(directRec.mergedInto ? [directRec.mergedInto] : []),
      ])
      for (const targetId of outgoing) {
        const list = reverseDirectNeighbors.get(targetId)
        if (list) list.push(directId)
        else reverseDirectNeighbors.set(targetId, [directId])
      }
    }

    for (const [recordId, record] of eligibleRecords) {
      if (directMatchByRecordId.has(recordId)) continue
      const neighborIds = new Set<string>([
        ...record.relatedIds,
        ...record.mergedIds,
        ...(record.mergedInto ? [record.mergedInto] : []),
        ...(reverseDirectNeighbors.get(recordId) ?? []),
      ])

      let matchedNeighbor: { readonly code?: string | undefined, readonly title: string } | null =
        null
      for (const nid of neighborIds) {
        const direct = directMatchByRecordId.get(nid)
        if (direct && direct.candidate.priority >= 60) {
          matchedNeighbor = direct
          break
        }
      }
      if (!matchedNeighbor) continue

      const recFolders = foldersByRecordId.get(record.recordId) ?? []
      const code = extractRecordDisplayCode(record, input.resolveCode)
      const title = extractRecordTitle(record, code)
      const availInfo = classifyRecordAvailability(record, sourceByPinnedKey, hasSourcePort)
      const allRefs = collectDeduplicatedRecordSourceRefs(record)
      const priority = MATCH_KIND_PRIORITY.related
      const occurredSort = buildOccurredSortKey(record.occurred)
      const hasExplicitDate = occurredSort.length > 0
      const fixed24Recency = hasExplicitDate
        ? occurredSort
        : normalizeInstantSortKey(record.modifiedAt)

      const hit: CatalogSearchHit = {
        kind: record.kind,
        id: record.recordId,
        version: record.version,
        ...(record.runId ? { runId: record.runId } : {}),
        ...(code ? { code } : {}),
        label: title,
        matchKind: 'related',
        matchReason: `关联命中：与 ${matchedNeighbor.code ?? matchedNeighbor.title} 相关`,
        snippet: extractRecordSummary(record),
        ...(availInfo.availability ? { availability: availInfo.availability } : {}),
        occurred: record.occurred,
        filing: record.filing,
        execution: record.execution,
        ...(availInfo.primaryFilename ? { filename: boundDisplayLabel(availInfo.primaryFilename, 120) } : {}),
        ...(availInfo.hasUntranscribedImage ? { unTranscribed: true } : {}),
        ...(allRefs.length > 0 ? { sourceRefs: allRefs } : {}),
        ...(recFolders.length > 0 ? { folderIds: recFolders.map((f) => f.id) } : {}),
        ...(recFolders.length > 0 ? { folderLabels: recFolders.map((f) => f.label) } : {}),
        updatedAt: record.modifiedAt,
      }
      allCandidates.push({
        hit,
        priority,
        subScore: 30,
        sortKey: buildSearchSortKey(priority, 30, hasExplicitDate, fixed24Recency, `r:${record.recordId}`),
        // Related neighbors did NOT directly match the filter/query; keep distinctRunCount accurate for direct hits
        countsAsRun: false,
      })
    }
  }

  // Unfiled raw sources, unreferenced newer source versions (e.g. v2 when records only pin v1),
  // AND unfiled remainder segments/pages of partially-split sources.
  // Strictly respect filters.kinds & NEVER disguise source remainders as organized records!
  const allowUnfiledSources =
    !filters.folderId &&
    !folderKindSet &&
    !execSet &&
    activeTagFilter.length === 0 &&
    (!filingSet || filingSet.has('unfiled')) &&
    (!kindSet || kindSet.has('unfiled_source') || kindSet.has('source'))

  if (allowUnfiledSources) {
    const emittedKind: CatalogSearchItemKind =
      kindSet && !kindSet.has('unfiled_source') && kindSet.has('source')
        ? 'source'
        : 'unfiled_source'

    // Evaluate all latest sources PLUS any partially-covered historical pinned versions
    const candidateSources: SourceCatalogEntryLike[] = []
    const seenCandidateKeys = new Set<string>()
    for (const src of input.sources) {
      const k = pinnedSourceKey(src.sourceId, src.version)
      if (!seenCandidateKeys.has(k)) {
        seenCandidateKeys.add(k)
        candidateSources.push(src)
      }
    }
    for (const src of input.pinnedSources ?? []) {
      const k = pinnedSourceKey(src.sourceId, src.version)
      const cov = coverageByPinnedKey.get(k)
      if (cov && !cov.wholeReferenced && !seenCandidateKeys.has(k)) {
        seenCandidateKeys.add(k)
        candidateSources.push(src)
      }
    }

    for (const src of candidateSources) {
      const pKey = pinnedSourceKey(src.sourceId, src.version)
      const cov = coverageByPinnedKey.get(pKey)
      if (cov?.wholeReferenced) continue

      const isPartialRemainder = cov !== undefined && !cov.wholeReferenced
      const isUnreferencedNewerVersion = !cov && referencedSourceIds.has(src.sourceId)

      let filenames: readonly string[] = []
      let visibleManagedPages: readonly { readonly page: number, readonly file: { readonly name: string } }[] = []
      let uncoveredTextSegments: readonly {
        readonly start: number
        readonly end: number
        readonly text: string
      }[] = []
      let combinedSourceText = ''
      let sourceRefsOut: SourceRef[] = [{ sourceId: src.sourceId, version: src.version }]
      let untranscribed = isUntranscribedSource(src)
      let availability = classifySourceAvailability(src)

      if (isPartialRemainder) {
        if (src.source.kind === 'text') {
          // A partial whole-source parent without any split sub-intervals has no split remainder yet.
          if (cov.partialWholeReferenced && cov.textIntervals.length === 0) continue
          const uncovered = computeUncoveredTextIntervals(
            src.source.text,
            cov.textIntervals,
            getTextCodePoints(pKey, src.source.text),
          )
          if (uncovered.length === 0) continue
          uncoveredTextSegments = uncovered
          combinedSourceText = uncovered.map((u) => u.text).join('\n')
          sourceRefsOut = uncovered.map((u) => ({
            sourceId: src.sourceId,
            version: src.version,
            locator: { kind: 'text' as const, start: u.start, end: u.end },
          }))
          untranscribed = false
        } else if (src.source.kind === 'managed') {
          // A partial whole-source parent without any split page/region locators has no split remainder yet.
          if (cov.partialWholeReferenced && cov.referencedPages.size === 0) continue
          const uncoveredPages: { readonly page: number, readonly file: (typeof src.source.files)[number] }[] = []
          for (let i = 0; i < src.source.files.length; i += 1) {
            const pageNum = i + 1
            if (!cov.referencedPages.has(pageNum)) {
              uncoveredPages.push({ page: pageNum, file: src.source.files[i]! })
            }
          }
          if (uncoveredPages.length === 0) continue
          visibleManagedPages = uncoveredPages
          filenames = uncoveredPages.map((p) => p.file.name)
          const uncoveredLocalIds = new Set(uncoveredPages.map((p) => p.file.localFileId))
          const hasUnverified = src.files.some(
            (f) => uncoveredLocalIds.has(f.localFileId) && f.state !== 'verified',
          )
          const hasImage = uncoveredPages.some((p) => IMAGE_MEDIA_RE.test(p.file.mediaType))
          const noteText = typeof src.note === 'string' ? src.note.trim() : ''
          const titleText = typeof src.source.title === 'string' ? src.source.title.trim() : ''
          untranscribed = hasImage && noteText.length === 0 && titleText.length === 0
          availability = hasUnverified ? 'missing' : untranscribed ? 'untranscribed_image' : 'managed'
          sourceRefsOut = uncoveredPages.map((p) => ({
            sourceId: src.sourceId,
            version: src.version,
            locator: { kind: 'page' as const, page: p.page },
          }))
        } else {
          // External source with locator coverage has no unfiled remainder
          continue
        }
      } else {
        if (src.source.kind === 'managed') {
          visibleManagedPages = src.source.files.map((file, idx) => ({ page: idx + 1, file }))
        }
        filenames = getSourceFilenames(src)
        const textParts: string[] = []
        if (typeof src.source.title === 'string' && src.source.title.trim().length > 0) {
          textParts.push(src.source.title)
        }
        if (src.source.kind === 'text') textParts.push(src.source.text)
        if (src.note) textParts.push(src.note)
        if (src.source.kind === 'external') {
          textParts.push(src.source.locator)
          if (src.source.device) textParts.push(src.source.device)
          if (src.source.details?.device) textParts.push(src.source.details.device)
          if (src.source.details?.filename) textParts.push(src.source.details.filename)
          if (src.source.details?.note) textParts.push(src.source.details.note)
        }
        combinedSourceText = textParts.join('\n')
      }

      if (effectiveUntranscribedOnly && !untranscribed) continue
      if (!sourceMatchesDateRange(src, effectiveDateFrom, effectiveDateTo)) continue
      if (availSet && !availSet.has(availability)) continue

      const normalizedCreatedDates = extractRecordedDateCandidates(src.createdAt).join(' ')
      const haystack = normalizeSearchText(
        [
          ...(isPartialRemainder ? [] : [src.sourceId]),
          ...filenames,
          combinedSourceText,
          normalizedCreatedDates,
        ].join('\n'),
      )

      let matchKind: CatalogMatchKind
      let matchReason: string
      let subScore = 50
      let matchedFilename: string | null = null
      let matchedVisibleManagedPages: readonly { readonly page: number, readonly file: { readonly name: string } }[] = []
      let isAmbiguousDistinctUnfiledFilename = false
      let ambiguousUnfiledNamesPreview: string | null = null

      if (termNorms.length === 0) {
        matchKind = untranscribed ? 'thumbnail_visual' : 'unfiled_raw'
        matchReason = isPartialRemainder
          ? '来源未整理余段'
          : isUnreferencedNewerVersion
            ? `未引用来源版本（v${src.version}）`
            : untranscribed
              ? '无转写原图（可按文件名或缩略图找回）'
              : '未整理原始来源'
      } else {
        if (!termNorms.every((t) => matchesTerm(haystack, t, mode))) continue
        const isExactSourceIdQuery = !isPartialRemainder && src.sourceId.toLowerCase() === rawNorm
        const exactFile = isExactSourceIdQuery ? null : filenameExactOrBasenameMatch(filenames, rawNorm)
        const partialFile =
          !isExactSourceIdQuery && !exactFile
            ? termNorms.map((t) => filenameContainsMatch(filenames, t)).find(Boolean) ?? null
            : null
        if (src.source.kind === 'managed' && (exactFile || partialFile)) {
          matchedVisibleManagedPages = findMatchedVisibleManagedPages(
            visibleManagedPages,
            filenames,
            rawNorm,
            termNorms,
            exactFile,
            partialFile,
          )
        }
        const distinctUnfiledNormNames = new Set(
          matchedVisibleManagedPages.map((p) => normalizeSearchText(p.file.name)),
        )
        isAmbiguousDistinctUnfiledFilename =
          matchedVisibleManagedPages.length > 1 && distinctUnfiledNormNames.size > 1
        ambiguousUnfiledNamesPreview = isAmbiguousDistinctUnfiledFilename
          ? boundDisplayLabel(
              Array.from(new Set(matchedVisibleManagedPages.map((p) => p.file.name))).join('、'),
              80,
            )
          : null
        const effectivePartialFile =
          !exactFile && matchedVisibleManagedPages.length > 0
            ? distinctUnfiledNormNames.size === 1
              ? matchedVisibleManagedPages[0]!.file.name
              : null
            : partialFile
        matchedFilename = isAmbiguousDistinctUnfiledFilename
          ? null
          : (exactFile ?? effectivePartialFile)
        const multiPageSuffix =
          matchedVisibleManagedPages.length > 1
            ? `（命中 ${matchedVisibleManagedPages.length} 页）`
            : ''
        if (isExactSourceIdQuery) {
          matchKind = 'exact_code'
          matchReason = `精确来源标识命中：${src.sourceId}`
          subScore = 92
        } else if (exactFile) {
          matchKind = 'filename'
          matchReason = ambiguousUnfiledNamesPreview
            ? isPartialRemainder
              ? `未整理页精确文件名命中（命中 ${matchedVisibleManagedPages.length} 页：${ambiguousUnfiledNamesPreview}）`
              : isUnreferencedNewerVersion
                ? `未引用来源 v${src.version} 精确文件名命中（命中 ${matchedVisibleManagedPages.length} 页：${ambiguousUnfiledNamesPreview}）`
                : `精确文件名/位置命中（命中 ${matchedVisibleManagedPages.length} 页：${ambiguousUnfiledNamesPreview}）`
            : isPartialRemainder
              ? `未整理页精确文件名命中：${boundDisplayLabel(exactFile, 80)}${multiPageSuffix}`
              : isUnreferencedNewerVersion
                ? `未引用来源 v${src.version} 精确文件名命中：${boundDisplayLabel(exactFile, 80)}${multiPageSuffix}`
                : `精确文件名/位置命中：${boundDisplayLabel(exactFile, 80)}${multiPageSuffix}`
          subScore = 94
        } else if (effectivePartialFile || ambiguousUnfiledNamesPreview) {
          matchKind = untranscribed ? 'thumbnail_visual' : 'filename'
          matchReason = ambiguousUnfiledNamesPreview
            ? untranscribed
              ? `无转写原图文件名命中（命中 ${matchedVisibleManagedPages.length} 页：${ambiguousUnfiledNamesPreview}）`
              : `文件名/位置命中（命中 ${matchedVisibleManagedPages.length} 页：${ambiguousUnfiledNamesPreview}）`
            : untranscribed
              ? `无转写原图文件名命中：${boundDisplayLabel(effectivePartialFile!, 80)}${multiPageSuffix}`
              : `文件名/位置命中：${boundDisplayLabel(effectivePartialFile!, 80)}${multiPageSuffix}`
          subScore = 72
        } else {
          matchKind = untranscribed ? 'thumbnail_visual' : 'unfiled_raw'
          matchReason = isPartialRemainder
            ? '来源未整理余段命中'
            : isUnreferencedNewerVersion
              ? `未引用来源新版本命中（v${src.version}）`
              : untranscribed
                ? '无转写原图说明命中'
                : '未整理原文命中'
          subScore = 55
        }
      }

      // If multiple uncovered text intervals exist, promote the interval containing the matched term(s) first,
      // reusing already-extracted segment texts from computeUncoveredTextIntervals to stay strictly O(N).
      if (
        isPartialRemainder &&
        src.source.kind === 'text' &&
        uncoveredTextSegments.length > 1 &&
        termNorms.length > 0
      ) {
        let matchIdx = uncoveredTextSegments.findIndex((seg) => {
          const segText = normalizeSearchText(seg.text)
          return termNorms.every((t) => matchesTerm(segText, t, mode))
        })
        if (matchIdx < 0) {
          matchIdx = uncoveredTextSegments.findIndex((seg) => {
            const segText = normalizeSearchText(seg.text)
            return termNorms.some((t) => matchesTerm(segText, t, mode))
          })
        }
        if (matchIdx > 0) {
          const matchedRef = sourceRefsOut[matchIdx]!
          sourceRefsOut = [matchedRef, ...sourceRefsOut.filter((_, i) => i !== matchIdx)]
        }
      }

      // For multi-page managed sources (partial remainder OR whole unfiled), restrict page refs
      // strictly to visible matching pages so invisible referenced pages are never counted and
      // multiple visible matches never forge a unique single-page locator.
      if (
        src.source.kind === 'managed' &&
        matchedVisibleManagedPages.length > 0 &&
        (isPartialRemainder || src.source.files.length > 1)
      ) {
        sourceRefsOut = matchedVisibleManagedPages.map((p) => ({
          sourceId: src.sourceId,
          version: src.version,
          locator: { kind: 'page' as const, page: p.page },
        }))
      }

      const preferredFilename = isAmbiguousDistinctUnfiledFilename
        ? undefined
        : (matchedFilename ?? filenames[0])
      const primaryFilename = preferredFilename ? boundDisplayLabel(preferredFilename, 120) : undefined
      const snippetLabel = makeBoundedSnippet(combinedSourceText, parsed.terms[0], 48)
      const label =
        primaryFilename ||
        ambiguousUnfiledNamesPreview ||
        snippetLabel ||
        `来源 ${src.sourceId.slice(0, 8)}`
      const priority = MATCH_KIND_PRIORITY[matchKind]
      const fixed24Recency = normalizeInstantSortKey(src.createdAt)
      const snippetFilenameText = primaryFilename ?? ambiguousUnfiledNamesPreview
      const snippetBase =
        snippetFilenameText &&
        (matchedFilename || ambiguousUnfiledNamesPreview) &&
        !normalizeSearchText(combinedSourceText).includes(normalizeSearchText(snippetFilenameText))
          ? combinedSourceText
            ? `${snippetFilenameText} · ${combinedSourceText}`
            : snippetFilenameText
          : combinedSourceText || snippetFilenameText || '无转写原图'
      const hit: CatalogSearchHit = {
        kind: emittedKind,
        id: src.sourceId,
        version: src.version,
        label,
        matchKind,
        matchReason,
        snippet: makeBoundedSnippet(
          snippetBase,
          pickFirstMatchingTerm(haystack, parsed.terms, mode),
        ),
        availability,
        filing: 'unfiled',
        ...(primaryFilename ? { filename: primaryFilename } : {}),
        ...(untranscribed ? { unTranscribed: true } : {}),
        sourceRefs: sourceRefsOut,
        updatedAt: src.createdAt,
        ...(src.source.kind === 'external'
          ? {
              externalDevice: src.source.details?.device ?? src.source.device,
              externalLocator: src.source.locator,
            }
          : {}),
      }
      allCandidates.push({
        hit,
        priority,
        subScore,
        sortKey: buildSearchSortKey(
          priority,
          subScore,
          false,
          fixed24Recency,
          `s:${src.sourceId}@${src.version}`,
        ),
        countsAsRun: false,
      })
    }
  }

  // File-level search strictly when filters.kinds explicitly includes 'file':
  // emits per-file managed items (id = fileId, exact page locator) and external file references
  // without leaking kind='unfiled_source' or duplicating default searches when kinds is omitted.
  if (kindSet !== null && kindSet.has('file')) {
    const fileCandidateSources: SourceCatalogEntryLike[] = []
    const seenFileSourceKeys = new Set<string>()
    for (const src of input.sources) {
      const k = pinnedSourceKey(src.sourceId, src.version)
      if (!seenFileSourceKeys.has(k)) {
        seenFileSourceKeys.add(k)
        fileCandidateSources.push(src)
      }
    }
    for (const src of input.pinnedSources ?? []) {
      const k = pinnedSourceKey(src.sourceId, src.version)
      if (!seenFileSourceKeys.has(k)) {
        seenFileSourceKeys.add(k)
        fileCandidateSources.push(src)
      }
    }

    const recordScopedFilterActive =
      Boolean(filters.folderId) ||
      Boolean(folderKindSet) ||
      Boolean(execSet) ||
      activeTagFilter.length > 0

    const recordMatchesScopedFilters = (rec: RecordView): boolean => {
      const recFolders = foldersByRecordId.get(rec.recordId) ?? []
      if (filters.folderId && !recFolders.some((f) => f.id === filters.folderId)) return false
      if (folderKindSet && !recFolders.some((f) => folderKindSet.has(f.kind))) return false
      if (execSet && !execSet.has(rec.execution)) return false
      if (
        activeTagFilter.length > 0 &&
        !activeTagFilter.every((tagNorm) =>
          recFolders.some(
            (f) => f.kind === 'tag' && normalizeSearchText(f.label) === tagNorm,
          ),
        )
      ) {
        return false
      }
      return true
    }

    const deriveFileFiling = (coveringRecords: readonly RecordView[]): RecordView['filing'] => {
      if (coveringRecords.length === 0) return 'unfiled'
      if (coveringRecords.some((r) => r.filing === 'archived')) return 'archived'
      if (coveringRecords.some((r) => r.filing === 'partial')) return 'partial'
      return 'unfiled'
    }

    for (const src of fileCandidateSources) {
      if (src.source.kind === 'text') continue
      if (!sourceMatchesDateRange(src, effectiveDateFrom, effectiveDateTo)) continue

      const pKey = pinnedSourceKey(src.sourceId, src.version)
      const cov = coverageByPinnedKey.get(pKey)
      const normalizedCreatedDates = extractRecordedDateCandidates(src.createdAt).join(' ')
      const fixed24Recency = normalizeInstantSortKey(src.createdAt)
      const noteText = typeof src.note === 'string' ? src.note.trim() : ''
      const titleText = typeof src.source.title === 'string' ? src.source.title.trim() : ''

      if (src.source.kind === 'managed') {
        for (let i = 0; i < src.source.files.length; i += 1) {
          const file = src.source.files[i]!
          const pageNum = i + 1
          const slot =
            src.files.find((f) => f.localFileId === file.localFileId) ?? src.files[i]
          const fileId = slot?.fileId ?? file.localFileId

          const coveringRecords: RecordView[] = []
          if (cov) {
            for (const r of cov.wholeCoveringRecords) {
              if (!coveringRecords.includes(r)) coveringRecords.push(r)
            }
            if (cov.referencedPages.size === 0) {
              for (const r of cov.partialWholeCoveringRecords) {
                if (!coveringRecords.includes(r)) coveringRecords.push(r)
              }
            }
            for (const r of cov.pageCoveringRecords.get(pageNum) ?? []) {
              if (!coveringRecords.includes(r)) coveringRecords.push(r)
            }
          }

          const scopedCoveringRecords = recordScopedFilterActive
            ? coveringRecords.filter(recordMatchesScopedFilters)
            : coveringRecords
          if (recordScopedFilterActive && scopedCoveringRecords.length === 0) {
            continue
          }
          const fileFiling = deriveFileFiling(scopedCoveringRecords)
          if (effectiveUnfiledOnly && fileFiling !== 'unfiled') continue
          if (filingSet && !filingSet.has(fileFiling)) continue

          const hasRecordText = scopedCoveringRecords.some(
            (r) =>
              r.body.trim().length > 0 ||
              Object.values(r.sections).some((v) => typeof v === 'string' && v.trim().length > 0),
          )
          const untranscribed =
            IMAGE_MEDIA_RE.test(file.mediaType) &&
            noteText.length === 0 &&
            titleText.length === 0 &&
            !hasRecordText
          const availability: CatalogAvailability =
            !slot || slot.state !== 'verified'
              ? 'missing'
              : untranscribed
                ? 'untranscribed_image'
                : 'managed'

          if (effectiveUntranscribedOnly && !untranscribed) continue
          if (availSet && !availSet.has(availability)) continue

          const metaText = [titleText, noteText].filter(Boolean).join('\n')
          const haystack = normalizeSearchText(
            [fileId, file.name, metaText, normalizedCreatedDates].join('\n'),
          )

          let matchKind: CatalogMatchKind
          let matchReason: string
          let subScore = 50

          if (termNorms.length === 0) {
            matchKind = untranscribed ? 'thumbnail_visual' : 'filename'
            matchReason =
              fileFiling === 'unfiled'
                ? untranscribed
                  ? '无转写原图文件（可按文件名或缩略图找回）'
                  : '未整理托管文件'
                : '已关联托管文件'
          } else {
            if (!termNorms.every((t) => matchesTerm(haystack, t, mode))) continue
            const isExactFileId = fileId.toLowerCase() === rawNorm
            const exactFile = isExactFileId
              ? null
              : filenameExactOrBasenameMatch([file.name], rawNorm)
            const partialFile =
              !isExactFileId && !exactFile
                ? termNorms.map((t) => filenameContainsMatch([file.name], t)).find(Boolean) ?? null
                : null
            if (isExactFileId) {
              matchKind = 'exact_code'
              matchReason = `精确文件标识命中：${fileId}`
              subScore = 92
            } else if (exactFile) {
              matchKind = 'filename'
              matchReason = `精确文件名命中：${boundDisplayLabel(exactFile, 80)}`
              subScore = 94
            } else if (partialFile) {
              matchKind = untranscribed ? 'thumbnail_visual' : 'filename'
              matchReason = untranscribed
                ? `无转写原图文件名命中：${boundDisplayLabel(partialFile, 80)}`
                : `文件名命中：${boundDisplayLabel(partialFile, 80)}`
              subScore = 72
            } else {
              matchKind = untranscribed ? 'thumbnail_visual' : 'unfiled_raw'
              matchReason = '文件说明命中'
              subScore = 55
            }
          }

          const displayFileName = boundDisplayLabel(file.name, 120)
          const snippetBase = metaText ? `${displayFileName} · ${metaText}` : displayFileName
          const priority = MATCH_KIND_PRIORITY[matchKind]
          const hit: CatalogSearchHit = {
            kind: 'file',
            id: fileId,
            version: src.version,
            label: displayFileName,
            matchKind,
            matchReason,
            snippet: makeBoundedSnippet(
              snippetBase,
              pickFirstMatchingTerm(haystack, parsed.terms, mode),
            ),
            availability,
            filing: fileFiling,
            filename: displayFileName,
            ...(untranscribed ? { unTranscribed: true } : {}),
            sourceRefs: [
              { sourceId: src.sourceId, version: src.version, locator: { kind: 'page', page: pageNum } },
            ],
            updatedAt: src.createdAt,
          }
          allCandidates.push({
            hit,
            priority,
            subScore,
            sortKey: buildSearchSortKey(
              priority,
              subScore,
              false,
              fixed24Recency,
              `f:${src.sourceId}@${src.version}:${String(pageNum).padStart(6, '0')}:${fileId}`,
            ),
            countsAsRun: false,
          })
        }
      } else if (src.source.kind === 'external') {
        const coveringRecords = cov
          ? [
              ...cov.wholeCoveringRecords,
              ...cov.partialWholeCoveringRecords.filter(
                (r) => !cov.wholeCoveringRecords.includes(r),
              ),
            ]
          : []
        const scopedCoveringRecords = recordScopedFilterActive
          ? coveringRecords.filter(recordMatchesScopedFilters)
          : coveringRecords
        if (recordScopedFilterActive && scopedCoveringRecords.length === 0) {
          continue
        }
        const fileFiling = deriveFileFiling(scopedCoveringRecords)
        if (effectiveUnfiledOnly && fileFiling !== 'unfiled') continue
        if (filingSet && !filingSet.has(fileFiling)) continue
        if (effectiveUntranscribedOnly) continue
        if (availSet && !availSet.has('external')) continue

        const extFilenames = getSourceFilenames(src)
        const extMeta = [
          titleText,
          noteText,
          src.source.locator,
          src.source.device ?? '',
          src.source.details?.device ?? '',
          src.source.details?.filename ?? '',
          src.source.details?.note ?? '',
        ]
          .filter(Boolean)
          .join('\n')
        const haystack = normalizeSearchText(
          [src.sourceId, ...extFilenames, extMeta, normalizedCreatedDates].join('\n'),
        )

        let matchKind: CatalogMatchKind
        let matchReason: string
        let subScore = 50
        let matchedExtName: string | null = null

        if (termNorms.length === 0) {
          matchKind = 'filename'
          matchReason = fileFiling === 'unfiled' ? '未整理外部文件引用' : '已关联外部文件引用'
        } else {
          if (!termNorms.every((t) => matchesTerm(haystack, t, mode))) continue
          const isExactId = src.sourceId.toLowerCase() === rawNorm
          const exactFile = isExactId ? null : filenameExactOrBasenameMatch(extFilenames, rawNorm)
          const partialFile =
            !isExactId && !exactFile
              ? termNorms.map((t) => filenameContainsMatch(extFilenames, t)).find(Boolean) ?? null
              : null
          matchedExtName = exactFile ?? partialFile
          if (isExactId) {
            matchKind = 'exact_code'
            matchReason = `精确来源标识命中：${src.sourceId}`
            subScore = 92
          } else if (exactFile) {
            matchKind = 'filename'
            matchReason = `精确文件名/位置命中：${boundDisplayLabel(exactFile, 80)}`
            subScore = 94
          } else if (partialFile) {
            matchKind = 'filename'
            matchReason = `文件名/位置命中：${boundDisplayLabel(partialFile, 80)}`
            subScore = 72
          } else {
            matchKind = 'unfiled_raw'
            matchReason = '外部文件说明命中'
            subScore = 55
          }
        }

        const primaryName = boundDisplayLabel(
          matchedExtName ?? src.source.details?.filename ?? src.source.locator,
          120,
        )
        const priority = MATCH_KIND_PRIORITY[matchKind]
        const hit: CatalogSearchHit = {
          kind: 'file',
          id: src.sourceId,
          version: src.version,
          label: primaryName,
          matchKind,
          matchReason,
          snippet: makeBoundedSnippet(
            extMeta || primaryName,
            pickFirstMatchingTerm(haystack, parsed.terms, mode),
          ),
          availability: 'external',
          filing: fileFiling,
          filename: primaryName,
          sourceRefs: [{ sourceId: src.sourceId, version: src.version }],
          updatedAt: src.createdAt,
          externalDevice: src.source.details?.device ?? src.source.device,
          externalLocator: src.source.locator,
        }
        allCandidates.push({
          hit,
          priority,
          subScore,
          sortKey: buildSearchSortKey(
            priority,
            subScore,
            false,
            fixed24Recency,
            `e:${src.sourceId}@${src.version}`,
          ),
          countsAsRun: false,
        })
      }
    }
  }

  allCandidates.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0))

  const distinctRunIds = new Set<string>()
  for (const c of allCandidates) {
    if (c.countsAsRun && c.runId) {
      distinctRunIds.add(c.runId)
    }
  }

  return {
    candidates: allCandidates,
    parsedChips: parsed.chips,
    distinctRunCount: distinctRunIds.size,
    effectiveDateFrom: effectiveDateFrom ?? null,
    effectiveDateTo: effectiveDateTo ?? null,
    effectiveUnfiledOnly,
    effectiveUntranscribedOnly,
  }
}
