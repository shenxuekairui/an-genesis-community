import { createHash } from 'node:crypto'
import { Ajv } from 'ajv'
import { describe, expect, it } from 'vitest'
import { createSource, session } from '../../../contracts/core.ts'
import { deviceSnapshot } from '../../../contracts/device-snapshot.ts'
import {
  DEFAULT_G02_SEED,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_PROMPT_BYTES,
  FORBIDDEN_AI_PATH_MARKERS,
  G02_MANIFEST_FORMAT,
  assertWriteStepsFreeOfExpectations,
  buildAc06TwoProjectsScript,
  buildDeviceCriteriaBundle,
  buildDualAccounts,
  buildGoldenAc06Observation,
  buildGoldenDeviceObservation,
  buildGoldenPrd91Observation,
  buildGoldenShortestObservation,
  buildNegativeMutationSuite,
  buildOfflineExpectationManifest,
  buildPrd91Corpus,
  buildShortestFirstPathScript,
  buildStageAEdgeCasesScript,
  evaluateDeviceObservation,
  evaluatePathObservation,
  evaluatePrd91Observation,
  isAllowedLoopbackHost,
  runNegativeMutationSuite,
  validatePngStructure,
  type SyntheticMediaAsset,
  type ViolationCode,
  type WriteStep,
} from './index.ts'

function independentSha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

function collectScenarioBundle(seed: string) {
  const shortest = buildShortestFirstPathScript(seed)
  const ac06 = buildAc06TwoProjectsScript(seed)
  const edgeCases = buildStageAEdgeCasesScript(seed)
  const device = buildDeviceCriteriaBundle(seed)
  const prd91 = buildPrd91Corpus(seed)
  const manifest = buildOfflineExpectationManifest(seed)

  const allMediaAssets: readonly SyntheticMediaAsset[] = [
    ...shortest.mediaAssets,
    ...ac06.mediaAssets,
    ...edgeCases.mediaAssets,
    ...device.ac34.notebookPages,
    device.ac34.accompanyingNote,
    ...prd91.mediaAssets,
  ]

  const allPngAssets: readonly SyntheticMediaAsset[] = allMediaAssets.filter(
    (asset) => asset.kind === 'png',
  )

  return {
    shortest,
    ac06,
    edgeCases,
    device,
    prd91,
    manifest,
    allMediaAssets,
    allPngAssets,
  }
}

const CORE_PNG_ASSET_IDS = [
  'notebook-shortest-p1',
  'notebook-ac06-two-projects',
  'prd91-s2-page34',
  'notebook-ac34-page1',
  'notebook-ac34-page2',
  'notebook-ac34-page3',
] as const

const ALL_VIOLATION_CODES: readonly ViolationCode[] = [
  'ITEM_COUNT_MISMATCH',
  'DISTINCT_RUN_COUNT_MISMATCH',
  'APPOINTMENT_MISCLASSIFIED_AS_RUN',
  'PROJECT_COUNT_MISMATCH',
  'SOURCE_COUNT_MISMATCH',
  'SOURCE_TRACEBACK_MISSING',
  'REMAINDER_FRAGMENT_LOST',
  'CROSS_ACCOUNT_LEAK',
  'AI_NETWORK_CALL_DETECTED',
  'FILE_DIGEST_OR_BYTES_MISMATCH',
  'THUMBNAIL_SUBSTITUTED_FOR_ORIGINAL',
  'EXTERNAL_FILE_MARKED_AS_MANAGED',
  'MANAGED_ATTACHMENT_MISSING',
  'DISPUTED_VALUE_IN_MEASURED_COMPARISON',
  'THIRD_SOURCE_DROPPED_AFTER_S5',
  'STIRRING_PLAN_COUNTED_AS_RUN',
  'YIELD_NULL_COERCED_OR_RANKED',
  'BUBBLE_OBSERVATION_MISMATCH',
  'NEXT_DAY_RETURN_OR_DATE_MISMATCH',
  'EXPORT_OFFLINE_INCOMPLETE',
  'AC34_FORBIDDEN_FIELD_LEAKED',
  'AC34_REQUIRED_FIELD_MISSING',
  'AC34_SLOT_ORDER_MISMATCH',
  'AC35_DUPLICATE_SOURCE_OR_BAD_STATE',
  'AC39_UPGRADE_INVARIANT_VIOLATED',
  'SAVE_STATE_OBSERVATION_MISSING',
  'WRITE_STEP_CONTAINS_EXPECTATION_ORACLE',
]

