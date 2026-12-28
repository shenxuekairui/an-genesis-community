import { describe, expect, it } from 'vitest'
import type { RecordDetail } from '../../../../contracts/records.ts'
import type { SourceDetail } from '../../../../contracts/sources.ts'
import type { SyncQueueItem } from '../../views/queue/index.ts'
import {
  MOBILE_HISTORY_SNAPSHOT_FORMAT,
  buildMobileHistoryDisplayMapping,
  buildMobileHistoryScopeKey,
  canonicalFindItemKey,
  createMobileHistorySnapshot,
  evaluateRecordQueueConsistency,
  extractDirectRecordIdQuery,
  freezeMobileHistorySnapshot,
  isCrossRecordConflictError,
  isSessionExpiredError,
  isValidUuidV4,
  normalizeMobileHistoryError,
  parseMobileHistorySnapshot,
  validateMobileRecordDetail,
  validateProgressedRecordDetail,
  validateQueueActionReceipt,
  validateQueuePageResult,
  validateSyncQueueItem,
} from './mobile-history-state.ts'
import { MOBILE_HISTORY_ALPHA_IDS } from './harness.ts'

const BASE_RECORD: RecordDetail = {
  recordId: MOBILE_HISTORY_ALPHA_IDS.recPendingPhoto,
  version: 2,
  revisionId: '90000000-0000-4000-8000-000000000002',
  kind: 'observation',
  body: '合成连拍观察记录',
  sections: {},
  occurred: { precision: 'day', localDate: '2026-12-24' },
  execution: 'draft',
  filing: 'unfiled',
  sourceRefs: [{ sourceId: MOBILE_HISTORY_ALPHA_IDS.srcPendingPhoto, version: 1 }],
  relatedIds: [],
  createdAt: '2026-12-24T09:00:00.000Z',
  modifiedAt: '2026-12-24T09:10:00.000Z',
  events: [],
  mergedInto: null,
  mergedIds: [],
}

function makeSource(file2State: 'pending' | 'verified'): SourceDetail {
  return {
    sourceId: MOBILE_HISTORY_ALPHA_IDS.srcPendingPhoto,
    version: 1,
    parentVersion: null,
    createdAt: '2026-12-24T09:00:00.000Z',
    note: '合成双页照片',
    files: [
      {
        localFileId: MOBILE_HISTORY_ALPHA_IDS.srcPendingLocal1,
        fileId: MOBILE_HISTORY_ALPHA_IDS.srcPendingFile1,
        state: 'verified',
      },
      {
        localFileId: MOBILE_HISTORY_ALPHA_IDS.srcPendingLocal2,
        fileId: MOBILE_HISTORY_ALPHA_IDS.srcPendingFile2,
        state: file2State,
      },
    ],
    source: {
      kind: 'managed',
      title: '双页连拍',
      files: [
        {
          localFileId: MOBILE_HISTORY_ALPHA_IDS.srcPendingLocal1,
          name: 'shot-1.png',
          mediaType: 'image/png',
          bytes: 1024,
          sha256: 'a'.repeat(64),
        },
        {
          localFileId: MOBILE_HISTORY_ALPHA_IDS.srcPendingLocal2,
          name: 'shot-2.png',
          mediaType: 'image/png',
          bytes: 2048,
          sha256: 'b'.repeat(64),
        },
      ],
    },
  }
}

function makeQueueItem(overrides: Partial<SyncQueueItem> = {}): SyncQueueItem {
  return {
    id: 'q-item-1',
    recordId: MOBILE_HISTORY_ALPHA_IDS.recPendingPhoto,
    title: '合成连拍观察记录',
    kind: 'source',
    saveState: { state: 'synced' },
    updatedAt: '2026-12-24T09:15:00.000Z',
    totalSlots: 2,
    verifiedSlots: 2,
    pendingSlots: 0,
    failedSlots: 0,
    externalSlots: 0,
    ...overrides,
  }
}

