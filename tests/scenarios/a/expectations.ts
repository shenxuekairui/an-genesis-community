import { buildPrd91Corpus } from './prd91-corpus.ts'
import {
  buildAc06TwoProjectsScript,
  buildDeviceCriteriaBundle,
  buildShortestFirstPathScript,
} from './scripts.ts'
import { deterministicUuidV4, sha256Hex, validatePngStructure } from './synthetic-media.ts'
import type { Ac39Evidence } from './ac39-evidence.ts'
import {
  DEFAULT_G02_SEED,
  G02_MANIFEST_FORMAT,
  type BehavioralScript,
  type CrossAccountProbeExpectation,
  type DeviceCriteriaBundle,
  type DeviceExpectationManifest,
  type ObservedDeviceRun,
  type ObservedPathRun,
  type ObservedPrd91Run,
  type OfflineExpectationManifest,
  type PathExpectationManifest,
  type Prd91ExpectationManifest,
  type SyntheticMediaAsset,
} from './types.ts'

const CROSS_ACCOUNT_GET_ENDPOINT_PATTERN =
  /^\/api\/v1\/(sources|records|files|exports|workflows|trace)\//

function extractManagedDigests(script: BehavioralScript): readonly {
  assetId: string
  filename: string
  bytes: number
  sha256: string
}[] {
  return script.mediaAssets
    .filter((asset) => asset.k2CreateSource.kind === 'managed')
    .map((asset) => ({
      assetId: asset.assetId,
      filename: asset.filename,
      bytes: asset.bytes,
      sha256: asset.sha256,
    }))
}

function extractCrossAccountProbes(
  script: BehavioralScript,
  seed: string,
): readonly CrossAccountProbeExpectation[] {
  const fromSteps: CrossAccountProbeExpectation[] = []
  for (const step of script.writeSteps) {
    if (step.actor !== 'yi') {
      continue
    }
    const isDirectGetProbe =
      step.method === 'GET' && CROSS_ACCOUNT_GET_ENDPOINT_PATTERN.test(step.endpoint)
    const isSearchProbe = step.method === 'POST' && step.endpoint === '/api/v1/search'
    if (!isDirectGetProbe && !isSearchProbe) {
      continue
    }

    const rawProbeId = step.payload?.['probeId']
    const probeId =
      typeof rawProbeId === 'string' && rawProbeId.trim().length > 0
        ? rawProbeId
        : step.stepId

    const rawResourceAlias = step.payload?.['resourceAlias']
    const resourceAlias =
      typeof rawResourceAlias === 'string' && rawResourceAlias.trim().length > 0
        ? rawResourceAlias
        : step.endpoint

    fromSteps.push({
      probeId,
      endpoint: step.endpoint,
      resourceAlias,
      requireJiaPositiveControl: true,
      expectedJiaControlStatus: 200,
      expectedHttpStatus: isSearchProbe ? 200 : 404,
      expectedResultCount: 0,
      expectedBytesLeaked: 0,
    })
  }

  if (fromSteps.length > 0) {
    return fromSteps
  }

  const tagPrefix = script.scenarioId
  const sourceId = deterministicUuidV4(seed, `${tagPrefix}-probe-source`)
  const recordId = deterministicUuidV4(seed, `${tagPrefix}-probe-record`)
  const fileId = deterministicUuidV4(seed, `${tagPrefix}-probe-file`)
  const exportId = deterministicUuidV4(seed, `${tagPrefix}-probe-export`)

  return [
    {
      probeId: `${tagPrefix}-yi-probe-source`,
      endpoint: `/api/v1/sources/${sourceId}`,
      resourceAlias: `source:${tagPrefix}`,
      requireJiaPositiveControl: true,
      expectedJiaControlStatus: 200,
      expectedHttpStatus: 404,
      expectedResultCount: 0,
      expectedBytesLeaked: 0,
    },
    {
      probeId: `${tagPrefix}-yi-probe-search`,
      endpoint: '/api/v1/search',
      resourceAlias: `source:${tagPrefix}`,
      requireJiaPositiveControl: true,
      expectedJiaControlStatus: 200,
      expectedHttpStatus: 200,
      expectedResultCount: 0,
      expectedBytesLeaked: 0,
    },
    {
      probeId: `${tagPrefix}-yi-probe-record`,
      endpoint: `/api/v1/records/${recordId}`,
      resourceAlias: `record:${tagPrefix}`,
      requireJiaPositiveControl: true,
      expectedJiaControlStatus: 200,
      expectedHttpStatus: 404,
      expectedResultCount: 0,
      expectedBytesLeaked: 0,
    },
    {
      probeId: `${tagPrefix}-yi-probe-file-content`,
      endpoint: `/api/v1/files/${fileId}/content`,
      resourceAlias: `file:${tagPrefix}`,
      requireJiaPositiveControl: true,
      expectedJiaControlStatus: 200,
      expectedHttpStatus: 404,
      expectedResultCount: 0,
      expectedBytesLeaked: 0,
    },
    {
      probeId: `${tagPrefix}-yi-probe-file-thumbnail`,
      endpoint: `/api/v1/files/${fileId}/thumbnail`,
      resourceAlias: `file:${tagPrefix}:thumbnail`,
      requireJiaPositiveControl: true,
      expectedJiaControlStatus: 200,
      expectedHttpStatus: 404,
      expectedResultCount: 0,
      expectedBytesLeaked: 0,
    },
    {
      probeId: `${tagPrefix}-yi-probe-export-download`,
      endpoint: `/api/v1/exports/${exportId}/download`,
      resourceAlias: `export:${tagPrefix}`,
      requireJiaPositiveControl: true,
      expectedJiaControlStatus: 200,
      expectedHttpStatus: 404,
      expectedResultCount: 0,
      expectedBytesLeaked: 0,
    },
  ]
}