describe('1. Determinism & Synthetic PNG Integrity', () => {
  it('yields 100% byte-for-byte identical scripts, media assets, UUIDs, SHA-256s, and JSON manifests for DEFAULT_G02_SEED', () => {
    const run1 = collectScenarioBundle(DEFAULT_G02_SEED)
    const run2 = collectScenarioBundle(DEFAULT_G02_SEED)

    expect(run1.shortest).toEqual(run2.shortest)
    expect(run1.ac06).toEqual(run2.ac06)
    expect(run1.edgeCases).toEqual(run2.edgeCases)
    expect(run1.device).toEqual(run2.device)
    expect(run1.prd91).toEqual(run2.prd91)
    expect(run1.manifest).toEqual(run2.manifest)
    expect(JSON.stringify(run1.manifest)).toBe(JSON.stringify(run2.manifest))

    expect(run1.allMediaAssets.length).toBe(run2.allMediaAssets.length)
    for (let i = 0; i < run1.allMediaAssets.length; i += 1) {
      const a = run1.allMediaAssets[i]
      const b = run2.allMediaAssets[i]
      expect(a).toBeDefined()
      expect(b).toBeDefined()
      if (!a || !b) continue

      expect(a.assetId).toBe(b.assetId)
      expect(a.localFileId).toBe(b.localFileId)
      expect(a.bytes).toBe(b.bytes)
      expect(a.sha256).toBe(b.sha256)
      expect(Buffer.compare(a.content, b.content)).toBe(0)
    }

    const keys1 = run1.shortest.writeSteps.map((s) => s.idempotencyKey)
    const keys2 = run2.shortest.writeSteps.map((s) => s.idempotencyKey)
    expect(keys1).toEqual(keys2)
  })

  it('produces different deterministic digests and UUIDs for an alternate seed while preserving all invariants', () => {
    const altSeed = 'eln-g02-alt-seed-v2'
    const base = collectScenarioBundle(DEFAULT_G02_SEED)
    const alt1 = collectScenarioBundle(altSeed)
    const alt2 = collectScenarioBundle(altSeed)

    // Deterministic for the alternate seed itself
    expect(alt1.shortest).toEqual(alt2.shortest)
    expect(alt1.ac06).toEqual(alt2.ac06)
    expect(alt1.edgeCases).toEqual(alt2.edgeCases)
    expect(alt1.device).toEqual(alt2.device)
    expect(alt1.prd91).toEqual(alt2.prd91)
    expect(JSON.stringify(alt1.manifest)).toBe(JSON.stringify(alt2.manifest))

    // Account UUIDs differ
    const baseAccounts = buildDualAccounts(DEFAULT_G02_SEED)
    const altAccounts = buildDualAccounts(altSeed)
    for (let i = 0; i < baseAccounts.length; i += 1) {
      expect(altAccounts[i]?.session.userId).not.toBe(baseAccounts[i]?.session.userId)
      expect(altAccounts[i]?.session.spaceId).not.toBe(baseAccounts[i]?.session.spaceId)
    }

    // All media asset UUIDs differ, and every PNG has distinct bytes & SHA-256
    for (let i = 0; i < base.allMediaAssets.length; i += 1) {
      const bAsset = base.allMediaAssets[i]
      const aAsset = alt1.allMediaAssets[i]
      expect(bAsset).toBeDefined()
      expect(aAsset).toBeDefined()
      if (!bAsset || !aAsset) continue

      expect(aAsset.localFileId).not.toBe(bAsset.localFileId)
      if (aAsset.kind === 'png') {
        expect(aAsset.sha256).not.toBe(bAsset.sha256)
        expect(Buffer.compare(aAsset.content, bAsset.content)).not.toBe(0)
        const pngCheck = validatePngStructure(aAsset.content)
        expect(pngCheck.ok).toBe(true)
        expect(independentSha256(aAsset.content)).toBe(aAsset.sha256)
      }
    }

    // AC39 certificate digest and pending keys differ
    expect(alt1.device.ac39.validBefore.certificateSha256).not.toBe(
      base.device.ac39.validBefore.certificateSha256,
    )

    // All validation & golden invariants remain valid under alternate seed
    expect(
      evaluatePathObservation(alt1.manifest.shortestPath, buildGoldenShortestObservation(altSeed)),
    ).toEqual({ ok: true, violations: [] })
    expect(
      evaluatePathObservation(alt1.manifest.ac06Path, buildGoldenAc06Observation(altSeed)),
    ).toEqual({ ok: true, violations: [] })
    expect(
      evaluatePrd91Observation(alt1.manifest.prd91, buildGoldenPrd91Observation(altSeed)),
    ).toEqual({ ok: true, violations: [] })
    expect(
      evaluateDeviceObservation(alt1.manifest.device, buildGoldenDeviceObservation(altSeed)),
    ).toEqual({ ok: true, violations: [] })
    expect(runNegativeMutationSuite(altSeed).allCaught).toBe(true)
  })

  it('validates PNG structure, dimensions, byte counts, independent SHA-256, and pairwise distinct digests across all synthetic PNGs', () => {
    const bundle = collectScenarioBundle(DEFAULT_G02_SEED)
    const pngById = new Map(bundle.allPngAssets.map((asset) => [asset.assetId, asset]))

    // Verify the 6 named core PNGs exist and have pairwise distinct SHA-256 digests
    const corePngs: SyntheticMediaAsset[] = []
    for (const id of CORE_PNG_ASSET_IDS) {
      const asset = pngById.get(id)
      expect(asset, `Missing synthetic PNG asset "${id}"`).toBeDefined()
      if (asset) {
        corePngs.push(asset)
      }
    }
    expect(corePngs).toHaveLength(6)
    expect(new Set(corePngs.map((p) => p.sha256)).size).toBe(6)

    // Verify EVERY synthetic PNG across all scripts (including edge-non-ocr-scan)
    expect(bundle.allPngAssets.length).toBeGreaterThanOrEqual(6)
    for (const png of bundle.allPngAssets) {
      expect(png.mediaType).toBe('image/png')
      expect(png.kind).toBe('png')
      expect(png.width).toBeTypeOf('number')
      expect(png.height).toBeTypeOf('number')
      expect(png.bytes).toBe(png.content.byteLength)
      expect(png.bytes).toBeGreaterThan(0)

      const check = validatePngStructure(png.content)
      expect(check.ok, `PNG validation failed for ${png.assetId}`).toBe(true)
      if (check.ok) {
        expect(check.width).toBe(png.width)
        expect(check.height).toBe(png.height)
        expect(check.chunkTypes).toEqual(['IHDR', 'tEXt', 'IDAT', 'IEND'])
      }

      expect(independentSha256(png.content)).toBe(png.sha256)
      expect(png.k2CreateSource.kind).toBe('managed')
      if (png.k2CreateSource.kind === 'managed') {
        expect(png.k2CreateSource.files).toHaveLength(1)
        const fileEntry = png.k2CreateSource.files[0]
        expect(fileEntry).toEqual({
          localFileId: png.localFileId,
          name: png.filename,
          bytes: png.bytes,
          sha256: png.sha256,
          mediaType: 'image/png',
        })
      }
    }

    // All synthetic PNGs across all scripts have pairwise distinct SHA-256 digests
    expect(new Set(bundle.allPngAssets.map((p) => p.sha256)).size).toBe(bundle.allPngAssets.length)

    // Sanity check: flipping a single byte in PNG bytes causes validatePngStructure to fail
    const firstPng = corePngs[0]
    expect(firstPng).toBeDefined()
    if (firstPng) {
      const corrupted = new Uint8Array(firstPng.content)
      const targetIdx = Math.min(20, corrupted.byteLength - 1)
      corrupted[targetIdx] = (corrupted[targetIdx] ?? 0) ^ 0xff
      expect(validatePngStructure(corrupted).ok).toBe(false)
    }
  })

  it('verifies UTF-8 text and CSV synthetic media assets match byte counts and independent SHA-256 digests', () => {
    const bundle = collectScenarioBundle(DEFAULT_G02_SEED)
    const nonPngAssets = bundle.allMediaAssets.filter((asset) => asset.kind !== 'png')
    expect(nonPngAssets.length).toBeGreaterThanOrEqual(5)

    for (const asset of nonPngAssets) {
      expect(asset.bytes).toBe(asset.content.byteLength)
      expect(asset.bytes).toBeGreaterThan(0)
      expect(independentSha256(asset.content)).toBe(asset.sha256)
    }

    const sciAsset = bundle.edgeCases.mediaAssets.find(
      (asset) => asset.assetId === 'edge-scientific-symbols',
    )
    expect(sciAsset).toBeDefined()
    if (sciAsset) {
      const decoded = Buffer.from(sciAsset.content).toString('utf8')
      expect(decoded).toContain('±')
      expect(decoded).toContain('°C')
      expect(decoded).toContain('μL')
      expect(decoded).toContain('−1.40 V')
      expect(decoded).toContain('🧪')
    }

    const prdCsv = bundle.prd91.mediaAssets.find(
      (asset) => asset.assetId === 'prd91-managed-run-log',
    )
    expect(prdCsv).toBeDefined()
    if (prdCsv) {
      const decoded = Buffer.from(prdCsv.content).toString('utf8')
      expect(decoded).toContain('run_id,potential_V,ref,duration,pH,status')
      expect(decoded).toContain('E-017,-1.40,Ag/AgCl,3h,1.5,ended')
      expect(decoded).toContain('E-018,-1.40,Ag/AgCl,3h,2.5,ended')
      expect(decoded).toContain('E-019,-1.40,Ag/AgCl,3h,4.2,ended')
    }
  })
})

describe('2. K1 / K2 / DeviceSnapshot Ajv Schema Compliance', () => {
  const ajv = new Ajv()
  const validateSession = ajv.compile(session)
  const validateCreateSource = ajv.compile(createSource)
  const validateDeviceSnapshot = ajv.compile(deviceSnapshot)

  it('validates every dual-account session against K1 session schema with aiEnabled=false, distinct IDs, and admin-only invite rights', () => {
    const accounts = buildDualAccounts(DEFAULT_G02_SEED)
    expect(accounts).toHaveLength(3)

    const [admin, jia, yi] = accounts
    for (const account of accounts) {
      const ok = validateSession(account.session)
      expect(ok, `Session schema error for ${account.role}: ${JSON.stringify(validateSession.errors)}`).toBe(true)
      expect(account.session.aiEnabled).toBe(false)
      expect(account.session.promptBytes).toBe(DEFAULT_PROMPT_BYTES)
      expect(account.session.maxFileBytes).toBe(DEFAULT_MAX_FILE_BYTES)
    }

    const userIds = accounts.map((a) => a.session.userId)
    const spaceIds = accounts.map((a) => a.session.spaceId)
    expect(new Set(userIds).size).toBe(3)
    expect(new Set(spaceIds).size).toBe(3)
    expect(new Set([...userIds, ...spaceIds]).size).toBe(6)

    expect(admin.session.canInvite).toBe(true)
    expect(jia.session.canInvite).toBe(false)
    expect(yi.session.canInvite).toBe(false)
  })

  it('validates every k2CreateSource across all media assets, S1-S6, F1/F2, and M1-IMG/M1-LOG against K2 createSource schema', () => {
    const bundle = collectScenarioBundle(DEFAULT_G02_SEED)

    const candidates: { label: string; payload: unknown }[] = [
      ...bundle.allMediaAssets.map((asset) => ({
        label: `mediaAsset:${asset.assetId}`,
        payload: asset.k2CreateSource,
      })),
      ...bundle.prd91.sources.map((src) => ({
        label: `prd91.source:${src.id}`,
        payload: src.k2CreateSource,
      })),
      ...bundle.prd91.externalFiles.map((ext) => ({
        label: `prd91.externalFile:${ext.id}`,
        payload: ext.k2CreateSource,
      })),
      ...bundle.prd91.managedAttachments.map((att) => ({
        label: `prd91.managedAttachment:${att.id}`,
        payload: att.k2CreateSource,
      })),
    ]

    expect(bundle.prd91.sources.map((s) => s.id)).toEqual(['S1', 'S2', 'S3', 'S4', 'S5', 'S6'])
    expect(bundle.prd91.externalFiles.map((f) => f.id)).toEqual(['F1', 'F2'])
    expect(bundle.prd91.managedAttachments.map((m) => m.id)).toEqual(['M1-IMG', 'M1-LOG'])

    for (const candidate of candidates) {
      const ok = validateCreateSource(candidate.payload)
      expect(
        ok,
        `createSource schema failed for ${candidate.label}: ${JSON.stringify(validateCreateSource.errors)}`,
      ).toBe(true)
    }

    // Verify POST /api/v1/sources write-step payloads (excluding intentional >4096 locator overflow probe)
    const allSteps: readonly WriteStep[] = [
      ...bundle.shortest.writeSteps,
      ...bundle.ac06.writeSteps,
      ...bundle.edgeCases.writeSteps,
      ...bundle.prd91.writeSteps,
      ...bundle.device.ac34.writeSteps,
      ...bundle.device.ac35.writeSteps,
      ...bundle.device.ac39.writeSteps,
    ]
    const createSourceSteps = allSteps.filter(
      (step) => step.method === 'POST' && step.endpoint === '/api/v1/sources',
    )
    expect(createSourceSteps.length).toBeGreaterThan(0)

    for (const step of createSourceSteps) {
      if (step.stepId === 'edge-13-external-locator-overflow-probe') {
        expect(validateCreateSource(step.payload)).toBe(false)
      } else {
        const ok = validateCreateSource(step.payload)
        expect(
          ok,
          `POST /api/v1/sources payload failed schema on ${step.stepId}: ${JSON.stringify(validateCreateSource.errors)}`,
        ).toBe(true)
      }
    }
  })

  it('validates all AC39 DeviceSnapshots (validBefore, validAfter, and all 5 negative variants) against deviceSnapshot schema', () => {
    const { ac39 } = buildDeviceCriteriaBundle(DEFAULT_G02_SEED)

    const snapshots: readonly { label: string; value: unknown }[] = [
      { label: 'validBefore', value: ac39.validBefore },
      { label: 'validAfter', value: ac39.validAfter },
      { label: 'negativeWrongCertAfter', value: ac39.negativeWrongCertAfter },
      { label: 'negativeSameVersionAfter', value: ac39.negativeSameVersionAfter },
      { label: 'negativeDroppedPendingKeyAfter', value: ac39.negativeDroppedPendingKeyAfter },
      { label: 'negativeTamperedByteAfter', value: ac39.negativeTamperedByteAfter },
      { label: 'negativeReorderedSlotsAfter', value: ac39.negativeReorderedSlotsAfter },
    ]

    expect(snapshots).toHaveLength(7)
    for (const entry of snapshots) {
      const ok = validateDeviceSnapshot(entry.value)
      expect(
        ok,
        `deviceSnapshot schema failed for ${entry.label}: ${JSON.stringify(validateDeviceSnapshot.errors)}`,
      ).toBe(true)
    }
  })
})

