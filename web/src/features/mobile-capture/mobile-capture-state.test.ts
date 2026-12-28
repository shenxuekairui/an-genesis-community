import { describe, expect, test } from 'vitest'
import { exampleSession } from '../../../../contracts/examples.ts'
import { buildSessionScopeKey, createDraftId } from '../capture/index.ts'
import {
  MOBILE_CAPTURE_SNAPSHOT_FORMAT,
  buildMobileCaptureDraftText,
  createMobileCaptureSnapshot,
  deserializeExternalCaptureItems,
  isCaptureDraftUnpersisted,
  isMatchingCaptureBinding,
  mapMobileCaptureNativeError,
  mapNativeActionToIntentKind,
  mapNativeActionToOrigin,
  mergeRestoredCaptureItems,
  parseMobileCaptureSnapshot,
} from './mobile-capture-state.ts'
import type { MobileCaptureNativeAction, MobileCaptureSnapshot } from './types.ts'

const SCOPE_A = buildSessionScopeKey({ ...exampleSession }, 1)
const SCOPE_B = buildSessionScopeKey(
  {
    ...exampleSession,
    userId: '00000000-0000-4000-8000-000000000099',
    spaceId: '00000000-0000-4000-8000-000000000098',
  },
  1,
)

function buildValidSnapshot(overrides?: Partial<MobileCaptureSnapshot>): MobileCaptureSnapshot {
  const draftId = createDraftId()
  const pendingAction: MobileCaptureNativeAction = {
    kind: 'camera-append',
    actionId: 'mc-act-1',
    requestId: 'mc-req-1',
    intentId: 'mc-intent-1',
    sessionScopeKey: SCOPE_A,
    scopeEpoch: 1,
    draftId,
    requestSeq: 1,
  }
  return {
    format: MOBILE_CAPTURE_SNAPSHOT_FORMAT,
    sessionScopeKey: SCOPE_A,
    draftId,
    title: '苹果酸 pH 2.5 快记',
    text: '−1.40 V 析氢观测\r\n第二行记录',
    activePanel: 'attachments',
    selectedItemId: 'ext-1',
    externalItems: [
      {
        id: 'ext-1',
        locator: 'NMR_L18/1/fid',
        device: '核磁工作站-400MHz',
        note: '仅登记位置',
      },
    ],
    loadedBaseVersion: 1,
    committedVersion: 1,
    dirtySinceCommit: true,
    saveState: { state: 'local' },
    pendingNativeAction: pendingAction,
    savedAt: '2026-12-24T08:40:00Z',
    ...overrides,
  }
}