function deriveAc35SlotCount(bundle: DeviceCriteriaBundle): number {
  for (const step of bundle.ac35.writeSteps) {
    if (step.method === 'POST' && step.endpoint === '/api/v1/sources') {
      const files = step.payload?.['files']
      if (Array.isArray(files) && files.length > 0) {
        return files.length
      }
      if (step.mediaAssetIds && step.mediaAssetIds.length > 0) {
        return step.mediaAssetIds.length
      }
    }
  }
  return bundle.ac34.notebookPages.length
}

export function buildOfflineExpectationManifest(
  seed: string = DEFAULT_G02_SEED,
): OfflineExpectationManifest {
  const shortestScript: BehavioralScript = buildShortestFirstPathScript(seed)
  const ac06Script: BehavioralScript = buildAc06TwoProjectsScript(seed)
  const prd91Corpus = buildPrd91Corpus(seed)
  const deviceBundle: DeviceCriteriaBundle = buildDeviceCriteriaBundle(seed)

  const shortestPath: PathExpectationManifest = {
    scenarioId: 'shortest-first-path',
    expectedTotalItems: 3,
    expectedDistinctRunCount: 2,
    expectedDiscussionCount: 1,
    expectedAppointmentCount: 0,
    expectedProjectCount: 1,
    expectedSourceCount: 2,
    expectedManagedFileCount: 1,
    expectedExternalFileCount: 0,
    expectedManagedDigests: extractManagedDigests(shortestScript),
    expectedAllItemsTraceToSource: true,
    expectedRemainderFragmentPreserved: false,
    expectedAiNetworkCallCount: 0,
    expectedExportSelectedItemCount: 3,
    expectedExportReadableOffline: true,
    expectedCrossAccountProbes: extractCrossAccountProbes(shortestScript, seed),
    expectedSaveStatesObserved: ['unsaved', 'local', 'syncing', 'synced'],
  }

  const ac06Path: PathExpectationManifest = {
    scenarioId: 'ac06-two-projects-four-items',
    expectedTotalItems: 4,
    expectedDistinctRunCount: 2,
    expectedDiscussionCount: 1,
    expectedAppointmentCount: 1,
    expectedProjectCount: 2,
    expectedSourceCount: 1,
    expectedManagedFileCount: 1,
    expectedExternalFileCount: 0,
    expectedManagedDigests: extractManagedDigests(ac06Script),
    expectedAllItemsTraceToSource: true,
    expectedRemainderFragmentPreserved: true,
    expectedAiNetworkCallCount: 0,
    expectedExportSelectedItemCount: 4,
    expectedExportReadableOffline: true,
    expectedCrossAccountProbes: extractCrossAccountProbes(ac06Script, seed),
    expectedSaveStatesObserved: ['unsaved', 'local', 'syncing', 'synced'],
  }

  const [m1Img, m1Log] = prd91Corpus.managedAttachments

  const prd91: Prd91ExpectationManifest = {
    scenarioId: 'prd91-malic-acid-screening',
    asOf: '2026-12-23',
    expectedElectrolysisRunCount: 3,
    expectedExpandedRunCountWithPrep: 4,
    expectedNextDayReturnCount: 1,
    expectedE018OccurredOn: '2026-12-22',
    expectedNextDayReturnDate: '2026-12-23',
    expectedBubbleObservationRunIds: ['E-018'],
    expectedUnrecordedBubbleRunIds: ['E-017', 'E-019'],
    expectedDisputeExcludedBeforeS5: true,
    expectedConfirmedPotentialAfterS5: '-1.40',
    expectedRetainedSourcesAfterS5: ['S2', 'S4', 'S5'],
    expectedStirringRole: 'planned',
    expectedStirringCountsAsRun: false,
    expectedExternalOnlyFileIds: ['F1', 'F2'],
    expectedManagedAttachmentIds: ['M1-IMG', 'M1-LOG'],
    expectedManagedDigests: [
      { id: m1Img.id, bytes: m1Img.bytes, sha256: m1Img.sha256 },
      { id: m1Log.id, bytes: m1Log.bytes, sha256: m1Log.sha256 },
    ],
    expectedYieldValues: {
      'E-017': null,
      'E-018': null,
      'E-019': null,
    },
    expectedCanRankYield: false,
    expectedAiNetworkCallCount: 0,
  }

  const device: DeviceExpectationManifest = {
    scenarioId: 'device-ac34-ac35-ac39',
    ac34ExpectedSlotOrder: [...deviceBundle.ac34.expectedSlotOrder],
    ac34ExpectedDigests: deviceBundle.ac34.notebookPages.map((page: SyntheticMediaAsset) => ({
      assetId: page.assetId,
      filename: page.filename,
      bytes: page.bytes,
      sha256: page.sha256,
    })),
    ac34RejectThumbnailAsOriginal: true,
    ac34RequiredReportFields: [...deviceBundle.ac34.requiredReportFields],
    ac34ForbiddenReportFields: [...deviceBundle.ac34.forbiddenReportFields],
    ac35ExpectedSourceCount: 1,
    ac35ExpectedSlotCount: deriveAc35SlotCount(deviceBundle),
    ac35ExpectedTargetLinkCount: 1,
    ac35ExpectedReusedKeyStatus: deviceBundle.ac35.reusedKeyConflictStatus,
    ac35ExpectedReusedKeyCode: deviceBundle.ac35.reusedKeyConflictCode,
    ac35PartialNeverSynced: true,
    ac35ExpectedRateLimitStatus: deviceBundle.ac35.rateLimitStatus,
    ac35ExpectedRateLimitCode: deviceBundle.ac35.rateLimitCode,
    ac39ExpectedVersionIncrement: true,
    ac39ExpectedSameCertificate: true,
    ac39ExpectedPendingKeysPreservedOffline: true,
    ac39UninstallReinstallForbidden: true,
    ac39RequireSyncedDraft: true,
    ac39RequirePendingDraft: true,
    ac39RequirePhotoSlots: true,
    ac39RequireMultiRevisionHistory: true,
    ac39RequireUnresolvedConflict: true,
  }

  return {
    format: G02_MANIFEST_FORMAT,
    seed,
    aiEnabled: false,
    shortestPath,
    ac06Path,
    prd91,
    device,
  }
}

