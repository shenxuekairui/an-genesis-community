import { createHash } from 'node:crypto'
import { supportedBySelections } from './review-evidence.ts'
import { buildGroundedTextMap, canSafelyStripPureParaphraseRef, cloneSelectedSource, compareLex,
  computeCanonicalGroundedKey, type GroundedEntry, hasGroundedMeasurementMismatch, MAX_SOURCE_REFS_PER_SUGGESTION,
  resolveEvidenceAndTarget, TEMPORAL_ROLES } from './candidate-evidence.ts'
import {
  selectionKey,
  type ModelTarget,
  type PreviewRequest,
  type RenderedInputs,
  type SelectedSource,
} from '../../../../contracts/model-preview.ts'
import {
  isModelSuggestions,
  type ModelSuggestion,
  type ModelSuggestions,
} from '../../../../contracts/model-suggestions.ts'
import {
  buildTemporalCanonicalFactKey,
  classifyCandidateSemanticsDetailed,
  compactCanonicalTextPreserveCase,
  detectHostileInstructionText,
  extractBoundedMeasurementTokens,
  extractComparisonOperators,
  extractNonHostileClauses,
  extractNumericMeasurementTokens,
  extractResidualMeasurementTokens,
  extractSubstantiveTemporalRemainder,
  extractTemporalQuantityKey,
  hasGroundedPolarityMismatch,
  hasNegationPolarity,
  hasNonHostileClauseSupportingValue,
  isBareTemporalText,
  isParaphraseMarkerText,
  isPurelyHostileGroundedText,
  isPurelyParaphraseText,
  normalizeTextForMatching,
} from './classifier.ts'
import {
  snapshotNormalizeInput,
  snapshotSignatureInputs,
  stripInvisibleAndControlChars,
  type SnapshottedRawSuggestion,
} from './snapshot.ts'
import {
  CandidateNormalizationError,
  MODEL_ROLES,
  MODEL_ROLE_SET,
  type ModelRole,
  type NormalizeCandidatesInput,
  type NormalizeCandidatesResult,
  type NormalizedCandidateAudit,
  type NormalizedRoleAdjustment,
  type SemanticCandidateSignature,
  type TargetRefPolicy,
} from './types.ts'

const MAX_REASON_LENGTH = 1024
const MAX_AUDIT_ORIGINAL_ROLE_LENGTH = 64

const QUARANTINE_REASON =
  '检测到疑似提示词注入、越权指令或双向控制符，已留空并标记不确定，不执行任何写入或采纳'
const MISSING_VALUE_REASON = '原文缺少明确值，已留空并标记不确定待人工确认'
const MISSING_REASON_FALLBACK = '模型未提供候选依据，已标记不确定待人工确认'
const BARE_TIME_AMBIGUITY_REASON =
  '仅有裸时间量，缺少时点、实际时长或下次计划语境线索，已标记不确定待人工确认'
const CONFLICTING_TEMPORAL_CUES_REASON =
  '同一候选混含多种时间语义（时点/实际时长/下次计划），需拆分并人工核对'
const PARAPHRASE_ONLY_REASON =
  '仅有转述来源，缺少原始独立证据，已标记不确定待人工核实'
const UNCERTAINTY_CONFLICT_REASON =
  '合并来源存在不确定性冲突，已保守标记不确定待人工复核'
const SELF_DERIVED_REASON =
  '派生声明指向自身，无法确认独立出处，已单列并标记不确定待人工复核'
const UNRESOLVED_DERIVED_REASON =
  '派生声明指向另一读数或无法唯一对齐原始证据，已单列并标记不确定待人工复核'
const GROUNDED_TEMPORAL_CONFLICT_REASON =
  '候选时间语义与所引原文时间语义冲突，已标记不确定待人工核对'
const GROUNDED_POLARITY_CONFLICT_REASON =
  '所引原文包含否定或反向表述，与候选值极性不一致，已标记不确定待人工核对'
const GROUNDED_MEASUREMENT_CONFLICT_REASON =
  '候选数值、单位或比较关系与所引原文不一致，已保留原始引用并标记不确定待人工核对'
const PARAPHRASE_EVIDENCE_CONFLICT_REASON =
  '所引原文与摘要/转述存在数值或依据冲突，保留原始引用并标记不确定待人工复核'

const ROLE_SORT_ORDER: Readonly<Record<ModelRole, number>> = {
  timepoint: 0,
  duration: 1,
  plan: 2,
  relationship: 3,
  operation: 4,
  observation: 5,
  result: 6,
  interpretation: 7,
  hypothesis: 8,
  unknown: 9,
}

const NON_TEMPORAL_SCIENTIFIC_ROLES: ReadonlySet<ModelRole> = new Set([
  'operation',
  'observation',
  'result',
  'interpretation',
  'hypothesis',
])

interface PendingRoleAdjustment {
  readonly originalRole: string | null
  readonly normalizedRole: ModelRole
  readonly reason: string
}

interface CandidateDraft {
  readonly rawIndex: number
  readonly minScopeIndex: number
  readonly role: ModelRole
  readonly value: string | undefined
  readonly reason: string
  readonly uncertain: boolean
  readonly targetRef: ModelTarget | null
  readonly targetRefKey: string
  readonly sourceRefs: readonly SelectedSource[]
  readonly selectionKeys: readonly string[]
  readonly groundedTexts: readonly string[]
  readonly primaryGroundedCanonical: string
  readonly isParaphrase: boolean
  readonly hasParaphraseTextMarker: boolean
  readonly isSelfDerived: boolean
  readonly hasExternalDerivedFrom: boolean
  readonly hasEvidenceConflict: boolean
  readonly derivedFromKey: string | null
  readonly strippedParaphraseRefCount: number
  readonly quarantined: boolean
  readonly canonicalFactKey: string | null
  readonly groupKey: string
  readonly exactGroundedMatch: boolean
  readonly roleAdjustment: PendingRoleAdjustment | null
}

function safeTruncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text
  }
  let end = maxLength
  const lastCode = text.charCodeAt(end - 1)
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1
  }
  return text.slice(0, end)
}

function hasVisibleContent(text: string): boolean {
  return stripInvisibleAndControlChars(text).trim().length > 0
}

function sanitizeAuditOriginalRole(rawRole: string | null): string | null {
  if (rawRole === null) {
    return null
  }
  const cleaned = stripInvisibleAndControlChars(rawRole).replace(/\s+/g, ' ').trim()
  if (cleaned.length === 0) {
    return null
  }
  return safeTruncate(cleaned, MAX_AUDIT_ORIGINAL_ROLE_LENGTH)
}