describe('mobile-history-state pure logic', () => {
  it('builds distinct scope identities for 0, -0, NaN, Infinity, numbers, and strings', () => {
    const keys = [
      buildMobileHistoryScopeKey(0),
      buildMobileHistoryScopeKey(-0),
      buildMobileHistoryScopeKey('0'),
      buildMobileHistoryScopeKey(Number.NaN),
      buildMobileHistoryScopeKey(Number.POSITIVE_INFINITY),
      buildMobileHistoryScopeKey(Number.NEGATIVE_INFINITY),
    ]
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('validates UUIDv4 and extracts direct record ID queries safely', () => {
    expect(isValidUuidV4(MOBILE_HISTORY_ALPHA_IDS.recE018)).toBe(true)
    expect(isValidUuidV4('not-a-uuid')).toBe(false)
    expect(isValidUuidV4('20000000-0000-1000-8000-000000009201')).toBe(false)
    expect(extractDirectRecordIdQuery(`  ${MOBILE_HISTORY_ALPHA_IDS.recE018.toUpperCase()}  `)).toBe(
      MOBILE_HISTORY_ALPHA_IDS.recE018,
    )
    expect(extractDirectRecordIdQuery('E-018 苹果酸')).toBeNull()
  })

  it('enforces session-expiry authority and scrubs untrusted error text', () => {
    const err401 = {
      status: 401,
      code: 'VERSION_CONFLICT',
      message: 'Bearer SECRET_TOKEN_12345 at https://internal.example/db',
    }
    expect(isSessionExpiredError(err401)).toBe(true)
    const normalized = normalizeMobileHistoryError(err401)
    expect(normalized.sessionExpired).toBe(true)
    expect(normalized.code).toBe('SESSION_EXPIRED')
    expect(normalized.message).not.toContain('SECRET_TOKEN')
    expect(normalized.message).not.toContain('https://')

    const stale = normalizeMobileHistoryError({ status: 401, code: 'STALE_SESSION' })
    expect(stale.sessionExpired).toBe(true)
    expect(stale.code).toBe('STALE_SESSION')

    const raw500 = normalizeMobileHistoryError(new Error('SQL syntax near password=xyz'))
    expect(raw500.sessionExpired).toBe(false)
    expect(raw500.code).toBe('TEMPORARY_FAILURE')
    expect(raw500.message).not.toContain('password')

    // 403 FORBIDDEN must never be misclassified as session-expired
    expect(isSessionExpiredError({ status: 403, message: 'SESSION_EXPIRED' })).toBe(false)
    // Broken getter object must never crash isSessionExpiredError
    const throwingObj = Object.defineProperty({}, 'status', {
      get() {
        throw new Error('boom')
      },
    })
    expect(isSessionExpiredError(throwingObj)).toBe(false)
  })

  it('detects cross-record 409 conflicts and validates RecordDetail version floors', () => {
    expect(
      isCrossRecordConflictError(
        {
          status: 409,
          message: 'VERSION_CONFLICT',
          details: { targetId: MOBILE_HISTORY_ALPHA_IDS.recE019 },
        },
        MOBILE_HISTORY_ALPHA_IDS.recE018,
      ),
    ).toBe(true)
    expect(
      isCrossRecordConflictError(
        {
          status: 409,
          message: 'VERSION_CONFLICT',
          details: { targetId: MOBILE_HISTORY_ALPHA_IDS.recE018 },
        },
        MOBILE_HISTORY_ALPHA_IDS.recE018,
      ),
    ).toBe(false)
    expect(
      isCrossRecordConflictError(
        {
          status: 401,
          code: 'VERSION_CONFLICT',
          details: { targetId: MOBILE_HISTORY_ALPHA_IDS.recE019 },
        },
        MOBILE_HISTORY_ALPHA_IDS.recE018,
      ),
    ).toBe(false)

    expect(validateMobileRecordDetail(BASE_RECORD, BASE_RECORD.recordId, 2)?.version).toBe(2)
    expect(validateMobileRecordDetail(BASE_RECORD, BASE_RECORD.recordId, 3)).toBeNull()
    expect(validateMobileRecordDetail(BASE_RECORD, MOBILE_HISTORY_ALPHA_IDS.recE018)).toBeNull()

    // validateProgressedRecordDetail rejects bumped version with stale revisionId, mutated/cleared/reordered/duplicated events, or same-version swapped revisionId
    const baseObsEvent = {
      id: '90000000-0000-4000-8000-000000000099',
      kind: 'observation' as const,
      occurred: { precision: 'day' as const, localDate: '2026-12-24' },
      body: '原始事件记录',
      sourceRefs: structuredClone(BASE_RECORD.sourceRefs),
      recordedAt: '2026-12-24T09:11:00.000Z',
    }
    const recWithEvent: RecordDetail = {
      ...BASE_RECORD,
      events: [baseObsEvent],
    }
    const freshRevIdV3 = '90000000-0000-4000-8000-000000000003'
    const swappedRevIdV2 = '90000000-0000-4000-8000-000000000022'

    // Rejects v3 keeping old v2 revisionId
    expect(
      validateProgressedRecordDetail(
        { ...recWithEvent, version: 3 },
        recWithEvent.recordId,
        recWithEvent,
        3,
      ),
    ).toBeNull()
    // Rejects v3 dropping existing event
    expect(
      validateProgressedRecordDetail(
        { ...recWithEvent, version: 3, revisionId: freshRevIdV3, events: [] },
        recWithEvent.recordId,
        recWithEvent,
        3,
      ),
    ).toBeNull()
    // [aa4c163 #1] Rejects v3 mutating existing event body
    expect(
      validateProgressedRecordDetail(
        {
          ...recWithEvent,
          version: 3,
          revisionId: freshRevIdV3,
          events: [{ ...baseObsEvent, body: '被篡改的旧事件正文' }],
        },
        recWithEvent.recordId,
        recWithEvent,
        3,
      ),
    ).toBeNull()
    // [aa4c163 #2] Rejects v3 clearing existing event sourceRefs
    expect(
      validateProgressedRecordDetail(
        {
          ...recWithEvent,
          version: 3,
          revisionId: freshRevIdV3,
          events: [{ ...baseObsEvent, sourceRefs: [] }],
        },
        recWithEvent.recordId,
        recWithEvent,
        3,
      ),
    ).toBeNull()
    // Rejects duplicate event IDs or reordered prefix
    expect(
      validateProgressedRecordDetail(
        {
          ...recWithEvent,
          version: 3,
          revisionId: freshRevIdV3,
          events: [baseObsEvent, baseObsEvent],
        },
        recWithEvent.recordId,
        recWithEvent,
        3,
      ),
    ).toBeNull()
    // [aa4c163 #3] Rejects same-version v2 with swapped revisionId (or altered content)
    expect(
      validateProgressedRecordDetail(
        { ...recWithEvent, version: 2, revisionId: swappedRevIdV2 },
        recWithEvent.recordId,
        recWithEvent,
        2,
      ),
    ).toBeNull()
    expect(
      validateProgressedRecordDetail(
        { ...recWithEvent, version: 2, body: '同版篡改正文' },
        recWithEvent.recordId,
        recWithEvent,
        2,
      ),
    ).toBeNull()
    // Positive controls: exact same v2 revision passes; v3 with fresh revisionId & valid tail append passes!
    expect(
      validateProgressedRecordDetail(
        structuredClone(recWithEvent),
        recWithEvent.recordId,
        recWithEvent,
        2,
      )?.version,
    ).toBe(2)
    expect(
      validateProgressedRecordDetail(
        {
          ...recWithEvent,
          version: 3,
          revisionId: freshRevIdV3,
          events: [
            baseObsEvent,
            {
              id: '90000000-0000-4000-8000-000000000100',
              kind: 'note',
              occurred: { precision: 'day', localDate: '2026-12-25' },
              body: '合法末尾追加事件',
              recordedAt: '2026-12-25T01:00:00.000Z',
            },
          ],
        },
        recWithEvent.recordId,
        recWithEvent,
        3,
      )?.events.length,
    ).toBe(2)
  })

  it('validates queue items, pages, and action receipts while rejecting poisoned payloads', () => {
    const valid = makeQueueItem()
    expect(validateSyncQueueItem(valid)?.id).toBe('q-item-1')
    expect(validateSyncQueueItem({ ...valid, id: 'bad\u0000id' })).toBeNull()

    const poisoned = JSON.parse('{"__proto__":{"polluted":true},"id":"q1","title":"t","kind":"source","updatedAt":"2026-12-24T00:00:00Z","saveState":{"state":"local"},"totalSlots":0,"verifiedSlots":0,"pendingSlots":0,"failedSlots":0,"externalSlots":0}')
    expect(validateSyncQueueItem(poisoned)).toBeNull()

    // Duplicate IDs in queue page rejected
    expect(
      validateQueuePageResult({
        items: [valid, valid],
        asOf: '2026-12-25T00:00:00.000Z',
      }),
    ).toBeNull()

    // Foreign itemId in receipt rejected
    expect(validateQueueActionReceipt({ itemId: 'other-item' }, 'q-item-1')).toEqual({ ok: false })
    expect(validateQueueActionReceipt({ itemId: 'q-item-1', updatedItems: [valid] }, 'q-item-1').ok).toBe(
      true,
    )
    expect(validateQueueActionReceipt(undefined, 'q-item-1')).toEqual({ ok: true, receipt: null })
  })

  it('evaluates record-source-queue consistency strictly (aligned vs pending_local vs inconsistent)', () => {
    // 1. Aligned: queue synced + both managed files verified
    const aligned = evaluateRecordQueueConsistency(BASE_RECORD, [makeSource('verified')], [makeQueueItem()])
    expect(aligned.status).toBe('aligned')
    expect(aligned.consistent).toBe(true)
    expect(aligned.verifiedFileCount).toBe(2)
    expect(aligned.pendingFileCount).toBe(0)

    // 2. Pending local: failed queue slot + pending managed file (consistent pending state)
    const pending = evaluateRecordQueueConsistency(
      BASE_RECORD,
      [makeSource('pending')],
      [
        makeQueueItem({
          saveState: { state: 'failed', code: 'NETWORK_INTERRUPTED', localCopy: true },
          verifiedSlots: 1,
          failedSlots: 1,
        }),
      ],
    )
    expect(pending.status).toBe('pending_local')
    expect(pending.consistent).toBe(true)
    expect(pending.failedFileCount).toBe(1)

    // 3. Inconsistent: queue falsely claims synced while pinned SourceDetail still has pending file!
    const forgedSynced = evaluateRecordQueueConsistency(
      BASE_RECORD,
      [makeSource('pending')],
      [makeQueueItem({ saveState: { state: 'synced' }, verifiedSlots: 2, failedSlots: 0 })],
    )
    expect(forgedSynced.status).toBe('inconsistent')
    expect(forgedSynced.consistent).toBe(false)
    expect(forgedSynced.mismatchReasons.length).toBeGreaterThan(0)

    // 4. Inconsistent: queue claims synced while pinned source version is missing
    const missingSource = evaluateRecordQueueConsistency(BASE_RECORD, [], [makeQueueItem()])
    expect(missingSource.status).toBe('inconsistent')
    expect(missingSource.missingPinnedSourceCount).toBe(1)

    // 5. Inconsistent: queue item claims synced with fewer verified slots than managed files
    const shortSlots = evaluateRecordQueueConsistency(
      BASE_RECORD,
      [makeSource('verified')],
      [makeQueueItem({ totalSlots: 2, verifiedSlots: 1, pendingSlots: 0, failedSlots: 0 })],
    )
    expect(shortSlots.status).toBe('inconsistent')
    expect(shortSlots.consistent).toBe(false)

    // 6. Inconsistent: forged source item claiming synced with totalSlots:0 / verifiedSlots:0
    const zeroSlotForge = evaluateRecordQueueConsistency(
      BASE_RECORD,
      [makeSource('verified')],
      [makeQueueItem({ kind: 'source', totalSlots: 0, verifiedSlots: 0, pendingSlots: 0, failedSlots: 0 })],
    )
    expect(zeroSlotForge.status).toBe('inconsistent')

    // 7. Inconsistent: forged source item pretending externalSlots satisfy managed files
    const externalSpoof = evaluateRecordQueueConsistency(
      BASE_RECORD,
      [makeSource('verified')],
      [makeQueueItem({ kind: 'source', totalSlots: 2, verifiedSlots: 0, externalSlots: 2 })],
    )
    expect(externalSpoof.status).toBe('inconsistent')

    // 8. Inconsistent: corrupted slot math (verifiedSlots > totalSlots) even when non-synced
    const badMath = evaluateRecordQueueConsistency(
      BASE_RECORD,
      [makeSource('pending')],
      [makeQueueItem({ saveState: { state: 'local' }, totalSlots: 1, verifiedSlots: 5 })],
    )
    expect(badMath.status).toBe('inconsistent')

    // 9. [Reopen #4] Body refs v1 + event refs note-only v2 sharing identical fileId & localFileId -> deduplicates to 2 (NOT 4)
    const srcV1 = makeSource('verified')
    const srcV2: SourceDetail = {
      ...structuredClone(srcV1),
      version: 2,
      parentVersion: 1,
      note: '仅修改备注的 v2',
    }
    const multiVerRecord: RecordDetail = {
      ...BASE_RECORD,
      sourceRefs: [{ sourceId: srcV1.sourceId, version: 1 }],
      events: [
        {
          id: '90000000-0000-4000-8000-000000000088',
          kind: 'note',
          occurred: { precision: 'day', localDate: '2026-12-24' },
          body: '补充事件引用 v2',
          recordedAt: '2026-12-24T09:12:00.000Z',
          sourceRefs: [{ sourceId: srcV2.sourceId, version: 2 }],
        },
      ],
    }
    const validSlots = [
      {
        localFileId: MOBILE_HISTORY_ALPHA_IDS.srcPendingLocal1,
        name: 'shot-1.png',
        bytes: 1024,
        status: 'verified' as const,
      },
      {
        localFileId: MOBILE_HISTORY_ALPHA_IDS.srcPendingLocal2,
        name: 'shot-2.png',
        bytes: 2048,
        status: 'verified' as const,
      },
    ]
    const dedupReport = evaluateRecordQueueConsistency(
      multiVerRecord,
      [srcV1, srcV2],
      [makeQueueItem({ slots: validSlots })],
    )
    expect(dedupReport.expectedManagedFileCount).toBe(2)
    expect(dedupReport.verifiedFileCount).toBe(2)
    expect(dedupReport.status).toBe('aligned')

    // [aa4c163 #4] Same fileId/localFileId/bytes across v1 & v2, but srcV2 alters sha256 -> MUST flag inconsistent!
    const srcV2TamperedSha: SourceDetail = structuredClone(srcV2)
    if (srcV2TamperedSha.source.kind === 'managed' && srcV2TamperedSha.source.files[0]) {
      srcV2TamperedSha.source.files[0].sha256 = 'c'.repeat(64)
    }
    const shaConflictReport = evaluateRecordQueueConsistency(
      multiVerRecord,
      [srcV1, srcV2TamperedSha],
      [makeQueueItem({ slots: validSlots })],
    )
    expect(shaConflictReport.status).toBe('inconsistent')
    expect(shaConflictReport.consistent).toBe(false)
    expect(shaConflictReport.mismatchReasons.some((r) => r.includes('摘要'))).toBe(true)

    // Multiple partial source queues partitioning the 2 unique files cleanly -> aligned (each item only carries its own slot)
    const splitQueuesReport = evaluateRecordQueueConsistency(
      BASE_RECORD,
      [srcV1],
      [
        makeQueueItem({
          id: 'q-part-1',
          totalSlots: 1,
          verifiedSlots: 1,
          slots: [validSlots[0]!],
        }),
        makeQueueItem({
          id: 'q-part-2',
          totalSlots: 1,
          verifiedSlots: 1,
          slots: [validSlots[1]!],
        }),
      ],
    )
    expect(splitQueuesReport.status).toBe('aligned')

    // 10. [Reopen #5] Queue verified slots with bytes + 1 mismatch -> validateSyncQueueItem passes, consistency flags inconsistent!
    const bytesTamperedItem = makeQueueItem({
      slots: [
        { ...validSlots[0]!, bytes: 1025 },
        { ...validSlots[1]!, bytes: 2049 },
      ],
    })
    expect(validateSyncQueueItem(bytesTamperedItem)).not.toBeNull()
    const bytesReport = evaluateRecordQueueConsistency(BASE_RECORD, [srcV1], [bytesTamperedItem])
    expect(bytesReport.status).toBe('inconsistent')
    expect(bytesReport.consistent).toBe(false)
    expect(bytesReport.mismatchReasons.some((r) => r.includes('字节数'))).toBe(true)

    // 11. [Reopen #5] K2 files all verified while K3 link/record_patch receipt still pending -> pending_local (NEVER aligned) with explicit K2-vs-K3 notice!
    const k2DoneK3Pending = evaluateRecordQueueConsistency(
      BASE_RECORD,
      [srcV1],
      [
        makeQueueItem({ id: 'q-k2-done', kind: 'source', saveState: { state: 'synced' }, slots: validSlots }),
        makeQueueItem({
          id: 'q-k3-link',
          kind: 'link',
          saveState: { state: 'local' },
          totalSlots: 0,
          verifiedSlots: 0,
        }),
      ],
    )
    expect(k2DoneK3Pending.status).toBe('pending_local')
    expect(k2DoneK3Pending.summaryText).toContain('K2')
    expect(k2DoneK3Pending.summaryText).toContain('K3')
  })

  it('disambiguates duplicate-ID multi-version Find items without mutating originals', () => {
    const srcId = MOBILE_HISTORY_ALPHA_IDS.srcE018Photo
    const items = [
      {
        id: srcId,
        kind: 'unfiled_source' as const,
        label: 'scan.png',
        matchKind: 'filename' as const,
        snippet: 'v1',
        matchReason: '文件名命中',
        sourceRefs: [{ sourceId: srcId, version: 1 }],
      },
      {
        id: srcId,
        kind: 'unfiled_source' as const,
        label: 'scan.png',
        matchKind: 'filename' as const,
        snippet: 'v2',
        matchReason: '文件名命中',
        sourceRefs: [{ sourceId: srcId, version: 2 }],
      },
    ]
    const mapped = buildMobileHistoryDisplayMapping(items)
    expect(mapped.displayItems[0]?.id).toBe(`${srcId}@v1`)
    expect(mapped.displayItems[1]?.id).toBe(`${srcId}@v2`)
    expect(mapped.originalByDisplayId.get(`${srcId}@v2`)?.sourceRefs?.[0]?.version).toBe(2)
    expect(canonicalFindItemKey(items[0]!)).not.toBe(canonicalFindItemKey(items[1]!))
  })

  it('round-trips valid snapshots, rejects cross-session/poisoned snapshots, and freezes state snapshots', () => {
    const snap = createMobileHistorySnapshot({
      sessionKey: 'scope-alpha',
      activeSurface: 'detail',
      queueFilter: 'failed',
      searchQuery: 'E-018',
      searchMode: 'smart',
      searchFilters: { unfiledOnly: true },
      activeRecordId: MOBILE_HISTORY_ALPHA_IDS.recE018,
      detailSubTab: 'revisions',
    })
    expect(snap.format).toBe(MOBILE_HISTORY_SNAPSHOT_FORMAT)

    const parsed = parseMobileHistorySnapshot(snap, 'scope-alpha')
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.snapshot.activeRecordId).toBe(MOBILE_HISTORY_ALPHA_IDS.recE018)
      expect(parsed.snapshot.queueFilter).toBe('failed')
    }

    expect(parseMobileHistorySnapshot(snap, 'scope-beta')).toEqual({
      ok: false,
      reason: 'session_mismatch',
    })
    expect(parseMobileHistorySnapshot({ format: 'wrong/1' }, 'scope-alpha')).toEqual({
      ok: false,
      reason: 'invalid_format',
    })
    expect(
      parseMobileHistorySnapshot({ ...snap, activeRecordId: 'not-a-uuid' }, 'scope-alpha'),
    ).toEqual({
      ok: false,
      reason: 'corrupted',
    })
    expect(
      parseMobileHistorySnapshot(
        { ...snap, searchFilters: { chips: 'not-an-array' } },
        'scope-alpha',
      ),
    ).toEqual({
      ok: false,
      reason: 'corrupted',
    })
    expect(
      parseMobileHistorySnapshot(
        { ...snap, searchFilters: { unknownField: 123 } },
        'scope-alpha',
      ),
    ).toEqual({
      ok: false,
      reason: 'corrupted',
    })
    // detail without activeRecordId downgrades safely to history
    const orphanDetail = parseMobileHistorySnapshot(
      { ...snap, activeSurface: 'detail', activeRecordId: null },
      'scope-alpha',
    )
    expect(orphanDetail.ok).toBe(true)
    if (orphanDetail.ok) {
      expect(orphanDetail.snapshot.activeSurface).toBe('history')
    }

    const frozen = freezeMobileHistorySnapshot({
      scopeIdentity: 'scope-alpha',
      activeSurface: 'history',
      detailSubTab: 'detail',
      searchQuery: '',
      searchMode: 'smart',
      searchResultCount: 0,
      searchNextCursor: null,
      queueFilter: 'all',
      queueItemCount: 0,
      queueSummary: {
        localUnsyncedCount: 0,
        syncingCount: 0,
        partialCount: 0,
        failedCount: 0,
        conflictCount: 0,
        cloudConfirmedCount: 0,
        totalLocalPendingBytes: 0,
      },
      activeRecordId: null,
      activeRecordVersion: null,
      hasActiveConflict: false,
      consistencyStatus: 'no_queue_item',
      hasUnsavedChanges: false,
      offline: false,
      sessionExpired: false,
      loading: false,
      errorMessage: null,
      originFrom: null,
    })
    expect(Object.isFrozen(frozen)).toBe(true)
    expect(Object.isFrozen(frozen.queueSummary)).toBe(true)
  })
})
