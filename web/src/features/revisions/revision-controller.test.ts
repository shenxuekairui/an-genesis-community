import { describe, expect, test } from 'vitest'
import {
  buildActiveConflictSignature,
  buildRevisionScopeIdentity,
  extractConflictFromError,
  getExifCssTransform,
  isSafeRasterPreviewUrl,
  normalizeRevisionError,
  resolveEvidenceCards,
  validateCreateMutationReceipt,
  validatePatchMutationReceipt,
} from './revision-controller.ts'
import {
  HARNESS_RECORD_A_ID,
  HARNESS_RECORD_B_ID,
  createHarnessConflictV2,
  createHarnessPageAssets,
  createHarnessRecordA,
  createHarnessSourceVersions,
  createSyntheticQuadrantPngDataUrl,
} from './harness.ts'

describe('web/src/features/revisions revision-controller', () => {
  test('buildRevisionScopeIdentity distinguishes 0, -0, NaN, Infinity, strings, and undefined', () => {
    const keys = [
      buildRevisionScopeIdentity(undefined, HARNESS_RECORD_A_ID),
      buildRevisionScopeIdentity(0, HARNESS_RECORD_A_ID),
      buildRevisionScopeIdentity(-0, HARNESS_RECORD_A_ID),
      buildRevisionScopeIdentity('0', HARNESS_RECORD_A_ID),
      buildRevisionScopeIdentity(Number.NaN, HARNESS_RECORD_A_ID),
      buildRevisionScopeIdentity(Number.POSITIVE_INFINITY, HARNESS_RECORD_A_ID),
      buildRevisionScopeIdentity(Number.NEGATIVE_INFINITY, HARNESS_RECORD_A_ID),
      buildRevisionScopeIdentity(0, HARNESS_RECORD_B_ID),
    ]
    expect(new Set(keys).size).toBe(keys.length)
  })

  test('isSafeRasterPreviewUrl allows controlled raster PNG/same-origin URLs and blocks SVG/XSS/cross-origin', () => {
    const pngUrl = createSyntheticQuadrantPngDataUrl(8, 6)
    expect(isSafeRasterPreviewUrl(pngUrl, 'http://localhost:5192')).toBe(true)
    expect(isSafeRasterPreviewUrl('/assets/plate.png', 'http://localhost:5192')).toBe(true)
    expect(
      isSafeRasterPreviewUrl('blob:http://localhost:5192/1234-5678', 'http://localhost:5192'),
    ).toBe(true)

    // Blocked attack vectors
    expect(
      isSafeRasterPreviewUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', 'http://localhost:5192'),
    ).toBe(false)
    expect(isSafeRasterPreviewUrl('javascript:alert(1)', 'http://localhost:5192')).toBe(false)
    expect(isSafeRasterPreviewUrl('https://evil.example/plate.png', 'http://localhost:5192')).toBe(
      false,
    )
    expect(isSafeRasterPreviewUrl('//evil.example/plate.png', 'http://localhost:5192')).toBe(false)
    expect(isSafeRasterPreviewUrl('blob:https://evil.example/123', 'http://localhost:5192')).toBe(
      false,
    )
    expect(isSafeRasterPreviewUrl('/assets\\plate.png', 'http://localhost:5192')).toBe(false)
    expect(isSafeRasterPreviewUrl('/assets/a\u0000.png', 'http://localhost:5192')).toBe(false)
  })

  test('normalizeRevisionError allowlists messages with zero secret/URL/path echo and validates conflict versions', () => {
    const rawSecretErr = Object.assign(
      new Error('Bearer SECRET_TOKEN_999 failed against https://internal.db/sqlite/prod.db'),
      { code: 'TEMPORARY_FAILURE' },
    )
    const mapped = normalizeRevisionError(rawSecretErr, 'patch_conflict')
    expect(mapped.code).toBe('TEMPORARY_FAILURE')
    expect(mapped.message).not.toContain('Bearer')
    expect(mapped.message).not.toContain('SECRET_TOKEN_999')
    expect(mapped.message).not.toContain('https://')
    expect(mapped.message).not.toContain('sqlite')

    // Unknown code falls back to allowlisted message
    const unknownMapped = normalizeRevisionError(
      Object.assign(new Error('SQL syntax near x-session-token'), { code: 'RAW_SQL_ERR' }),
      'load_source',
    )
    expect(unknownMapped.code).toBe('TEMPORARY_FAILURE')
    expect(unknownMapped.message).not.toContain('x-session-token')

    // Prototype-chain code (e.g. 'toString') MUST NOT leak native function source
    const protoMapped = normalizeRevisionError({ code: 'toString' }, 'patch_conflict')
    expect(protoMapped.code).toBe('TEMPORARY_FAILURE')
    expect(protoMapped.message).not.toContain('native code')

    // Conflict extraction strictly rejects missing or downgraded currentVersion (never guesses baseVersion + 1)
    const v2 = createHarnessConflictV2()
    expect(
      extractConflictFromError(
        {
          code: 'VERSION_CONFLICT',
          details: { targetId: v2.recordId, baseVersion: 2, currentVersion: null, current: v2.current },
        },
        v2.local,
      ),
    ).toBeNull()

    expect(
      extractConflictFromError(
        {
          code: 'VERSION_CONFLICT',
          details: { targetId: v2.recordId, baseVersion: 3, currentVersion: 2, current: v2.current },
        },
        v2.local,
      ),
    ).toBeNull()

    const validExtracted = extractConflictFromError(
      {
        code: 'VERSION_CONFLICT',
        details: {
          targetId: v2.recordId,
          baseVersion: 1,
          currentVersion: 2,
          base: v2.base,
          current: v2.current,
          subsequentRevisions: v2.subsequentRevisions,
        },
      },
      v2.local,
    )
    expect(validExtracted?.currentVersion).toBe(2)
    expect(validExtracted?.subsequentRevisions).toHaveLength(1)
  })

  test('validates patch and create receipts strictly and rejects stale/jumped/mismatched receipts', () => {
    const revId = '99999999-9999-4999-8999-999999999911'
    const runId = '77777777-7777-4777-8777-777777777711'
    const okWithRun = validatePatchMutationReceipt(
      { recordId: HARNESS_RECORD_A_ID, version: 3, revisionId: revId, runId },
      HARNESS_RECORD_A_ID,
      3,
    )
    expect(okWithRun.ok && okWithRun.runId === runId).toBe(true)

    expect(
      validatePatchMutationReceipt(
        { recordId: HARNESS_RECORD_A_ID, version: 3, revisionId: revId, runId: 'bad-run-id' },
        HARNESS_RECORD_A_ID,
        3,
      ).ok,
    ).toBe(false)

    // Wrong version (stale v2 or jumped v5), wrong recordId, invalid revisionId
    expect(
      validatePatchMutationReceipt(
        { recordId: HARNESS_RECORD_A_ID, version: 2, revisionId: revId },
        HARNESS_RECORD_A_ID,
        3,
      ).ok,
    ).toBe(false)
    expect(
      validatePatchMutationReceipt(
        { recordId: HARNESS_RECORD_A_ID, version: 5, revisionId: revId },
        HARNESS_RECORD_A_ID,
        3,
      ).ok,
    ).toBe(false)
    expect(
      validatePatchMutationReceipt(
        { recordId: HARNESS_RECORD_B_ID, version: 3, revisionId: revId },
        HARNESS_RECORD_A_ID,
        3,
      ).ok,
    ).toBe(false)
    expect(
      validatePatchMutationReceipt(
        { recordId: HARNESS_RECORD_A_ID, version: 3, revisionId: 'not-a-uuid' },
        HARNESS_RECORD_A_ID,
        3,
      ).ok,
    ).toBe(false)

    expect(
      validateCreateMutationReceipt({
        recordId: HARNESS_RECORD_B_ID,
        version: 1,
        revisionId: revId,
      }).ok,
    ).toBe(true)
    expect(validateCreateMutationReceipt({ recordId: 'bad', version: 1, revisionId: revId }).ok).toBe(
      false,
    )
  })

  test('buildActiveConflictSignature is stable across structuredClone and resolveEvidenceCards maps v1->v2 reorder', () => {
    const conflict = createHarnessConflictV2()
    expect(buildActiveConflictSignature(conflict)).toBe(
      buildActiveConflictSignature(structuredClone(conflict)),
    )
    expect(buildActiveConflictSignature(conflict)).not.toBe(
      buildActiveConflictSignature({ ...conflict, currentVersion: 3 }),
    )

    const record = createHarnessRecordA()
    const versions = createHarnessSourceVersions()
    const assets = createHarnessPageAssets()
    const cards = resolveEvidenceCards(record.sourceRefs, versions, assets, {})
    expect(cards).toHaveLength(4)
    expect(cards[0]?.resolved.ok && cards[0].resolved.precision === 'text').toBe(true)
    expect(cards[1]?.resolved.ok && cards[1].resolved.precision === 'region').toBe(true)
    expect(cards[2]?.resolved.ok && cards[2].resolved.precision === 'cell').toBe(true)
    expect(cards[3]?.resolved.ok && cards[3].resolved.precision === 'none').toBe(true)

    const regionCardKey = cards[1]!.key
    const cardsComparingV2 = resolveEvidenceCards(record.sourceRefs, versions, assets, {
      [regionCardKey]: 2,
    })
    const projV2 = cardsComparingV2[1]!.projection
    expect(projV2?.ok && projV2.status === 'reordered' && projV2.toPage === 2).toBe(true)

    expect(getExifCssTransform(6).swapsAxes).toBe(true)
    expect(getExifCssTransform(3).swapsAxes).toBe(false)
  })

  test('REQ-A12-01: blocks cross-record VERSION_CONFLICT, reused IDs, mutated runId, and full RecordDetail dropping events', () => {
    const v2 = createHarnessConflictV2()
    const baseRecord = createHarnessRecordA()

    // 1) Cross-record B VERSION_CONFLICT rejected when expecting Record A
    const crossErr = {
      code: 'VERSION_CONFLICT',
      details: {
        targetId: HARNESS_RECORD_B_ID,
        baseVersion: 2,
        currentVersion: 3,
        base: null,
        current: v2.current,
      },
    }
    expect(extractConflictFromError(crossErr, v2.local, HARNESS_RECORD_A_ID)).toBeNull()
    const crossNormalized = normalizeRevisionError(
      crossErr,
      'patch_conflict',
      v2.local,
      HARNESS_RECORD_A_ID,
    )
    expect(crossNormalized.code).toBe('INVALID_RECEIPT')
    expect(crossNormalized.conflict).toBeUndefined()

    // 2) Create receipt reusing source recordId or version !== 1 rejected
    const newRevId = '99999999-9999-4999-8999-9999999999d1'
    expect(
      validateCreateMutationReceipt(
        { recordId: HARNESS_RECORD_A_ID, version: 1, revisionId: newRevId },
        { forbiddenRecordIds: [HARNESS_RECORD_A_ID] },
      ).ok,
    ).toBe(false)
    expect(
      validateCreateMutationReceipt(
        { recordId: HARNESS_RECORD_B_ID, version: 2, revisionId: newRevId },
        { forbiddenRecordIds: [HARNESS_RECORD_A_ID] },
      ).ok,
    ).toBe(false)

    // 3) Patch receipt reusing old revisionId or mutating runId rejected
    expect(
      validatePatchMutationReceipt(
        {
          recordId: HARNESS_RECORD_A_ID,
          version: 3,
          revisionId: baseRecord.revisionId,
          runId: baseRecord.runId,
        },
        HARNESS_RECORD_A_ID,
        3,
        {
          forbiddenRevisionIds: [baseRecord.revisionId],
          existingRunId: baseRecord.runId,
        },
      ).ok,
    ).toBe(false)

    expect(
      validatePatchMutationReceipt(
        {
          recordId: HARNESS_RECORD_A_ID,
          version: 3,
          revisionId: newRevId,
          runId: '44444444-4444-4444-8444-999999999999',
        },
        HARNESS_RECORD_A_ID,
        3,
        {
          forbiddenRevisionIds: [baseRecord.revisionId],
          existingRunId: baseRecord.runId,
        },
      ).ok,
    ).toBe(false)

    // 4) Minimal RecordReceipt dropping existing runId rejected
    expect(
      validatePatchMutationReceipt(
        {
          recordId: HARNESS_RECORD_A_ID,
          version: 3,
          revisionId: newRevId,
        },
        HARNESS_RECORD_A_ID,
        3,
        {
          forbiddenRevisionIds: [baseRecord.revisionId],
          existingRunId: baseRecord.runId,
        },
      ).ok,
    ).toBe(false)

    // 5) Full RecordDetail dropping events, tampering event.sourceRefs, or silently altering body rejected
    const droppedEventsDetail = {
      ...baseRecord,
      version: 3,
      revisionId: newRevId,
      events: [],
    }
    expect(
      validatePatchMutationReceipt(droppedEventsDetail, HARNESS_RECORD_A_ID, 3, {
        forbiddenRevisionIds: [baseRecord.revisionId],
        existingRunId: baseRecord.runId,
        expectedKind: baseRecord.kind,
        expectedPreservedEvents: baseRecord.events,
      }).ok,
    ).toBe(false)

    const tamperedEventRefsDetail = {
      ...baseRecord,
      version: 3,
      revisionId: newRevId,
      events: [{ ...baseRecord.events[0]!, sourceRefs: [] }],
    }
    expect(
      validatePatchMutationReceipt(tamperedEventRefsDetail, HARNESS_RECORD_A_ID, 3, {
        forbiddenRevisionIds: [baseRecord.revisionId],
        existingRunId: baseRecord.runId,
        expectedKind: baseRecord.kind,
        expectedPreservedEvents: baseRecord.events,
      }).ok,
    ).toBe(false)

    const alteredBodyDetail = {
      ...baseRecord,
      version: 3,
      revisionId: newRevId,
      body: '服务器静默篡改的正文',
    }
    expect(
      validatePatchMutationReceipt(alteredBodyDetail, HARNESS_RECORD_A_ID, 3, {
        forbiddenRevisionIds: [baseRecord.revisionId],
        existingRunId: baseRecord.runId,
        expectedKind: baseRecord.kind,
        expectedPreservedEvents: baseRecord.events,
        expectedSnapshot: {
          body: baseRecord.body,
          sections: baseRecord.sections,
          occurred: baseRecord.occurred,
          execution: baseRecord.execution,
          filing: baseRecord.filing,
          sourceRefs: baseRecord.sourceRefs,
          relatedIds: baseRecord.relatedIds,
        },
      }).ok,
    ).toBe(false)

    const validDetail = {
      ...baseRecord,
      version: 3,
      revisionId: newRevId,
    }
    expect(
      validatePatchMutationReceipt(validDetail, HARNESS_RECORD_A_ID, 3, {
        forbiddenRevisionIds: [baseRecord.revisionId],
        existingRunId: baseRecord.runId,
        expectedKind: baseRecord.kind,
        expectedPreservedEvents: baseRecord.events,
        expectedSnapshot: {
          body: baseRecord.body,
          sections: baseRecord.sections,
          occurred: baseRecord.occurred,
          execution: baseRecord.execution,
          filing: baseRecord.filing,
          sourceRefs: baseRecord.sourceRefs,
          relatedIds: baseRecord.relatedIds,
        },
      }).ok,
    ).toBe(true)
  })
})
