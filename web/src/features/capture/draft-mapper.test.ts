import { createHash } from 'node:crypto'
import { Ajv } from 'ajv'
import { describe, expect, test } from 'vitest'
import type { SaveState, Session } from '../../../../contracts/core.ts'
import { draftInput as draftInputSchema, validDraft, type DraftSnapshot } from '../../../../contracts/drafts.ts'
import { exampleSession, saveExamples } from '../../../../contracts/examples.ts'
import {
  buildSubmissionPayload,
  createFileItem,
  type CaptureDraftState,
  type CaptureLimits,
  type CaptureSubmissionPayload,
  type ExternalSubmissionEntry,
} from '../../views/capture/index.ts'
import type { PendingItem } from '../../views/home/HomeContent.tsx'
import { EMPTY_SHA256, FALLBACK_MEDIA_TYPE, type IntakeProgress } from '../intake-files/index.ts'
import {
  buildDraftInputFromPayload,
  buildSessionScopeKey,
  computeEffectiveUnsyncedCount,
  createDraftId,
  hasCaptureDraftContent,
  isValidDraftId,
  isValidDraftSnapshot,
  isValidSaveState,
  isVersionCommittingState,
  mergePendingItemsWithDraft,
  normalizeDraftError,
  shouldAcceptDraftSnapshot,
} from './draft-mapper.ts'

const ajv = new Ajv({ allErrors: true })
const validateDraftInput = (value: unknown): boolean => ajv.validate(draftInputSchema, value)

const DRAFT_ID_1 = '00000000-0000-4000-a000-000000000011'
const DRAFT_ID_2 = '00000000-0000-4000-a000-000000000022'
const FILE_ID_1 = '00000000-0000-4000-a000-000000000101'
const FILE_ID_2 = '00000000-0000-4000-a000-000000000102'

const DEFAULT_LIMITS: CaptureLimits = {
  promptBytes: exampleSession.promptBytes,
  maxFileBytes: exampleSession.maxFileBytes,
}

function sha256Hex(content: Uint8Array | string): string {
  return createHash('sha256').update(content).digest('hex')
}

function makeSession(userId: string, spaceId: string): Session {
  return {
    ...exampleSession,
    userId,
    spaceId,
  }
}

function makePayload(overrides: Partial<CaptureSubmissionPayload> = {}): CaptureSubmissionPayload {
  return {
    text: '',
    managedFiles: [],
    externalRefs: [],
    awaitingPromptIds: [],
    blockedHardLimitIds: [],
    invalidExternalFallbackIds: [],
    invalidTextReason: null,
    ...overrides,
  }
}

describe('buildSessionScopeKey', () => {
  test('is immune to delimiter collisions and distinguishes signed-out vs signed-in scopes', () => {
    const keyA = buildSessionScopeKey(makeSession('u', 's::1'), 2)
    const keyB = buildSessionScopeKey(makeSession('u::s', '1'), 2)
    expect(keyA).not.toBe(keyB)

    const keyC = buildSessionScopeKey(makeSession('u', 's'), 1)
    const keyD = buildSessionScopeKey(makeSession('u', 's'), 2)
    expect(keyC).not.toBe(keyD)

    const signedOut0 = buildSessionScopeKey(null, 0)
    const signedOut1 = buildSessionScopeKey(null, 1)
    const sneakySignedIn = buildSessionScopeKey(makeSession('signed-out', '0'), 0)

    expect(signedOut0).toBe(JSON.stringify(['signed-out', 0]))
    expect(signedOut0).not.toBe(signedOut1)
    expect(signedOut0).not.toBe(sneakySignedIn)
    expect(keyA).toBe(JSON.stringify(['signed-in', 'u', 's::1', 2]))
  })
})

describe('createDraftId & isValidDraftId', () => {
  test('generates lowercase UUID v4 and validates custom createId with safe fallback', () => {
    const generated = createDraftId()
    expect(isValidDraftId(generated)).toBe(true)

    expect(createDraftId(() => DRAFT_ID_1)).toBe(DRAFT_ID_1)
    expect(createDraftId(() => DRAFT_ID_1.toUpperCase())).toBe(DRAFT_ID_1)

    const fallback = createDraftId(() => 'not-a-valid-uuid')
    expect(isValidDraftId(fallback)).toBe(true)
    expect(fallback).not.toBe('not-a-valid-uuid')

    expect(isValidDraftId(DRAFT_ID_1)).toBe(true)
    expect(isValidDraftId(DRAFT_ID_1.toUpperCase())).toBe(false)
    expect(isValidDraftId('00000000-0000-1000-a000-000000000011')).toBe(false)
    expect(isValidDraftId('00000000-0000-4000-c000-000000000011')).toBe(false)
    expect(isValidDraftId('')).toBe(false)
    expect(isValidDraftId(null)).toBe(false)
    expect(isValidDraftId(123)).toBe(false)
  })
})