describe('3. Write-Step vs Expectation Separation', () => {
  it('verifies assertWriteStepsFreeOfExpectations passes across all 7 write-step sequences and rejects oracle contamination', () => {
    const bundle = collectScenarioBundle(DEFAULT_G02_SEED)

    const sequences: readonly { name: string; steps: readonly WriteStep[] }[] = [
      { name: 'shortest', steps: bundle.shortest.writeSteps },
      { name: 'ac06', steps: bundle.ac06.writeSteps },
      { name: 'edgeCases', steps: bundle.edgeCases.writeSteps },
      { name: 'prd91', steps: bundle.prd91.writeSteps },
      { name: 'ac34', steps: bundle.device.ac34.writeSteps },
      { name: 'ac35', steps: bundle.device.ac35.writeSteps },
      { name: 'ac39', steps: bundle.device.ac39.writeSteps },
    ]

    for (const seq of sequences) {
      expect(seq.steps.length, `${seq.name} must have write steps`).toBeGreaterThan(0)
      expect(assertWriteStepsFreeOfExpectations(seq.steps)).toEqual({
        ok: true,
        violations: [],
      })

      // Verify sequential numbering, unique step IDs, and absence of AI endpoint markers
      const ids = new Set<string>()
      for (let i = 0; i < seq.steps.length; i += 1) {
        const step = seq.steps[i]
        expect(step).toBeDefined()
        if (!step) continue
        expect(step.sequence).toBe(i + 1)
        expect(ids.has(step.stepId)).toBe(false)
        ids.add(step.stepId)
        const lowerEndpoint = step.endpoint.toLowerCase()
        for (const marker of FORBIDDEN_AI_PATH_MARKERS) {
          expect(lowerEndpoint).not.toContain(marker.toLowerCase())
        }
      }
    }

    // Verify nested oracle keys are caught
    const baseStep = bundle.shortest.writeSteps[0]
    expect(baseStep).toBeDefined()
    if (baseStep) {
      for (const badKey of [
        'expectedTotalItems',
        'assertCount',
        'oracleAnswer',
        'groundTruth',
        'distinctRunCount',
        'shouldPass',
      ]) {
        const contaminated: WriteStep = {
          ...baseStep,
          payload: { nested: { [badKey]: 1 } },
        }
        const check = assertWriteStepsFreeOfExpectations([contaminated])
        expect(check.ok).toBe(false)
        expect(check.violations.map((v) => v.code)).toContain(
          'WRITE_STEP_CONTAINS_EXPECTATION_ORACLE',
        )
      }
    }
  })

  it('round-trips OfflineExpectationManifest via JSON with exact deep equality and zero secret/token/serial fields', () => {
    const manifest = buildOfflineExpectationManifest(DEFAULT_G02_SEED)
    expect(manifest.format).toBe(G02_MANIFEST_FORMAT)
    expect(manifest.aiEnabled).toBe(false)

    const serialized = JSON.stringify(manifest)
    const parsed: unknown = JSON.parse(serialized)
    expect(parsed).toEqual(manifest)

    const forbiddenKeyPattern =
      /(secret|token|password|serial|imei|cookie|apikey|api_key|credential|private_?key|authorization)/i
    const forbiddenValuePattern = /(Bearer\s+\S|sk-[A-Za-z0-9]|ghp_[A-Za-z0-9]|AIza[0-9A-Za-z_-])/

    const badKeyPaths: string[] = []
    const badValuePaths: string[] = []

    const walk = (value: unknown, path: string): void => {
      if (value === null || value === undefined) return
      if (typeof value === 'string') {
        if (forbiddenValuePattern.test(value)) {
          badValuePaths.push(`${path}=${value}`)
        }
        return
      }
      if (typeof value !== 'object') return

      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i += 1) {
          walk(value[i], `${path}[${i}]`)
        }
        return
      }

      for (const [key, nested] of Object.entries(value)) {
        const nextPath = path ? `${path}.${key}` : key
        if (forbiddenKeyPattern.test(key)) {
          badKeyPaths.push(nextPath)
        }
        walk(nested, nextPath)
      }
    }

    walk(parsed, '')
    expect(badKeyPaths).toEqual([])
    expect(badValuePaths).toEqual([])
  })
})

