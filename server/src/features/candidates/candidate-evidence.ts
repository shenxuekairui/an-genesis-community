import { createHash } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import { modelTarget, selectedSource, selectionKey, type ModelTarget, type PreviewRequest,
  type RenderedInputs, type SelectedSource } from '../../../../contracts/model-preview.ts'
import { classifyCandidateSemanticsDetailed, compactCanonicalTextPreserveCase, containsSubstantiveTokenUnnegated,
  extractBoundedMeasurementTokens, extractComparisonOperators, extractNonHostileClauses, extractNumericMeasurementTokens,
  extractParaphraseRestatedBody, extractSubstantiveLabelsExcludingMeasurements, extractSubstantiveTemporalRemainder,
  extractTemporalQuantityKey, hasCrossClauseMeasurementMismatch, hasDroppedBoundOnMeasurements, hasNegationPolarity,
  normalizeTextForMatching } from './classifier.ts'
import type { SnapshottedRawSuggestion } from './snapshot.ts'
import { CandidateNormalizationError, type ModelRole, type TargetRefPolicy } from './types.ts'

export const MAX_SOURCE_REFS_PER_SUGGESTION = 16
export const TEMPORAL_ROLES: ReadonlySet<ModelRole> = new Set(['timepoint', 'duration', 'plan'])