describe('isValidSaveState, isValidDraftSnapshot, shouldAcceptDraftSnapshot', () => {
  test('accepts all 7 valid SaveState union members and rejects malformed or polluted shapes', () => {
    for (const sample of saveExamples) {
      expect(isValidSaveState(sample)).toBe(true)
    }

    const nullProtoState = Object.assign(Object.create(null) as Record<string, unknown>, {
      state: 'local',
    })
    expect(isValidSaveState(nullProtoState)).toBe(true)
    expect(isValidSaveState({ state: 'conflict', baseVersion: 0, currentVersion: 1 })).toBe(true)
    expect(isValidSaveState({ state: 'conflict', baseVersion: 2, currentVersion: 2 })).toBe(true)

    // Non-objects & exotic objects
    expect(isValidSaveState(null)).toBe(false)
    expect(isValidSaveState(undefined)).toBe(false)
    expect(isValidSaveState('synced')).toBe(false)
    expect(isValidSaveState([])).toBe(false)
    expect(isValidSaveState(new Date())).toBe(false)
    expect(isValidSaveState({ state: 'unknown' })).toBe(false)

    // Extra keys & prototype pollution
    expect(isValidSaveState({ state: 'synced', extra: true })).toBe(false)
    expect(isValidSaveState({ state: 'unsaved', version: 1 })).toBe(false)
    expect(isValidSaveState(JSON.parse('{"state":"synced","__proto__":{"polluted":true}}'))).toBe(false)
    expect(isValidSaveState(JSON.parse('{"state":"local","constructor":{}}'))).toBe(false)
    const customProto = Object.create({ injected: true }) as Record<string, unknown>
    customProto.state = 'synced'
    expect(isValidSaveState(customProto)).toBe(false)
    const withSymbol = { state: 'synced', [Symbol('s')]: 1 }
    expect(isValidSaveState(withSymbol)).toBe(false)
    const withGetter = {}
    Object.defineProperty(withGetter, 'state', {
      enumerable: true,
      get() {
        return 'synced'
      },
    })
    expect(isValidSaveState(withGetter)).toBe(false)

    // Invalid partial pendingCount
    expect(isValidSaveState({ state: 'partial', pendingCount: 0 })).toBe(false)
    expect(isValidSaveState({ state: 'partial', pendingCount: -1 })).toBe(false)
    expect(isValidSaveState({ state: 'partial', pendingCount: Number.NaN })).toBe(false)
    expect(isValidSaveState({ state: 'partial', pendingCount: Number.POSITIVE_INFINITY })).toBe(false)
    expect(isValidSaveState({ state: 'partial', pendingCount: 1.5 })).toBe(false)
    expect(isValidSaveState({ state: 'partial', pendingCount: '1' })).toBe(false)
    expect(isValidSaveState({ state: 'partial', pendingCount: 1, extra: 2 })).toBe(false)

    // Invalid failed code / localCopy
    expect(isValidSaveState({ state: 'failed', code: '', localCopy: true })).toBe(false)
    expect(isValidSaveState({ state: 'failed', code: '   ', localCopy: true })).toBe(false)
    expect(isValidSaveState({ state: 'failed', code: 'https://secret.invalid', localCopy: true })).toBe(false)
    expect(isValidSaveState({ state: 'failed', code: 'SESSION_EXPIRED', localCopy: 'yes' })).toBe(false)
    expect(isValidSaveState({ state: 'failed', code: 'SESSION_EXPIRED' })).toBe(false)
    expect(isValidSaveState({ state: 'failed', code: 'SESSION_EXPIRED', localCopy: false, extra: 1 })).toBe(false)

    // Invalid conflict versions
    expect(isValidSaveState({ state: 'conflict', baseVersion: -1, currentVersion: 1 })).toBe(false)
    expect(isValidSaveState({ state: 'conflict', baseVersion: 0, currentVersion: 0 })).toBe(false)
    expect(isValidSaveState({ state: 'conflict', baseVersion: 3, currentVersion: 2 })).toBe(false)
    expect(isValidSaveState({ state: 'conflict', baseVersion: 1.5, currentVersion: 2 })).toBe(false)
    expect(isValidSaveState({ state: 'conflict', baseVersion: 1, currentVersion: Number.NaN })).toBe(false)
    expect(isValidSaveState({ state: 'conflict', baseVersion: 1, currentVersion: 2, extra: true })).toBe(false)
  })

  test('validates DraftSnapshot strictly and enforces monotonicity & draftId scoping', () => {
    const validSnap0: DraftSnapshot = {
      draftId: DRAFT_ID_1,
      version: 0,
      state: { state: 'unsaved' },
    }
    const validSnap2: DraftSnapshot = {
      draftId: DRAFT_ID_1,
      version: 2,
      state: { state: 'partial', pendingCount: 2 },
    }

    expect(isValidDraftSnapshot(validSnap0)).toBe(true)
    expect(isValidDraftSnapshot(validSnap2)).toBe(true)

    expect(isValidDraftSnapshot(null)).toBe(false)
    expect(isValidDraftSnapshot({ ...validSnap2, extra: 'nope' })).toBe(false)
    expect(
      isValidDraftSnapshot(
        JSON.parse(
          `{"draftId":"${DRAFT_ID_1}","version":1,"state":{"state":"local"},"__proto__":{"x":1}}`,
        ),
      ),
    ).toBe(false)
    expect(isValidDraftSnapshot({ draftId: DRAFT_ID_1.toUpperCase(), version: 1, state: { state: 'local' } })).toBe(false)
    expect(isValidDraftSnapshot({ draftId: DRAFT_ID_1, version: -1, state: { state: 'local' } })).toBe(false)
    expect(isValidDraftSnapshot({ draftId: DRAFT_ID_1, version: Number.NaN, state: { state: 'local' } })).toBe(false)
    expect(isValidDraftSnapshot({ draftId: DRAFT_ID_1, version: 1.2, state: { state: 'local' } })).toBe(false)
    expect(isValidDraftSnapshot({ draftId: DRAFT_ID_1, version: 1, state: { state: 'partial', pendingCount: 0 } })).toBe(false)

    const cursor = {
      draftId: DRAFT_ID_1,
      committedVersion: 2,
      saveState: { state: 'local' } as SaveState,
    }

    // Same draft, equal or higher version -> accepted
    expect(shouldAcceptDraftSnapshot(cursor, { draftId: DRAFT_ID_1, version: 2, state: { state: 'syncing' } })).toBe(true)
    expect(shouldAcceptDraftSnapshot(cursor, { draftId: DRAFT_ID_1, version: 3, state: { state: 'synced' } })).toBe(true)

    // Downgrade version -> rejected
    expect(shouldAcceptDraftSnapshot(cursor, { draftId: DRAFT_ID_1, version: 1, state: { state: 'synced' } })).toBe(false)
    expect(shouldAcceptDraftSnapshot(cursor, { draftId: DRAFT_ID_1, version: 0, state: { state: 'unsaved' } })).toBe(false)

    // Wrong draftId -> rejected
    expect(shouldAcceptDraftSnapshot(cursor, { draftId: DRAFT_ID_2, version: 5, state: { state: 'synced' } })).toBe(false)

    // Malformed incoming cast as DraftSnapshot -> rejected
    expect(
      shouldAcceptDraftSnapshot(cursor, {
        draftId: DRAFT_ID_1,
        version: Number.NaN,
        state: { state: 'synced' },
      }),
    ).toBe(false)

    // P0-2 / P0-3: impossible (version, state) combinations rejected
    expect(isValidDraftSnapshot({ draftId: DRAFT_ID_1, version: 0, state: { state: 'synced' } })).toBe(false)
    expect(isValidDraftSnapshot({ draftId: DRAFT_ID_1, version: 0, state: { state: 'local' } })).toBe(false)
    expect(isValidDraftSnapshot({ draftId: DRAFT_ID_1, version: 0, state: { state: 'syncing' } })).toBe(false)
    expect(isValidDraftSnapshot({ draftId: DRAFT_ID_1, version: 0, state: { state: 'partial', pendingCount: 1 } })).toBe(false)
    expect(isValidDraftSnapshot({ draftId: DRAFT_ID_1, version: 0, state: { state: 'failed', code: 'LOCAL_QUOTA', localCopy: true } })).toBe(false)
    expect(isValidDraftSnapshot({ draftId: DRAFT_ID_1, version: 0, state: { state: 'failed', code: 'LOCAL_QUOTA', localCopy: false } })).toBe(true)
    expect(isValidDraftSnapshot({ draftId: DRAFT_ID_1, version: 1, state: { state: 'unsaved' } })).toBe(false)
    expect(isValidDraftSnapshot({ draftId: DRAFT_ID_1, version: 1, state: { state: 'conflict', baseVersion: 2, currentVersion: 3 } })).toBe(false)
    expect(isValidDraftSnapshot({ draftId: DRAFT_ID_1, version: 3, state: { state: 'conflict', baseVersion: 2, currentVersion: 3 } })).toBe(true)

    // P0-3: same-version regressions blocked (synced -> partial/syncing/local/unsaved; partial -> local/unsaved)
    const syncedCursor = { draftId: DRAFT_ID_1, committedVersion: 2, saveState: { state: 'synced' } as SaveState }
    expect(shouldAcceptDraftSnapshot(syncedCursor, { draftId: DRAFT_ID_1, version: 2, state: { state: 'partial', pendingCount: 1 } })).toBe(false)
    expect(shouldAcceptDraftSnapshot(syncedCursor, { draftId: DRAFT_ID_1, version: 2, state: { state: 'syncing' } })).toBe(false)
    expect(shouldAcceptDraftSnapshot(syncedCursor, { draftId: DRAFT_ID_1, version: 2, state: { state: 'local' } })).toBe(false)
    expect(shouldAcceptDraftSnapshot(syncedCursor, { draftId: DRAFT_ID_1, version: 2, state: { state: 'synced' } })).toBe(true)

    const partialCursor = { draftId: DRAFT_ID_1, committedVersion: 2, saveState: { state: 'partial', pendingCount: 2 } as SaveState }
    expect(shouldAcceptDraftSnapshot(partialCursor, { draftId: DRAFT_ID_1, version: 2, state: { state: 'local' } })).toBe(false)
    expect(shouldAcceptDraftSnapshot(partialCursor, { draftId: DRAFT_ID_1, version: 2, state: { state: 'syncing' } })).toBe(true)
    expect(shouldAcceptDraftSnapshot(partialCursor, { draftId: DRAFT_ID_1, version: 2, state: { state: 'synced' } })).toBe(true)

    // syncing -> local on same version stays allowed (e.g. after cancel stops syncing)
    const syncingCursor = { draftId: DRAFT_ID_1, committedVersion: 2, saveState: { state: 'syncing' } as SaveState }
    expect(shouldAcceptDraftSnapshot(syncingCursor, { draftId: DRAFT_ID_1, version: 2, state: { state: 'local' } })).toBe(true)

    // isVersionCommittingState distinguishes durable local/syncing/partial/synced/failed(localCopy:true) from unsaved/conflict/failed(localCopy:false)
    expect(isVersionCommittingState({ state: 'unsaved' })).toBe(false)
    expect(isVersionCommittingState({ state: 'local' })).toBe(true)
    expect(isVersionCommittingState({ state: 'syncing' })).toBe(true)
    expect(isVersionCommittingState({ state: 'partial', pendingCount: 1 })).toBe(true)
    expect(isVersionCommittingState({ state: 'synced' })).toBe(true)
    expect(isVersionCommittingState({ state: 'failed', code: 'LOCAL_QUOTA', localCopy: false })).toBe(false)
    expect(isVersionCommittingState({ state: 'failed', code: 'NETWORK_INTERRUPTED', localCopy: true })).toBe(true)
    expect(isVersionCommittingState({ state: 'conflict', baseVersion: 1, currentVersion: 3 })).toBe(false)
  })
})

