import type { DeviceSnapshot } from '../../../contracts/device-snapshot.ts'
import { deterministicUuidV4, sha256Hex } from './synthetic-media.ts'
import { DEBUG_PACKAGE_NAME, type DeviceAc39Criteria, type SyntheticMediaAsset, type WriteStep } from './types.ts'

function cloneSnapshot(snapshot: DeviceSnapshot): DeviceSnapshot {
  return {
    format: snapshot.format,
    packageName: snapshot.packageName,
    versionCode: snapshot.versionCode,
    certificateSha256: snapshot.certificateSha256,
    partitionAlias: snapshot.partitionAlias,
    drafts: snapshot.drafts.map((draft) => ({
      id: draft.id,
      revision: draft.revision,
      textSha256: draft.textSha256,
      slots: draft.slots.map((s) => ({
        localFileId: s.localFileId,
        bytes: s.bytes,
        sha256: s.sha256,
      })),
      pendingKeys: [...draft.pendingKeys],
    })),
  }
}

export function buildUpgradeScenario(
  seed: string,
  [page1, page2, page3]: [SyntheticMediaAsset, SyntheticMediaAsset, SyntheticMediaAsset],
  accompanyingNote: SyntheticMediaAsset,
  finalizeSteps: (drafts: readonly Omit<WriteStep, 'sequence'>[]) => readonly WriteStep[],
): DeviceAc39Criteria {
  // --- AC39: Offline in-place upgrade snapshots (valid before/after + 5 schema-valid negative variants) ---
  const validCertSha = sha256Hex(`${seed}:ac39:signing-certificate:debug-v1`)
  const wrongCertSha = sha256Hex(`${seed}:ac39:signing-certificate:mismatch-v2`)

  const pendingKeyCreate = deterministicUuidV4(seed, 'ac39:pending:create')
  const pendingKeyPut1 = deterministicUuidV4(seed, 'ac39:pending:put-slot-1')
  const pendingKeyPut2 = deterministicUuidV4(seed, 'ac39:pending:put-slot-2')
  const pendingKeyPut3 = deterministicUuidV4(seed, 'ac39:pending:put-slot-3')
  const pendingKeyConflict = deterministicUuidV4(seed, 'ac39:pending:conflict-retry')

  const validBefore: DeviceSnapshot = {
    format: 'device-snapshot/1',
    packageName: DEBUG_PACKAGE_NAME,
    versionCode: 1,
    certificateSha256: validCertSha,
    partitionAlias: 'test-jia',
    drafts: [
      {
        id: 'draft-synced-01',
        revision: 2,
        textSha256: sha256Hex(`${seed}:ac39:draft-synced-text`),
        // A separate saved copy of page 1, with its own immutable slot.
        slots: [{ localFileId: deterministicUuidV4(seed, 'ac39:synced-page'), bytes: page1.bytes, sha256: page1.sha256 }],
        pendingKeys: [],
      },
      {
        id: 'draft-pending-02',
        revision: 1,
        textSha256: accompanyingNote.sha256,
        slots: [
          { localFileId: page1.localFileId, bytes: page1.bytes, sha256: page1.sha256 },
          { localFileId: page2.localFileId, bytes: page2.bytes, sha256: page2.sha256 },
          { localFileId: page3.localFileId, bytes: page3.bytes, sha256: page3.sha256 },
        ],
        pendingKeys: [pendingKeyCreate, pendingKeyPut1, pendingKeyPut2, pendingKeyPut3],
      },
      {
        id: 'draft-conflict-03',
        revision: 3,
        textSha256: sha256Hex(`${seed}:ac39:draft-conflict-text`),
        slots: [],
        // The v3 draft is queued separately. The unresolved edit belongs
        // to the desktop note already delivered from v2.
        pendingKeys: [pendingKeyConflict],
      },
      {
        id: 'draft-history-04',
        revision: 4,
        textSha256: sha256Hex(`${seed}:ac39:draft-history-text`),
        slots: [],
        pendingKeys: [],
      },
    ],
  }

  const validAfter = cloneSnapshot({
    ...validBefore,
    versionCode: 2,
  })

  const negativeWrongCertAfter = cloneSnapshot({
    ...validAfter,
    certificateSha256: wrongCertSha,
  })

  const negativeSameVersionAfter = cloneSnapshot({
    ...validAfter,
    versionCode: 1,
  })

  const negativeDroppedPendingKeyAfter = cloneSnapshot(validAfter)
  const droppedPendingDraft = negativeDroppedPendingKeyAfter.drafts[1]
  if (droppedPendingDraft !== undefined) {
    droppedPendingDraft.pendingKeys = droppedPendingDraft.pendingKeys.slice(0, -1)
  }

  const negativeTamperedByteAfter = cloneSnapshot(validAfter)
  const tamperedDraft = negativeTamperedByteAfter.drafts[1]
  const tamperedSlot = tamperedDraft?.slots[1]
  if (tamperedSlot !== undefined) {
    const flipped = new Uint8Array(page2.content)
    const lastIdx = flipped.byteLength - 1
    flipped[lastIdx] = (flipped[lastIdx] ?? 0) ^ 0x01
    tamperedSlot.sha256 = sha256Hex(flipped)
  }

  const negativeReorderedSlotsAfter = cloneSnapshot(validAfter)
  const reorderedDraft = negativeReorderedSlotsAfter.drafts[1]
  if (reorderedDraft !== undefined) {
    const s0 = reorderedDraft.slots[0]
    const s1 = reorderedDraft.slots[1]
    const s2 = reorderedDraft.slots[2]
    if (s0 !== undefined && s1 !== undefined && s2 !== undefined) {
      reorderedDraft.slots = [s1, s0, s2]
    }
  }

  const ac39Steps = finalizeSteps([
    {
      stepId: 'ac39-01-prepare-v1-state',
      phase: 'ac39-before-upgrade',
      acRefs: ['AC39'],
      actor: 'jia',
      device: 'jia-mobile',
      contract: 'K7',
      action: 'prepare_v1_synced_pending_conflict_history',
      method: 'DEVICE',
      endpoint: 'device://upgrade/prepare-v1',
      networkState: 'online',
      payload: {
        packageName: DEBUG_PACKAGE_NAME,
        versionCode: 1,
        partitionAlias: 'test-jia',
        draftIds: ['draft-synced-01', 'draft-pending-02', 'draft-conflict-03', 'draft-history-04'],
      },
      mediaAssetIds: [page1.assetId, page2.assetId, page3.assetId, accompanyingNote.assetId],
      note: 'Send a photo note, create version history and leave a confirmed note with an unresolved body conflict.',
    },
    {
      stepId: 'ac39-02-export-before-snapshot',
      phase: 'ac39-before-upgrade',
      acRefs: ['AC39'],
      actor: 'jia',
      device: 'jia-mobile',
      contract: 'K7',
      action: 'export_device_snapshot_before',
      method: 'DEVICE',
      endpoint: 'device://snapshot/before',
      networkState: 'offline',
      payload: { format: 'device-snapshot/1', versionCode: 1 },
      note: 'Offline, save and enqueue a separate photo draft. Capture the snapshot and independent observations.',
    },
    {
      stepId: 'ac39-03-offline-in-place-upgrade-v2',
      phase: 'ac39-upgrade-v2',
      acRefs: ['AC39'],
      actor: 'jia',
      device: 'jia-mobile',
      contract: 'K7',
      action: 'install_higher_version_in_place',
      method: 'DEVICE',
      endpoint: 'device://apk/in-place-upgrade',
      networkState: 'offline',
      payload: {
        packageName: DEBUG_PACKAGE_NAME,
        fromVersionCode: 1,
        toVersionCode: 2,
        installMode: 'in_place_overwrite',
      },
      note: 'Install versionCode 2 with identical signing certificate directly over versionCode 1 while offline.',
    },
    {
      stepId: 'ac39-04-export-after-snapshot',
      phase: 'ac39-upgrade-v2',
      acRefs: ['AC39'],
      actor: 'jia',
      device: 'jia-mobile',
      contract: 'K7',
      action: 'export_device_snapshot_after',
      method: 'DEVICE',
      endpoint: 'device://snapshot/after',
      networkState: 'offline',
      payload: { format: 'device-snapshot/1', versionCode: 2 },
      note: 'Reopen offline, reread the original photos, receipts, pending versions, history and conflict alongside a fresh snapshot.',
    },
    {
      stepId: 'ac39-05-reconnect-sync-delta-only',
      phase: 'ac39-post-upgrade',
      acRefs: ['AC39'],
      actor: 'jia',
      device: 'jia-mobile',
      contract: 'K2',
      action: 'reconnect_flush_pending_keys_only',
      method: 'DEVICE',
      endpoint: 'device://outbox/flush-after-upgrade',
      networkState: 'reconnect',
      payload: {
        pendingKeys: [
          pendingKeyCreate,
          pendingKeyPut1,
          pendingKeyPut2,
          pendingKeyPut3,
          pendingKeyConflict,
        ],
      },
      note: 'Reconnect network after upgrade to upload only remaining pending outbox items.',
    },
    {
      stepId: 'ac39-06-wrong-cert-install-probe',
      phase: 'ac39-negative-probes',
      acRefs: ['AC39'],
      actor: 'jia',
      device: 'jia-mobile',
      contract: 'K7',
      action: 'attempt_wrong_certificate_upgrade',
      method: 'DEVICE',
      endpoint: 'device://apk/wrong-cert-upgrade',
      networkState: 'offline',
      payload: {
        packageName: DEBUG_PACKAGE_NAME,
        versionCode: 2,
        certificateSha256: wrongCertSha,
      },
      note: 'Attempt overwrite install signed with a mismatched certificate.',
    },
    {
      stepId: 'ac39-07-low-storage-migration-interrupt',
      phase: 'ac39-negative-probes',
      acRefs: ['AC39'],
      actor: 'jia',
      device: 'jia-mobile',
      contract: 'K7',
      action: 'simulate_low_storage_migration_interrupt',
      method: 'DEVICE',
      endpoint: 'device://migration/low-storage-interrupt',
      networkState: 'offline',
      payload: {
        fromVersionCode: 1,
        toVersionCode: 2,
        faultMode: 'low_storage_interrupt_and_rollback',
      },
      note: 'Simulate low-storage interruption during local DB migration and verify v1 copy recovery.',
    },
  ])

  return {
    scenarioId: 'device-ac39',
    packageName: DEBUG_PACKAGE_NAME,
    uninstallReinstallForbidden: true,
    validBefore,
    validAfter,
    negativeWrongCertAfter,
    negativeSameVersionAfter,
    negativeDroppedPendingKeyAfter,
    negativeTamperedByteAfter,
    negativeReorderedSlotsAfter,
    writeSteps: ac39Steps,
  }
}