export function buildGoldenShortestObservation(
  seed: string = DEFAULT_G02_SEED,
): ObservedPathRun {
  const manifest = buildOfflineExpectationManifest(seed)
  const expected = manifest.shortestPath
  const projectAlpha = deterministicUuidV4(seed, 'shortest-project-alpha')
  const run1 = deterministicUuidV4(seed, 'shortest-run-1')
  const run2 = deterministicUuidV4(seed, 'shortest-run-2')

  return {
    scenarioId: 'shortest-first-path',
    items: [
      {
        id: deterministicUuidV4(seed, 'shortest-item-exp-1'),
        kind: 'experiment',
        projectId: projectAlpha,
        executionStatus: 'ended',
        runId: run1,
        tracesToOriginalSource: true,
      },
      {
        id: deterministicUuidV4(seed, 'shortest-item-exp-2'),
        kind: 'experiment',
        projectId: projectAlpha,
        executionStatus: 'ended',
        runId: run2,
        tracesToOriginalSource: true,
      },
      {
        id: deterministicUuidV4(seed, 'shortest-item-disc-1'),
        kind: 'discussion',
        projectId: projectAlpha,
        runId: null,
        tracesToOriginalSource: true,
      },
    ],
    reportedDistinctRunCount: 2,
    projectIds: [projectAlpha],
    sourceCount: expected.expectedSourceCount,
    managedFiles: expected.expectedManagedDigests.map((digest) => ({
      id: digest.assetId,
      filename: digest.filename,
      bytes: digest.bytes,
      sha256: digest.sha256,
      isThumbnail: false,
      availability: 'managed_stored',
    })),
    externalFileIds: [],
    remainderFragmentPreserved: true,
    aiNetworkCallCount: 0,
    outboundHosts: ['127.0.0.1'],
    exportSelectedItemCount: expected.expectedExportSelectedItemCount,
    exportMarkdownText: [
      '# 首次手工过程导出（无 AI）',
      '',
      '## 步骤',
      '1. 实验运行 1（已结束）',
      '2. 实验运行 2（已结束）',
      '3. 讨论记录（不计入运行次数）',
      '',
      '## 依据',
      '- 全部 3 条事项均关联同一份离线拍照托管原件。',
      '',
      '## 待办',
      '- 待补充后续样品检测数据。',
    ].join('\n'),
    crossAccountProbes: expected.expectedCrossAccountProbes.map((probe) => {
      const isBinaryDownload =
        probe.endpoint.endsWith('/content') ||
        probe.endpoint.endsWith('/thumbnail') ||
        probe.endpoint.endsWith('/download')
      return {
        probeId: probe.probeId,
        httpStatus: probe.expectedHttpStatus,
        resultCount: 0,
        bytesLeaked: 0,
        cacheHit: false,
        jiaPositiveControl: {
          httpStatus: probe.expectedJiaControlStatus,
          resultCount: 1,
          ...(isBinaryDownload ? { bytesRead: 256 } : {}),
          matchedResourceAlias: probe.resourceAlias,
        },
      }
    }),
    saveStatesObserved: [...expected.expectedSaveStatesObserved],
  }
}