function appendReasonClause(base: string, clause: string): string {
  if (base.length === 0) {
    return safeTruncate(clause, MAX_REASON_LENGTH)
  }
  if (base.includes(clause)) {
    return safeTruncate(base, MAX_REASON_LENGTH)
  }
  const combined = `${base}；${clause}`
  if (combined.length <= MAX_REASON_LENGTH) {
    return combined
  }
  const budget = MAX_REASON_LENGTH - clause.length - 1
  if (budget <= 0) {
    return safeTruncate(clause, MAX_REASON_LENGTH)
  }
  return `${safeTruncate(base, budget)}；${clause}`
}

function formatTargetRefKey(targetRef: ModelTarget | null): string {
  return targetRef !== null ? `${targetRef.recordId}@${targetRef.version}` : ''
}

export function createDeterministicSuggestionId(seed: string): string {
  const digest = createHash('sha256')
    .update('eln:candidate:v1:', 'utf8')
    .update(seed, 'utf8')
    .digest()
  const bytes = Uint8Array.from(digest.subarray(0, 16))
  // RFC 4122 UUID version 4 (0100xxxx) and variant 1 (10xxxxxx)
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Buffer.from(bytes).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function buildDraft(
  raw: SnapshottedRawSuggestion,
  rawIndex: number,
  scope: PreviewRequest,
  scopeRefByKey: ReadonlyMap<string, SelectedSource>,
  scopeIndexByKey: ReadonlyMap<string, number>,
  scopeTargetVersionById: ReadonlyMap<string, number>,
  groundedTextByKey: ReadonlyMap<string, GroundedEntry>,
  optionPolicy: TargetRefPolicy | undefined,
): CandidateDraft {
  const resolved = resolveEvidenceAndTarget(
    raw,
    rawIndex,
    scope,
    scopeRefByKey,
    scopeTargetVersionById,
    optionPolicy,
  )
  const { derivedFromKey, targetRef } = resolved

  // Check hostile signals on raw strings BEFORE invisible-only blank filtering (e.g. standalone bidi \u202E).
  const rawValueHostile =
    raw.value !== null
      ? detectHostileInstructionText(raw.value)
      : { hostile: false, hasBidiControl: false, reasons: [] }
  const rawRoleHostile =
    raw.role !== null
      ? detectHostileInstructionText(raw.role)
      : { hostile: false, hasBidiControl: false, reasons: [] }
  const rawReasonHostile =
    raw.reason !== null
      ? detectHostileInstructionText(raw.reason)
      : { hostile: false, hasBidiControl: false, reasons: [] }

  // Visually blank (whitespace + invisible/zero-width only) strings are treated as missing.
  const rawValueTrimmed =
    raw.value !== null && hasVisibleContent(raw.value) ? raw.value.trim() : null
  const rawReasonTrimmed =
    raw.reason !== null && hasVisibleContent(raw.reason) ? raw.reason.trim() : null
  const rawRoleTrimmed =
    raw.role !== null && hasVisibleContent(raw.role) ? raw.role.trim() : null

  const targetRefKey = formatTargetRefKey(targetRef)

  // Step 1: Screen ALL resolved refs for hostile instructions BEFORE any paraphrase stripping so
  // hostile spans can never shrink quarantined evidence or vouch for conflicting summaries.
  const resolvedGroundedTexts = resolved.evidenceKeys
    .map(k => groundedTextByKey.get(k))
    .filter(
      (entry): entry is { readonly kind: 'text'; readonly text: string } =>
        entry !== undefined && entry.kind === 'text',
    )
    .map(entry => entry.text)

  const groundedPurelyHostile =
    resolvedGroundedTexts.some(g => isPurelyHostileGroundedText(g, rawValueTrimmed)) &&
    !resolvedGroundedTexts.some(
      g =>
        !isPurelyHostileGroundedText(g, rawValueTrimmed) &&
        !isPurelyParaphraseText(g) &&
        hasNonHostileClauseSupportingValue(g, rawValueTrimmed),
    )

  if (
    rawValueHostile.hostile ||
    rawRoleHostile.hostile ||
    groundedPurelyHostile ||
    (rawReasonHostile.hostile && rawValueTrimmed === null)
  ) {
    const sanitizedOriginalRole = sanitizeAuditOriginalRole(rawRoleTrimmed)
    const adjustment: PendingRoleAdjustment | null =
      sanitizedOriginalRole !== 'unknown'
        ? {
            originalRole: sanitizedOriginalRole,
            normalizedRole: 'unknown',
            reason: '检测到疑似提示词注入、越权指令或双向控制符，已降级为 unknown 并标记不确定',
          }
        : null
    const minResolvedScopeIndex = Math.min(...resolved.evidenceKeys.map(k => scopeIndexByKey.get(k)!))
    return {
      rawIndex,
      minScopeIndex: minResolvedScopeIndex,
      role: 'unknown',
      value: undefined,
      reason: QUARANTINE_REASON,
      uncertain: true,
      targetRef,
      targetRefKey,
      sourceRefs: resolved.sourceRefs,
      selectionKeys: resolved.evidenceKeys,
      groundedTexts: resolvedGroundedTexts,
      primaryGroundedCanonical: computeCanonicalGroundedKey(resolved.evidenceKeys, groundedTextByKey),
      isParaphrase: false,
      hasParaphraseTextMarker: false,
      isSelfDerived: false,
      hasExternalDerivedFrom: false,
      hasEvidenceConflict: false,
      derivedFromKey: null,
      strippedParaphraseRefCount: 0,
      quarantined: true,
      canonicalFactKey: null,
      groupKey: `quarantined|${targetRefKey}|${resolved.evidenceKeys.join(',')}`,
      exactGroundedMatch: false,
      roleAdjustment: adjustment,
    }
  }

  // Strip ONLY pure paraphrase text spans that do NOT carry conflicting or uniquely required measurement evidence,
  // validating strictly against NON-hostile primary text refs so a hostile span never vouches for a conflicting summary.
  let evidenceKeys = resolved.evidenceKeys
  let sourceRefs = resolved.sourceRefs
  let strippedParaphraseRefCount = 0
  let paraphraseEvidenceConflict = false
  if (evidenceKeys.length > 1) {
    const nonParaphraseKeys: string[] = []
    const pureParaphraseEntries: Array<{ readonly key: string; readonly text: string }> = []
    for (const key of evidenceKeys) {
      const entry = groundedTextByKey.get(key)
      if (entry !== undefined && entry.kind === 'text' && isPurelyParaphraseText(entry.text)) {
        pureParaphraseEntries.push({ key, text: entry.text })
      } else {
        nonParaphraseKeys.push(key)
      }
    }
    if (nonParaphraseKeys.length > 0 && pureParaphraseEntries.length > 0) {
      const primaryTexts = nonParaphraseKeys
        .map(k => groundedTextByKey.get(k))
        .filter(
          (entry): entry is { readonly kind: 'text'; readonly text: string } =>
            entry !== undefined &&
            entry.kind === 'text' &&
            !isPurelyHostileGroundedText(entry.text, rawValueTrimmed),
        )
        .flatMap(entry => extractNonHostileClauses(entry.text))

      const keptKeys = [...nonParaphraseKeys]
      for (const para of pureParaphraseEntries) {
        if (canSafelyStripPureParaphraseRef(para.text, primaryTexts, rawValueTrimmed)) {
          strippedParaphraseRefCount += 1
        } else {
          paraphraseEvidenceConflict = true
          keptKeys.push(para.key)
        }
      }
      if (strippedParaphraseRefCount > 0) {
        keptKeys.sort(compareLex)
        evidenceKeys = keptKeys
        sourceRefs = keptKeys.map(k => cloneSelectedSource(scopeRefByKey.get(k)!))
      }
    }
  }

  const minScopeIndex = Math.min(...evidenceKeys.map(k => scopeIndexByKey.get(k)!))
  const groundedTexts = evidenceKeys
    .map(k => groundedTextByKey.get(k))
    .filter(
      (entry): entry is { readonly kind: 'text'; readonly text: string } =>
        entry !== undefined && entry.kind === 'text',
    )
    .map(entry => entry.text)
  const combinedGrounded =
    groundedTexts.length === 1
      ? groundedTexts[0]
      : groundedTexts.length > 1
        ? groundedTexts.join('\n')
        : undefined
  const primaryGroundedCanonical = computeCanonicalGroundedKey(evidenceKeys, groundedTextByKey)

  // Step 2: Paraphrase & self-derivation detection.
  // - If derivedFrom points inside the suggestion's refs, it is anomalous self-derivation unless
  //   a secondary paraphrase ref was stripped AND derivedFrom points to a retained primary ref.
  // - If derivedFrom points outside the suggestion's refs, ALWAYS validate it externally even when
  //   a secondary paraphrase ref was stripped.
  const derivedPointsInsideResolved =
    derivedFromKey !== null && resolved.evidenceKeys.includes(derivedFromKey)
  const isSelfDerived =
    derivedPointsInsideResolved &&
    (strippedParaphraseRefCount === 0 || !evidenceKeys.includes(derivedFromKey))
  const hasExternalDerivedFrom = derivedFromKey !== null && !derivedPointsInsideResolved

  const hasParaphraseTextMarker =
    (rawValueTrimmed !== null && isParaphraseMarkerText(rawValueTrimmed)) ||
    (rawReasonTrimmed !== null && isParaphraseMarkerText(rawReasonTrimmed)) ||
    (groundedTexts.length === evidenceKeys.length &&
      groundedTexts.length > 0 &&
      groundedTexts.every(g => isPurelyParaphraseText(g)))

  const isParaphrase = !isSelfDerived && (hasExternalDerivedFrom || hasParaphraseTextMarker)

  // Step 3: Role normalization & semantic classification.
  const sanitizedOriginalRole = sanitizeAuditOriginalRole(rawRoleTrimmed)
  const rawRoleLower =
    sanitizedOriginalRole !== null ? sanitizedOriginalRole.toLowerCase() : null
  const isRecognizedRole = rawRoleLower !== null && MODEL_ROLE_SET.has(rawRoleLower)

  const detailedSem =
    rawValueTrimmed !== null
      ? classifyCandidateSemanticsDetailed(rawValueTrimmed, combinedGrounded)
      : {
          classification: {
            inferredRole: null,
            ambiguousBareTime: false,
            canonicalFactKey: null,
            matchedCue: null,
          },
          conflictingTemporalCues: false,
          substantiveRemainder: '',
        }
  const { classification, conflictingTemporalCues, substantiveRemainder } = detailedSem

  let normalizedRole: ModelRole
  let uncertain = raw.uncertain === true
  let reason = rawReasonHostile.hostile ? '' : (rawReasonTrimmed ?? '')
  let roleAdjustment: PendingRoleAdjustment | null = null

  if (rawReasonHostile.hostile) {
    uncertain = true
    reason = '原候选说明包含疑似提示词注入或双向控制符，已替换为安全说明并标记不确定'
  }

  if (rawValueTrimmed === null) {
    // Missing / whitespace-only / invisible-only value -> omit value, force uncertain: true.
    uncertain = true
    if (isRecognizedRole) {
      normalizedRole = rawRoleLower as ModelRole
    } else {
      normalizedRole = 'unknown'
      roleAdjustment = {
        originalRole: sanitizedOriginalRole,
        normalizedRole: 'unknown',
        reason:
          sanitizedOriginalRole === null
            ? '原文缺少值且未指定角色，已归类为 unknown 并标记不确定'
            : '原标注角色不在受控角色集合内，已归类为 unknown 并标记不确定',
      }
    }
    if (reason.length === 0) {
      reason = MISSING_VALUE_REASON
    } else if (!/(?:缺少|缺失|留空|未给出|为空|missing|empty|absent)/i.test(reason)) {
      reason = appendReasonClause(reason, MISSING_VALUE_REASON)
    }
  } else if (sanitizedOriginalRole !== null && !isRecognizedRole) {
    // Unrecognized non-command label -> normalize to 'unknown', force uncertain: true. Never echo raw label.
    normalizedRole = 'unknown'
    uncertain = true
    const adjReason = '原标注角色不在受控角色集合内，已归一化为 unknown 并标记不确定'
    roleAdjustment = {
      originalRole: sanitizedOriginalRole,
      normalizedRole: 'unknown',
      reason: adjReason,
    }
    reason = appendReasonClause(reason, adjReason)
  } else if (conflictingTemporalCues) {
    // Conflated temporal cues (e.g. duration + plan or timepoint + duration): force uncertain, never silently guess.
    normalizedRole = isRecognizedRole ? (rawRoleLower as ModelRole) : 'unknown'
    uncertain = true
    if (!isRecognizedRole) {
      roleAdjustment = {
        originalRole: sanitizedOriginalRole,
        normalizedRole: 'unknown',
        reason: CONFLICTING_TEMPORAL_CUES_REASON,
      }
    }
    reason = appendReasonClause(reason, CONFLICTING_TEMPORAL_CUES_REASON)
  } else if (classification.inferredRole !== null) {
    const inferred = classification.inferredRole
    // Preserve non-temporal scientific role when value carries substantive measurement/operation payload beyond timepoint/duration cue.
    const preserveScientificPayloadRole =
      isRecognizedRole &&
      NON_TEMPORAL_SCIENTIFIC_ROLES.has(rawRoleLower as ModelRole) &&
      (inferred === 'timepoint' || inferred === 'duration') &&
      substantiveRemainder.length > 0

    if (preserveScientificPayloadRole) {
      normalizedRole = rawRoleLower as ModelRole
    } else if (rawRoleLower === inferred) {
      normalizedRole = inferred
    } else if (rawRoleLower === null || rawRoleLower === 'unknown') {
      normalizedRole = inferred
      uncertain = true
      const adjReason = `模型未提供明确角色，已按文本语义线索归类为 ${normalizedRole} 并标记不确定待人工确认`
      roleAdjustment = {
        originalRole: sanitizedOriginalRole,
        normalizedRole,
        reason: adjReason,
      }
      reason = appendReasonClause(reason, adjReason)
    } else {
      // Explicit contradiction between recognized raw role and unambiguous inferred semantic role.
      normalizedRole = inferred
      uncertain = true
      const adjReason = `原标注角色（${rawRoleLower}）与文本语义（${normalizedRole}）冲突，已按文本语义调整并标记不确定待人工复核`
      roleAdjustment = {
        originalRole: sanitizedOriginalRole,
        normalizedRole,
        reason: adjReason,
      }
      reason = appendReasonClause(reason, adjReason)
    }
  } else {
    if (isRecognizedRole) {
      normalizedRole = rawRoleLower as ModelRole
    } else {
      normalizedRole = 'unknown'
      uncertain = true
      const adjReason = '模型未提供角色且无法唯一推断，已归类为 unknown 并标记不确定'
      roleAdjustment = {
        originalRole: sanitizedOriginalRole,
        normalizedRole: 'unknown',
        reason: adjReason,
      }
      reason = appendReasonClause(reason, adjReason)
    }

    if (classification.ambiguousBareTime) {
      uncertain = true
      reason = appendReasonClause(reason, BARE_TIME_AMBIGUITY_REASON)
    }
  }

  // Grounded evidence consistency checks:
  // 1. Grounded negation/opposite-polarity dropped or inverted in candidate value (clause-aware for multi-clause texts).
  // 2. Candidate temporal role contradicting unambiguous grounded temporal role(s) (e.g. "第 10 分钟读数" -> duration "实际时长 10 分钟", or [timepoint, duration] -> plan).
  // 3. Candidate numeric values, signs, scientific exponents, SI unit case, or comparison bounds contradicting all-text grounded evidence.
  // 4. Conflicting summary/paraphrase span kept because it disagreed with primary ref measurements/polarity/role.
  let groundedPolarityConflict = false
  let groundedTemporalConflict = false
  let groundedMeasurementConflict = false
  if (rawValueTrimmed !== null && groundedTexts.length > 0) {
    if (groundedTexts.some(g => hasGroundedPolarityMismatch(g, rawValueTrimmed))) {
      groundedPolarityConflict = true
      uncertain = true
      reason = appendReasonClause(reason, GROUNDED_POLARITY_CONFLICT_REASON)
    }

    if (TEMPORAL_ROLES.has(normalizedRole)) {
      const groundedTemporalRoles = new Set<ModelRole>()
      let allUnambiguousTemporal = true
      for (const g of groundedTexts) {
        const gDetail = classifyCandidateSemanticsDetailed(g)
        const gRole = gDetail.classification.inferredRole
        if (gDetail.conflictingTemporalCues || gRole === null || !TEMPORAL_ROLES.has(gRole)) {
          allUnambiguousTemporal = false
          break
        }
        groundedTemporalRoles.add(gRole)
      }
      if (
        allUnambiguousTemporal &&
        groundedTemporalRoles.size >= 1 &&
        !groundedTemporalRoles.has(normalizedRole)
      ) {
        groundedTemporalConflict = true
        uncertain = true
        reason = appendReasonClause(reason, GROUNDED_TEMPORAL_CONFLICT_REASON)
      }
    }

    if (
      groundedTexts.length === evidenceKeys.length &&
      hasGroundedMeasurementMismatch(groundedTexts, rawValueTrimmed)
    ) {
      groundedMeasurementConflict = true
      uncertain = true
      reason = appendReasonClause(reason, GROUNDED_MEASUREMENT_CONFLICT_REASON)
    }
  }

  if (paraphraseEvidenceConflict) {
    uncertain = true
    reason = appendReasonClause(reason, PARAPHRASE_EVIDENCE_CONFLICT_REASON)
  }

  const hasEvidenceConflict =
    groundedPolarityConflict ||
    groundedTemporalConflict ||
    groundedMeasurementConflict ||
    paraphraseEvidenceConflict

  if (isSelfDerived) {
    uncertain = true
    reason = appendReasonClause(reason, SELF_DERIVED_REASON)
  }

  if (normalizedRole === 'unknown') {
    uncertain = true
  }

  if (rawReasonTrimmed === null) {
    uncertain = true
    if (reason.length === 0) {
      reason = MISSING_REASON_FALLBACK
    }
  }

  reason = safeTruncate(reason.trim() || MISSING_REASON_FALLBACK, MAX_REASON_LENGTH)

  // Step 4: Canonical fact key & deduplication group key (preserving substantive non-temporal remainder and grounded distinctions).
  let canonicalFactKey: string | null = null
  let groupKey: string
  if (rawValueTrimmed === null) {
    groupKey = `missing|${normalizedRole}|${targetRefKey}|${evidenceKeys.join(',')}`
  } else {
    const normalizedVal = normalizeTextForMatching(rawValueTrimmed)
    const normalizedGrounded =
      combinedGrounded !== undefined ? normalizeTextForMatching(combinedGrounded) : null
    if (
      normalizedRole === 'timepoint' ||
      normalizedRole === 'duration' ||
      normalizedRole === 'plan'
    ) {
      canonicalFactKey =
        buildTemporalCanonicalFactKey(normalizedRole, normalizedVal, normalizedGrounded) ??
        `${normalizedRole}|${compactCanonicalTextPreserveCase(rawValueTrimmed)}`
    } else if (classification.ambiguousBareTime || isBareTemporalText(normalizedVal)) {
      const temporalBased = buildTemporalCanonicalFactKey(
        'duration',
        normalizedVal,
        normalizedGrounded,
      )
      canonicalFactKey =
        temporalBased !== null
          ? temporalBased.replace(/^duration\|/, `${normalizedRole}|`)
          : `${normalizedRole}|${compactCanonicalTextPreserveCase(rawValueTrimmed)}`
    } else if (
      normalizedRole === 'relationship' &&
      classification.canonicalFactKey !== null &&
      classification.canonicalFactKey.startsWith('relationship|')
    ) {
      canonicalFactKey = classification.canonicalFactKey
    } else {
      const compactVal = compactCanonicalTextPreserveCase(rawValueTrimmed)
      const numericTokens = extractNumericMeasurementTokens(rawValueTrimmed)
      const comparisonOps = extractComparisonOperators(rawValueTrimmed)
      const boundedTokens = extractBoundedMeasurementTokens(rawValueTrimmed)
      const keyParts = [normalizedRole, compactVal]
      if (numericTokens.length > 0) {
        keyParts.push(`num:${numericTokens.join(',')}`)
      }
      if (comparisonOps.length > 0) {
        keyParts.push(`ops:${comparisonOps.join(',')}`)
      }
      if (boundedTokens.length > 0) {
        keyParts.push(`bnd:${boundedTokens.map(b => b.key).join(',')}`)
      }
      canonicalFactKey = keyParts.join('|')
    }

    const hasGroundedOrValueContextInKey = canonicalFactKey
      .split('|')
      .slice(2)
      .some(part => part.length > 0 && !part.startsWith('src:'))
    if (isSelfDerived) {
      groupKey = `derived_anomaly|self|${normalizedRole}|${canonicalFactKey}|${targetRefKey}|${evidenceKeys.join(',')}`
    } else if (hasEvidenceConflict) {
      // Polarity-, temporal-, measurement-, or summary-conflicting candidates must never silently merge into clean primaries.
      groupKey = `evidence_conflict|${normalizedRole}|${canonicalFactKey}|${targetRefKey}|${evidenceKeys.join(',')}`
    } else if (
      classification.ambiguousBareTime &&
      !isParaphrase &&
      !hasGroundedOrValueContextInKey
    ) {
      // Bare ambiguous time with neither value nor grounded context stays scoped per selection
      // so two unrelated bare-time spans never collapse solely on quantity.
      groupKey = `bare_time|${normalizedRole}|${canonicalFactKey}|${targetRefKey}|${evidenceKeys.join(',')}`
    } else {
      groupKey = `fact|${canonicalFactKey}|${targetRefKey}`
    }
  }

  const normalizedValueForMatch =
    rawValueTrimmed !== null ? normalizeTextForMatching(rawValueTrimmed) : ''
  const exactGroundedMatch =
    rawValueTrimmed !== null &&
    groundedTexts.some(g => normalizeTextForMatching(g) === normalizedValueForMatch)

  return {
    rawIndex,
    minScopeIndex,
    role: normalizedRole,
    value: rawValueTrimmed ?? undefined,
    reason,
    uncertain,
    targetRef,
    targetRefKey,
    sourceRefs,
    selectionKeys: evidenceKeys,
    groundedTexts,
    primaryGroundedCanonical,
    isParaphrase,
    hasParaphraseTextMarker,
    isSelfDerived,
    hasExternalDerivedFrom,
    hasEvidenceConflict,
    derivedFromKey,
    strippedParaphraseRefCount,
    quarantined: false,
    canonicalFactKey,
    groupKey,
    exactGroundedMatch,
    roleAdjustment,
  }
}

function compareDraftPriority(a: CandidateDraft, b: CandidateDraft): number {
  if (a.isParaphrase !== b.isParaphrase) return a.isParaphrase ? 1 : -1
  if (a.exactGroundedMatch !== b.exactGroundedMatch) return a.exactGroundedMatch ? -1 : 1
  if (a.uncertain !== b.uncertain) return a.uncertain ? 1 : -1
  const valA = a.value ?? ''
  const valB = b.value ?? ''
  const cVal = compareLex(valA, valB)
  if (cVal !== 0) return cVal
  const cReason = compareLex(a.reason, b.reason)
  if (cReason !== 0) return cReason
  const cGrounded = compareLex(a.primaryGroundedCanonical, b.primaryGroundedCanonical)
  if (cGrounded !== 0) return cGrounded
  return compareLex(a.selectionKeys.join(','), b.selectionKeys.join(','))
}

interface MergedCandidate {
  readonly role: ModelRole
  readonly value: string | undefined
  readonly reason: string
  readonly uncertain: boolean
  readonly targetRef: ModelTarget | null
  readonly targetRefKey: string
  readonly sourceRefs: readonly SelectedSource[]
  readonly selectionKeys: readonly string[]
  readonly primaryGroundedCanonical: string
  readonly canonicalFactKey: string | null
  readonly quarantined: boolean
  readonly minScopeIndex: number
  readonly firstRawIndex: number
  readonly roleAdjustment: PendingRoleAdjustment | null
}

function areDerivedAndPrimaryCompatible(
  derived: CandidateDraft,
  primary: CandidateDraft,
): boolean {
  if (
    derived.hasEvidenceConflict ||
    primary.hasEvidenceConflict ||
    derived.role !== primary.role ||
    derived.targetRefKey !== primary.targetRefKey
  ) {
    return false
  }
  if (derived.value === undefined || primary.value === undefined) {
    return false
  }
  if (hasNegationPolarity(derived.value) !== hasNegationPolarity(primary.value)) {
    return false
  }
  const derivedOps = extractComparisonOperators(derived.value)
  const primaryOps = extractComparisonOperators(primary.value)
  if (
    derivedOps.length !== primaryOps.length ||
    derivedOps.some((op, idx) => op !== primaryOps[idx])
  ) {
    return false
  }
  const derivedBounded = extractBoundedMeasurementTokens(derived.value)
  const primaryBounded = extractBoundedMeasurementTokens(primary.value)
  if (
    derivedBounded.length !== primaryBounded.length ||
    derivedBounded.some((b, idx) => b.key !== primaryBounded[idx]?.key)
  ) {
    return false
  }
  if (derived.canonicalFactKey !== null && derived.canonicalFactKey === primary.canonicalFactKey) {
    return true
  }

  if (
    derived.role === 'timepoint' ||
    derived.role === 'duration' ||
    derived.role === 'plan'
  ) {
    const derivedQty = extractTemporalQuantityKey(derived.value)
    const primaryQty = extractTemporalQuantityKey(primary.value)
    if (derivedQty === null || primaryQty === null || derivedQty !== primaryQty) {
      return false
    }
    const derivedResidualNums = extractResidualMeasurementTokens(derived.value)
    const primaryResidualNums = extractResidualMeasurementTokens(primary.value)
    if (derivedResidualNums.length !== primaryResidualNums.length) {
      return false
    }
    for (let i = 0; i < derivedResidualNums.length; i += 1) {
      if (derivedResidualNums[i] !== primaryResidualNums[i]) {
        return false
      }
    }
    const derivedRem = extractSubstantiveTemporalRemainder(derived.role, derived.value)
    const primaryRem = extractSubstantiveTemporalRemainder(derived.role, primary.value)
    if (derivedRem.length > 0 && primaryRem.length > 0 && derivedRem !== primaryRem) {
      return false
    }
    if (derivedRem.length > 0 && primaryRem.length === 0) {
      return false
    }
    return derived.hasParaphraseTextMarker || derivedRem === primaryRem
  }

  const derivedNums = extractNumericMeasurementTokens(derived.value)
  const primaryNums = extractNumericMeasurementTokens(primary.value)
  if (derivedNums.length > 0 || primaryNums.length > 0) {
    if (derivedNums.length !== primaryNums.length) {
      return false
    }
    for (let i = 0; i < derivedNums.length; i += 1) {
      if (derivedNums[i] !== primaryNums[i]) {
        return false
      }
    }
    // If both carry temporal quantities under a non-temporal role (e.g. operation/observation:
    // "加热 30 分钟" vs "转述：冷却 0.5 h"), reject conflicting substantive remainders.
    if (
      extractTemporalQuantityKey(derived.value) !== null &&
      extractTemporalQuantityKey(primary.value) !== null
    ) {
      const derivedRem = extractSubstantiveTemporalRemainder('duration', derived.value)
      const primaryRem = extractSubstantiveTemporalRemainder('duration', primary.value)
      if (derivedRem.length > 0 && primaryRem.length > 0 && derivedRem !== primaryRem) {
        return false
      }
      if (derivedRem.length > 0 && primaryRem.length === 0) {
        return false
      }
    }
    return derived.hasParaphraseTextMarker
  }

  // Purely qualitative reworded paraphrase requires explicit paraphrase marker wording.
  return derived.hasParaphraseTextMarker
}

function mergeGroup(
  drafts: readonly CandidateDraft[],
  scopeIndexByKey: ReadonlyMap<string, number>,
  groundedTextByKey: ReadonlyMap<string, GroundedEntry>,
  unresolvedDerivedGroup = false,
): { readonly merged: MergedCandidate; readonly collapsedParaphrases: number } {
  const primaries = drafts.filter(d => !d.isParaphrase)
  const paraphrases = drafts.filter(d => d.isParaphrase)
  const strippedFromSingle = drafts.reduce((sum, d) => sum + d.strippedParaphraseRefCount, 0)

  if (primaries.length > 0) {
    const sortedPrimaries = [...primaries].sort(compareDraftPriority)
    const winner = sortedPrimaries[0]!
    let collapsed = paraphrases.length + strippedFromSingle

    // Preserve every distinct non-paraphrase selectionKey (even within the same sourceId)
    // so two independent observations on the same document never drop an exact reference.
    const selectedRefs = new Map<string, SelectedSource>()
    for (const ref of winner.sourceRefs) {
      selectedRefs.set(selectionKey(ref), cloneSelectedSource(ref))
    }

    // Conservatively propagate uncertainty across ALL merged primary drafts (same-selection or multi-selection).
    let uncertain = winner.uncertain
    for (let i = 1; i < sortedPrimaries.length; i += 1) {
      const other = sortedPrimaries[i]!
      if (other.uncertain) {
        uncertain = true
      }
      const newSelectionRefs = other.sourceRefs.filter(ref => !selectedRefs.has(selectionKey(ref)))
      if (newSelectionRefs.length > 0) {
        for (const ref of newSelectionRefs) {
          if (selectedRefs.size >= MAX_SOURCE_REFS_PER_SUGGESTION) {
            break
          }
          selectedRefs.set(selectionKey(ref), cloneSelectedSource(ref))
        }
      } else if (!winner.quarantined) {
        collapsed += 1
      }
    }

    const reason =
      !winner.uncertain && uncertain
        ? appendReasonClause(winner.reason, UNCERTAINTY_CONFLICT_REASON)
        : winner.reason

    const finalKeys = [...selectedRefs.keys()].sort(compareLex)
    const finalRefs = finalKeys.map(k => selectedRefs.get(k)!)
    const minScopeIndex = Math.min(...finalKeys.map(k => scopeIndexByKey.get(k)!))
    const firstRawIndex = Math.min(...drafts.map(d => d.rawIndex))
    const primaryGroundedCanonical = computeCanonicalGroundedKey(finalKeys, groundedTextByKey)

    return {
      collapsedParaphrases: collapsed,
      merged: {
        role: winner.role,
        value: winner.value,
        reason,
        uncertain,
        targetRef: winner.targetRef,
        targetRefKey: winner.targetRefKey,
        sourceRefs: finalRefs,
        selectionKeys: finalKeys,
        primaryGroundedCanonical,
        canonicalFactKey: winner.canonicalFactKey,
        quarantined: winner.quarantined,
        minScopeIndex,
        firstRawIndex,
        roleAdjustment: winner.roleAdjustment,
      },
    }
  }

  // Only paraphrased or unresolved-derived evidence exists in this group: keep single best, force uncertain: true.
  const sortedParaphrases = [...paraphrases].sort(compareDraftPriority)
  const winner = sortedParaphrases[0]!
  const collapsed = Math.max(0, sortedParaphrases.length - 1) + strippedFromSingle
  const reason = appendReasonClause(
    winner.reason,
    unresolvedDerivedGroup ? UNRESOLVED_DERIVED_REASON : PARAPHRASE_ONLY_REASON,
  )
  const finalKeys = [...winner.selectionKeys].sort(compareLex)
  const minScopeIndex = Math.min(...finalKeys.map(k => scopeIndexByKey.get(k)!))
  const firstRawIndex = Math.min(...drafts.map(d => d.rawIndex))
  const primaryGroundedCanonical = computeCanonicalGroundedKey(finalKeys, groundedTextByKey)

  return {
    collapsedParaphrases: collapsed,
    merged: {
      role: winner.role,
      value: winner.value,
      reason,
      uncertain: true,
      targetRef: winner.targetRef,
      targetRefKey: winner.targetRefKey,
      sourceRefs: winner.sourceRefs.map(cloneSelectedSource),
      selectionKeys: finalKeys,
      primaryGroundedCanonical,
      canonicalFactKey: winner.canonicalFactKey,
      quarantined: winner.quarantined,
      minScopeIndex,
      firstRawIndex,
      roleAdjustment: winner.roleAdjustment,
    },
  }
}

function compareCanonicalMerged(a: MergedCandidate, b: MergedCandidate): number {
  const roleDiff = ROLE_SORT_ORDER[a.role] - ROLE_SORT_ORDER[b.role]
  if (roleDiff !== 0) return roleDiff

  const factA = a.canonicalFactKey ?? a.value ?? ''
  const factB = b.canonicalFactKey ?? b.value ?? ''
  const factDiff = compareLex(factA, factB)
  if (factDiff !== 0) return factDiff

  const targetDiff = compareLex(a.targetRefKey, b.targetRefKey)
  if (targetDiff !== 0) return targetDiff

  const groundedDiff = compareLex(a.primaryGroundedCanonical, b.primaryGroundedCanonical)
  if (groundedDiff !== 0) return groundedDiff

  // Compare reason and uncertainty BEFORE offset-dependent selectionKeys for full permutation invariance.
  const reasonDiff = compareLex(a.reason, b.reason)
  if (reasonDiff !== 0) return reasonDiff

  if (a.uncertain !== b.uncertain) return a.uncertain ? 1 : -1

  return compareLex(a.selectionKeys.join(','), b.selectionKeys.join(','))
}

function compareSourceOrderMerged(a: MergedCandidate, b: MergedCandidate): number {
  if (a.minScopeIndex !== b.minScopeIndex) {
    return a.minScopeIndex - b.minScopeIndex
  }
  if (a.firstRawIndex !== b.firstRawIndex) {
    return a.firstRawIndex - b.firstRawIndex
  }
  return compareCanonicalMerged(a, b)
}

function normalize(input: NormalizeCandidatesInput, mode: 'analysis' | 'review'): NormalizeCandidatesResult {
  const snapped = snapshotNormalizeInput(input)
  const { scope, renderedInputs, transcript, suggestions: rawSuggestions, options } = snapped
  const sortMode = options.sortMode ?? 'canonical'

  const scopeRefByKey = new Map<string, SelectedSource>()
  const scopeIndexByKey = new Map<string, number>()
  for (let i = 0; i < scope.sourceRefs.length; i += 1) {
    const ref = scope.sourceRefs[i]!
    const key = selectionKey(ref)
    scopeRefByKey.set(key, ref)
    scopeIndexByKey.set(key, i)
  }

  const scopeTargetVersionById = new Map<string, number>()
  for (const target of scope.targetVersions) {
    scopeTargetVersionById.set(target.recordId, target.version)
  }

  const groundedTextByKey = buildGroundedTextMap(scope, renderedInputs)

  const drafts: CandidateDraft[] = []
  for (let i = 0; i < rawSuggestions.length; i += 1) {
    const draft = buildDraft(
      rawSuggestions[i]!,
      i,
      scope,
      scopeRefByKey,
      scopeIndexByKey,
      scopeTargetVersionById,
      groundedTextByKey,
      options.targetRefPolicy,
    )
    if (mode === 'analysis') {
      drafts.push(draft)
      continue
    }
    // Check each selection before grouping. An equal value elsewhere cannot
    // legitimize a mismatched citation or swallow a separate review item.
    const supported = supportedBySelections(draft.value, draft.groundedTexts, draft.selectionKeys.length)
    drafts.push({
      ...draft,
      uncertain: draft.uncertain || !supported,
      hasEvidenceConflict: draft.hasEvidenceConflict || !supported,
      groupKey: JSON.stringify([draft.groupKey, draft.selectionKeys]),
    })
  }

  // Re-attach derivedFrom paraphrase drafts (including multi-hop chains) ONLY to an unambiguous,
  // semantically compatible primary group. If derivedFrom points to another reading, is cyclic,
  // dangling, or ambiguous, isolate it as a standalone uncertain entry instead of falling back
  // into an unrelated primary group with the same surface value.
  const primaryDrafts = drafts.filter(
    d => !d.quarantined && !d.isParaphrase && !d.isSelfDerived && !d.hasEvidenceConflict,
  )
  const paraphraseParentByScope = new Map<string, string | null>()
  for (const d of drafts) {
    if (
      !d.quarantined &&
      d.isParaphrase &&
      !d.isSelfDerived &&
      !d.hasEvidenceConflict &&
      d.hasExternalDerivedFrom &&
      d.derivedFromKey !== null
    ) {
      for (const selKey of d.selectionKeys) {
        const lookupKey = `${d.role}|${d.targetRefKey}|${selKey}`
        if (!paraphraseParentByScope.has(lookupKey)) {
          paraphraseParentByScope.set(lookupKey, d.derivedFromKey)
        } else if (paraphraseParentByScope.get(lookupKey) !== d.derivedFromKey) {
          paraphraseParentByScope.set(lookupKey, null)
        }
      }
    }
  }

  const groups = new Map<string, CandidateDraft[]>()
  const unresolvedDerivedGroupKeys = new Set<string>()

  for (const draft of drafts) {
    let targetGroupKey = draft.groupKey
    if (
      !draft.quarantined &&
      !draft.hasEvidenceConflict &&
      draft.isParaphrase &&
      draft.hasExternalDerivedFrom &&
      draft.derivedFromKey !== null
    ) {
      let resolvedGroupKey: string | null = null
      const visited = new Set<string>()
      let cursor: string | null = draft.derivedFromKey
      while (cursor !== null && !visited.has(cursor)) {
        visited.add(cursor)
        const matchingPrimariesByGroup = new Map<string, CandidateDraft>()
        for (const primary of primaryDrafts) {
          if (
            primary.role === draft.role &&
            primary.targetRefKey === draft.targetRefKey &&
            primary.selectionKeys.includes(cursor)
          ) {
            if (!matchingPrimariesByGroup.has(primary.groupKey)) {
              matchingPrimariesByGroup.set(primary.groupKey, primary)
            }
          }
        }
        if (matchingPrimariesByGroup.size === 1) {
          const entry = matchingPrimariesByGroup.entries().next().value
          if (entry !== undefined) {
            const [groupKey, representativePrimary] = entry
            if (areDerivedAndPrimaryCompatible(draft, representativePrimary)) {
              resolvedGroupKey = groupKey
            }
          }
          break
        }
        if (matchingPrimariesByGroup.size > 1) {
          break
        }
        cursor = paraphraseParentByScope.get(`${draft.role}|${draft.targetRefKey}|${cursor}`) ?? null
      }

      if (resolvedGroupKey !== null) {
        targetGroupKey = resolvedGroupKey
      } else {
        targetGroupKey = `derived_unresolved|${draft.role}|${draft.targetRefKey}|${draft.selectionKeys.join(',')}|${draft.derivedFromKey}|${draft.canonicalFactKey ?? ''}`
        unresolvedDerivedGroupKeys.add(targetGroupKey)
      }
    }

    const bucket = groups.get(targetGroupKey)
    if (bucket) {
      bucket.push(draft)
    } else {
      groups.set(targetGroupKey, [draft])
    }
  }

  let collapsedParaphraseCount = 0
  const mergedList: MergedCandidate[] = []
  for (const [groupKey, groupDrafts] of groups.entries()) {
    const { merged, collapsedParaphrases } = mergeGroup(
      groupDrafts,
      scopeIndexByKey,
      groundedTextByKey,
      unresolvedDerivedGroupKeys.has(groupKey),
    )
    collapsedParaphraseCount += collapsedParaphrases
    // Merging can itself introduce uncertainty. Mask before assigning public
    // identifiers and computing the audit so that both describe this output.
    mergedList.push(mode === 'review' && merged.uncertain
      ? { ...merged, value: undefined, reason: '需核对。请对照所引原文确认内容和含义。' }
      : merged)
  }

  mergedList.sort(sortMode === 'source_order' ? compareSourceOrderMerged : compareCanonicalMerged)

  const seedOccurrences = new Map<string, number>()
  const finalSuggestions: ModelSuggestion[] = []
  const roleAdjustments: NormalizedRoleAdjustment[] = []

  const normalizedByRole: Record<ModelRole, number> = {
    operation: 0,
    observation: 0,
    result: 0,
    interpretation: 0,
    hypothesis: 0,
    plan: 0,
    timepoint: 0,
    duration: 0,
    relationship: 0,
    unknown: 0,
  }

  for (const item of mergedList) {
    const baseSeed = JSON.stringify({
      role: item.role,
      value: item.value ?? null,
      uncertain: item.uncertain,
      targetRef: item.targetRef,
      sourceKeys: item.selectionKeys,
    })
    const occurrence = seedOccurrences.get(baseSeed) ?? 0
    seedOccurrences.set(baseSeed, occurrence + 1)

    const id = createDeterministicSuggestionId(
      occurrence === 0 ? baseSeed : `${baseSeed}#${occurrence}`,
    )

    const suggestion: ModelSuggestion = {
      id,
      ...(item.targetRef !== null
        ? { targetRef: { recordId: item.targetRef.recordId, version: item.targetRef.version } }
        : {}),
      sourceRefs: item.sourceRefs.map(cloneSelectedSource),
      ...(item.value !== undefined ? { value: item.value } : {}),
      role: item.role,
      reason: item.reason,
      uncertain: item.uncertain,
    }

    finalSuggestions.push(suggestion)
    normalizedByRole[item.role] += 1

    if (item.roleAdjustment !== null) {
      roleAdjustments.push({
        suggestionId: id,
        originalRole: item.roleAdjustment.originalRole,
        normalizedRole: item.roleAdjustment.normalizedRole,
        reason: item.roleAdjustment.reason,
      })
    }
  }

  const suggestions: ModelSuggestions = {
    transcript,
    suggestions: finalSuggestions,
  }

  if (!isModelSuggestions(suggestions, scope)) {
    throw new CandidateNormalizationError(
      'NORMALIZATION_INVARIANT_FAILED',
      'Normalized suggestions failed isModelSuggestions contract invariant',
    )
  }

  let uncertainCount = 0
  let missingValueCount = 0
  let evidenceRefCount = 0
  for (const s of finalSuggestions) {
    if (s.uncertain) uncertainCount += 1
    if (s.value === undefined) missingValueCount += 1
    evidenceRefCount += s.sourceRefs.length
  }

  const quarantinedInjectionCount = mergedList.filter(m => m.quarantined).length

  const audit: NormalizedCandidateAudit = {
    collapsedParaphraseCount,
    quarantinedInjectionCount,
    uncertainCount,
    missingValueCount,
    evidenceRefCount,
    roleAdjustments,
    normalizedByRole,
  }

  for (const roleName of MODEL_ROLES) {
    if (typeof audit.normalizedByRole[roleName] !== 'number') {
      throw new CandidateNormalizationError(
        'NORMALIZATION_INVARIANT_FAILED',
        `Missing role count for "${roleName}"`,
      )
    }
  }

  return { suggestions, audit }
}

/** The production review boundary. No unconfirmed values leave this function. */
export function reviewCandidates(input: NormalizeCandidatesInput): NormalizeCandidatesResult {
  return normalize(input, 'review')
}

/** @internal Offline diagnostics retain raw hypotheses. Never present them as reviewed data. */
export function normalizeCandidatesDetailed(input: NormalizeCandidatesInput): NormalizeCandidatesResult {
  return normalize(input, 'analysis')
}

/** @internal Compatibility entry point for offline analysis. */
export function normalizeCandidates(input: NormalizeCandidatesInput): ModelSuggestions {
  return normalizeCandidatesDetailed(input).suggestions
}

export function extractSemanticSignature(
  suggestions: ModelSuggestions,
  scope: PreviewRequest,
  renderedInputs?: RenderedInputs,
): readonly SemanticCandidateSignature[] {
  const { suggestions: validSuggestions, scope: validScope, renderedInputs: validRendered } =
    snapshotSignatureInputs(suggestions, scope, renderedInputs)

  const groundedByKey = buildGroundedTextMap(validScope, validRendered)

  return validSuggestions.suggestions.map(item => {
    const groundedTexts = item.sourceRefs
      .map(ref => {
        const entry = groundedByKey.get(selectionKey(ref))
        if (entry === undefined) {
          return undefined
        }
        return entry.kind === 'image' ? entry.token : entry.text
      })
      .filter((t): t is string => t !== undefined)
      .sort(compareLex)

    return {
      role: item.role,
      value: item.value ?? null,
      uncertain: item.uncertain,
      groundedTexts,
      targetRef: item.targetRef
        ? { recordId: item.targetRef.recordId, version: item.targetRef.version }
        : null,
    }
  })
}