export function compareLex(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

export function cloneSelectedSource(source: SelectedSource): SelectedSource {
  const loc = source.locator
  if (loc.kind === 'text') {
    return {
      sourceId: source.sourceId,
      version: source.version,
      locator: { kind: 'text', start: loc.start, end: loc.end },
    }
  }
  if (loc.kind === 'page') {
    return {
      sourceId: source.sourceId,
      version: source.version,
      locator: { kind: 'page', page: loc.page },
    }
  }
  return {
    sourceId: source.sourceId,
    version: source.version,
    locator: { kind: 'region', page: loc.page, x: loc.x, y: loc.y, w: loc.w, h: loc.h },
  }
}

function resolveScopeRefObject(
  rawRef: Record<string, unknown>,
  scopeRefByKey: ReadonlyMap<string, SelectedSource>,
  context: string,
): { readonly key: string; readonly ref: SelectedSource } {
  if (Check(selectedSource, rawRef)) {
    const key = selectionKey(rawRef)
    const canonicalRef = scopeRefByKey.get(key)
    if (!canonicalRef) {
      throw new CandidateNormalizationError(
        'OUT_OF_SCOPE_REFERENCE',
        `${context} references a source outside approved preview scope`,
      )
    }
    return { key, ref: canonicalRef }
  }

  if (typeof rawRef.sourceId === 'string') {
    throw new CandidateNormalizationError(
      'OUT_OF_SCOPE_REFERENCE',
      `${context} does not match any explicit in-scope source range`,
    )
  }

  throw new CandidateNormalizationError(
    'INVALID_MOCK_RESPONSE',
    `${context} is not a valid SelectedSource`,
  )
}

function resolveIndexToKey(
  rawIdx: unknown,
  scopeRefs: readonly SelectedSource[],
  context: string,
): string {
  if (typeof rawIdx !== 'number' || !Number.isSafeInteger(rawIdx)) {
    throw new CandidateNormalizationError(
      'INVALID_MOCK_RESPONSE',
      `${context} must be a safe integer`,
    )
  }
  if (rawIdx < 0 || rawIdx >= scopeRefs.length) {
    throw new CandidateNormalizationError(
      'OUT_OF_SCOPE_REFERENCE',
      `${context} index ${rawIdx} is outside scope range [0, ${scopeRefs.length - 1}]`,
    )
  }
  return selectionKey(scopeRefs[rawIdx]!)
}

export function resolveEvidenceAndTarget(
  raw: SnapshottedRawSuggestion,
  rawIndex: number,
  scope: PreviewRequest,
  scopeRefByKey: ReadonlyMap<string, SelectedSource>,
  scopeTargetVersionById: ReadonlyMap<string, number>,
  optionPolicy: TargetRefPolicy | undefined,
): {
  readonly evidenceKeys: readonly string[]
  readonly sourceRefs: readonly SelectedSource[]
  readonly derivedFromKey: string | null
  readonly targetRef: ModelTarget | null
} {
  let keysFromIndices: string[] | null = null
  if (raw.hasInputIndices && raw.inputIndices !== null) {
    const seen = new Set<string>()
    keysFromIndices = []
    for (let j = 0; j < raw.inputIndices.length; j += 1) {
      const key = resolveIndexToKey(
        raw.inputIndices[j],
        scope.sourceRefs,
        `suggestions[${rawIndex}].inputIndices[${j}]`,
      )
      if (!seen.has(key)) {
        seen.add(key)
        keysFromIndices.push(key)
      }
    }
  }

  let keysFromSourceRefs: string[] | null = null
  if (raw.hasSourceRefs && raw.sourceRefs !== null) {
    const seen = new Set<string>()
    keysFromSourceRefs = []
    for (let j = 0; j < raw.sourceRefs.length; j += 1) {
      const resolved = resolveScopeRefObject(
        raw.sourceRefs[j] as Record<string, unknown>,
        scopeRefByKey,
        `suggestions[${rawIndex}].sourceRefs[${j}]`,
      )
      if (!seen.has(resolved.key)) {
        seen.add(resolved.key)
        keysFromSourceRefs.push(resolved.key)
      }
    }
  }

  if (keysFromIndices !== null && keysFromSourceRefs !== null) {
    const setA = new Set(keysFromIndices)
    const setB = new Set(keysFromSourceRefs)
    if (setA.size !== setB.size || [...setA].some(k => !setB.has(k))) {
      throw new CandidateNormalizationError(
        'OUT_OF_SCOPE_REFERENCE',
        `suggestions[${rawIndex}] has contradictory inputIndices and sourceRefs`,
      )
    }
  }

  const evidenceKeys = keysFromSourceRefs ?? keysFromIndices ?? []
  if (evidenceKeys.length === 0 || evidenceKeys.length > MAX_SOURCE_REFS_PER_SUGGESTION) {
    throw new CandidateNormalizationError(
      'OUT_OF_SCOPE_REFERENCE',
      `suggestions[${rawIndex}] must reference between 1 and ${MAX_SOURCE_REFS_PER_SUGGESTION} in-scope sources`,
    )
  }

  const sortedEvidenceKeys = [...evidenceKeys].sort(compareLex)
  const resolvedSourceRefs = sortedEvidenceKeys.map(k => cloneSelectedSource(scopeRefByKey.get(k)!))

  let derivedFromKeyByIndex: string | null = null
  if (raw.hasDerivedFromIndex) {
    derivedFromKeyByIndex = resolveIndexToKey(
      raw.derivedFromIndex,
      scope.sourceRefs,
      `suggestions[${rawIndex}].derivedFromIndex`,
    )
  }

  let derivedFromKeyByRef: string | null = null
  if (raw.derivedFrom !== null) {
    derivedFromKeyByRef = resolveScopeRefObject(
      raw.derivedFrom,
      scopeRefByKey,
      `suggestions[${rawIndex}].derivedFrom`,
    ).key
  }

  if (
    derivedFromKeyByIndex !== null &&
    derivedFromKeyByRef !== null &&
    derivedFromKeyByIndex !== derivedFromKeyByRef
  ) {
    throw new CandidateNormalizationError(
      'OUT_OF_SCOPE_REFERENCE',
      `suggestions[${rawIndex}] has contradictory derivedFromIndex and derivedFrom`,
    )
  }
  const derivedFromKey = derivedFromKeyByRef ?? derivedFromKeyByIndex

  const effectivePolicy: TargetRefPolicy =
    optionPolicy ??
    (raw.hasInputIndices && !raw.hasSourceRefs ? 'reject_untrusted' : 'preserve_in_scope')

  let targetRef: ModelTarget | null = null
  if (raw.targetRef !== null) {
    if (effectivePolicy === 'reject_untrusted') {
      throw new CandidateNormalizationError(
        'OUT_OF_SCOPE_REFERENCE',
        `suggestions[${rawIndex}] supplied untrusted targetRef under reject_untrusted policy`,
      )
    }
    if (effectivePolicy === 'preserve_in_scope') {
      if (Check(modelTarget, raw.targetRef)) {
        const approvedVersion = scopeTargetVersionById.get(raw.targetRef.recordId)
        if (approvedVersion !== raw.targetRef.version) {
          throw new CandidateNormalizationError(
            'OUT_OF_SCOPE_REFERENCE',
            `suggestions[${rawIndex}].targetRef does not match any approved scope targetVersion`,
          )
        }
        targetRef = {
          recordId: raw.targetRef.recordId,
          version: raw.targetRef.version,
        }
      } else if (
        typeof raw.targetRef.recordId === 'string' &&
        typeof raw.targetRef.version === 'number' &&
        Number.isSafeInteger(raw.targetRef.version) &&
        raw.targetRef.version >= 1
      ) {
        throw new CandidateNormalizationError(
          'OUT_OF_SCOPE_REFERENCE',
          `suggestions[${rawIndex}].targetRef is outside approved scope targetVersions`,
        )
      } else {
        throw new CandidateNormalizationError(
          'INVALID_MOCK_RESPONSE',
          `suggestions[${rawIndex}].targetRef is malformed`,
        )
      }
    }
  }

  return {
    evidenceKeys: sortedEvidenceKeys,
    sourceRefs: resolvedSourceRefs,
    derivedFromKey,
    targetRef,
  }
}

export type GroundedEntry =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'image'; readonly token: string }