export function buildGoldenAc06Observation(
  seed: string = DEFAULT_G02_SEED,
): ObservedPathRun {
  const manifest = buildOfflineExpectationManifest(seed)
  const expected = manifest.ac06Path
  const projectAlpha = deterministicUuidV4(seed, 'ac06-project-alpha')
  const projectBeta = deterministicUuidV4(seed, 'ac06-project-beta')
  const run1 = deterministicUuidV4(seed, 'ac06-run-1')
  const run2 = deterministicUuidV4(seed, 'ac06-run-2')

  return {
    scenarioId: 'ac06-two-projects-four-items',
    items: [
      {
        id: deterministicUuidV4(seed, 'ac06-item-exp-1'),
        kind: 'experiment',
        projectId: projectAlpha,
        executionStatus: 'ended',
        runId: run1,
        tracesToOriginalSource: true,
      },
      {
        id: deterministicUuidV4(seed, 'ac06-item-exp-2'),
        kind: 'experiment',
        projectId: projectBeta,
        executionStatus: 'ended',
        runId: run2,
        tracesToOriginalSource: true,
      },
      {
        id: deterministicUuidV4(seed, 'ac06-item-appt-1'),
        kind: 'todo',
        semanticTag: 'appointment',
        projectId: projectBeta,
        executionStatus: 'planned',
        runId: null,
        tracesToOriginalSource: true,
      },
      {
        id: deterministicUuidV4(seed, 'ac06-item-disc-1'),
        kind: 'discussion',
        projectId: projectAlpha,
        runId: null,
        tracesToOriginalSource: true,
      },
    ],
    reportedDistinctRunCount: 2,
    projectIds: [projectAlpha, projectBeta],
    sourceCount: expected.expectedSourceCount,
    managedFiles: expected.expectedManagedDigests.map((digest) => ({
      id: digest.assetId,
      filename: digest.filename,
      bytes: digest.bytes,
      sha256: digest.sha256,
      isThumbnail: false,
      availability: 'managed_stored',
    })),
    externalFileIds: [],
    remainderFragmentPreserved: true,
    aiNetworkCallCount: 0,
    outboundHosts: ['127.0.0.1'],
    exportSelectedItemCount: expected.expectedExportSelectedItemCount,
    exportMarkdownText: [
      '# AC06 双课题四事项过程导出（无 AI）',
      '',
      '## 步骤',
      '1. 课题甲实验运行 1（已结束）',
      '2. 课题乙实验运行 2（已结束）',
      '3. 讨论记录（不计入运行次数）',
      '4. 设备预约事项（不计入运行次数）',
      '',
      '## 依据',
      '- 拆合撤销后 4 条事项均完整回溯原图，未处理余段无丢失。',
      '',
      '## 待办',
      '- 按预约时间前往机时复核并处理余段记录。',
    ].join('\n'),
    crossAccountProbes: expected.expectedCrossAccountProbes.map((probe) => {
      const isBinaryDownload =
        probe.endpoint.endsWith('/content') ||
        probe.endpoint.endsWith('/thumbnail') ||
        probe.endpoint.endsWith('/download')
      return {
        probeId: probe.probeId,
        httpStatus: probe.expectedHttpStatus,
        resultCount: 0,
        bytesLeaked: 0,
        cacheHit: false,
        jiaPositiveControl: {
          httpStatus: probe.expectedJiaControlStatus,
          resultCount: 1,
          ...(isBinaryDownload ? { bytesRead: 256 } : {}),
          matchedResourceAlias: probe.resourceAlias,
        },
      }
    }),
    saveStatesObserved: [...expected.expectedSaveStatesObserved],
  }
}