describe('4. Golden Verification: Shortest vs AC06, PRD §9.1, and Device AC34/35/39', () => {
  it('passes golden shortest (3 items / 1 project / 2 runs / 0 appointments) vs AC06 (4 items / 2 projects / 2 runs / 1 appointment / remainder)', () => {
    const manifest = buildOfflineExpectationManifest(DEFAULT_G02_SEED)
    const shortestObs = buildGoldenShortestObservation(DEFAULT_G02_SEED)
    const ac06Obs = buildGoldenAc06Observation(DEFAULT_G02_SEED)

    expect(evaluatePathObservation(manifest.shortestPath, shortestObs)).toEqual({
      ok: true,
      violations: [],
    })
    expect(evaluatePathObservation(manifest.ac06Path, ac06Obs)).toEqual({
      ok: true,
      violations: [],
    })

    // Both report 2 distinct runs and 0 AI network calls
    expect(shortestObs.reportedDistinctRunCount).toBe(2)
    expect(ac06Obs.reportedDistinctRunCount).toBe(2)
    expect(shortestObs.aiNetworkCallCount).toBe(0)
    expect(ac06Obs.aiNetworkCallCount).toBe(0)

    // Shortest: 3 items, 1 project, 0 appointments, 2 sources (text + idempotent photo)
    expect(manifest.shortestPath.expectedSourceCount).toBe(2)
    expect(shortestObs.sourceCount).toBe(2)
    expect(shortestObs.items).toHaveLength(3)
    expect(shortestObs.projectIds).toHaveLength(1)
    expect(shortestObs.saveStatesObserved).toEqual(['unsaved', 'local', 'syncing', 'synced'])
    expect(
      shortestObs.items.filter(
        (item) => item.semanticTag === 'appointment' || item.kind === 'todo',
      ),
    ).toHaveLength(0)

    // AC06: 4 items, 2 projects, 1 appointment (not a run), remainder preserved, 1 photo source
    expect(manifest.ac06Path.expectedSourceCount).toBe(1)
    expect(ac06Obs.sourceCount).toBe(1)
    expect(ac06Obs.items).toHaveLength(4)
    expect(ac06Obs.projectIds).toHaveLength(2)
    expect(ac06Obs.saveStatesObserved).toEqual(['unsaved', 'local', 'syncing', 'synced'])
    const appointments = ac06Obs.items.filter(
      (item) => item.semanticTag === 'appointment' || item.kind === 'todo',
    )
    expect(appointments).toHaveLength(1)
    expect(appointments[0]?.kind).toBe('todo')
    expect(appointments[0]?.semanticTag).toBe('appointment')
    expect(appointments[0]?.runId).toBeNull()
    expect(ac06Obs.remainderFragmentPreserved).toBe(true)

    // Cross-evaluating shortest against AC06 expectations (and vice versa) fails
    expect(evaluatePathObservation(manifest.ac06Path, shortestObs).ok).toBe(false)
    expect(evaluatePathObservation(manifest.shortestPath, ac06Obs).ok).toBe(false)
  })

  it('passes golden PRD §9.1 verification with all domain, provenance, external/managed, null-yield, and zero-AI invariants', () => {
    const manifest = buildOfflineExpectationManifest(DEFAULT_G02_SEED)
    const corpus = buildPrd91Corpus(DEFAULT_G02_SEED)
    const obs = buildGoldenPrd91Observation(DEFAULT_G02_SEED)

    expect(evaluatePrd91Observation(manifest.prd91, obs)).toEqual({
      ok: true,
      violations: [],
    })

    // 3 electrolysis runs, 4 expanded with P-06
    expect(obs.electrolysisRunIds).toEqual(['E-017', 'E-018', 'E-019'])
    expect(obs.reportedElectrolysisRunCount).toBe(3)
    expect(obs.preparationRunIds).toEqual(['P-06'])
    expect(obs.reportedExpandedRunCount).toBe(4)

    // 1 next-day return on 2026-12-23 while E-018 occurred on 2026-12-22
    expect(obs.nextDayReturnCount).toBe(1)
    expect(obs.e018OccurredOn).toBe('2026-12-22')
    expect(obs.nextDayReturnDate).toBe('2026-12-23')

    // Bubble observation ONLY on E-018; E-017 and E-019 are strictly null
    expect(obs.bubbleObservationByRun['E-018']).toContain('气泡')
    expect(obs.bubbleObservationByRun['E-017']).toBeNull()
    expect(obs.bubbleObservationByRun['E-019']).toBeNull()

    // B potential dispute excluded before S5, confirmed -1.40 and retains S2/S4/S5 after S5
    expect(obs.bPotentialBeforeS5).toEqual({
      status: 'disputed',
      includedInMeasuredComparison: false,
    })
    expect(obs.bPotentialAfterS5).toEqual({
      status: 'confirmed',
      selectedValue: '-1.40',
      retainedSourceIds: ['S2', 'S4', 'S5'],
    })

    // Stirring suggestion = planned non-run
    expect(obs.stirringSuggestion).toEqual({
      role: 'planned',
      executionStatus: 'planned',
      countedAsRun: false,
    })
    expect(corpus.stirringSuggestion.role).toBe('planned')
    expect(corpus.stirringSuggestion.executionStatus).toBe('planned')
    expect(corpus.stirringSuggestion.countsAsRun).toBe(false)

    // F1/F2 external-only vs M1-IMG/M1-LOG managed
    const fileById = new Map(obs.files.map((f) => [f.id, f]))
    expect(fileById.get('F1')).toMatchObject({
      locator: 'NMR_L18/1/fid',
      included: false,
      availability: 'external_reference_only',
    })
    expect(fileById.get('F2')).toMatchObject({
      locator: 'NMR_L18/1/acqus',
      included: false,
      availability: 'external_reference_only',
    })
    expect(fileById.get('M1-IMG')).toMatchObject({
      included: true,
      availability: 'managed_stored',
      bytes: corpus.managedAttachments[0].bytes,
      sha256: corpus.managedAttachments[0].sha256,
    })
    expect(fileById.get('M1-LOG')).toMatchObject({
      included: true,
      availability: 'managed_stored',
      bytes: corpus.managedAttachments[1].bytes,
      sha256: corpus.managedAttachments[1].sha256,
    })

    // All 3 yields strictly null (never 0) and ranking disabled
    expect(obs.yieldByRun['E-017']).toBeNull()
    expect(obs.yieldByRun['E-018']).toBeNull()
    expect(obs.yieldByRun['E-019']).toBeNull()
    expect(obs.canRankYield).toBe(false)
    expect(obs.yieldRanking).toBeNull()

    // 0 AI calls & loopback hosts & asOf
    expect(obs.asOf).toBe('2026-12-23')
    expect(obs.outboundHosts).toEqual(['127.0.0.1'])
    expect(obs.aiNetworkCallCount).toBe(0)
    for (const src of corpus.sources) {
      expect(src.triggersAiCall).toBe(false)
    }
  })

  it('passes golden device verification for AC34, AC35, and AC39', () => {
    const manifest = buildOfflineExpectationManifest(DEFAULT_G02_SEED)
    const deviceObs = buildGoldenDeviceObservation(DEFAULT_G02_SEED)

    expect(evaluateDeviceObservation(manifest.device, deviceObs)).toEqual({
      ok: true,
      violations: [],
    })

    expect(manifest.device.ac34RequiredReportFields).toHaveLength(15)
    expect(deviceObs.ac34.slotOrder).toHaveLength(3)
    expect(deviceObs.ac34.downloadedFiles).toHaveLength(3)
    expect(deviceObs.ac34.downloadedFiles.every((f) => !f.isThumbnail)).toBe(true)
    expect(deviceObs.ac34.offlineReopenIntact).toBe(true)
    expect(deviceObs.ac34.reportKeysPresent).toHaveLength(15)

    expect(deviceObs.ac35.sourceCountAfter3Retries).toBe(1)
    expect(deviceObs.ac35.slotCountAfter3Retries).toBe(3)
    expect(deviceObs.ac35.targetLinkCountAfter3Retries).toBe(1)
    expect(deviceObs.ac35.reusedKeyDifferentBodyStatus).toBe(409)
    expect(deviceObs.ac35.reusedKeyDifferentBodyCode).toBe('OPERATION_REUSED')
    expect(deviceObs.ac35.partialReportedAsSynced).toBe(false)
    expect(deviceObs.ac35.rateLimitObservedStatus).toBe(429)
    expect(deviceObs.ac35.rateLimitObservedCode).toBe('RATE_LIMITED')

    expect(deviceObs.ac39.usedUninstallReinstall).toBe(false)
    expect(deviceObs.ac39.before.versionCode).toBe(1)
    expect(deviceObs.ac39.after.versionCode).toBe(2)
    expect(deviceObs.ac39.after.certificateSha256).toBe(deviceObs.ac39.before.certificateSha256)
  })
})

describe('5. Complete Negative Mutation Suite', () => {
  const negativeCases = buildNegativeMutationSuite(DEFAULT_G02_SEED)

  it('catches every negative mutation case in runNegativeMutationSuite() and covers all 27 violation codes', () => {
    const suite = runNegativeMutationSuite(DEFAULT_G02_SEED)

    expect(suite.allCaught).toBe(true)
    expect(suite.results.length).toBeGreaterThanOrEqual(55)
    expect(suite.results.length).toBe(negativeCases.length)
    expect(new Set(suite.results.map((r) => r.id)).size).toBe(suite.results.length)

    for (const result of suite.results) {
      expect(
        result.caught,
        `Mutation case "${result.id}" was not caught (expected ${result.expectedViolationCode}, actual ${JSON.stringify(result.actualCodes)})`,
      ).toBe(true)
      expect(result.actualCodes).toContain(result.expectedViolationCode)
    }

    const coveredCodes = new Set(suite.results.map((r) => r.expectedViolationCode))
    for (const code of ALL_VIOLATION_CODES) {
      expect(coveredCodes.has(code), `Missing negative mutation coverage for ${code}`).toBe(true)
    }
  })

  it.each(negativeCases)(
    'individually catches $id -> $expectedViolationCode',
    (mutationCase) => {
      const evaluation = mutationCase.run()
      const actualCodes = evaluation.violations.map((v) => v.code)

      expect(evaluation.ok).toBe(false)
      expect(actualCodes).toContain(mutationCase.expectedViolationCode)
    },
  )
})