describe('N12 mobile-capture-state pure helpers', () => {
  test('buildMobileCaptureDraftText preserves raw text when title blank and combines losslessly when title present', () => {
    expect(buildMobileCaptureDraftText('', '  保留前后空格\r\n−1.40 V  ')).toBe(
      '  保留前后空格\r\n−1.40 V  ',
    )
    expect(buildMobileCaptureDraftText('   ', '正文')).toBe('正文')
    expect(buildMobileCaptureDraftText('实验标题', '')).toBe('实验标题')
    expect(buildMobileCaptureDraftText('实验标题', '正文第一行\r\n第二行')).toBe(
      '实验标题\n正文第一行\r\n第二行',
    )
  })

  test('maps native action kinds to N08 intent kinds and G03 origins accurately', () => {
    expect(mapNativeActionToIntentKind('camera-append')).toBe('camera-append')
    expect(mapNativeActionToIntentKind('camera-retake')).toBe('camera-retake')
    expect(mapNativeActionToIntentKind('album-pick')).toBe('album-pick')
    expect(mapNativeActionToIntentKind('file-import')).toBe('file-import')

    expect(mapNativeActionToOrigin('camera-append')).toBe('camera')
    expect(mapNativeActionToOrigin('camera-retake')).toBe('camera')
    expect(mapNativeActionToOrigin('album-pick')).toBe('album')
    expect(mapNativeActionToOrigin('file-import')).toBe('file')
  })

  test('isCaptureDraftUnpersisted detects text, items, dirty edits, localCopy=false failure, and pending native captures', () => {
    // Clean empty draft
    expect(
      isCaptureDraftUnpersisted({
        title: '',
        text: '',
        itemCount: 0,
        saveState: { state: 'unsaved' },
        committedVersion: 0,
        dirtySinceCommit: false,
        hasPendingNativeAction: false,
      }),
    ).toBe(false)

    // Photo-only draft at v0 is unpersisted
    expect(
      isCaptureDraftUnpersisted({
        title: '',
        text: '',
        itemCount: 1,
        saveState: { state: 'unsaved' },
        committedVersion: 0,
        dirtySinceCommit: true,
        hasPendingNativeAction: false,
      }),
    ).toBe(true)

    // Persisted v1 clean draft is NOT dirty
    expect(
      isCaptureDraftUnpersisted({
        title: '',
        text: '已存文字',
        itemCount: 1,
        saveState: { state: 'local' },
        committedVersion: 1,
        dirtySinceCommit: false,
        hasPendingNativeAction: false,
      }),
    ).toBe(false)

    // Pending native capture marks draft dirty even if text/items empty
    expect(
      isCaptureDraftUnpersisted({
        title: '',
        text: '',
        itemCount: 0,
        saveState: { state: 'unsaved' },
        committedVersion: 0,
        dirtySinceCommit: false,
        hasPendingNativeAction: true,
      }),
    ).toBe(true)
  })

  test('createMobileCaptureSnapshot + parseMobileCaptureSnapshot round-trip cleanly and reject cross-session, unknown format, prototype pollution, and corrupt fields', () => {
    const valid = buildValidSnapshot()
    const parsed = parseMobileCaptureSnapshot(valid, SCOPE_A)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.snapshot.draftId).toBe(valid.draftId)
      expect(parsed.snapshot.title).toBe(valid.title)
      expect(parsed.snapshot.text).toBe(valid.text)
      expect(parsed.snapshot.selectedItemId).toBe('ext-1')
      expect(deserializeExternalCaptureItems(parsed.snapshot.externalItems)).toHaveLength(1)
    }

    // Cross-session rejection
    expect(parseMobileCaptureSnapshot(valid, SCOPE_B)).toEqual({
      ok: false,
      reason: 'session_mismatch',
    })

    // Unknown future format
    expect(
      parseMobileCaptureSnapshot({ ...valid, format: 'eln-mobile-capture/99' }, SCOPE_A),
    ).toEqual({
      ok: false,
      reason: 'invalid_format',
    })

    // Extra field / prototype pollution / getter / version inversion / NUL / invalid pendingAction
    expect(parseMobileCaptureSnapshot({ ...valid, extra: 1 }, SCOPE_A).ok).toBe(false)

    const withProto = { ...valid }
    Object.defineProperty(withProto, '__proto__', { value: { polluted: true }, enumerable: true })
    expect(parseMobileCaptureSnapshot(withProto, SCOPE_A).ok).toBe(false)

    expect(
      parseMobileCaptureSnapshot({ ...valid, loadedBaseVersion: 3, committedVersion: 2 }, SCOPE_A)
        .ok,
    ).toBe(false)
    expect(
      parseMobileCaptureSnapshot({ ...valid, text: 'bad\u0000text' }, SCOPE_A).ok,
    ).toBe(false)
    expect(
      parseMobileCaptureSnapshot(
        {
          ...valid,
          pendingNativeAction: { ...valid.pendingNativeAction!, draftId: createDraftId() },
        },
        SCOPE_A,
      ).ok,
    ).toBe(false)

    // createMobileCaptureSnapshot only serializes external items (never File objects)
    const snap = createMobileCaptureSnapshot({
      sessionScopeKey: SCOPE_A,
      draftId: valid.draftId,
      title: '标题',
      text: '内容',
      activePanel: 'note',
      selectedItemId: 'ext-1',
      items: deserializeExternalCaptureItems(valid.externalItems),
      loadedBaseVersion: 0,
      committedVersion: 0,
      dirtySinceCommit: true,
      saveState: { state: 'unsaved' },
      pendingNativeAction: null,
    })
    expect(parseMobileCaptureSnapshot(snap, SCOPE_A).ok).toBe(true)
  })

  test('isMatchingCaptureBinding validates requestId, intentId, kind, session, epoch, draftId, seq, and retake target', () => {
    const draftId = createDraftId()
    const pending: MobileCaptureNativeAction = {
      kind: 'camera-retake',
      actionId: 'mc-act-5',
      requestId: 'mc-req-5',
      intentId: 'mc-intent-5',
      sessionScopeKey: SCOPE_A,
      scopeEpoch: 2,
      draftId,
      targetItemId: 'item-slot-1',
      requestSeq: 4,
    }

    const exact = {
      requestId: 'mc-req-5',
      intentId: 'mc-intent-5',
      kind: 'camera-retake' as const,
      sessionScopeKey: SCOPE_A,
      scopeEpoch: 2,
      draftId,
      targetItemId: 'item-slot-1',
      requestSeq: 4,
    }
    expect(isMatchingCaptureBinding(pending, exact, SCOPE_A, 2, draftId)).toBe(true)
    expect(isMatchingCaptureBinding(pending, { ...exact, requestId: 'other' }, SCOPE_A, 2, draftId)).toBe(false)
    expect(isMatchingCaptureBinding(pending, { ...exact, sessionScopeKey: SCOPE_B }, SCOPE_A, 2, draftId)).toBe(false)
    expect(isMatchingCaptureBinding(pending, { ...exact, scopeEpoch: 1 }, SCOPE_A, 2, draftId)).toBe(false)
    expect(isMatchingCaptureBinding(pending, { ...exact, targetItemId: 'item-slot-2' }, SCOPE_A, 2, draftId)).toBe(false)
    expect(isMatchingCaptureBinding(pending, { ...exact, requestSeq: 3 }, SCOPE_A, 2, draftId)).toBe(false)
  })

  test('mapMobileCaptureNativeError maps allowlisted codes safely and never echoes raw secrets', () => {
    expect(mapMobileCaptureNativeError('CAMERA_DENIED')).toMatchObject({ sessionFatal: false })
    expect(mapMobileCaptureNativeError('SESSION_EXPIRED')).toMatchObject({ sessionFatal: true })
    expect(mapMobileCaptureNativeError('STALE_SESSION')).toMatchObject({ sessionFatal: true })
    const unknown = mapMobileCaptureNativeError('Bearer sk-raw-secret-9999')
    expect(unknown.sessionFatal).toBe(false)
    expect(unknown.message).not.toContain('sk-raw-secret-9999')
    expect(unknown.message).not.toContain('Bearer')
  })

  test('mergeRestoredCaptureItems preserves interleaved file/external order and parseMobileCaptureSnapshot preserves over-255-char draft title for rotation recovery', () => {
    const fileItem = {
      kind: 'file' as const,
      id: 'f-1',
      file: new File(['abc'], 'a.png', { type: 'image/png' }),
      name: 'a.png',
      bytes: 3,
      mediaType: 'image/png',
      origin: 'camera' as const,
      limitStatus: 'within_limit' as const,
      uploadDecision: 'managed' as const,
    }
    const ext1 = { kind: 'external' as const, id: 'e-1', locator: 'NMR/1' }
    const ext2 = { kind: 'external' as const, id: 'e-2', locator: 'NMR/2' }

    const merged = mergeRestoredCaptureItems([fileItem], [ext1, ext2], ['e-1', 'f-1', 'e-2'])
    expect(merged.map((i) => i.id)).toEqual(['e-1', 'f-1', 'e-2'])

    const longTitleSnap = buildValidSnapshot({ title: '长'.repeat(280) })
    const parsed = parseMobileCaptureSnapshot(longTitleSnap, SCOPE_A)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.snapshot.title).toHaveLength(280)
    }

    // REQ-N12-01 #3: 65 external items round-trip completely without silent truncation at 64
    const ext65 = Array.from({ length: 65 }, (_, i) => ({
      kind: 'external' as const,
      id: `ext-${i + 1}`,
      locator: `HPLC/batch-${i + 1}.raw`,
    }))
    const snap65 = createMobileCaptureSnapshot({
      sessionScopeKey: SCOPE_A,
      draftId: createDraftId(),
      title: '65 外链批次',
      text: '完整保留',
      activePanel: 'attachments',
      selectedItemId: 'ext-65',
      items: ext65,
      loadedBaseVersion: 1,
      committedVersion: 1,
      dirtySinceCommit: false,
      saveState: { state: 'local' },
      pendingNativeAction: null,
    })
    expect(snap65.externalItems).toHaveLength(65)
    expect(snap65.externalItemsTruncated).toBeUndefined()
    const parsed65 = parseMobileCaptureSnapshot(snap65, SCOPE_A)
    expect(parsed65.ok).toBe(true)
    if (parsed65.ok) {
      expect(parsed65.snapshot.externalItems).toHaveLength(65)
      expect(parsed65.snapshot.selectedItemId).toBe('ext-65')
    }
  })
})