export function buildGoldenPrd91Observation(
  seed: string = DEFAULT_G02_SEED,
): ObservedPrd91Run {
  const corpus = buildPrd91Corpus(seed)
  const [f1, f2] = corpus.externalFiles
  const [m1Img, m1Log] = corpus.managedAttachments

  return {
    asOf: '2026-12-23',
    electrolysisRunIds: ['E-017', 'E-018', 'E-019'],
    preparationRunIds: ['P-06'],
    reportedElectrolysisRunCount: 3,
    reportedExpandedRunCount: 4,
    nextDayReturnCount: 1,
    e018OccurredOn: '2026-12-22',
    nextDayReturnDate: '2026-12-23',
    bubbleObservationByRun: {
      'E-017': null,
      'E-018': '中途观察到气泡',
      'E-019': null,
    },
    bPotentialBeforeS5: {
      status: 'disputed',
      includedInMeasuredComparison: false,
    },
    bPotentialAfterS5: {
      status: 'confirmed',
      selectedValue: '-1.40',
      retainedSourceIds: ['S2', 'S4', 'S5'],
    },
    stirringSuggestion: {
      role: 'planned',
      executionStatus: 'planned',
      countedAsRun: false,
    },
    files: [
      {
        id: f1.id,
        locator: f1.locator,
        included: false,
        availability: 'external_reference_only',
      },
      {
        id: f2.id,
        locator: f2.locator,
        included: false,
        availability: 'external_reference_only',
      },
      {
        id: m1Img.id,
        included: true,
        availability: 'managed_stored',
        bytes: m1Img.bytes,
        sha256: m1Img.sha256,
      },
      {
        id: m1Log.id,
        included: true,
        availability: 'managed_stored',
        bytes: m1Log.bytes,
        sha256: m1Log.sha256,
      },
    ],
    yieldByRun: {
      'E-017': null,
      'E-018': null,
      'E-019': null,
    },
    canRankYield: false,
    yieldRanking: null,
    aiNetworkCallCount: 0,
    outboundHosts: ['127.0.0.1'],
  }
}