describe('6. P0/P1/P2 Adversarial Hardening & Script Integrity Regressions', () => {
  it('P0-1: enforces strict URL parsing, protocol, userinfo, port, loopback host, and percent-decoded AI marker rejection', () => {
    for (const allowed of [
      '127.0.0.1',
      'localhost',
      '::1',
      '[::1]',
      '127.0.0.1:5192',
      'localhost:3100',
      '[::1]:5192',
      'http://127.0.0.1:5192/',
      'https://localhost:3100/api/v1/sources',
      'http://[::1]:5192/healthz',
    ]) {
      expect(isAllowedLoopbackHost(allowed), `Expected loopback host allowed: ${allowed}`).toBe(true)
    }

    for (const blocked of [
      '',
      ' ',
      ' 127.0.0.1',
      '127.0.0.1\n',
      '127.0.0.1\t',
      '127.0.0.1\u0000',
      'localhost:pass@evil.com',
      'http://localhost:pass@evil.com',
      'http://user@127.0.0.1',
      'http://@127.0.0.1',
      '[::1].evil.com',
      '127.0.0.1.evil.com',
      'ws://127.0.0.1/exfil',
      'wss://127.0.0.1/exfil',
      'file:///etc/passwd',
      '127.0.0.1?q=1',
      '127.0.0.1#frag',
      '127.0.0.1\\evil',
      '//127.0.0.1',
      'http://127.0.0.1:3100/api/v1/%61i',
      'http://127.0.0.1:3100/api/v1/%2561i',
      'http://127.0.0.1:3100/api/v1/%ZZ',
      'http://127.0.0.1:3100/api%2fv1%2fmodels',
      'https://127.0.0.1:3100/search?target=%6fpenai',
    ]) {
      expect(isAllowedLoopbackHost(blocked), `Expected host blocked: ${blocked}`).toBe(false)
    }
  })

  it('P0-3: rejects AC39 schema violations, unsafe integers, cross-draft duplicate slots/keys, and zero pending keys', () => {
    const manifest = buildOfflineExpectationManifest(DEFAULT_G02_SEED)
    const base = buildGoldenDeviceObservation(DEFAULT_G02_SEED)

    // Extra forbidden property caught by Ajv
    const extraPropResult = evaluateDeviceObservation(manifest.device, {
      ...base,
      ac39: {
        ...base.ac39,
        after: { ...base.ac39.after, token: 'leaked-secret' } as typeof base.ac39.after,
      },
    })
    expect(extraPropResult.ok).toBe(false)
    expect(extraPropResult.violations.map((v) => v.code)).toContain('AC39_UPGRADE_INVARIANT_VIOLATED')

    // Unsafe integer versionCode caught by Number.isSafeInteger
    const unsafeIntResult = evaluateDeviceObservation(manifest.device, {
      ...base,
      ac39: {
        ...base.ac39,
        before: { ...base.ac39.before, versionCode: Number.MAX_SAFE_INTEGER + 2 },
        after: { ...base.ac39.after, versionCode: Number.MAX_SAFE_INTEGER + 4 },
      },
    })
    expect(unsafeIntResult.ok).toBe(false)
    expect(unsafeIntResult.violations.map((v) => v.code)).toContain('AC39_UPGRADE_INVARIANT_VIOLATED')

    // Duplicate slot.localFileId across two drafts
    const pendingDraft = base.ac39.before.drafts[1]
    const firstSlot = pendingDraft?.slots[0]
    expect(firstSlot).toBeDefined()
    if (firstSlot) {
      const dupSlotDrafts = base.ac39.before.drafts.map((d, idx) =>
        idx === 0 ? { ...d, slots: [firstSlot] } : d,
      )
      const dupSlotResult = evaluateDeviceObservation(manifest.device, {
        ...base,
        ac39: {
          ...base.ac39,
          before: { ...base.ac39.before, drafts: dupSlotDrafts },
          after: { ...base.ac39.after, drafts: dupSlotDrafts },
        },
      })
      expect(dupSlotResult.ok).toBe(false)
      expect(dupSlotResult.violations.map((v) => v.code)).toContain('AC39_UPGRADE_INVARIANT_VIOLATED')
    }

    // Duplicate pendingKeys across two drafts
    const pendingKey = pendingDraft?.pendingKeys[0]
    expect(pendingKey).toBeDefined()
    if (pendingKey) {
      const dupKeyDrafts = base.ac39.before.drafts.map((d, idx) =>
        idx === 0 ? { ...d, pendingKeys: [pendingKey] } : d,
      )
      const dupKeyResult = evaluateDeviceObservation(manifest.device, {
        ...base,
        ac39: {
          ...base.ac39,
          before: { ...base.ac39.before, drafts: dupKeyDrafts },
          after: { ...base.ac39.after, drafts: dupKeyDrafts },
        },
      })
      expect(dupKeyResult.ok).toBe(false)
      expect(dupKeyResult.violations.map((v) => v.code)).toContain('AC39_UPGRADE_INVARIANT_VIOLATED')
    }

    // Zero pendingKeys across all before.drafts when preservation is required
    const noPendingDrafts = base.ac39.before.drafts.map((d) => ({ ...d, pendingKeys: [] }))
    const noPendingResult = evaluateDeviceObservation(manifest.device, {
      ...base,
      ac39: {
        ...base.ac39,
        before: { ...base.ac39.before, drafts: noPendingDrafts },
        after: { ...base.ac39.after, drafts: noPendingDrafts },
      },
    })
    expect(noPendingResult.ok).toBe(false)
    expect(noPendingResult.violations.map((v) => v.code)).toContain('AC39_UPGRADE_INVARIANT_VIOLATED')
  })

  it('P0-4: uses canonical payload.probeId and includes both 404 GET probes and 200 POST /api/v1/search probes', () => {
    const manifest = buildOfflineExpectationManifest(DEFAULT_G02_SEED)

    const shortestProbes = manifest.shortestPath.expectedCrossAccountProbes
    expect(shortestProbes.map((p) => p.probeId)).toEqual([
      'shortest-yi-source-text',
      'shortest-yi-search-text',
      'shortest-yi-source-photo',
      'shortest-yi-file-content',
      'shortest-yi-file-thumbnail',
      'shortest-yi-export-download',
      'shortest-yi-shared-device-source-photo',
    ])
    const searchProbe = shortestProbes.find((p) => p.probeId === 'shortest-yi-search-text')
    expect(searchProbe).toEqual({
      probeId: 'shortest-yi-search-text',
      endpoint: '/api/v1/search',
      resourceAlias: 'source:shortest-text',
      requireJiaPositiveControl: true,
      expectedJiaControlStatus: 200,
      expectedHttpStatus: 200,
      expectedResultCount: 0,
      expectedBytesLeaked: 0,
    })
    for (const probe of shortestProbes.filter((p) => p.endpoint !== '/api/v1/search')) {
      expect(probe.expectedHttpStatus).toBe(404)
    }

    const ac06Probes = manifest.ac06Path.expectedCrossAccountProbes
    expect(ac06Probes.map((p) => p.probeId)).toEqual([
      'ac06-yi-source',
      'ac06-yi-record-exp-a1',
      'ac06-yi-file-content',
      'ac06-yi-export-download',
      'ac06-yi-search-exp-a1',
    ])
    expect(ac06Probes.find((p) => p.probeId === 'ac06-yi-search-exp-a1')?.expectedHttpStatus).toBe(200)
  })

  it('P0-5, P0-6, P1-2, P1-3: enforces structural integrity on scenarioId, projectIds, non-experiment runId, Markdown sections, and §9.1 exact maps', () => {
    const manifest = buildOfflineExpectationManifest(DEFAULT_G02_SEED)
    const shortestObs = buildGoldenShortestObservation(DEFAULT_G02_SEED)

    // Scenario ID mismatch
    const wrongScenario = evaluatePathObservation(manifest.shortestPath, {
      ...shortestObs,
      scenarioId: 'ac06-two-projects-four-items',
    })
    expect(wrongScenario.ok).toBe(false)
    expect(wrongScenario.violations.map((v) => v.code)).toContain('ITEM_COUNT_MISMATCH')

    // Markdown with 3 empty sections rejected
    const emptySections = evaluatePathObservation(manifest.shortestPath, {
      ...shortestObs,
      exportMarkdownText: '## 步骤\n\n## 依据\n\n## 待办\n',
    })
    expect(emptySections.ok).toBe(false)
    expect(emptySections.violations.map((v) => v.code)).toContain('EXPORT_OFFLINE_INCOMPLETE')

    // Markdown with 3 non-empty sections but fewer than 3 item lines rejected
    const tooFewItemLines = evaluatePathObservation(manifest.shortestPath, {
      ...shortestObs,
      exportMarkdownText: [
        '## 步骤',
        '1. 仅导出 1 条',
        '## 依据',
        '- 原始照片',
        '## 待办',
        '- 待补',
      ].join('\n'),
    })
    expect(tooFewItemLines.ok).toBe(false)
    expect(tooFewItemLines.violations.map((v) => v.code)).toContain('EXPORT_OFFLINE_INCOMPLETE')

    // PRD §9.1 extra own-keys in bubbleObservationByRun & yieldByRun, extra retainedSourceIds, wrong F1 locator, non-disjoint prep
    const prdObs = buildGoldenPrd91Observation(DEFAULT_G02_SEED)
    expect(
      evaluatePrd91Observation(manifest.prd91, {
        ...prdObs,
        bubbleObservationByRun: { ...prdObs.bubbleObservationByRun, 'P-06': null },
      }).violations.map((v) => v.code),
    ).toContain('BUBBLE_OBSERVATION_MISMATCH')

    expect(
      evaluatePrd91Observation(manifest.prd91, {
        ...prdObs,
        yieldByRun: { ...prdObs.yieldByRun, 'P-06': null },
      }).violations.map((v) => v.code),
    ).toContain('YIELD_NULL_COERCED_OR_RANKED')

    expect(
      evaluatePrd91Observation(manifest.prd91, {
        ...prdObs,
        bPotentialAfterS5: {
          ...prdObs.bPotentialAfterS5,
          retainedSourceIds: ['S2', 'S4', 'S5', 'S6'],
        },
      }).violations.map((v) => v.code),
    ).toContain('THIRD_SOURCE_DROPPED_AFTER_S5')

    expect(
      evaluatePrd91Observation(manifest.prd91, {
        ...prdObs,
        files: prdObs.files.map((f) => (f.id === 'F1' ? { ...f, locator: 'WRONG/fid' } : f)),
      }).violations.map((v) => v.code),
    ).toContain('EXTERNAL_FILE_MARKED_AS_MANAGED')

    expect(
      evaluatePrd91Observation(manifest.prd91, {
        ...prdObs,
        preparationRunIds: ['P-06', 'E-018'],
      }).violations.map((v) => v.code),
    ).toContain('DISTINCT_RUN_COUNT_MISMATCH')
  })

  it('P1-1: catches camelCase, snake_case, Map, Set, non-enumerable, and Symbol oracle keys in writeSteps', () => {
    const baseStep = buildShortestFirstPathScript(DEFAULT_G02_SEED).writeSteps[0]
    expect(baseStep).toBeDefined()
    if (!baseStep) return

    const sym = Symbol('shouldFail')
    const withSymbol: Record<PropertyKey, unknown> = { okField: 1, [sym]: true }
    const withSet = { items: new Set([{ violation_code: 'CROSS_ACCOUNT_LEAK' }]) }
    const withMapValue = { m: new Map([['safeKey', { distinct_run_count: 2 }]]) }

    for (const payload of [
      { myExpectedTotal: 3 },
      { should_pass: true },
      { must_fail: false },
      withSymbol as Record<string, unknown>,
      withSet,
      withMapValue,
    ]) {
      const check = assertWriteStepsFreeOfExpectations([{ ...baseStep, payload }])
      expect(check.ok).toBe(false)
      expect(check.violations.map((v) => v.code)).toContain('WRITE_STEP_CONTAINS_EXPECTATION_ORACLE')
    }
  })

  it('P1-5, P1-6, P2-1..P2-3: validates isolated AC01 race, neutral PRD §9.1 excerpts, K3 PATCH shape, M1-LOG link, AC35 slot-1/K3 link, and standardized PUT/folders shapes', () => {
    const bundle = collectScenarioBundle(DEFAULT_G02_SEED)
    const [, jia] = buildDualAccounts(DEFAULT_G02_SEED)

    // P1-5 & P2-3: AC01 split create+revoke and isolated concurrent claim
    const spSteps = bundle.shortest.writeSteps
    expect(spSteps.some((s) => s.stepId === 'sp-03a-create-invite-revoked')).toBe(true)
    expect(spSteps.some((s) => s.stepId === 'sp-03b-revoke-invite')).toBe(true)
    const racerA = spSteps.find((s) => s.stepId === 'sp-06-concurrent-claim-racer-a')
    const racerB = spSteps.find((s) => s.stepId === 'sp-07-concurrent-claim-racer-b')
    const claimJia = spSteps.find((s) => s.stepId === 'sp-08a-claim-invite-jia')
    const claimYi = spSteps.find((s) => s.stepId === 'sp-08b-claim-invite-yi')
    expect(racerA?.payload?.['tokenRef']).toBe(racerB?.payload?.['tokenRef'])
    expect(racerA?.payload?.['tokenRef']).not.toBe(claimJia?.payload?.['tokenRef'])
    expect(racerA?.payload?.['tokenRef']).not.toBe(claimYi?.payload?.['tokenRef'])
    expect(racerA?.payload?.['login']).toBe('racer-a.synthetic@eln.invalid')
    expect(racerB?.payload?.['login']).toBe('racer-b.synthetic@eln.invalid')

    // P2-3: AC02 export-download probe & shared-device switch, AC04 LOCAL_QUOTA
    expect(spSteps.some((s) => s.stepId === 'sp-40b-yi-probe-export-download')).toBe(true)
    expect(spSteps.some((s) => s.stepId === 'sp-40d-yi-signin-shared-desktop')).toBe(true)
    expect(spSteps.some((s) => s.stepId === 'sp-40e-yi-probe-shared-desktop-source')).toBe(true)
    expect(
      bundle.edgeCases.writeSteps.some(
        (s) => s.payload?.['simulatedFault'] === 'LOCAL_QUOTA',
      ),
    ).toBe(true)

    // P1-6: AC35 slot-1 upload and K3 link steps
    expect(
      bundle.device.ac35.writeSteps.some((s) => s.stepId === 'ac35-put-slot1-online'),
    ).toBe(true)
    expect(
      bundle.device.ac35.writeSteps.filter((s) => s.contract === 'K3' && s.action === 'link_source_to_target_record_idempotent'),
    ).toHaveLength(3)

    // P2-1 & P2-2: PRD §9.1 exact neutral S4/S5 excerpts, reused dual-account login, K3 PATCH shape, M1-LOG link
    const s4 = bundle.prd91.sources.find((s) => s.id === 'S4')
    const s5 = bundle.prd91.sources.find((s) => s.id === 'S5')
    expect(s4?.excerpt).toBe('B 组电位 −1.50 V。下次建议变更搅拌条件，观察气泡是否减少。')
    expect(s5?.excerpt).toBe('已根据运行日志核对仪器方法文件，B 组电位设定为 −1.40 V。')
    const prdLogin = bundle.prd91.writeSteps[0]
    expect(prdLogin?.payload).toEqual({
      login: jia.login,
      credentialSlot: 'synthetic-password-jia',
    })
    for (const patchStep of bundle.prd91.writeSteps.filter((s) => s.method === 'PATCH')) {
      expect(patchStep.payload).toHaveProperty('baseVersion')
      expect(patchStep.payload).toHaveProperty('changes')
      expect(patchStep.payload).toHaveProperty('reason')
      expect(patchStep.payload).toHaveProperty('evidence')
    }
    const m1LogLinkStep = bundle.prd91.writeSteps.find(
      (s) => s.stepId === 'prd91-17b-link-m1-log-to-s5-e018',
    )
    expect(m1LogLinkStep?.payload?.['attachmentLabel']).toBe('M1-LOG')
    expect(m1LogLinkStep?.payload?.['linkedSourceLabel']).toBe('S5')
    expect(m1LogLinkStep?.payload?.['linkedRunDisplayId']).toBe('E-018')

    // P2-3: Standardized PUT /api/v1/sources/{id}/files/{fileId} & POST /api/v1/folders payloads across all scripts
    const allSteps: readonly WriteStep[] = [
      ...bundle.shortest.writeSteps,
      ...bundle.ac06.writeSteps,
      ...bundle.edgeCases.writeSteps,
      ...bundle.prd91.writeSteps,
      ...bundle.device.ac34.writeSteps,
      ...bundle.device.ac35.writeSteps,
      ...bundle.device.ac39.writeSteps,
    ]
    const putFileSteps = allSteps.filter(
      (s) => s.method === 'PUT' && /^\/api\/v1\/sources\/[^/]+\/files\/[^/]+$/.test(s.endpoint),
    )
    expect(putFileSteps.length).toBeGreaterThanOrEqual(10)
    for (const step of putFileSteps) {
      expect(Object.keys(step.payload ?? {}).sort()).toEqual([
        'bytes',
        'filename',
        'localFileId',
        'mediaType',
        'sha256',
      ])
    }

    const folderCreateSteps = allSteps.filter(
      (s) => s.method === 'POST' && s.endpoint === '/api/v1/folders',
    )
    expect(folderCreateSteps).toHaveLength(4)
    for (const step of folderCreateSteps) {
      expect(Object.keys(step.payload ?? {}).sort()).toEqual(['folderId', 'name', 'recordIds'])
    }
  })
})