export function buildGroundedTextMap(
  scope: PreviewRequest,
  renderedInputs: RenderedInputs | undefined,
): Map<string, GroundedEntry> {
  const map = new Map<string, GroundedEntry>()
  if (!renderedInputs) {
    return map
  }
  for (let i = 0; i < scope.sourceRefs.length; i += 1) {
    const ref = scope.sourceRefs[i]!
    const item = renderedInputs.items[i]!
    const key = selectionKey(ref)
    if (item.kind === 'text') {
      map.set(key, { kind: 'text', text: item.text })
    } else {
      const digest = createHash('sha256').update(item.pngBase64, 'utf8').digest('hex').slice(0, 16)
      map.set(key, { kind: 'image', token: `image:${digest}` })
    }
  }
  return map
}

export function computeCanonicalGroundedKey(
  keys: readonly string[],
  groundedTextByKey: ReadonlyMap<string, GroundedEntry>,
): string {
  const tokens: string[] = []
  for (const key of keys) {
    const entry = groundedTextByKey.get(key)
    if (entry !== undefined) {
      tokens.push(
        entry.kind === 'image'
          ? `img:${entry.token}`
          : `txt:${normalizeTextForMatching(entry.text)}`,
      )
    }
  }
  tokens.sort(compareLex)
  return tokens.join('\u001F')
}

const SPELLED_NUMERAL_RE =
  /[零〇一二三四五六七八九十百千万两半]|\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|forty|fifty|sixty|hundred|thousand|half|quarter|dozen)\b/i

export function hasGroundedMeasurementMismatch(
  groundedTexts: readonly string[],
  candidateValue: string,
): boolean {
  // Exclude hostile clauses so an injected directive can never mask a clean span's measurement or bound conflict.
  const cleanSources = groundedTexts.flatMap(g => extractNonHostileClauses(g))
  const effectiveSources = cleanSources.length > 0 ? cleanSources : groundedTexts

  const valueNums = extractNumericMeasurementTokens(candidateValue)
  if (valueNums.length > 0) {
    const groundedNumSet = new Set(effectiveSources.flatMap(g => extractNumericMeasurementTokens(g)))
    if (groundedNumSet.size > 0) {
      if (valueNums.some(tok => !groundedNumSet.has(tok))) {
        return true
      }
    } else if (!effectiveSources.some(g => SPELLED_NUMERAL_RE.test(g))) {
      return true
    }
  }

  const valueOps = extractComparisonOperators(candidateValue)
  const groundedOps = new Set(effectiveSources.flatMap(g => extractComparisonOperators(g)))
  if (valueOps.length > 0 && valueOps.some(op => !groundedOps.has(op))) {
    return true
  }

  const valueBounded = extractBoundedMeasurementTokens(candidateValue)
  const groundedBoundedKeys = new Set(
    effectiveSources.flatMap(g => extractBoundedMeasurementTokens(g)).map(b => b.key),
  )
  if (valueBounded.length > 0 && valueBounded.some(b => !groundedBoundedKeys.has(b.key))) {
    return true
  }

  // Flag silently dropped bound operator when grounded text only expresses a measurement with a bound
  // (e.g. grounded "实际温度 < 20 °C" -> candidate "实际温度 20 °C").
  if (hasDroppedBoundOnMeasurements(effectiveSources, candidateValue)) {
    return true
  }

  // Flag entity/channel-to-measurement or bound swaps across clauses/sources
  // (e.g. "原液 pH 7.20" + "滤液 pH 8.20" -> "原液 pH 8.20"; "甲通道 10 mV；乙通道 25 mV" -> "甲通道 25 mV；乙通道 10 mV").
  if (hasCrossClauseMeasurementMismatch(effectiveSources, candidateValue)) {
    return true
  }

  return false
}