// Synthetic witnesses only. Never infer field observations from a device-snapshot/1.
function goldenUpgradeEvidence(seed: string, bundle: DeviceCriteriaBundle, versionCode: number): Ac39Evidence {
  const hash = (value: string) => sha256Hex(seed + ':ac39:' + value)
  const draft = (draftId: string, revision: number, textSha256: string) => ({ draftId, revision, textSha256 })
  const synced = draft('draft-synced-01', 2, hash('draft-synced-text'))
  const queued = draft('draft-pending-02', 1, sha256Hex(bundle.ac34.accompanyingNote.content))
  const edited = draft('draft-conflict-03', 3, hash('draft-conflict-text'))
  const deliveredVersion = draft(edited.draftId, 2, hash('body:' + edited.draftId + ':1'))
  const history = draft('draft-history-04', 4, hash('draft-history-text'))
  const photo = (owner: typeof synced, asset: SyntheticMediaAsset, localFileId: string) => {
    const image = validatePngStructure(asset.content)
    if (!image.ok) throw new Error('Invalid synthetic AC39 photo')
    return {
      draftId: owner.draftId, revision: owner.revision, localFileId, bytes: asset.content.byteLength,
      sha256: sha256Hex(asset.content), original: true as const, decodedMediaType: 'image/png' as const,
      width: image.width, height: image.height,
    }
  }
  const pages = bundle.ac34.notebookPages
  return {
    versionCode, partitionAlias: 'test-jia',
    receipts: [synced, deliveredVersion].map(row => ({
      ...row, state: 'confirmed', recordSha256: hash('record:' + row.draftId),
      receiptSha256: hash('receipt:' + row.draftId),
    })),
    pending: ['create', 'put-slot-1', 'put-slot-2', 'put-slot-3', 'conflict-retry'].map(action => ({
      ...(action === 'conflict-retry' ? edited : queued),
      keySha256: sha256Hex(deterministicUuidV4(seed, 'ac39:pending:' + action)),
    })),
    photos: [
      photo(synced, pages[0]!, deterministicUuidV4(seed, 'ac39:synced-page')),
      ...pages.map(page => photo(queued, page, page.localFileId)),
    ],
    histories: [synced, edited, history].map(row => ({
      draftId: row.draftId,
      versions: Array.from({ length: row.revision }, (_, i) => ({
        revision: i + 1,
        textSha256: i + 1 === row.revision ? row.textSha256 : hash('body:' + row.draftId + ':' + i),
        entrySha256: hash('entry:' + row.draftId + ':' + i),
      })),
    })),
    conflict: {
      draftId: edited.draftId, revision: deliveredVersion.revision, recordSha256: hash('record:' + edited.draftId),
      state: 'conflict', baseVersion: 1, baseRevisionSha256: hash('base'),
      currentVersion: 2, currentRevisionSha256: hash('competing-edit'),
      localBodySha256: hash('local-input'), editSha256: hash('unresolved-command'),
    },
  }
}

export function buildGoldenDeviceObservation(
  seed: string = DEFAULT_G02_SEED,
): ObservedDeviceRun {
  const deviceBundle: DeviceCriteriaBundle = buildDeviceCriteriaBundle(seed)
  const manifest = buildOfflineExpectationManifest(seed)

  return {
    ac34: {
      slotOrder: [...deviceBundle.ac34.expectedSlotOrder],
      downloadedFiles: deviceBundle.ac34.notebookPages.map((page: SyntheticMediaAsset) => ({
        id: page.assetId,
        filename: page.filename,
        bytes: page.bytes,
        sha256: page.sha256,
        isThumbnail: false,
        availability: 'managed_stored',
      })),
      reportKeysPresent: [...deviceBundle.ac34.requiredReportFields],
      offlineReopenIntact: true,
    },
    ac35: {
      sourceCountAfter3Retries: manifest.device.ac35ExpectedSourceCount,
      slotCountAfter3Retries: manifest.device.ac35ExpectedSlotCount,
      targetLinkCountAfter3Retries: manifest.device.ac35ExpectedTargetLinkCount,
      reusedKeyDifferentBodyStatus: manifest.device.ac35ExpectedReusedKeyStatus,
      reusedKeyDifferentBodyCode: manifest.device.ac35ExpectedReusedKeyCode,
      partialReportedAsSynced: false,
      rateLimitObservedStatus: manifest.device.ac35ExpectedRateLimitStatus,
      rateLimitObservedCode: manifest.device.ac35ExpectedRateLimitCode,
    },
    ac39: {
      before: deviceBundle.ac39.validBefore,
      after: deviceBundle.ac39.validAfter,
      beforeEvidence: goldenUpgradeEvidence(seed, deviceBundle, 1),
      afterEvidence: goldenUpgradeEvidence(seed, deviceBundle, 2),
      usedUninstallReinstall: false,
    },
  }
}