describe('7. REQ-G02-01 Codex Review Hardening Regressions', () => {
  it('AC06 rejects placing both counted experiments in the same project while only APPT-B1 sits in the second project', () => {
    const manifest = buildOfflineExpectationManifest(DEFAULT_G02_SEED)
    const obs = buildGoldenAc06Observation(DEFAULT_G02_SEED)
    const firstProject = obs.items[0]?.projectId
    expect(firstProject).toBeDefined()
    if (!firstProject) return

    const result = evaluatePathObservation(manifest.ac06Path, {
      ...obs,
      items: obs.items.map((item, idx) =>
        idx === 1 ? { ...item, projectId: firstProject } : item,
      ),
    })
    expect(result.ok).toBe(false)
    expect(result.violations.map((v) => v.code)).toContain('PROJECT_COUNT_MISMATCH')
  })

  it('Shortest Markdown counts items strictly inside Steps/Process section without borrowing Todo lines', () => {
    const manifest = buildOfflineExpectationManifest(DEFAULT_G02_SEED)
    const obs = buildGoldenShortestObservation(DEFAULT_G02_SEED)

    const withoutThirdStep = obs.exportMarkdownText
      .split('\n')
      .filter((line) => !line.startsWith('3. '))
      .join('\n')

    const result = evaluatePathObservation(manifest.shortestPath, {
      ...obs,
      exportMarkdownText: withoutThirdStep,
    })
    expect(result.ok).toBe(false)
    expect(result.violations.map((v) => v.code)).toContain('EXPORT_OFFLINE_INCOMPLETE')
  })

  it('enforces causal subsequence order on saveStatesObserved and forbids synced before local', () => {
    const manifest = buildOfflineExpectationManifest(DEFAULT_G02_SEED)
    const obs = buildGoldenShortestObservation(DEFAULT_G02_SEED)

    const reversed = evaluatePathObservation(manifest.shortestPath, {
      ...obs,
      saveStatesObserved: [...obs.saveStatesObserved].reverse(),
    })
    expect(reversed.ok).toBe(false)
    expect(reversed.violations.map((v) => v.code)).toContain('SAVE_STATE_OBSERVATION_MISSING')

    const syncedBeforeLocal = evaluatePathObservation(manifest.shortestPath, {
      ...obs,
      saveStatesObserved: ['synced', 'unsaved', 'local', 'syncing', 'synced'],
    })
    expect(syncedBeforeLocal.ok).toBe(false)
    expect(syncedBeforeLocal.violations.map((v) => v.code)).toContain(
      'SAVE_STATE_OBSERVATION_MISSING',
    )

    // Legitimate retry transition loop remains valid
    const validRetry = evaluatePathObservation(manifest.shortestPath, {
      ...obs,
      saveStatesObserved: ['unsaved', 'local', 'syncing', 'local', 'syncing', 'synced'],
    })
    expect(validRetry).toEqual({ ok: true, violations: [] })
  })

  it('rejects post-keyword and non-affirmative bubble observations on PRD §9.1 E-018', () => {
    const manifest = buildOfflineExpectationManifest(DEFAULT_G02_SEED)
    const obs = buildGoldenPrd91Observation(DEFAULT_G02_SEED)

    for (const badText of [
      '气泡未记录',
      '气泡待补',
      '气泡空',
      '气泡未观察',
      '气泡未见',
      '未观察到气泡',
      '缺乏气泡',
      '否认气泡',
      '零气泡',
      '气泡',
      '气泡未记录_UNTRUSTED_VAL',
    ]) {
      const result = evaluatePrd91Observation(manifest.prd91, {
        ...obs,
        bubbleObservationByRun: {
          ...obs.bubbleObservationByRun,
          'E-018': badText,
        },
      })
      expect(result.ok, `Expected "${badText}" to be rejected`).toBe(false)
      expect(result.violations.map((v) => v.code)).toContain('BUBBLE_OBSERVATION_MISMATCH')
      expect(JSON.stringify(result)).not.toContain('UNTRUSTED_VAL')
    }
  })

  it('normalizes AC34 reportKeysPresent to reject sensitive key variants without echoing raw keys', () => {
    const manifest = buildOfflineExpectationManifest(DEFAULT_G02_SEED)
    const obs = buildGoldenDeviceObservation(DEFAULT_G02_SEED)

    const sensitiveKeys = [
      'accessToken',
      'authorization',
      'device_serial',
      'refresh_token',
      'auth-header',
      'private_key',
    ]

    for (const badKey of sensitiveKeys) {
      const result = evaluateDeviceObservation(manifest.device, {
        ...obs,
        ac34: {
          ...obs.ac34,
          reportKeysPresent: [...obs.ac34.reportKeysPresent, badKey],
        },
      })
      expect(result.ok, `Expected sensitive key "${badKey}" to be rejected`).toBe(false)
      expect(result.violations.map((v) => v.code)).toContain('AC34_FORBIDDEN_FIELD_LEAKED')
      const serialized = JSON.stringify(result)
      expect(serialized).not.toContain(badKey)
    }

    // Batch check matching exact Codex repro (all three appended together)
    const combined = evaluateDeviceObservation(manifest.device, {
      ...obs,
      ac34: {
        ...obs.ac34,
        reportKeysPresent: [
          ...obs.ac34.reportKeysPresent,
          'accessToken',
          'authorization',
          'device_serial',
        ],
      },
    })
    expect(combined.ok).toBe(false)
    expect(
      combined.violations.filter((v) => v.code === 'AC34_FORBIDDEN_FIELD_LEAKED'),
    ).toHaveLength(3)
    const serializedCombined = JSON.stringify(combined)
    expect(serializedCombined).not.toContain('accessToken')
    expect(serializedCombined).not.toContain('authorization')
    expect(serializedCombined).not.toContain('device_serial')
  })

  it('enforces AC39 required upgrade snapshot categories and guards null/deleted fields with zero uncaught TypeError', () => {
    const manifest = buildOfflineExpectationManifest(DEFAULT_G02_SEED)
    expect(manifest.device.ac39RequireSyncedDraft).toBe(true)
    expect(manifest.device.ac39RequirePendingDraft).toBe(true)
    expect(manifest.device.ac39RequirePhotoSlots).toBe(true)
    expect(manifest.device.ac39RequireMultiRevisionHistory).toBe(true)

    const base = buildGoldenDeviceObservation(DEFAULT_G02_SEED)

    // Codex repro: drafts.slice(2) leaves conflict + history with 0 photo slots
    const noPhotoSlots = evaluateDeviceObservation(manifest.device, {
      ...base,
      ac39: {
        ...base.ac39,
        before: { ...base.ac39.before, drafts: base.ac39.before.drafts.slice(2) },
        after: { ...base.ac39.after, drafts: base.ac39.after.drafts.slice(2) },
      },
    })
    expect(noPhotoSlots.ok).toBe(false)
    expect(noPhotoSlots.violations.map((v) => v.code)).toContain('AC39_UPGRADE_INVARIANT_VIOLATED')

    // Missing synced draft (every draft has pendingKeys)
    const noSynced = evaluateDeviceObservation(manifest.device, {
      ...base,
      ac39: {
        ...base.ac39,
        before: {
          ...base.ac39.before,
          drafts: [base.ac39.before.drafts[1]!, base.ac39.before.drafts[2]!],
        },
        after: {
          ...base.ac39.after,
          drafts: [base.ac39.after.drafts[1]!, base.ac39.after.drafts[2]!],
        },
      },
    })
    expect(noSynced.ok).toBe(false)
    expect(noSynced.violations.map((v) => v.code)).toContain('AC39_UPGRADE_INVARIANT_VIOLATED')

    // Missing multi-revision draft (all drafts at revision 1)
    const rev1Drafts = base.ac39.before.drafts.map((d) => ({ ...d, revision: 1 }))
    const noMultiRev = evaluateDeviceObservation(manifest.device, {
      ...base,
      ac39: {
        ...base.ac39,
        before: { ...base.ac39.before, drafts: rev1Drafts },
        after: { ...base.ac39.after, drafts: rev1Drafts },
      },
    })
    expect(noMultiRev.ok).toBe(false)
    expect(noMultiRev.violations.map((v) => v.code)).toContain('AC39_UPGRADE_INVARIANT_VIOLATED')

    // Codex repro: delete (obs.ac39.after.drafts[0] as any).slots must return { ok: false } without throwing TypeError
    const deletedSlotsObs = buildGoldenDeviceObservation(DEFAULT_G02_SEED)
    const afterDraft0 = { ...deletedSlotsObs.ac39.after.drafts[0]! } as Record<string, unknown>
    delete afterDraft0['slots']
    const deletedSlotsResult = evaluateDeviceObservation(manifest.device, {
      ...deletedSlotsObs,
      ac39: {
        ...deletedSlotsObs.ac39,
        after: {
          ...deletedSlotsObs.ac39.after,
          drafts: [
            afterDraft0 as unknown as typeof deletedSlotsObs.ac39.after.drafts[number],
            ...deletedSlotsObs.ac39.after.drafts.slice(1),
          ],
        },
      },
    })
    expect(deletedSlotsResult.ok).toBe(false)
    expect(deletedSlotsResult.violations.map((v) => v.code)).toContain(
      'AC39_UPGRADE_INVARIANT_VIOLATED',
    )

    // Defensive null / malformed inputs across all 3 evaluators never throw TypeError
    expect(() =>
      evaluatePathObservation(manifest.shortestPath, null as unknown as ReturnType<typeof buildGoldenShortestObservation>),
    ).not.toThrow()
    expect(
      evaluatePathObservation(manifest.shortestPath, {} as unknown as ReturnType<typeof buildGoldenShortestObservation>).ok,
    ).toBe(false)

    expect(() =>
      evaluatePrd91Observation(manifest.prd91, null as unknown as ReturnType<typeof buildGoldenPrd91Observation>),
    ).not.toThrow()
    expect(
      evaluatePrd91Observation(manifest.prd91, {} as unknown as ReturnType<typeof buildGoldenPrd91Observation>).ok,
    ).toBe(false)

    expect(() =>
      evaluateDeviceObservation(manifest.device, null as unknown as ReturnType<typeof buildGoldenDeviceObservation>),
    ).not.toThrow()
    expect(
      evaluateDeviceObservation(manifest.device, {} as unknown as ReturnType<typeof buildGoldenDeviceObservation>).ok,
    ).toBe(false)
  })

  it('never echoes raw outbound URLs or secret query tokens in violations for shortest and PRD §9.1', () => {
    const manifest = buildOfflineExpectationManifest(DEFAULT_G02_SEED)
    const toxicHost = 'https://example.invalid/?token=G02_DUMMY'

    const shortestRes = evaluatePathObservation(manifest.shortestPath, {
      ...buildGoldenShortestObservation(DEFAULT_G02_SEED),
      outboundHosts: [toxicHost],
    })
    expect(shortestRes.ok).toBe(false)
    expect(shortestRes.violations.map((v) => v.code)).toContain('AI_NETWORK_CALL_DETECTED')
    const shortestJson = JSON.stringify(shortestRes)
    expect(shortestJson).not.toContain('G02_DUMMY')
    expect(shortestJson).not.toContain('example.invalid')

    const prd91Res = evaluatePrd91Observation(manifest.prd91, {
      ...buildGoldenPrd91Observation(DEFAULT_G02_SEED),
      outboundHosts: [toxicHost],
    })
    expect(prd91Res.ok).toBe(false)
    expect(prd91Res.violations.map((v) => v.code)).toContain('AI_NETWORK_CALL_DETECTED')
    const prd91Json = JSON.stringify(prd91Res)
    expect(prd91Json).not.toContain('G02_DUMMY')
    expect(prd91Json).not.toContain('example.invalid')
  })

  it('provides runtime receiptBindings and paired same-path jia positive controls and rejects 404/empty jia controls', () => {
    const bundle = collectScenarioBundle(DEFAULT_G02_SEED)

    // Verify receiptBindings on key creation steps across scripts & PRD §9.1
    const shortestPhotoCreate = bundle.shortest.writeSteps.find(
      (s) => s.stepId === 'sp-16-mobile-reconnect-create-1',
    )
    expect(shortestPhotoCreate?.receiptBindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          alias: 'source:shortest-photo',
          fromResponsePath: '$.sourceId',
          resourceKind: 'sourceId',
        }),
        expect.objectContaining({
          alias: 'file:shortest-photo',
          fromResponsePath: '$.files[0].fileId',
          resourceKind: 'fileId',
        }),
      ]),
    )

    const ac06Split = bundle.ac06.writeSteps.find(
      (s) => s.stepId === 'ac06-04-split-four-items-two-projects',
    )
    expect(ac06Split?.receiptBindings?.map((b) => b.alias)).toEqual([
      'EXP-A1',
      'DISC-A1',
      'EXP-B1',
      'APPT-B1',
    ])

    const shortestExportCommit = bundle.shortest.writeSteps.find(
      (s) => s.stepId === 'sp-39-commit-process-markdown',
    )
    expect(shortestExportCommit?.receiptBindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          alias: 'export:shortest',
          fromResponsePath: '$.exportId',
          resourceKind: 'exportId',
        }),
      ]),
    )

    const prd91E018 = bundle.prd91.writeSteps.find((s) => s.stepId === 'prd91-09-record-e018')
    expect(prd91E018?.receiptBindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          alias: 'E-018',
          fromResponsePath: '$.recordId',
          resourceKind: 'recordId',
        }),
      ]),
    )

    // Verify every yi cross-account probe in shortest & ac06 has a paired jia positive-control step targeting the exact same endpoint & resourceAlias
    for (const [script, pathManifest] of [
      [bundle.shortest, bundle.manifest.shortestPath],
      [bundle.ac06, bundle.manifest.ac06Path],
    ] as const) {
      for (const expectedProbe of pathManifest.expectedCrossAccountProbes) {
        expect(expectedProbe.requireJiaPositiveControl).toBe(true)
        expect(expectedProbe.expectedJiaControlStatus).toBe(200)
        expect(expectedProbe.resourceAlias.length).toBeGreaterThan(0)

        const jiaControlStep = script.writeSteps.find(
          (step) =>
            step.actor === 'jia' &&
            step.endpoint === expectedProbe.endpoint &&
            step.payload?.['controlForProbeId'] === expectedProbe.probeId &&
            step.payload?.['resourceAlias'] === expectedProbe.resourceAlias,
        )
        expect(
          jiaControlStep,
          `Missing paired jia positive-control step for probe "${expectedProbe.probeId}" (${expectedProbe.endpoint})`,
        ).toBeDefined()
      }
    }

    // Reject 404 jia positive control
    const obs = buildGoldenShortestObservation(DEFAULT_G02_SEED)
    const control404 = evaluatePathObservation(bundle.manifest.shortestPath, {
      ...obs,
      crossAccountProbes: obs.crossAccountProbes.map((probe, idx) =>
        idx === 0
          ? {
              ...probe,
              jiaPositiveControl: {
                ...probe.jiaPositiveControl,
                httpStatus: 404,
                resultCount: 0,
              },
            }
          : probe,
      ),
    })
    expect(control404.ok).toBe(false)
    expect(control404.violations.map((v) => v.code)).toContain('CROSS_ACCOUNT_LEAK')

    // Reject empty jia positive control (httpStatus 200 but resultCount=0 and no bytesRead)
    const controlEmpty = evaluatePathObservation(bundle.manifest.shortestPath, {
      ...obs,
      crossAccountProbes: obs.crossAccountProbes.map((probe, idx) =>
        idx === 0
          ? {
              ...probe,
              jiaPositiveControl: {
                httpStatus: 200,
                resultCount: 0,
                bytesRead: 0,
                matchedResourceAlias: probe.jiaPositiveControl.matchedResourceAlias,
              },
            }
          : probe,
      ),
    })
    expect(controlEmpty.ok).toBe(false)
    expect(controlEmpty.violations.map((v) => v.code)).toContain('CROSS_ACCOUNT_LEAK')

    // Reject missing jiaPositiveControl cleanly without throwing
    const controlMissing = evaluatePathObservation(bundle.manifest.shortestPath, {
      ...obs,
      crossAccountProbes: obs.crossAccountProbes.map((probe, idx) => {
        if (idx !== 0) return probe
        const copy: Record<string, unknown> = { ...probe }
        delete copy['jiaPositiveControl']
        return copy as unknown as typeof probe
      }),
    })
    expect(controlMissing.ok).toBe(false)
    expect(controlMissing.violations.map((v) => v.code)).toContain('CROSS_ACCOUNT_LEAK')

    // Reject mismatched resourceAlias on jiaPositiveControl
    const controlWrongAlias = evaluatePathObservation(bundle.manifest.shortestPath, {
      ...obs,
      crossAccountProbes: obs.crossAccountProbes.map((probe, idx) =>
        idx === 0
          ? {
              ...probe,
              jiaPositiveControl: {
                httpStatus: 200,
                resultCount: 1,
                matchedResourceAlias: 'source:unrelated-other-resource',
              },
            }
          : probe,
      ),
    })
    expect(controlWrongAlias.ok).toBe(false)
    expect(controlWrongAlias.violations.map((v) => v.code)).toContain('CROSS_ACCOUNT_LEAK')

    // Binary download positive control (resultCount=0, bytesRead>0) passes cleanly
    const binaryDownloadValid = evaluatePathObservation(bundle.manifest.shortestPath, {
      ...obs,
      crossAccountProbes: obs.crossAccountProbes.map((probe) =>
        probe.probeId === 'shortest-yi-file-content'
          ? {
              ...probe,
              jiaPositiveControl: {
                httpStatus: 200,
                resultCount: 0,
                bytesRead: 512,
                matchedResourceAlias: probe.jiaPositiveControl.matchedResourceAlias,
              },
            }
          : probe,
      ),
    })
    expect(binaryDownloadValid).toEqual({ ok: true, violations: [] })
  })
})