describe('buildDraftInputFromPayload', () => {
  test('maps mixed text + same-name different-content files + external ref with details.note, passes Ajv & validDraft, and reuses stable UUIDv4 across retries', async () => {
    const fileA = new File(['page-1-alpha'], 'page.jpg', { type: 'image/jpeg' })
    const fileB = new File(['page-2-beta-different'], 'page.jpg', { type: '' })

    const spacedText = '  B 组电位 −1.40 V vs. Ag/AgCl  '
    const spacedLocator = '  NMR_L18/1/fid  '
    const spacedDevice = '  Bruker-400  '
    const spacedNote = '  原始谱图未上传，仅登记路径  '

    const payload = makePayload({
      text: spacedText,
      managedFiles: [
        {
          id: 'ui-item-1',
          position: 0,
          file: fileA,
          name: fileA.name,
          bytes: fileA.size,
          mediaType: 'image/jpeg',
          origin: 'camera',
        },
        {
          id: 'ui-item-2',
          position: 1,
          file: fileB,
          name: fileB.name,
          bytes: fileB.size,
          mediaType: FALLBACK_MEDIA_TYPE,
          origin: 'album',
        },
      ],
      externalRefs: [
        {
          id: 'ui-ext-1',
          position: 2,
          locator: spacedLocator,
          device: spacedDevice,
          note: spacedNote,
          fromOversizedFile: false,
        },
      ],
    })

    const progressEvents: IntakeProgress[] = []
    const ids = [FILE_ID_1, FILE_ID_2]
    let idIdx = 0

    const first = await buildDraftInputFromPayload({
      draftId: DRAFT_ID_1,
      expectedVersion: 0,
      payload,
      limits: DEFAULT_LIMITS,
      onProgress: (p) => progressEvents.push(p),
      createId: () => ids[idIdx++] ?? createDraftId(),
    })

    expect(first.ok).toBe(true)
    if (!first.ok) return

    expect(validateDraftInput(first.draftInput)).toBe(true)
    expect(validDraft(first.draftInput)).toBe(true)
    expect(progressEvents.length).toBeGreaterThanOrEqual(2)

    // Preserves exact whitespace and closed external details.note placement
    expect(first.draftInput.draftId).toBe(DRAFT_ID_1)
    expect(first.draftInput.expectedVersion).toBe(0)
    expect(first.draftInput.text).toBe(spacedText)

    expect(first.draftInput.files).toEqual([
      {
        localFileId: FILE_ID_1,
        name: 'page.jpg',
        bytes: fileA.size,
        sha256: sha256Hex('page-1-alpha'),
        mediaType: 'image/jpeg',
      },
      {
        localFileId: FILE_ID_2,
        name: 'page.jpg',
        bytes: fileB.size,
        sha256: sha256Hex('page-2-beta-different'),
        mediaType: FALLBACK_MEDIA_TYPE,
      },
    ])
    expect(first.draftInput.files[0]?.sha256).not.toBe(first.draftInput.files[1]?.sha256)

    expect(first.draftInput.external).toEqual([
      {
        kind: 'external',
        locator: spacedLocator,
        device: spacedDevice,
        details: { note: spacedNote },
      },
    ])
    expect('note' in (first.draftInput.external[0] as Record<string, unknown>)).toBe(false)

    // Prepared files preserve exact slot order and UI metadata
    expect(first.preparedFiles).toHaveLength(2)
    expect(first.preparedFiles[0]).toEqual({
      localFileId: FILE_ID_1,
      uiItemId: 'ui-item-1',
      position: 0,
      file: fileA,
      name: 'page.jpg',
      bytes: fileA.size,
      mediaType: 'image/jpeg',
      sha256: sha256Hex('page-1-alpha'),
      origin: 'camera',
    })
    expect(first.preparedFiles[1]).toEqual({
      localFileId: FILE_ID_2,
      uiItemId: 'ui-item-2',
      position: 1,
      file: fileB,
      name: 'page.jpg',
      bytes: fileB.size,
      mediaType: FALLBACK_MEDIA_TYPE,
      sha256: sha256Hex('page-2-beta-different'),
      origin: 'album',
    })

    // Retry with existingIdMap reuses exact same UUIDv4s without calling createId
    let createIdCalls = 0
    const retry = await buildDraftInputFromPayload({
      draftId: DRAFT_ID_1,
      expectedVersion: 0,
      payload,
      limits: DEFAULT_LIMITS,
      existingIdMap: first.nextIdMap,
      createId: () => {
        createIdCalls += 1
        return createDraftId()
      },
    })

    expect(retry.ok).toBe(true)
    if (!retry.ok) return
    expect(createIdCalls).toBe(0)
    expect(retry.draftInput.files.map((f) => f.localFileId)).toEqual([FILE_ID_1, FILE_ID_2])
    expect(retry.nextIdMap.get('ui-item-1')).toBe(FILE_ID_1)
    expect(retry.nextIdMap.get('ui-item-2')).toBe(FILE_ID_2)

    // Corrupted / duplicate existingIdMap values are safely replaced with fresh unique UUID v4s
    const poisonedMap = new Map<string, string>([
      ['ui-item-1', FILE_ID_1],
      ['ui-item-2', FILE_ID_1], // duplicate!
    ])
    const healed = await buildDraftInputFromPayload({
      draftId: DRAFT_ID_1,
      expectedVersion: 0,
      payload,
      limits: DEFAULT_LIMITS,
      existingIdMap: poisonedMap,
    })
    expect(healed.ok).toBe(true)
    if (!healed.ok) return
    expect(healed.draftInput.files[0]?.localFileId).toBe(FILE_ID_1)
    expect(healed.draftInput.files[1]?.localFileId).not.toBe(FILE_ID_1)
    expect(isValidDraftId(healed.draftInput.files[1]?.localFileId)).toBe(true)
    expect(validateDraftInput(healed.draftInput)).toBe(true)
    expect(validDraft(healed.draftInput)).toBe(true)
  })

  test('integrates cleanly with buildSubmissionPayload and accepts zero-byte files & 4096 astral-emoji note', async () => {
    const zeroFile = new File([], 'empty.fid', { type: '' })
    const draft: CaptureDraftState = {
      text: '',
      items: [
        createFileItem(zeroFile, 'file', DEFAULT_LIMITS, () => 'ui-zero'),
        {
          id: 'ui-ext-emoji',
          kind: 'external',
          locator: 'NMR/run-01',
          note: '🧪'.repeat(4096),
        },
      ],
    }

    const payload = buildSubmissionPayload(draft, DEFAULT_LIMITS)
    const result = await buildDraftInputFromPayload({
      draftId: DRAFT_ID_1,
      expectedVersion: 1,
      payload,
      limits: DEFAULT_LIMITS,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(validateDraftInput(result.draftInput)).toBe(true)
    expect(validDraft(result.draftInput)).toBe(true)
    expect(result.draftInput.files[0]?.sha256).toBe(EMPTY_SHA256)
    expect(result.draftInput.files[0]?.mediaType).toBe(FALLBACK_MEDIA_TYPE)
    expect(result.draftInput.external[0]?.details?.note).toBe('🧪'.repeat(4096))

    // Confirmed over-prompt-threshold managed file (warning only, <= maxFileBytes) succeeds
    const promptedBytes = new Uint8Array(600)
    promptedBytes.fill(0x41)
    const promptedFile = new File([promptedBytes], 'medium.bin', { type: 'application/octet-stream' })
    const promptedRes = await buildDraftInputFromPayload({
      draftId: DRAFT_ID_1,
      expectedVersion: 0,
      payload: makePayload({
        managedFiles: [
          {
            id: 'ui-prompted',
            position: 0,
            file: promptedFile,
            name: 'medium.bin',
            bytes: 600,
            mediaType: 'application/octet-stream',
            origin: 'file',
          },
        ],
      }),
      limits: { promptBytes: 500, maxFileBytes: 1000 },
    })
    expect(promptedRes.ok).toBe(true)
    if (promptedRes.ok) {
      expect(validateDraftInput(promptedRes.draftInput)).toBe(true)
      expect(validDraft(promptedRes.draftInput)).toBe(true)
      expect(promptedRes.draftInput.files[0]?.sha256).toBe(sha256Hex(promptedBytes))
    }
  })

  test('blocks on unconfirmed prompts, hard-limit ids, invalid external fallbacks, invalid text, empty draft, and bad note', async () => {
    const baseTextPayload = makePayload({ text: 'valid note' })

    const awaiting = await buildDraftInputFromPayload({
      draftId: DRAFT_ID_1,
      expectedVersion: 0,
      payload: { ...baseTextPayload, awaitingPromptIds: ['item-prompt'] },
      limits: DEFAULT_LIMITS,
    })
    expect(awaiting.ok).toBe(false)
    if (!awaiting.ok) expect(awaiting.code).toBe('INVALID_INPUT')

    const hardBlocked = await buildDraftInputFromPayload({
      draftId: DRAFT_ID_1,
      expectedVersion: 0,
      payload: { ...baseTextPayload, blockedHardLimitIds: ['item-huge'] },
      limits: DEFAULT_LIMITS,
    })
    expect(hardBlocked.ok).toBe(false)
    if (!hardBlocked.ok) expect(hardBlocked.code).toBe('INVALID_INPUT')

    const invalidFallback = await buildDraftInputFromPayload({
      draftId: DRAFT_ID_1,
      expectedVersion: 0,
      payload: { ...baseTextPayload, invalidExternalFallbackIds: ['item-ext'] },
      limits: DEFAULT_LIMITS,
    })
    expect(invalidFallback.ok).toBe(false)
    if (!invalidFallback.ok) expect(invalidFallback.code).toBe('INVALID_INPUT')

    const badText = await buildDraftInputFromPayload({
      draftId: DRAFT_ID_1,
      expectedVersion: 0,
      payload: makePayload({ text: 'bad\u0000text', invalidTextReason: 'nul' }),
      limits: DEFAULT_LIMITS,
    })
    expect(badText.ok).toBe(false)
    if (!badText.ok) expect(badText.code).toBe('INVALID_INPUT')

    const empty = await buildDraftInputFromPayload({
      draftId: DRAFT_ID_1,
      expectedVersion: 0,
      payload: makePayload({ text: '   \n\t  ' }),
      limits: DEFAULT_LIMITS,
    })
    expect(empty.ok).toBe(false)
    if (!empty.ok) expect(empty.code).toBe('INVALID_INPUT')

    const badDraftId = await buildDraftInputFromPayload({
      draftId: 'not-a-uuid',
      expectedVersion: 0,
      payload: baseTextPayload,
      limits: DEFAULT_LIMITS,
    })
    expect(badDraftId.ok).toBe(false)
    if (!badDraftId.ok) expect(badDraftId.code).toBe('INVALID_INPUT')

    const badVersion = await buildDraftInputFromPayload({
      draftId: DRAFT_ID_1,
      expectedVersion: -1,
      payload: baseTextPayload,
      limits: DEFAULT_LIMITS,
    })
    expect(badVersion.ok).toBe(false)
    if (!badVersion.ok) expect(badVersion.code).toBe('INVALID_INPUT')

    const overlongNote = await buildDraftInputFromPayload({
      draftId: DRAFT_ID_1,
      expectedVersion: 0,
      payload: makePayload({
        externalRefs: [
          {
            id: 'ext-long',
            position: 0,
            locator: 'NMR/ok',
            note: '🧪'.repeat(4097),
            fromOversizedFile: false,
          },
        ],
      }),
      limits: DEFAULT_LIMITS,
    })
    expect(overlongNote.ok).toBe(false)
    if (!overlongNote.ok) expect(overlongNote.code).toBe('INVALID_INPUT')

    const nulNote = await buildDraftInputFromPayload({
      draftId: DRAFT_ID_1,
      expectedVersion: 0,
      payload: makePayload({
        externalRefs: [
          {
            id: 'ext-nul',
            position: 0,
            locator: 'NMR/ok',
            note: 'ok\u0000bad',
            fromOversizedFile: false,
          },
        ],
      }),
      limits: DEFAULT_LIMITS,
    })
    expect(nulNote.ok).toBe(false)
    if (!nulNote.ok) expect(nulNote.code).toBe('INVALID_INPUT')
  })

  test('returns FILE_TOO_LARGE without reading bytes when an oversized file enters managedFiles', async () => {
    let sliceCalled = false
    const oversizedFile = new File(['x'], 'huge.raw', { type: 'application/octet-stream' })
    Object.defineProperty(oversizedFile, 'size', { value: 5000 })
    oversizedFile.slice = () => {
      sliceCalled = true
      throw new Error('must not slice oversized file')
    }

    const result = await buildDraftInputFromPayload({
      draftId: DRAFT_ID_1,
      expectedVersion: 0,
      payload: makePayload({
        managedFiles: [
          {
            id: 'ui-huge',
            position: 0,
            file: oversizedFile,
            name: 'huge.raw',
            bytes: 5000,
            mediaType: 'application/octet-stream',
            origin: 'file',
          },
        ],
      }),
      limits: { promptBytes: 1000, maxFileBytes: 2000 },
    })

    expect(sliceCalled).toBe(false)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('FILE_TOO_LARGE')
    }
  })

  test('handles AbortSignal mid-hash cleanly as CANCELLED and performs zero byte reads on external refs', async () => {
    // 1. Zero byte reads on external refs even if a hostile file getter is attached
    let externalReadAttempted = false
    const hostileExternal: ExternalSubmissionEntry = {
      id: 'ext-hostile',
      position: 0,
      locator: 'NAS/instrument/run42',
      device: 'GC-MS-01',
      note: '仅位置登记',
      fromOversizedFile: true,
    }
    Object.defineProperty(hostileExternal, 'file', {
      enumerable: false,
      get() {
        externalReadAttempted = true
        throw new Error('External ref must never access file bytes')
      },
    })

    const externalOnly = await buildDraftInputFromPayload({
      draftId: DRAFT_ID_1,
      expectedVersion: 0,
      payload: makePayload({ externalRefs: [hostileExternal] }),
      limits: DEFAULT_LIMITS,
    })
    expect(externalReadAttempted).toBe(false)
    expect(externalOnly.ok).toBe(true)
    if (externalOnly.ok) {
      expect(validateDraftInput(externalOnly.draftInput)).toBe(true)
      expect(validDraft(externalOnly.draftInput)).toBe(true)
    }

    // 2. Mid-hash cancellation via AbortSignal returns CANCELLED cleanly and stops reading remaining chunks
    const controller = new AbortController()
    let sliceCalls = 0
    const chunkedFile = new File(['a'], 'multi-chunk.bin', { type: 'application/octet-stream' })
    Object.defineProperty(chunkedFile, 'size', { value: 4 * 1024 * 1024 })
    chunkedFile.slice = (start = 0, end = 4 * 1024 * 1024) => {
      sliceCalls += 1
      const length = end - start
      return {
        arrayBuffer: async () => {
          if (sliceCalls === 2) {
            controller.abort()
          }
          return new Uint8Array(length).buffer
        },
      } as Blob
    }

    const cancelled = await buildDraftInputFromPayload({
      draftId: DRAFT_ID_1,
      expectedVersion: 0,
      payload: makePayload({
        managedFiles: [
          {
            id: 'ui-chunked',
            position: 0,
            file: chunkedFile,
            name: 'multi-chunk.bin',
            bytes: 4 * 1024 * 1024,
            mediaType: 'application/octet-stream',
            origin: 'file',
          },
        ],
      }),
      limits: DEFAULT_LIMITS,
      signal: controller.signal,
    })

    expect(cancelled.ok).toBe(false)
    if (!cancelled.ok) {
      expect(cancelled.code).toBe('CANCELLED')
    }
    expect(sliceCalls).toBe(2)

    // 3. Pre-aborted signal returns CANCELLED immediately
    const preAborted = await buildDraftInputFromPayload({
      draftId: DRAFT_ID_1,
      expectedVersion: 0,
      payload: makePayload({ text: 'never saved' }),
      limits: DEFAULT_LIMITS,
      signal: controller.signal,
    })
    expect(preAborted.ok).toBe(false)
    if (!preAborted.ok) {
      expect(preAborted.code).toBe('CANCELLED')
    }
  })
})

describe('normalizeDraftError', () => {
  test('normalizes storage/quota, session, conflict, and abort errors accurately', () => {
    const localQuota = normalizeDraftError({ code: 'LOCAL_QUOTA' })
    expect(localQuota.code).toBe('LOCAL_QUOTA')
    expect(localQuota.retryable).toBe(true)
    expect(localQuota.sessionFatal).toBe(false)
    expect(localQuota.cancelled).toBe(false)
    expect(localQuota.localCopyOverride).toBe(false)

    const domQuota = normalizeDraftError(
      new DOMException('Quota exceeded for https://secret.invalid/db', 'QuotaExceededError'),
    )
    expect(domQuota.code).toBe('LOCAL_QUOTA')
    expect(domQuota.localCopyOverride).toBe(false)
    expect(domQuota.message).not.toContain('secret.invalid')

    const storageFull = normalizeDraftError(new Error('STORAGE_FULL'))
    expect(storageFull.code).toBe('STORAGE_FULL')
    expect(storageFull.localCopyOverride).toBe(false)

    const localWriteFailed = normalizeDraftError({ error: { code: 'LOCAL_WRITE_FAILED' } })
    expect(localWriteFailed.code).toBe('LOCAL_WRITE_FAILED')
    expect(localWriteFailed.localCopyOverride).toBe(false)

    const sessionExpired = normalizeDraftError({ code: 'SESSION_EXPIRED' })
    expect(sessionExpired.code).toBe('SESSION_EXPIRED')
    expect(sessionExpired.sessionFatal).toBe(true)
    expect(sessionExpired.retryable).toBe(false)

    const staleSession = normalizeDraftError({ error: { code: 'STALE_SESSION' } })
    expect(staleSession.code).toBe('STALE_SESSION')
    expect(staleSession.sessionFatal).toBe(true)
    expect(staleSession.retryable).toBe(false)

    // VERSION_CONFLICT with valid details
    const conflictValid = normalizeDraftError({
      code: 'VERSION_CONFLICT',
      details: { baseVersion: 2, currentVersion: 5 },
    })
    expect(conflictValid.code).toBe('VERSION_CONFLICT')
    expect(conflictValid.conflict).toEqual({ baseVersion: 2, currentVersion: 5 })
    expect(conflictValid.retryable).toBe(false)
    expect(conflictValid.sessionFatal).toBe(false)

    const conflictNested = normalizeDraftError({
      error: {
        code: 'VERSION_CONFLICT',
        details: { baseVersion: 0, currentVersion: 1 },
      },
    })
    expect(conflictNested.conflict).toEqual({ baseVersion: 0, currentVersion: 1 })

    // VERSION_CONFLICT with missing or invalid details MUST NEVER fabricate baseVersion + 1
    for (const badConflict of [
      { code: 'VERSION_CONFLICT' },
      { code: 'VERSION_CONFLICT', details: { baseVersion: 2 } },
      { code: 'VERSION_CONFLICT', details: { baseVersion: 3, currentVersion: 2 } },
      { code: 'VERSION_CONFLICT', details: { baseVersion: 0, currentVersion: 0 } },
      { code: 'VERSION_CONFLICT', details: { baseVersion: -1, currentVersion: 1 } },
      { code: 'VERSION_CONFLICT', details: { baseVersion: 1.5, currentVersion: 2 } },
    ]) {
      const normalized = normalizeDraftError(badConflict)
      expect(normalized.code).toBe('VERSION_CONFLICT')
      expect(normalized.conflict).toBeUndefined()
    }

    // AbortError variants
    for (const abortErr of [
      new DOMException('aborted https://secret.invalid', 'AbortError'),
      Object.assign(new Error('aborted'), { name: 'AbortError' }),
      { code: 'ABORT_ERR' },
      { code: 'CANCELLED' },
    ]) {
      const normalized = normalizeDraftError(abortErr)
      expect(normalized.code).toBe('CANCELLED')
      expect(normalized.cancelled).toBe(true)
      expect(normalized.sessionFatal).toBe(false)
      expect(normalized.message).not.toContain('secret.invalid')
    }
  })

  test('never echoes raw error messages, URLs, tokens, paths, or stack traces', () => {
    const secretUrl = 'https://secret.invalid/token=XYZ'
    const rawError = new Error(`Request failed at ${secretUrl} (C:\\private\\lab.raw)`)
    const normalized = normalizeDraftError(rawError, 'TEMPORARY_FAILURE')

    expect(normalized.code).toBe('TEMPORARY_FAILURE')
    expect(normalized.message).not.toContain('https://')
    expect(normalized.message).not.toContain('secret.invalid')
    expect(normalized.message).not.toContain('token=XYZ')
    expect(normalized.message).not.toContain('XYZ')
    expect(normalized.message).not.toContain('C:\\private')

    const unknownCodeError = {
      code: 'LEAKED_INTERNAL_TOKEN_XYZ',
      message: secretUrl,
    }
    const normalizedUnknown = normalizeDraftError(unknownCodeError)
    expect(normalizedUnknown.code).toBe('UNKNOWN_FAILURE')
    expect(normalizedUnknown.message).not.toContain('LEAKED_INTERNAL_TOKEN_XYZ')
    expect(normalizedUnknown.message).not.toContain('secret.invalid')

    const knownCodeWithSecretMsg = normalizeDraftError({
      code: 'NETWORK_INTERRUPTED',
      message: secretUrl,
    })
    expect(knownCodeWithSecretMsg.code).toBe('NETWORK_INTERRUPTED')
    expect(knownCodeWithSecretMsg.message).not.toContain('secret.invalid')
    expect(knownCodeWithSecretMsg.message).not.toContain('XYZ')

    // Hostile getter and primitive inputs never throw
    const hostile = {
      get code() {
        throw new Error(secretUrl)
      },
      get message() {
        throw new Error(secretUrl)
      },
    }
    expect(normalizeDraftError(hostile).code).toBe('UNKNOWN_FAILURE')
    expect(normalizeDraftError(null).code).toBe('UNKNOWN_FAILURE')
    expect(normalizeDraftError(undefined).code).toBe('UNKNOWN_FAILURE')
  })
})

describe('hasCaptureDraftContent, computeEffectiveUnsyncedCount, mergePendingItemsWithDraft', () => {
  const emptyDraft: CaptureDraftState = { text: '   ', items: [] }
  const textDraft: CaptureDraftState = { text: '电位测试记录', items: [] }

  test('hasCaptureDraftContent & computeEffectiveUnsyncedCount reflect memory, dirty, and synced states honestly', () => {
    expect(hasCaptureDraftContent(emptyDraft)).toBe(false)
    expect(hasCaptureDraftContent(textDraft)).toBe(true)

    // Empty draft defers to valid host count or undefined
    expect(computeEffectiveUnsyncedCount(0, emptyDraft, 0, false, { state: 'unsaved' })).toBe(0)
    expect(computeEffectiveUnsyncedCount(3, emptyDraft, 0, false, { state: 'unsaved' })).toBe(3)
    expect(computeEffectiveUnsyncedCount(undefined, emptyDraft, 0, false, { state: 'unsaved' })).toBeUndefined()

    // Unpersisted in-memory draft adds +1 on top of host count
    expect(computeEffectiveUnsyncedCount(0, textDraft, 0, true, { state: 'unsaved' })).toBe(1)
    expect(computeEffectiveUnsyncedCount(2, textDraft, 0, true, { state: 'unsaved' })).toBe(3)
    expect(computeEffectiveUnsyncedCount(undefined, textDraft, 0, true, { state: 'unsaved' })).toBe(1)

    // Committed but dirty or non-synced elevates host 0 -> 1 without double-counting host >= 1
    expect(computeEffectiveUnsyncedCount(0, textDraft, 1, true, { state: 'synced' })).toBe(1)
    expect(computeEffectiveUnsyncedCount(2, textDraft, 1, true, { state: 'synced' })).toBe(2)
    expect(computeEffectiveUnsyncedCount(undefined, textDraft, 1, true, { state: 'synced' })).toBe(1)

    expect(computeEffectiveUnsyncedCount(0, textDraft, 1, false, { state: 'local' })).toBe(1)
    expect(computeEffectiveUnsyncedCount(2, textDraft, 1, false, { state: 'local' })).toBe(2)
    expect(computeEffectiveUnsyncedCount(undefined, textDraft, 1, false, { state: 'partial', pendingCount: 2 })).toBe(1)

    // Committed, clean, and synced does not inflate host count
    expect(computeEffectiveUnsyncedCount(0, textDraft, 1, false, { state: 'synced' })).toBe(0)
    expect(computeEffectiveUnsyncedCount(2, textDraft, 1, false, { state: 'synced' })).toBe(2)
    expect(computeEffectiveUnsyncedCount(undefined, textDraft, 1, false, { state: 'synced' })).toBeUndefined()

    // Invalid host counts fall back to active draft check
    expect(computeEffectiveUnsyncedCount(-1, textDraft, 1, false, { state: 'local' })).toBe(1)
    expect(computeEffectiveUnsyncedCount(Number.NaN, textDraft, 1, false, { state: 'synced' })).toBeUndefined()
  })

  test('mergePendingItemsWithDraft prepends deduped honest pending item across all status categories', () => {
    const hostItems: readonly PendingItem[] = [
      {
        id: `active-draft:${DRAFT_ID_1}`,
        title: '旧条目',
        detail: '将被去重替换',
        actionLabel: '继续编辑',
        severity: 'info',
      },
      {
        id: 'host-item-1',
        title: '历史待整理原件',
        detail: '等待分类',
        actionLabel: '查看',
        severity: 'info',
      },
    ]

    // Empty unsaved draft returns hostPending unchanged
    const unchanged = mergePendingItemsWithDraft(hostItems, {
      draftId: DRAFT_ID_1,
      hasDraftContent: false,
      committedVersion: 0,
      dirtySinceCommit: false,
      saveState: { state: 'unsaved' },
      sessionLocked: false,
    })
    expect(unchanged).toBe(hostItems)

    // Synced clean draft returns hostPending unchanged
    const syncedClean = mergePendingItemsWithDraft(hostItems, {
      draftId: DRAFT_ID_1,
      hasDraftContent: true,
      committedVersion: 2,
      dirtySinceCommit: false,
      saveState: { state: 'synced' },
      sessionLocked: false,
    })
    expect(syncedClean).toBe(hostItems)

    // Unsaved memory draft (deduped against hostItems)
    const unsavedMerged = mergePendingItemsWithDraft(hostItems, {
      draftId: DRAFT_ID_1,
      hasDraftContent: true,
      committedVersion: 0,
      dirtySinceCommit: true,
      saveState: { state: 'unsaved' },
      sessionLocked: false,
    })
    expect(unsavedMerged).toHaveLength(2)
    expect(unsavedMerged[0]?.id).toBe(`active-draft:${DRAFT_ID_1}`)
    expect(unsavedMerged[0]?.title).toBe('未保存草稿')
    expect(unsavedMerged[0]?.actionLabel).toBe('继续编辑')
    expect(unsavedMerged[1]?.id).toBe('host-item-1')

    // Local pending sync & dirty edits after sync
    const localMerged = mergePendingItemsWithDraft(hostItems, {
      draftId: DRAFT_ID_1,
      hasDraftContent: true,
      committedVersion: 1,
      dirtySinceCommit: false,
      saveState: { state: 'local' },
      sessionLocked: false,
    })
    expect(localMerged[0]?.title).toBe('已存本机待同步')
    expect(localMerged[0]?.actionLabel).toBe('继续编辑')

    const dirtyAfterSync = mergePendingItemsWithDraft(hostItems, {
      draftId: DRAFT_ID_1,
      hasDraftContent: true,
      committedVersion: 2,
      dirtySinceCommit: true,
      saveState: { state: 'synced' },
      sessionLocked: false,
    })
    expect(dirtyAfterSync[0]?.title).toBe('未保存草稿')
    expect(dirtyAfterSync[0]?.detail).toContain('v2')
    expect(dirtyAfterSync[0]?.actionLabel).toBe('继续编辑')

    // Partial pending uploads
    const partialMerged = mergePendingItemsWithDraft(hostItems, {
      draftId: DRAFT_ID_1,
      hasDraftContent: true,
      committedVersion: 1,
      dirtySinceCommit: false,
      saveState: { state: 'partial', pendingCount: 3 },
      sessionLocked: false,
    })
    expect(partialMerged[0]?.title).toBe('部分待传')
    expect(partialMerged[0]?.detail).toContain('3')
    expect(partialMerged[0]?.actionLabel).toBe('查看并重试')

    // Failed save
    const failedMerged = mergePendingItemsWithDraft(hostItems, {
      draftId: DRAFT_ID_1,
      hasDraftContent: true,
      committedVersion: 0,
      dirtySinceCommit: true,
      saveState: { state: 'failed', code: 'LOCAL_QUOTA', localCopy: false },
      sessionLocked: false,
    })
    expect(failedMerged[0]?.title).toBe('保存失败需重试')
    expect(failedMerged[0]?.actionLabel).toBe('查看并重试')
    expect(failedMerged[0]?.severity).toBe('warning')

    // Version conflict
    const conflictMerged = mergePendingItemsWithDraft(hostItems, {
      draftId: DRAFT_ID_1,
      hasDraftContent: true,
      committedVersion: 1,
      dirtySinceCommit: false,
      saveState: { state: 'conflict', baseVersion: 1, currentVersion: 2 },
      sessionLocked: false,
    })
    expect(conflictMerged[0]?.title).toBe('存在版本冲突')
    expect(conflictMerged[0]?.detail).toContain('v1')
    expect(conflictMerged[0]?.detail).toContain('v2')
    expect(conflictMerged[0]?.actionLabel).toBe('查看并重试')

    // Session locked / expired
    const lockedMerged = mergePendingItemsWithDraft(hostItems, {
      draftId: DRAFT_ID_1,
      hasDraftContent: true,
      committedVersion: 1,
      dirtySinceCommit: false,
      saveState: { state: 'failed', code: 'SESSION_EXPIRED', localCopy: true },
      sessionLocked: true,
    })
    expect(lockedMerged[0]?.title).toBe('会话已过期需重登')
    expect(lockedMerged[0]?.actionLabel).toBe('查看并重试')
    expect(lockedMerged[0]?.severity).toBe('warning')
  })
})