export function canSafelyStripPureParaphraseRef(
  paraText: string,
  primaryTexts: readonly string[],
  candidateValue: string | null,
): boolean {
  if (primaryTexts.length === 0) {
    return false
  }
  const paraNums = extractNumericMeasurementTokens(paraText)
  const primaryNumSet = new Set(primaryTexts.flatMap(t => extractNumericMeasurementTokens(t)))
  // Never drop a paraphrase/summary span if it introduces any numeric measurement absent from the kept primaries.
  if (paraNums.some(tok => !primaryNumSet.has(tok))) {
    return false
  }
  // Never drop a paraphrase/summary span if the candidate value relies on numeric measurement(s) absent from the kept primaries.
  if (candidateValue !== null) {
    const valueNums = extractNumericMeasurementTokens(candidateValue)
    if (valueNums.length > 0 && valueNums.some(tok => !primaryNumSet.has(tok))) {
      return false
    }
  }
  // Never drop a paraphrase/summary span if it introduces conflicting comparison operators/bounded measurements
  // OR silently drops a bound present on all occurrences of that measurement in the kept primaries.
  const paraOps = extractComparisonOperators(paraText)
  const primaryOps = new Set(primaryTexts.flatMap(t => extractComparisonOperators(t)))
  if (paraOps.some(op => !primaryOps.has(op))) {
    return false
  }
  const paraBounded = extractBoundedMeasurementTokens(paraText)
  const primaryBoundedKeys = new Set(
    primaryTexts.flatMap(t => extractBoundedMeasurementTokens(t)).map(b => b.key),
  )
  if (paraBounded.some(b => !primaryBoundedKeys.has(b.key))) {
    return false
  }
  if (hasDroppedBoundOnMeasurements(primaryTexts, paraText)) {
    return false
  }
  if (candidateValue !== null) {
    const valueOps = extractComparisonOperators(candidateValue)
    if (valueOps.some(op => !primaryOps.has(op))) {
      return false
    }
    const valueBounded = extractBoundedMeasurementTokens(candidateValue)
    if (valueBounded.some(b => !primaryBoundedKeys.has(b.key))) {
      return false
    }
    if (hasDroppedBoundOnMeasurements(primaryTexts, candidateValue)) {
      return false
    }
  }
  // Never drop a paraphrase/summary span that contradicts the kept primaries or candidate value in negation polarity.
  const paraNeg = hasNegationPolarity(paraText)
  if (primaryTexts.every(t => hasNegationPolarity(t) !== paraNeg)) {
    return false
  }
  if (candidateValue !== null && hasNegationPolarity(candidateValue) !== paraNeg) {
    return false
  }
  // Never drop a paraphrase/summary span whose unambiguous temporal role contradicts all kept primaries.
  const paraSem = classifyCandidateSemanticsDetailed(paraText)
  const paraRole = paraSem.classification.inferredRole
  if (!paraSem.conflictingTemporalCues && paraRole !== null && TEMPORAL_ROLES.has(paraRole)) {
    const primaryRoles = new Set<ModelRole>()
    let allPrimariesTemporal = true
    for (const pt of primaryTexts) {
      const pSem = classifyCandidateSemanticsDetailed(pt)
      const pRole = pSem.classification.inferredRole
      if (pSem.conflictingTemporalCues || pRole === null || !TEMPORAL_ROLES.has(pRole)) {
        allPrimariesTemporal = false
        break
      }
      primaryRoles.add(pRole)
    }
    if (allPrimariesTemporal && primaryRoles.size >= 1 && !primaryRoles.has(paraRole)) {
      return false
    }
  }
  const paraBody = extractParaphraseRestatedBody(paraText)
  const paraTemporalRole =
    !paraSem.conflictingTemporalCues &&
    (paraRole === 'timepoint' || paraRole === 'duration' || paraRole === 'plan')
      ? paraRole
      : null
  const hasTemporalRoleOrQty =
    paraTemporalRole !== null || extractTemporalQuantityKey(paraBody) !== null
  if (hasTemporalRoleOrQty) {
    const primaryMatchesTemporalSpan = (pt: string, textToMatch: string): boolean => {
      let remRole: 'timepoint' | 'duration' | 'plan' = paraTemporalRole ?? 'duration'
      if (paraTemporalRole === null) {
        const ptRole = classifyCandidateSemanticsDetailed(pt).classification.inferredRole
        if (ptRole === 'timepoint' || ptRole === 'duration' || ptRole === 'plan') {
          remRole = ptRole
        }
      }
      const rem = extractSubstantiveTemporalRemainder(remRole, textToMatch)
      if (rem.length > 0 && extractSubstantiveTemporalRemainder(remRole, pt) !== rem) {
        return false
      }
      const nums = extractNumericMeasurementTokens(textToMatch)
      if (nums.length > 0) {
        const ptNumSet = new Set(extractNumericMeasurementTokens(pt))
        if (!nums.every(tok => ptNumSet.has(tok))) {
          return false
        }
      }
      const bounded = extractBoundedMeasurementTokens(textToMatch)
      if (bounded.length > 0) {
        const ptBoundKeys = new Set(extractBoundedMeasurementTokens(pt).map(b => b.key))
        if (!bounded.every(b => ptBoundKeys.has(b.key))) {
          return false
        }
      }
      if (hasDroppedBoundOnMeasurements([pt], textToMatch)) {
        return false
      }
      return true
    }
    if (!primaryTexts.some(pt => primaryMatchesTemporalSpan(pt, paraBody))) {
      return false
    }
    if (hasCrossClauseMeasurementMismatch(primaryTexts, paraBody)) {
      return false
    }
    if (candidateValue !== null) {
      if (hasCrossClauseMeasurementMismatch(primaryTexts, candidateValue)) {
        return false
      }
      const candidateAllMismatch = primaryTexts.every(pt => {
        let remRole: 'timepoint' | 'duration' | 'plan' = paraTemporalRole ?? 'duration'
        if (paraTemporalRole === null) {
          const ptRole = classifyCandidateSemanticsDetailed(pt).classification.inferredRole
          if (ptRole === 'timepoint' || ptRole === 'duration' || ptRole === 'plan') {
            remRole = ptRole
          }
        }
        const candRem = extractSubstantiveTemporalRemainder(remRole, candidateValue)
        if (candRem.length === 0) {
          return false
        }
        return extractSubstantiveTemporalRemainder(remRole, pt) !== candRem
      })
      if (candidateAllMismatch) {
        return false
      }
    }
  } else {
    // Non-temporal pure paraphrase (e.g. "样品呈蓝色" + "摘要：样品呈红色", or "原液 pH 7.20" + "转述：滤液 pH 7.20"):
    // refuse to strip if restated body introduces substantive labels absent from every kept primary
    // or mixes entity/measurement bindings across primaries.
    const paraLabels = extractSubstantiveLabelsExcludingMeasurements(paraBody)
    if (
      paraLabels.length > 0 &&
      primaryTexts.every(pt => {
        const compactPt = compactCanonicalTextPreserveCase(pt)
        return !paraLabels.every(label =>
          containsSubstantiveTokenUnnegated(compactPt, label, false),
        )
      })
    ) {
      return false
    }
    if (hasCrossClauseMeasurementMismatch(primaryTexts, paraBody)) {
      return false
    }
    if (candidateValue !== null && hasCrossClauseMeasurementMismatch(primaryTexts, candidateValue)) {
      return false
    }
  }
  return true
}
