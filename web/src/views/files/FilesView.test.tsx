// @vitest-environment jsdom
import { StrictMode, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { MAX_PATH_LOCATOR_CODE_POINTS, previewDirectoryFiles } from '../../../../modules/paths/index.ts'

// Exact pure mirror of integration contracts/directory.ts (keeps standalone codex/antigravity tests self-contained).
const CONTRACT_RESERVED_RE =
  /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:[ .]|$)/iu

function validCaptureTimeOracle(value: string): boolean {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/u.test(value)) {
    return false
  }
  const civil = value.slice(0, 19)
  return Number.isFinite(Date.parse(value)) && new Date(civil + 'Z').toISOString().slice(0, 19) === civil
}

function validDirectory(
  files: readonly {
    readonly localFileId?: string | undefined
    readonly name: string
    readonly relativePath?: string | undefined
    readonly bytes?: number | undefined
    readonly sha256?: string | undefined
    readonly mediaType?: string | undefined
    readonly capturedAt?: string | undefined
  }[],
): boolean {
  for (const entry of files) {
    if (!entry || (entry.capturedAt !== undefined && !validCaptureTimeOracle(entry.capturedAt))) {
      return false
    }
  }
  if (!files.some((f) => f.relativePath !== undefined)) return true
  const directories = new Set<string>()
  const leaves = new Set<string>()
  for (const { relativePath, name } of files) {
    if (!relativePath || relativePath.length > 4096) return false
    const parts = relativePath.split('/')
    if (parts.length > 128 || parts.at(-1) !== name) return false
    let path = ''
    for (const part of parts) {
      if (
        !part ||
        part.length > 255 ||
        part.trim() !== part ||
        part.endsWith('.') ||
        CONTRACT_RESERVED_RE.test(part) ||
        /[\\:*?"<>|\p{Cc}\p{Cs}\u2028-\u202e\u2066-\u2069]/u.test(part) ||
        !/[^\s\p{Cf}]/u.test(part)
      ) {
        return false
      }
      if (path) directories.add(path)
      path += '/' + part.normalize('NFC').toUpperCase().normalize('NFC')
      if (leaves.has(path)) return false
    }
    if (directories.has(path)) return false
    leaves.add(path)
  }
  return true
}
import {
  FilesView,
  allocateUniqueInputIds,
  applyManualLocatorToInputs,
  buildInputItemFingerprint,
  classifyMutationFailure,
  computeEffectivePreview,
  convertBrowserFilesToInputs,
  convertBrowserFilesWithHandles,
  evaluateRelocateTargetValidity,
  filterExistingFiles,
  filterPreviewEntries,
  formatFileBytes,
  formatSafeDisplayText,
  formatTimestampTriplet,
  removeInputByEntry,
  resolveAllocatedInputEntryIds,
  validateExternalRelocation,
  validateManualLocatorEdit,
  type AmbiguityResolutionDecision,
  type ExistingFileReference,
  type PathMatchCandidate,
  type PathPreviewLimits,
  type PreviewedPathEntry,
  type RawPathFileInput,
  type RelocateExternalRequest,
  type ReverseTraceTarget,
} from './index.ts'
import {
  SYNTHETIC_G12_CANDIDATES,
  SYNTHETIC_G12_EXISTING_FILES,
  SYNTHETIC_G12_INPUTS,
  mountFilesViewHarness,
} from './harness.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function makeRelativeFile(
  name: string,
  relativePath: string,
  size = 128,
  type = 'application/octet-stream',
): File {
  const file = new File([new Uint8Array(size)], name, { type })
  Object.defineProperty(file, 'webkitRelativePath', {
    configurable: true,
    value: relativePath,
  })
  return file
}

async function readBlobAsText(blob: Blob): Promise<string> {
  if (typeof blob.text === 'function') {
    return await blob.text()
  }
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'))
    reader.readAsText(blob)
  })
}

type RenderOptions = {
  initialInputs?: readonly RawPathFileInput[]
  batchKey?: string
  candidates?: readonly PathMatchCandidate[]
  limits?: PathPreviewLimits
  existingFiles?: readonly ExistingFileReference[]
  initialMode?: 'flat' | 'tree'
  initialResolutions?: Readonly<Record<string, AmbiguityResolutionDecision>>
}

function renderControlledFilesView(options: RenderOptions = {}) {
  const user = userEvent.setup()
  const onInputsChange = vi.fn<(next: readonly RawPathFileInput[]) => void>()
  const onResolveAmbiguity = vi.fn<(entryId: string, decision: AmbiguityResolutionDecision) => void>()
  const onStageManaged = vi.fn<
    (entries: readonly PreviewedPathEntry[], filesByEntryId: ReadonlyMap<string, File>) => void
  >()
  const onStageExternal = vi.fn<(entries: readonly PreviewedPathEntry[]) => void>()
  const onRelocateExternal = vi.fn<(req: RelocateExternalRequest) => void>()
  const onCopyLocator = vi.fn<(locator: string) => void>()
  const onOpenReverseTrace = vi.fn<(target: ReverseTraceTarget) => void>()
  const onCancel = vi.fn<() => void>()

  let latestInputs: readonly RawPathFileInput[] = options.initialInputs ?? []

  function ControlledHost() {
    const [inputs, setInputs] = useState<readonly RawPathFileInput[]>(latestInputs)
    const [resolutions, setResolutions] = useState<
      Readonly<Record<string, AmbiguityResolutionDecision>>
    >(options.initialResolutions ?? {})
    const [existing, setExisting] = useState<readonly ExistingFileReference[]>(
      options.existingFiles ?? [],
    )

    return (
      <StrictMode>
        <FilesView
          inputs={inputs}
          batchKey={options.batchKey}
          onInputsChange={(next) => {
            latestInputs = next
            setInputs(next)
            onInputsChange(next)
          }}
          candidates={options.candidates}
          limits={options.limits}
          existingFiles={existing}
          initialMode={options.initialMode}
          resolutions={resolutions}
          onResolveAmbiguity={(entryId, decision) => {
            setResolutions((prev) => ({ ...prev, [entryId]: decision }))
            onResolveAmbiguity(entryId, decision)
          }}
          onStageManaged={onStageManaged}
          onStageExternal={onStageExternal}
          onRelocateExternal={(req) => {
            onRelocateExternal(req)
            setExisting((prev) =>
              prev.map((file) => {
                if (
                  file.id !== req.fileId ||
                  file.version !== req.expectedVersion ||
                  file.sourceId !== req.sourceId
                ) {
                  return file
                }
                return {
                  ...file,
                  version: file.version + 1,
                  relativePath: req.newLocator,
                  device: req.device ?? file.device,
                  availability: 'external',
                  relocationHistory: [
                    ...(file.relocationHistory ?? []),
                    {
                      fromLocator: file.relativePath,
                      toLocator: req.newLocator,
                      changedAt: '2026-12-24T12:00:00+08:00',
                      ...(req.reason !== undefined ? { reason: req.reason } : {}),
                    },
                  ],
                }
              }),
            )
          }}
          onCopyLocator={onCopyLocator}
          onOpenReverseTrace={onOpenReverseTrace}
          onCancel={onCancel}
        />
      </StrictMode>
    )
  }

  const utils = render(<ControlledHost />)
  return {
    ...utils,
    user,
    onInputsChange,
    onResolveAmbiguity,
    onStageManaged,
    onStageExternal,
    onRelocateExternal,
    onCopyLocator,
    onOpenReverseTrace,
    onCancel,
    getInputs: () => latestInputs,
  }
}

describe('files-state pure helpers', () => {
  test('formatFileBytes formats sizes cleanly and handles unknown/invalid bytes', () => {
    expect(formatFileBytes(null)).toBe('未知大小')
    expect(formatFileBytes(undefined)).toBe('未知大小')
    expect(formatFileBytes(-5)).toBe('未知大小')
    expect(formatFileBytes(0)).toBe('0 B')
    expect(formatFileBytes(512)).toBe('512 B')
    expect(formatFileBytes(1536)).toBe('1.5 KiB')
    expect(formatFileBytes(25 * 1024 * 1024)).toBe('25.00 MiB')
    expect(formatFileBytes(2 * 1024 * 1024 * 1024)).toBe('2.00 GiB')
  })

  test('formatTimestampTriplet strictly separates captured, occurred, and synced times without conflating them', () => {
    const separated = formatTimestampTriplet({
      capturedAt: '2026-12-20T08:15:00+08:00',
      occurred: { localDate: null, precision: 'unknown' },
      syncedAt: '2026-12-21T19:40:00+08:00',
    })
    expect(separated.hasAny).toBe(true)
    expect(separated.captured).toBe('2026-12-20T08:15:00+08:00')
    expect(separated.occurred).toBe('日期待补')
    expect(separated.synced).toBe('2026-12-21T19:40:00+08:00')

    const occurredDayOnly = formatTimestampTriplet({
      capturedAt: null,
      occurred: { localDate: '2026-12-19', precision: 'day' },
      syncedAt: null,
    })
    expect(occurredDayOnly.captured).toBe('未记录')
    expect(occurredDayOnly.occurred).toBe('2026-12-19')
    expect(occurredDayOnly.synced).toBe('待同步')

    const occurredWithZone = formatTimestampTriplet({
      occurred: {
        localDate: '2026-12-22',
        localTime: '14:20',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      },
    })
    expect(occurredWithZone.occurred).toBe('2026-12-22 14:20（Asia/Shanghai）')
    expect(occurredWithZone.captured).toBe('未记录')
    expect(occurredWithZone.synced).toBe('待同步')
  })

  test('validateManualLocatorEdit and validateExternalRelocation reject traversal, trailing whitespace, NUL, fakepath, and >4096 code points', () => {
    expect(validateManualLocatorEdit('').ok).toBe(false)
    expect(validateManualLocatorEdit('dir/fid ').ok).toBe(false)
    expect(validateManualLocatorEdit(' dir/fid').ok).toBe(false)
    expect(validateManualLocatorEdit('../secret/fid').ok).toBe(false)
    expect(validateManualLocatorEdit('//lab-nas/../secret/T18.tif').ok).toBe(false)
    expect(validateManualLocatorEdit('//lab-nas/sem/../secret/T18.tif').ok).toBe(false)
    expect(validateManualLocatorEdit('NMR_L18/\u0000/fid').ok).toBe(false)
    expect(validateManualLocatorEdit('C:\\fakepath\\fid').ok).toBe(false)
    expect(validateManualLocatorEdit(`a/${'x'.repeat(MAX_PATH_LOCATOR_CODE_POINTS)}`).ok).toBe(false)
    expect(validateManualLocatorEdit('NMR_L18/1/fid', 'bad\u0000dev').ok).toBe(false)
    expect(validateManualLocatorEdit('NMR_L18/sample..v2.fid').ok).toBe(true)

    const valid = validateManualLocatorEdit('D:\\BrukerData\\NMR_L18\\1\\fid', '  Bruker-400  ')
    expect(valid.ok).toBe(true)
    if (valid.ok) {
      expect(valid.normalizedLocator).toBe('D:/BrukerData/NMR_L18/1/fid')
      expect(valid.device).toBe('Bruker-400')
      expect(valid.basename).toBe('fid')
    }

    expect(
      validateExternalRelocation({
        newLocator: '//lab-nas/archive/T18.tif',
        device: 'NAS',
        reason: 'bad\u0000reason',
      }).ok,
    ).toBe(false)
    expect(
      validateExternalRelocation({
        newLocator: '//lab-nas/archive/T18.tif ',
        device: 'NAS',
      }).ok,
    ).toBe(false)
    expect(
      validateExternalRelocation({
        newLocator: '//lab-nas/archive/T18.tif',
        device: 'NAS',
        reason: '归档至共享存储',
      }).ok,
    ).toBe(true)
  })

  test('computeEffectivePreview, filterPreviewEntries, and filterExistingFiles operate purely with composite candidateKind', () => {
    const raw = previewDirectoryFiles(SYNTHETIC_G12_INPUTS, {
      candidates: SYNTHETIC_G12_CANDIDATES,
    })
    expect(raw.summary.ambiguousCount).toBe(2)

    const effective = computeEffectivePreview(raw, {
      'g12-nmr-1': {
        action: 'select_candidate',
        candidateKind: 'sample',
        candidateId: 'run-e018-l18',
      },
      'g12-nmr-2': { action: 'stage_unlinked' },
    })
    expect(effective.summary.ambiguousCount).toBe(0)
    expect(effective.resolvedAmbiguityCount).toBe(2)
    expect(effective.entries[0]!.selectedCandidate).toEqual({
      targetKind: 'sample',
      targetId: 'run-e018-l18',
    })
    expect(filterPreviewEntries(effective.entries, 'same_name')).toHaveLength(2)
    expect(filterPreviewEntries(effective.entries, 'permission_denied')).toHaveLength(1)
    expect(filterPreviewEntries(effective.entries, 'needs_manual')).toHaveLength(1)
    expect(filterExistingFiles(SYNTHETIC_G12_EXISTING_FILES, 'other_device')).toHaveLength(1)
    expect(filterExistingFiles(SYNTHETIC_G12_EXISTING_FILES, 'missing')).toHaveLength(1)
    expect(filterExistingFiles(SYNTHETIC_G12_EXISTING_FILES, 'managed')).toHaveLength(1)
  })

  test('resolveAllocatedInputEntryIds, applyManualLocatorToInputs, removeInputByEntry, allocateUniqueInputIds, and convertBrowserFilesWithHandles maintain strict unique targeting and safe File retention', () => {
    // Explicit path-entry-2 + ID-less items never collide
    const collidingInputs: readonly RawPathFileInput[] = [
      { id: 'path-entry-2', name: 'a.raw', hasRealPath: false },
      { name: 'b.raw', hasRealPath: false },
      { name: 'c.raw', hasRealPath: false },
    ]
    expect(resolveAllocatedInputEntryIds(collidingInputs)).toEqual([
      'path-entry-2',
      'path-entry-1',
      'path-entry-3',
    ])

    const valid = validateManualLocatorEdit('D:/Lab/b_fixed.raw', 'Device-B')
    expect(valid.ok).toBe(true)
    if (valid.ok) {
      const updated = applyManualLocatorToInputs(
        collidingInputs,
        { entryId: 'path-entry-1', orderIndex: 1 },
        valid,
      )
      expect(updated[0]).toBe(collidingInputs[0])
      expect(updated[1]!.locator).toBe('D:/Lab/b_fixed.raw')
      expect(updated[1]!.externalOnly).toBe(true)
      expect(updated[2]).toBe(collidingInputs[2])
    }

    // Strict targeting never removes/mutates two items when duplicate explicit IDs exist
    const dupIdInputs: readonly RawPathFileInput[] = [
      { id: 'dup', name: 'a.raw', hasRealPath: false },
      { id: 'dup', name: 'b.raw', hasRealPath: false },
    ]
    expect(resolveAllocatedInputEntryIds(dupIdInputs)).toEqual(['dup', 'dup#dup-2'])
    const afterRemoveSecond = removeInputByEntry(dupIdInputs, {
      entryId: 'dup#dup-2',
      orderIndex: 1,
    })
    expect(afterRemoveSecond).toHaveLength(1)
    expect(afterRemoveSecond[0]!.name).toBe('a.raw')

    // Monotonic deduplicating ID allocation skips already-used IDs
    let seq = 0
    const ids = allocateUniqueInputIds(
      [{ id: 'pasted-1', name: 'a' }, { id: 'pasted-2', name: 'b' }],
      'pasted',
      2,
      () => {
        seq += 1
        return seq
      },
    )
    expect(ids).toEqual(['pasted-3', 'pasted-4'])

    // drag_drop origin preserved + File handles retained ONLY when managed-eligible
    const droppedSmall = new File([new Uint8Array(32)], 'drop_note.txt', { type: 'text/plain' })
    const droppedHuge = new File([new Uint8Array(1)], 'huge.raw', {
      type: 'application/octet-stream',
    })
    Object.defineProperty(droppedHuge, 'size', { value: 200 * 1024 * 1024 })
    const converted = convertBrowserFilesToInputs([droppedSmall], 'drag_drop', {
      allocatedIds: ['drag_drop-1'],
    })
    expect(converted[0]!.origin).toBe('drag_drop')
    expect(converted[0]!.id).toBe('drag_drop-1')
    expect(converted[0]!.hasRealPath).toBe(false)
    expect(converted[0]!.relativePath).toBeNull()

    const withHandles = convertBrowserFilesWithHandles(
      [droppedSmall, droppedHuge],
      'drag_drop',
      {
        allocatedIds: ['drag_drop-1', 'drag_drop-2'],
        maxManagedBytes: 100 * 1024 * 1024,
      },
    )
    expect(withHandles.managedFilesByEntryId.get('drag_drop-1')).toBe(droppedSmall)
    expect(withHandles.managedFilesByEntryId.has('drag_drop-2')).toBe(false)

    // Fingerprint differentiates distinct metadata even under the same explicit id
    const fp1 = buildInputItemFingerprint({ id: 'same', name: 'old.fid', locator: 'a/old.fid' })
    const fp2 = buildInputItemFingerprint({ id: 'same', name: 'new.fid', locator: 'a/new.fid' })
    expect(fp1).not.toBe(fp2)

    // Relocate target validity checks version, sourceId, availability, and handler
    const targetFile = SYNTHETIC_G12_EXISTING_FILES[1]!
    const snap = {
      fileId: targetFile.id,
      expectedVersion: targetFile.version,
      sourceId: targetFile.sourceId,
      availabilityAtOpen: targetFile.availability,
      relativePathAtOpen: targetFile.relativePath,
      deviceAtOpen: targetFile.device,
    }
    expect(
      evaluateRelocateTargetValidity(snap, SYNTHETIC_G12_EXISTING_FILES, {
        disabled: false,
        hasRelocateHandler: true,
      }).valid,
    ).toBe(true)
    expect(
      evaluateRelocateTargetValidity(
        snap,
        [{ ...targetFile, version: targetFile.version + 1 }],
        { disabled: false, hasRelocateHandler: true },
      ).valid,
    ).toBe(false)
    expect(
      evaluateRelocateTargetValidity(
        snap,
        [{ ...targetFile, sourceId: 'different-source' }],
        { disabled: false, hasRelocateHandler: true },
      ).valid,
    ).toBe(false)
    expect(
      evaluateRelocateTargetValidity(
        snap,
        [{ ...targetFile, availability: 'managed' }],
        { disabled: false, hasRelocateHandler: true },
      ).valid,
    ).toBe(false)
    expect(
      evaluateRelocateTargetValidity(snap, SYNTHETIC_G12_EXISTING_FILES, {
        disabled: false,
        hasRelocateHandler: false,
      }).valid,
    ).toBe(false)
  })
})

describe('FilesView component', () => {
  test('1. renders same-name files in distinct directories separately in both flat and tree views', async () => {
    const { user, onStageManaged } = renderControlledFilesView({
      initialInputs: [SYNTHETIC_G12_INPUTS[0]!, SYNTHETIC_G12_INPUTS[1]!],
      candidates: SYNTHETIC_G12_CANDIDATES,
    })

    expect(screen.getByTestId('summary-total').textContent).toBe('2')
    expect(screen.getByTestId('summary-same-name').textContent).toBe('1')

    const flatList = screen.getByTestId('files-flat-list')
    const card1 = flatList.querySelector('[data-entry-id="g12-nmr-1"]') as HTMLElement
    const card2 = flatList.querySelector('[data-entry-id="g12-nmr-2"]') as HTMLElement
    expect(card1).toBeTruthy()
    expect(card2).toBeTruthy()

    expect(within(card1).getByText('#1')).toBeTruthy()
    expect(within(card1).getByText('NMR_L18/1/fid')).toBeTruthy()
    expect(within(card1).getByText('目录：NMR_L18/1')).toBeTruthy()
    expect(within(card1).getByText('同名保留 · 按目录区分')).toBeTruthy()

    expect(within(card2).getByText('#2')).toBeTruthy()
    expect(within(card2).getByText('NMR_L18/2/fid')).toBeTruthy()
    expect(within(card2).getByText('目录：NMR_L18/2')).toBeTruthy()
    expect(within(card2).getByText('同名保留 · 按目录区分')).toBeTruthy()

    // Switch to tree hierarchy mode
    await user.click(screen.getByRole('button', { name: '目录层级' }))
    const treeView = screen.getByTestId('files-tree-view')
    expect(treeView.querySelector('[data-tree-dir="NMR_L18"]')).toBeTruthy()
    expect(treeView.querySelector('[data-tree-dir="NMR_L18/1"]')).toBeTruthy()
    expect(treeView.querySelector('[data-tree-dir="NMR_L18/2"]')).toBeTruthy()
    expect(treeView.querySelector('[data-tree-file="NMR_L18/1/fid"]')).toBeTruthy()
    expect(treeView.querySelector('[data-tree-file="NMR_L18/2/fid"]')).toBeTruthy()

    // Directory picker with webkitRelativePath also preserves distinct same-name folders
    const dirInput = screen.getByTestId('files-dir-input') as HTMLInputElement
    const picked3 = makeRelativeFile('fid', 'NMR_L18/3/fid', 256)
    await user.upload(dirInput, picked3)
    expect(treeView.querySelector('[data-tree-file="NMR_L18/3/fid"]')).toBeTruthy()

    // Stage managed preserves all 3 distinct entries AND passes real File handle for picked3
    await user.click(screen.getByRole('button', { name: /暂存托管原件（3）/ }))
    expect(onStageManaged).toHaveBeenCalledTimes(1)
    expect(onStageManaged.mock.calls[0]![0].map((entry) => entry.normalizedPath)).toEqual([
      'NMR_L18/1/fid',
      'NMR_L18/2/fid',
      'NMR_L18/3/fid',
    ])
    const handoffMap = onStageManaged.mock.calls[0]![1]
    expect(handoffMap.size).toBe(1)
    expect(handoffMap.get('directory_picker-1')).toBe(picked3)
  })

  test('2. isolates permission-denied item without hiding valid sibling items and allows manual fallback recovery', async () => {
    const { user, onStageManaged, onStageExternal } = renderControlledFilesView({
      initialInputs: [SYNTHETIC_G12_INPUTS[0]!, SYNTHETIC_G12_INPUTS[2]!],
    })

    expect(screen.getByTestId('summary-total').textContent).toBe('2')
    expect(screen.getByTestId('summary-permission-denied').textContent).toBe('1')

    const validCard = document.querySelector('[data-entry-id="g12-nmr-1"]') as HTMLElement
    const deniedCard = document.querySelector('[data-entry-id="g12-denied"]') as HTMLElement
    expect(validCard.getAttribute('data-availability')).toBe('managed_candidate')
    expect(deniedCard.getAttribute('data-availability')).toBe('permission_denied')
    expect(within(deniedCard).getByText('无权限读取')).toBeTruthy()
    expect(within(deniedCard).getByText(/无权限读取该项目/)).toBeTruthy()

    // Valid sibling can still be staged managed; denied item is NOT included
    await user.click(screen.getByRole('button', { name: /暂存托管原件（1）/ }))
    expect(onStageManaged).toHaveBeenCalledTimes(1)
    expect(onStageManaged.mock.calls[0]![0].map((e) => e.entryId)).toEqual(['g12-nmr-1'])

    // Recover denied item via inline manual locator edit
    const locatorInput = within(deniedCard).getByTestId(
      'manual-locator-input-g12-denied',
    ) as HTMLInputElement
    await user.clear(locatorInput)
    await user.type(locatorInput, 'D:\\BrukerData\\NMR_L18\\restricted\\protected_calibration.raw')
    await user.click(
      within(deniedCard).getByRole('button', {
        name: '保存手工位置：protected_calibration.raw',
      }),
    )

    expect(screen.getByTestId('summary-permission-denied').textContent).toBe('0')
    const recoveredCard = document.querySelector('[data-entry-id="g12-denied"]') as HTMLElement
    expect(recoveredCard.getAttribute('data-availability')).toBe('external_only')

    await user.click(screen.getByRole('button', { name: /仅登记外部位置（2）/ }))
    expect(onStageExternal).toHaveBeenCalledTimes(1)
    expect(onStageExternal.mock.calls[0]![0].map((e) => e.entryId)).toEqual([
      'g12-nmr-1',
      'g12-denied',
    ])
  })

  test('3. small browser-picked & dropped files stage as managed without fabricating paths, while C:\\fakepath\\ and external-only no-path require manual locators', async () => {
    const externalNoPath: RawPathFileInput = {
      id: 'ext-no-path',
      name: 'huge_scan.bin',
      bytes: null,
      externalOnly: true,
      hasRealPath: false,
      origin: 'file_picker',
    }
    const { user, onStageManaged, getInputs } = renderControlledFilesView({
      initialInputs: [SYNTHETIC_G12_INPUTS[3]!, externalNoPath],
    })

    // Existing C:\fakepath\ and external-only no-path entries do NOT fabricate a path and prompt manual location
    const fakeCard = document.querySelector('[data-entry-id="g12-fakepath"]') as HTMLElement
    expect(fakeCard.getAttribute('data-availability')).toBe('needs_manual_locator')
    expect(within(fakeCard).getByText('未取得真实本机路径（未编造绝对路径）')).toBeTruthy()
    expect(within(fakeCard).getByText(/浏览器仅返回占位路径/)).toBeTruthy()

    const extNoPathCard = document.querySelector('[data-entry-id="ext-no-path"]') as HTMLElement
    expect(extNoPathCard.getAttribute('data-availability')).toBe('needs_manual_locator')
    expect(screen.getByTestId('summary-needs-manual').textContent).toBe('2')

    // Upload bare small File from browser multi-file picker (empty webkitRelativePath -> managed_candidate, no fabricated path!)
    const multiInput = screen.getByTestId('files-multi-input') as HTMLInputElement
    const bareFile = new File([new Uint8Array(64)], 'bare_spectrum.csv', { type: 'text/csv' })
    await user.upload(multiInput, bareFile)

    const bareCard = document.querySelector('[data-entry-id="file_picker-1"]') as HTMLElement
    expect(bareCard).toBeTruthy()
    expect(bareCard.getAttribute('data-availability')).toBe('managed_candidate')
    expect(within(bareCard).getByText('未取得真实本机路径（未编造绝对路径）')).toBeTruthy()
    expect(within(bareCard).getByText(/当前可直接暂存托管上传/)).toBeTruthy()

    // Drag-and-drop a small File onto files-picker-zone -> origin is 'drag_drop' and also stageable as managed_candidate
    const droppedFile = new File([new Uint8Array(96)], 'dropped_curve.csv', { type: 'text/csv' })
    fireEvent.drop(screen.getByTestId('files-picker-zone'), {
      dataTransfer: { files: [droppedFile] },
    })
    const droppedInput = getInputs().find((item) => item.name === 'dropped_curve.csv')
    expect(droppedInput?.origin).toBe('drag_drop')
    expect(droppedInput?.relativePath).toBeNull()

    // Both small browser files can be staged via 暂存托管原件 WITHOUT fabricating any absolute path
    await user.click(screen.getByRole('button', { name: /暂存托管原件（2）/ }))
    expect(onStageManaged).toHaveBeenCalledTimes(1)
    expect(onStageManaged.mock.calls[0]![0].map((e) => [e.basename, e.normalizedPath])).toEqual([
      ['bare_spectrum.csv', null],
      ['dropped_curve.csv', null],
    ])
    expect(onStageManaged.mock.calls[0]![1].size).toBe(2)

    // Reject C:\fakepath\, traversal (..), trailing space, and NUL in inline manual locator editor
    const fakeInput = within(fakeCard).getByTestId(
      'manual-locator-input-g12-fakepath',
    ) as HTMLInputElement
    const saveFakeBtn = within(fakeCard).getByRole('button', {
      name: '保存手工位置：gel_scan_raw.tif',
    })

    await user.type(fakeInput, 'C:\\fakepath\\gel_scan_raw.tif')
    await user.click(saveFakeBtn)
    expect(fakeInput.getAttribute('aria-invalid')).toBe('true')
    expect(within(fakeCard).getByRole('alert').textContent).toContain('fakepath')

    await user.clear(fakeInput)
    await user.type(fakeInput, '../outside/gel_scan_raw.tif')
    await user.click(saveFakeBtn)
    expect(within(fakeCard).getByRole('alert').textContent).toContain('..')

    fireEvent.change(fakeInput, { target: { value: 'D:/Lab/gel_scan_raw.tif ' } })
    await user.click(saveFakeBtn)
    expect(within(fakeCard).getByRole('alert').textContent).toContain('空白')

    fireEvent.change(fakeInput, { target: { value: 'D:/Lab/gel\u0000.tif' } })
    await user.click(saveFakeBtn)
    expect(within(fakeCard).getByRole('alert').textContent).toContain('NUL')

    // Valid absolute manual location resolves the fakepath entry cleanly as external_only (never leaking an absolute path into managed)
    fireEvent.change(fakeInput, { target: { value: 'D:\\Imaging\\2026\\gel_scan_raw.tif' } })
    await user.click(saveFakeBtn)

    const updatedFakeCard = document.querySelector('[data-entry-id="g12-fakepath"]') as HTMLElement
    expect(updatedFakeCard.getAttribute('data-availability')).toBe('external_only')
    expect(within(updatedFakeCard).getByText('D:/Imaging/2026/gel_scan_raw.tif')).toBeTruthy()
    expect(screen.getByTestId('summary-needs-manual').textContent).toBe('1')
  })

  test('4. multi-line path paste fallback parses valid lines and isolates invalid lines without dropping siblings', async () => {
    const { user, onStageExternal } = renderControlledFilesView()

    const pasteArea = screen.getByLabelText('粘贴文件或目录路径列表') as HTMLTextAreaElement
    const deviceInput = screen.getByLabelText('默认设备名称（可选）') as HTMLInputElement
    const parseBtn = screen.getByRole('button', { name: '解析粘贴路径' })

    // Submitting empty textarea shows accessible validation error
    await user.click(parseBtn)
    expect(pasteArea.getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByRole('alert').textContent).toContain('请先粘贴至少一条')

    await user.type(deviceInput, '仪器PC-01')
    const rawLines = [
      'NMR_L18/1/fid',
      '',
      'Bruker-400::D:\\Data\\NMR_L18\\2\\fid',
      '../forbidden/escape.raw',
      'bad\u0000null.raw',
    ].join('\n')
    fireEvent.change(pasteArea, { target: { value: rawLines } })
    await user.click(parseBtn)

    expect(screen.getByTestId('summary-total').textContent).toBe('4')

    const validCard1 = document.querySelector('[data-entry-id="pasted-1"]') as HTMLElement
    const validCard2 = document.querySelector('[data-entry-id="pasted-2"]') as HTMLElement
    const invalidTraversal = document.querySelector('[data-entry-id="pasted-3"]') as HTMLElement
    const invalidNul = document.querySelector('[data-entry-id="pasted-4"]') as HTMLElement

    expect(validCard1.getAttribute('data-availability')).toBe('external_only')
    expect(within(validCard1).getByText('设备：仪器PC-01')).toBeTruthy()
    expect(validCard2.getAttribute('data-availability')).toBe('external_only')
    expect(within(validCard2).getByText('设备：Bruker-400')).toBeTruthy()
    expect(within(validCard2).getByText('D:/Data/NMR_L18/2/fid')).toBeTruthy()

    expect(invalidTraversal.getAttribute('data-availability')).toBe('invalid')
    expect(within(invalidTraversal).getByText(/越界上级段/)).toBeTruthy()
    expect(invalidNul.getAttribute('data-availability')).toBe('invalid')
    expect(within(invalidNul).getByText(/NUL/)).toBeTruthy()

    // Staging external only includes the 2 valid entries, never the 2 invalid ones
    await user.click(screen.getByRole('button', { name: /仅登记外部位置（2）/ }))
    expect(onStageExternal).toHaveBeenCalledTimes(1)
    expect(onStageExternal.mock.calls[0]![0].map((e) => e.normalizedPath)).toEqual([
      'NMR_L18/1/fid',
      'D:/Data/NMR_L18/2/fid',
    ])
  })

  test('5. ambiguity staging panel never auto-merges and supports select_candidate with candidateKind, stage_unlinked, and keep_pending', async () => {
    const { user, onResolveAmbiguity } = renderControlledFilesView({
      initialInputs: [SYNTHETIC_G12_INPUTS[0]!],
      candidates: SYNTHETIC_G12_CANDIDATES,
    })

    expect(screen.getByTestId('summary-ambiguous').textContent).toBe('1')
    const ambPanel = screen.getByTestId('files-ambiguity-panel')
    const ambCard = ambPanel.querySelector('[data-ambiguity-id="g12-nmr-1"]') as HTMLElement
    expect(within(ambCard).getByText('待裁决（未自动合并）')).toBeTruthy()

    // Explicitly select a candidate (composite kind + id)
    const selectBtn = within(ambCard).getByRole('button', {
      name: '选定归属：样品 · L-18（B 组苹果酸电解）',
    })
    await user.click(selectBtn)
    expect(onResolveAmbiguity).toHaveBeenLastCalledWith('g12-nmr-1', {
      action: 'select_candidate',
      candidateKind: 'sample',
      candidateId: 'run-e018-l18',
    })
    expect(screen.getByTestId('summary-ambiguous').textContent).toBe('0')
    expect(within(ambCard).getByText('已选定归属：样品 · L-18（B 组苹果酸电解）')).toBeTruthy()

    // Stage as unlinked
    await user.click(within(ambCard).getByRole('button', { name: /暂存为未关联/ }))
    expect(onResolveAmbiguity).toHaveBeenLastCalledWith('g12-nmr-1', {
      action: 'stage_unlinked',
    })
    expect(within(ambCard).getByText('已暂存为未关联')).toBeTruthy()

    // Keep pending
    await user.click(within(ambCard).getByRole('button', { name: /保持暂存/ }))
    expect(onResolveAmbiguity).toHaveBeenLastCalledWith('g12-nmr-1', {
      action: 'keep_pending',
    })
    expect(screen.getByTestId('summary-ambiguous').textContent).toBe('1')
    expect(within(ambCard).getByText('待裁决（未自动合并）')).toBeTruthy()
  })

  test('6. displays external-only on other device ("需在原设备打开"), copies locator, traces back, and validates relocate dialog with expectedVersion & sourceId', async () => {
    const { user, onCopyLocator, onOpenReverseTrace, onRelocateExternal } =
      renderControlledFilesView({
        existingFiles: SYNTHETIC_G12_EXISTING_FILES,
      })

    const existingList = screen.getByTestId('files-existing-list')
    const otherDeviceCard = existingList.querySelector(
      '[data-existing-file-id="ext-bruker-other-device"]',
    ) as HTMLElement
    const missingCard = existingList.querySelector(
      '[data-existing-file-id="ext-missing-nas"]',
    ) as HTMLElement
    const managedCard = existingList.querySelector(
      '[data-existing-file-id="managed-ac20-01"]',
    ) as HTMLElement

    expect(within(otherDeviceCard).getByText('需在原设备打开')).toBeTruthy()
    expect(within(otherDeviceCard).getByText('设备：核磁工作站-400MHz')).toBeTruthy()
    expect(within(otherDeviceCard).getByText(/需在原设备「核磁工作站-400MHz」打开/)).toBeTruthy()
    expect(within(missingCard).getByText('外链缺失')).toBeTruthy()
    expect(within(missingCard).getByText('位置变更历史（1 条）')).toBeTruthy()
    expect(within(managedCard).getByText('托管原件')).toBeTruthy()

    // Copy locator callback
    await user.click(
      within(otherDeviceCard).getByRole('button', {
        name: '复制位置：L-18 核磁原始采集包（仪器工作站）',
      }),
    )
    expect(onCopyLocator).toHaveBeenCalledWith('D:/BrukerData/2026/NMR_L18/1/fid')

    // Reverse trace callback
    await user.click(
      within(otherDeviceCard).getByRole('button', {
        name: '反向追溯：L-18 核磁原始采集包（仪器工作站）',
      }),
    )
    expect(onOpenReverseTrace).toHaveBeenCalledWith({
      fileId: 'ext-bruker-other-device',
      traceRoot: SYNTHETIC_G12_EXISTING_FILES[0]!.traceRoot,
      label: 'L-18 核磁原始采集包（仪器工作站）',
    })

    // Open Relocate Dialog on missing external file
    await user.click(
      within(missingCard).getByRole('button', {
        name: '重新定位：SEM 大体积电镜原片（已迁移外链）',
      }),
    )

    const locatorInput = screen.getByLabelText('新文件位置（必填）') as HTMLInputElement
    const reasonInput = screen.getByLabelText('变更原因（可选）') as HTMLInputElement
    const confirmBtn = screen.getByRole('button', { name: '确认重新定位' })

    // Reject path traversal (`..`)
    await user.clear(locatorInput)
    await user.type(locatorInput, '//lab-nas/../secret/T18.tif')
    await user.click(confirmBtn)
    expect(onRelocateExternal).not.toHaveBeenCalled()
    expect(locatorInput.getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByRole('alert').textContent).toContain('..')

    // Reject NUL byte
    fireEvent.change(locatorInput, { target: { value: '//lab-nas/sem\u0000/T18.tif' } })
    await user.click(confirmBtn)
    expect(onRelocateExternal).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toContain('NUL')

    // Reject C:\fakepath\
    fireEvent.change(locatorInput, { target: { value: 'C:\\fakepath\\T18.tif' } })
    await user.click(confirmBtn)
    expect(onRelocateExternal).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toContain('fakepath')

    // Accept valid relocation and verify expectedVersion + sourceId sent and history preserved (1 -> 2 records)
    fireEvent.change(locatorInput, {
      target: { value: '//lab-nas/sem-archive/2026/T18_surface_50kx.tif' },
    })
    await user.type(reasonInput, '迁移至长期归档盘')
    await user.click(confirmBtn)

    expect(onRelocateExternal).toHaveBeenCalledTimes(1)
    expect(onRelocateExternal).toHaveBeenCalledWith({
      fileId: 'ext-missing-nas',
      expectedVersion: 2,
      sourceId: '00000000-0000-4000-a000-000000000102',
      newLocator: '//lab-nas/sem-archive/2026/T18_surface_50kx.tif',
      device: '实验室共享盘-NAS',
      reason: '迁移至长期归档盘',
    })

    const relocatedCard = screen
      .getByTestId('files-existing-list')
      .querySelector('[data-existing-file-id="ext-missing-nas"]') as HTMLElement
    expect(within(relocatedCard).getByText('位置变更历史（2 条）')).toBeTruthy()
    expect(
      within(relocatedCard).getAllByText('//lab-nas/sem-archive/2026/T18_surface_50kx.tif'),
    ).toHaveLength(2)
    expect(within(relocatedCard).getByText('E:/SEM_Capture/T18_surface_50kx.tif')).toBeTruthy()
  })

  test('7. preserves AC20 multi-photo order and two distinct occurred dates (2026-12-19 & 2026-12-20) synced later without conflation', () => {
    renderControlledFilesView({
      initialInputs: [SYNTHETIC_G12_INPUTS[4]!, SYNTHETIC_G12_INPUTS[5]!],
      candidates: SYNTHETIC_G12_CANDIDATES,
    })

    const flatList = screen.getByTestId('files-flat-list')
    const items = Array.from(flatList.querySelectorAll('[data-entry-id]'))
    expect(items.map((el) => el.getAttribute('data-entry-id'))).toEqual([
      'g12-ac20-photo-1',
      'g12-ac20-photo-2',
    ])
    expect(items.map((el) => el.getAttribute('data-order-index'))).toEqual(['0', '1'])

    const photo1 = items[0] as HTMLElement
    const photo2 = items[1] as HTMLElement
    expect(within(photo1).getByText('#1')).toBeTruthy()
    expect(within(photo2).getByText('#2')).toBeTruthy()

    expect(within(photo1).getByTestId('entry-g12-ac20-photo-1-captured').textContent).toContain(
      '2026-12-20T08:15:00+08:00',
    )
    expect(within(photo1).getByTestId('entry-g12-ac20-photo-1-occurred').textContent).toContain(
      '2026-12-19',
    )
    expect(within(photo1).getByTestId('entry-g12-ac20-photo-1-synced').textContent).toContain(
      '2026-12-21T19:40:00+08:00',
    )

    expect(within(photo2).getByTestId('entry-g12-ac20-photo-2-captured').textContent).toContain(
      '2026-12-20T08:18:00+08:00',
    )
    expect(within(photo2).getByTestId('entry-g12-ac20-photo-2-occurred').textContent).toContain(
      '2026-12-20',
    )
    expect(within(photo2).getByTestId('entry-g12-ac20-photo-2-synced').textContent).toContain(
      '2026-12-21T19:42:00+08:00',
    )
  })

  test('8. mountFilesViewHarness mounts synthetic G12 showcase cleanly and logs cancel callback', async () => {
    const user = userEvent.setup()
    const host = document.createElement('div')
    document.body.appendChild(host)

    const mounted = mountFilesViewHarness(host)
    try {
      expect(await screen.findByTestId('files-view')).toBeTruthy()
      expect(screen.getByTestId('summary-total').textContent).toBe('6')
      await user.click(screen.getByRole('button', { name: '取消' }))
      expect(mounted.log.cancels).toBe(1)
    } finally {
      mounted.unmount()
      host.remove()
    }
  })

  test('9. remove-then-paste keeps monotonic unique entryIds and editing/removing one never mutates another', async () => {
    const { user, getInputs } = renderControlledFilesView()

    const pasteArea = screen.getByLabelText('粘贴文件或目录路径列表') as HTMLTextAreaElement
    const parseBtn = screen.getByRole('button', { name: '解析粘贴路径' })

    // Paste 2 entries -> pasted-1, pasted-2
    fireEvent.change(pasteArea, {
      target: { value: 'NMR_L18/1/fid\nC:\\fakepath\\need_fix_a.raw' },
    })
    await user.click(parseBtn)
    expect(getInputs().map((item) => item.id)).toEqual(['pasted-1', 'pasted-2'])

    // Remove 1st entry (NMR_L18/1/fid)
    await user.click(screen.getByRole('button', { name: '移除第 1 项：fid' }))
    expect(getInputs().map((item) => item.id)).toEqual(['pasted-2'])

    // Paste 1 more entry -> MUST get unique monotonic ID (pasted-3), NOT colliding pasted-2!
    fireEvent.change(pasteArea, { target: { value: 'C:\\fakepath\\need_fix_b.raw' } })
    await user.click(parseBtn)
    const idsAfterRePaste = getInputs().map((item) => item.id)
    expect(idsAfterRePaste).toEqual(['pasted-2', 'pasted-3'])
    expect(new Set(idsAfterRePaste).size).toBe(2)

    // Edit manual locator on pasted-2 -> pasted-3 stays untouched
    const inputA = screen.getByTestId('manual-locator-input-pasted-2') as HTMLInputElement
    fireEvent.change(inputA, { target: { value: 'D:/Lab/fixed_a.raw' } })
    await user.click(screen.getByRole('button', { name: '保存手工位置：need_fix_a.raw' }))

    expect(getInputs().find((item) => item.id === 'pasted-2')?.locator).toBe('D:/Lab/fixed_a.raw')
    expect(getInputs().find((item) => item.id === 'pasted-3')?.locator).toBe(
      'C:\\fakepath\\need_fix_b.raw',
    )

    // Remove pasted-3 -> pasted-2 remains intact
    await user.click(screen.getByRole('button', { name: '移除第 2 项：need_fix_b.raw' }))
    expect(getInputs().map((item) => [item.id, item.locator])).toEqual([
      ['pasted-2', 'D:/Lab/fixed_a.raw'],
    ])
  })

  test('10. 清空粘贴区 clears paste text, device, and error; pressing Enter submits Relocate Dialog cleanly with expectedVersion & sourceId', async () => {
    const { user, onRelocateExternal } = renderControlledFilesView({
      existingFiles: SYNTHETIC_G12_EXISTING_FILES,
    })

    const pasteArea = screen.getByLabelText('粘贴文件或目录路径列表') as HTMLTextAreaElement
    const deviceInput = screen.getByLabelText('默认设备名称（可选）') as HTMLInputElement
    const clearBtn = screen.getByRole('button', { name: '清空粘贴区' }) as HTMLButtonElement

    expect(clearBtn.disabled).toBe(true)

    // Trigger empty validation error + fill device name, then clear all via 清空粘贴区
    await user.click(screen.getByRole('button', { name: '解析粘贴路径' }))
    expect(pasteArea.getAttribute('aria-invalid')).toBe('true')
    await user.type(deviceInput, '核磁工作站-400MHz')
    expect(clearBtn.disabled).toBe(false)

    await user.click(clearBtn)
    expect(pasteArea.value).toBe('')
    expect(deviceInput.value).toBe('')
    expect(pasteArea.getAttribute('aria-invalid')).toBe('false')
    expect(clearBtn.disabled).toBe(true)

    // Open Relocate Dialog and submit by pressing Enter inside an input
    const missingCard = screen
      .getByTestId('files-existing-list')
      .querySelector('[data-existing-file-id="ext-missing-nas"]') as HTMLElement
    await user.click(
      within(missingCard).getByRole('button', {
        name: '重新定位：SEM 大体积电镜原片（已迁移外链）',
      }),
    )

    const locatorInput = screen.getByLabelText('新文件位置（必填）') as HTMLInputElement
    const reasonInput = screen.getByLabelText('变更原因（可选）') as HTMLInputElement
    fireEvent.change(locatorInput, {
      target: { value: '//lab-nas/sem-archive/2026/T18_enter_submit.tif' },
    })
    await user.type(reasonInput, '回车提交验证{Enter}')

    expect(onRelocateExternal).toHaveBeenCalledTimes(1)
    expect(onRelocateExternal).toHaveBeenCalledWith({
      fileId: 'ext-missing-nas',
      expectedVersion: 2,
      sourceId: '00000000-0000-4000-a000-000000000102',
      newLocator: '//lab-nas/sem-archive/2026/T18_enter_submit.tif',
      device: '实验室共享盘-NAS',
      reason: '回车提交验证',
    })
  })

  test('11. disambiguates sample/42 vs run/42 by composite (targetKind, targetId) in both forward and reversed candidate orders', async () => {
    const sample42: PathMatchCandidate = {
      targetId: '42',
      targetKind: 'sample',
      label: '对象-42',
      matchTokens: ['fid'],
    }
    const run42: PathMatchCandidate = {
      targetId: '42',
      targetKind: 'run',
      label: '对象-42',
      matchTokens: ['fid'],
    }
    const input: RawPathFileInput = {
      id: 'fid-1',
      name: 'fid',
      relativePath: 'raw/fid',
      bytes: 128,
      hasRealPath: true,
      origin: 'directory_picker',
    }

    for (const candidateOrder of [
      [sample42, run42],
      [run42, sample42],
    ]) {
      const { user, onResolveAmbiguity, unmount } = renderControlledFilesView({
        initialInputs: [input],
        candidates: candidateOrder,
      })

      expect(screen.getByTestId('summary-ambiguous').textContent).toBe('1')
      const ambPanel = screen.getByTestId('files-ambiguity-panel')
      const ambCard = ambPanel.querySelector('[data-ambiguity-id="fid-1"]') as HTMLElement
      const sampleBtn = within(ambCard).getByRole('button', { name: '选定归属：样品 · 对象-42' })
      const runBtn = within(ambCard).getByRole('button', { name: '选定归属：运行 · 对象-42' })

      expect(sampleBtn.getAttribute('data-candidate-key')).toBe('sample:42')
      expect(runBtn.getAttribute('data-candidate-key')).toBe('run:42')
      expect(sampleBtn.getAttribute('aria-pressed')).toBe('false')
      expect(runBtn.getAttribute('aria-pressed')).toBe('false')

      await user.click(runBtn)

      expect(onResolveAmbiguity).toHaveBeenLastCalledWith('fid-1', {
        action: 'select_candidate',
        candidateKind: 'run',
        candidateId: '42',
      })
      expect(screen.getByTestId('summary-ambiguous').textContent).toBe('0')
      expect(runBtn.getAttribute('aria-pressed')).toBe('true')
      expect(sampleBtn.getAttribute('aria-pressed')).toBe('false')
      expect(within(ambCard).getByText('已选定归属：运行 · 对象-42')).toBeTruthy()

      unmount()
    }
  })

  test('12. deleting a from ID-less [a, b, c] NEVER leaks b unsaved draft or ambiguity resolution into c, and same-ID batch switch invalidates stale state', async () => {
    const user = userEvent.setup()
    const candidates: readonly PathMatchCandidate[] = [
      { targetId: '42', targetKind: 'sample', label: '样品42', matchTokens: ['fid'] },
      { targetId: '42', targetKind: 'run', label: '运行42', matchTokens: ['fid'] },
    ]
    const itemA: RawPathFileInput = {
      name: 'C:\\fakepath\\a_fid',
      locator: 'C:\\fakepath\\a_fid',
      hasRealPath: false,
      origin: 'file_picker',
    }
    const itemB: RawPathFileInput = {
      name: 'C:\\fakepath\\b_fid',
      locator: 'C:\\fakepath\\b_fid',
      hasRealPath: false,
      origin: 'file_picker',
    }
    const itemC: RawPathFileInput = {
      name: 'C:\\fakepath\\c_fid',
      locator: 'C:\\fakepath\\c_fid',
      hasRealPath: false,
      origin: 'file_picker',
    }

    const onInputsChange = vi.fn()
    const { rerender } = render(
      <StrictMode>
        <FilesView
          inputs={[itemA, itemB, itemC]}
          onInputsChange={onInputsChange}
          candidates={candidates}
        />
      </StrictMode>,
    )

    // Type an UNSAVED draft into b (path-entry-2) and resolve ambiguity on b
    const bInputBefore = screen.getByTestId('manual-locator-input-path-entry-2') as HTMLInputElement
    fireEvent.change(bInputBefore, { target: { value: 'D:/Unsaved/ONLY_FOR_B/fid' } })
    expect(bInputBefore.value).toBe('D:/Unsaved/ONLY_FOR_B/fid')

    const ambB = screen
      .getByTestId('files-ambiguity-panel')
      .querySelector('[data-ambiguity-id="path-entry-2"]') as HTMLElement
    await user.click(within(ambB).getByRole('button', { name: '选定归属：运行 · 运行42' }))
    expect(within(ambB).getByText('已选定归属：运行 · 运行42')).toBeTruthy()

    // Delete a -> [itemB, itemC]: c now takes entryId 'path-entry-2' while b moves to 'path-entry-1'
    rerender(
      <StrictMode>
        <FilesView
          inputs={[itemB, itemC]}
          onInputsChange={onInputsChange}
          candidates={candidates}
        />
      </StrictMode>,
    )

    // b (now path-entry-1) keeps its own unsaved draft & decision
    const bInputAfter = screen.getByTestId('manual-locator-input-path-entry-1') as HTMLInputElement
    expect(bInputAfter.value).toBe('D:/Unsaved/ONLY_FOR_B/fid')
    const ambBAfter = screen
      .getByTestId('files-ambiguity-panel')
      .querySelector('[data-ambiguity-id="path-entry-1"]') as HTMLElement
    expect(within(ambBAfter).getByText('已选定归属：运行 · 运行42')).toBeTruthy()

    // c (now path-entry-2, b's old key!) MUST NOT inherit b's unsaved draft or ambiguity resolution!
    const cInputAfter = screen.getByTestId('manual-locator-input-path-entry-2') as HTMLInputElement
    expect(cInputAfter.value).toBe('')
    const ambCAfter = screen
      .getByTestId('files-ambiguity-panel')
      .querySelector('[data-ambiguity-id="path-entry-2"]') as HTMLElement
    expect(within(ambCAfter).getByText('待裁决（未自动合并）')).toBeTruthy()

    // Even when parent CLONES objects on delete ([{...itemB}, {...itemC}]), c STILL never inherits b's state
    rerender(
      <StrictMode>
        <FilesView
          inputs={[{ ...itemB }, { ...itemC }]}
          onInputsChange={onInputsChange}
          candidates={candidates}
        />
      </StrictMode>,
    )
    expect((screen.getByTestId('manual-locator-input-path-entry-2') as HTMLInputElement).value).toBe('')
    const ambCCloned = screen
      .getByTestId('files-ambiguity-panel')
      .querySelector('[data-ambiguity-id="path-entry-2"]') as HTMLElement
    expect(within(ambCCloned).getByText('待裁决（未自动合并）')).toBeTruthy()

    // Same-ID batch switch (WITHOUT batchKey): id='item-1' switches from old.fid to new.fid
    const batch1Item: RawPathFileInput = {
      id: 'item-1',
      name: 'C:\\fakepath\\old_fid',
      locator: 'C:\\fakepath\\old_fid',
      hasRealPath: false,
      origin: 'file_picker',
    }
    const batch2Item: RawPathFileInput = {
      id: 'item-1',
      name: 'C:\\fakepath\\new_fid',
      locator: 'C:\\fakepath\\new_fid',
      hasRealPath: false,
      origin: 'file_picker',
    }

    rerender(
      <StrictMode>
        <FilesView
          batchKey="batch-1"
          inputs={[batch1Item]}
          onInputsChange={onInputsChange}
          candidates={candidates}
        />
      </StrictMode>,
    )

    const item1Input = screen.getByTestId('manual-locator-input-item-1') as HTMLInputElement
    fireEvent.change(item1Input, { target: { value: 'D:/Batch1/old_unsaved' } })
    const ambItem1 = screen
      .getByTestId('files-ambiguity-panel')
      .querySelector('[data-ambiguity-id="item-1"]') as HTMLElement
    await user.click(within(ambItem1).getByRole('button', { name: '选定归属：样品 · 样品42' }))
    expect(within(ambItem1).getByText('已选定归属：样品 · 样品42')).toBeTruthy()

    // Switch to different file with SAME id='item-1' (same batchKey) -> fingerprint invalidates draft & resolution!
    rerender(
      <StrictMode>
        <FilesView
          batchKey="batch-1"
          inputs={[batch2Item]}
          onInputsChange={onInputsChange}
          candidates={candidates}
        />
      </StrictMode>,
    )
    expect((screen.getByTestId('manual-locator-input-item-1') as HTMLInputElement).value).toBe('')
    const ambItem1AfterFileSwap = screen
      .getByTestId('files-ambiguity-panel')
      .querySelector('[data-ambiguity-id="item-1"]') as HTMLElement
    expect(within(ambItem1AfterFileSwap).getByText('待裁决（未自动合并）')).toBeTruthy()

    // Re-dirty batch2Item, then change batchKey with IDENTICAL item -> batchKey invalidates immediately!
    fireEvent.change(screen.getByTestId('manual-locator-input-item-1'), {
      target: { value: 'D:/Batch1/dirty_again' },
    })
    await user.click(
      within(ambItem1AfterFileSwap).getByRole('button', { name: '选定归属：运行 · 运行42' }),
    )
    rerender(
      <StrictMode>
        <FilesView
          batchKey="batch-2"
          inputs={[batch2Item]}
          onInputsChange={onInputsChange}
          candidates={candidates}
        />
      </StrictMode>,
    )
    expect((screen.getByTestId('manual-locator-input-item-1') as HTMLInputElement).value).toBe('')
    const ambItem1AfterBatchKey = screen
      .getByTestId('files-ambiguity-panel')
      .querySelector('[data-ambiguity-id="item-1"]') as HTMLElement
    expect(within(ambItem1AfterBatchKey).getByText('待裁决（未自动合并）')).toBeTruthy()
  })

  test('13. preserves exact synthetic File bytes across same-name/same-size pick & drop after removing first item, marks metadata-only entries clearly, and NEVER reads external-only File bytes', async () => {
    const { user, onStageManaged, onStageExternal } = renderControlledFilesView()

    // Part A: File picker with TWO same-name, same-size (16 bytes), DIFFERENT-byte files
    const firstFile = new File(['FIRST-BYTES-0001'], 'fid', { type: 'application/octet-stream' })
    const secondFile = new File(['SECOND-BYTES-002'], 'fid', { type: 'application/octet-stream' })
    expect(firstFile.size).toBe(16)
    expect(secondFile.size).toBe(16)

    const multiInput = screen.getByTestId('files-multi-input') as HTMLInputElement
    await user.upload(multiInput, [firstFile, secondFile])

    // Remove the FIRST entry
    await user.click(screen.getByRole('button', { name: '移除第 1 项：fid' }))

    // Stage managed -> must hand off exact surviving secondFile bytes!
    await user.click(screen.getByRole('button', { name: /暂存托管原件（1）/ }))
    expect(onStageManaged).toHaveBeenCalledTimes(1)
    const [stagedEntriesA, filesMapA] = onStageManaged.mock.calls[0]!
    expect(stagedEntriesA).toHaveLength(1)
    const survivingEntryIdA = stagedEntriesA[0]!.entryId
    const handedOffFileA = filesMapA.get(survivingEntryIdA)
    expect(handedOffFileA).toBe(secondFile)
    expect(await readBlobAsText(handedOffFileA!)).toBe('SECOND-BYTES-002')

    // Remove remaining item before testing drag-and-drop
    await user.click(screen.getByRole('button', { name: '移除第 1 项：fid' }))

    // Part B: Drag-and-drop TWO same-name, same-size, DIFFERENT-byte files, remove first
    const dropFile1 = new File(['DROP-AAA-0000001'], 'fid', { type: 'application/octet-stream' })
    const dropFile2 = new File(['DROP-BBB-0000002'], 'fid', { type: 'application/octet-stream' })
    expect(dropFile1.size).toBe(16)
    expect(dropFile2.size).toBe(16)

    fireEvent.drop(screen.getByTestId('files-picker-zone'), {
      dataTransfer: { files: [dropFile1, dropFile2] },
    })

    await user.click(screen.getByRole('button', { name: '移除第 1 项：fid' }))
    await user.click(screen.getByRole('button', { name: /暂存托管原件（1）/ }))
    expect(onStageManaged).toHaveBeenCalledTimes(2)
    const [stagedEntriesB, filesMapB] = onStageManaged.mock.calls[1]!
    expect(stagedEntriesB).toHaveLength(1)
    const handedOffFileB = filesMapB.get(stagedEntriesB[0]!.entryId)
    expect(handedOffFileB).toBe(dropFile2)
    expect(await readBlobAsText(handedOffFileB!)).toBe('DROP-BBB-0000002')

    // Part C: External-only (over hard limit) File with throwing byte readers MUST NEVER be read
    const hugeExternalFile = new File(['x'], 'huge_sem.tif', { type: 'image/tiff' })
    Object.defineProperty(hugeExternalFile, 'size', { configurable: true, value: 200 * 1024 * 1024 })
    Object.defineProperty(hugeExternalFile, 'webkitRelativePath', {
      configurable: true,
      value: 'SEM_Run/huge_sem.tif',
    })
    const arrayBufferSpy = vi.fn(() => {
      throw new Error('FORBIDDEN_BYTE_READ')
    })
    const textSpy = vi.fn(() => {
      throw new Error('FORBIDDEN_BYTE_READ')
    })
    const streamSpy = vi.fn(() => {
      throw new Error('FORBIDDEN_BYTE_READ')
    })
    const bytesSpy = vi.fn(() => {
      throw new Error('FORBIDDEN_BYTE_READ')
    })
    Object.defineProperty(hugeExternalFile, 'arrayBuffer', { value: arrayBufferSpy })
    Object.defineProperty(hugeExternalFile, 'text', { value: textSpy })
    Object.defineProperty(hugeExternalFile, 'stream', { value: streamSpy })
    Object.defineProperty(hugeExternalFile, 'bytes', { value: bytesSpy })

    fireEvent.drop(screen.getByTestId('files-picker-zone'), {
      dataTransfer: { files: [hugeExternalFile] },
    })
    await user.click(screen.getByRole('button', { name: /仅登记外部位置（1）/ }))
    expect(onStageExternal).toHaveBeenCalledTimes(1)
    expect(onStageExternal.mock.calls[0]![0][0]!.normalizedPath).toBe('SEM_Run/huge_sem.tif')
    expect(arrayBufferSpy).not.toHaveBeenCalled()
    expect(textSpy).not.toHaveBeenCalled()
    expect(streamSpy).not.toHaveBeenCalled()
    expect(bytesSpy).not.toHaveBeenCalled()

    // Part D: Metadata-only preview entry explicitly shows preview-only badge and fabricates NO File
    cleanup()
    const previewOnlyStage = vi.fn()
    render(
      <StrictMode>
        <FilesView
          inputs={[SYNTHETIC_G12_INPUTS[0]!]}
          onStageManaged={previewOnlyStage}
        />
      </StrictMode>,
    )
    expect(screen.getByText('仅元数据预览（未持有本地文件字节）')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: /暂存托管原件（1）/ }))
    expect(previewOnlyStage).toHaveBeenCalledTimes(1)
    expect(previewOnlyStage.mock.calls[0]![1].size).toBe(0)
  })

  test('14. invalidates open Relocate Dialog on version bump, sourceId change, switch to managed, and permission revoke-then-restore without resurrecting stale dialog', async () => {
    const user = userEvent.setup()
    const baseFile: ExistingFileReference = SYNTHETIC_G12_EXISTING_FILES[1]!
    const onRelocate = vi.fn()

    // Case A: Same ID version bump (v2 -> v3)
    const { rerender } = render(
      <StrictMode>
        <FilesView
          inputs={[]}
          existingFiles={[baseFile]}
          onRelocateExternal={onRelocate}
        />
      </StrictMode>,
    )

    const openDialog = async () => {
      const card = screen
        .getByTestId('files-existing-list')
        .querySelector(`[data-existing-file-id="${baseFile.id}"]`) as HTMLElement
      await user.click(within(card).getByRole('button', { name: `重新定位：${baseFile.label}` }))
      expect(screen.getByRole('button', { name: '确认重新定位' })).toBeTruthy()
    }

    await openDialog()
    rerender(
      <StrictMode>
        <FilesView
          inputs={[]}
          existingFiles={[{ ...baseFile, version: 3 }]}
          onRelocateExternal={onRelocate}
        />
      </StrictMode>,
    )
    expect(screen.queryByRole('button', { name: '确认重新定位' })).toBeNull()
    expect(screen.getByTestId('relocate-invalidated-notice').textContent).toContain('旧重新定位确认已废弃')

    // Case B: sourceId change
    rerender(
      <StrictMode>
        <FilesView
          inputs={[]}
          existingFiles={[baseFile]}
          onRelocateExternal={onRelocate}
        />
      </StrictMode>,
    )
    await openDialog()
    rerender(
      <StrictMode>
        <FilesView
          inputs={[]}
          existingFiles={[{ ...baseFile, sourceId: '00000000-0000-4000-a000-999999999999' }]}
          onRelocateExternal={onRelocate}
        />
      </StrictMode>,
    )
    expect(screen.queryByRole('button', { name: '确认重新定位' })).toBeNull()
    expect(screen.getByTestId('relocate-invalidated-notice').textContent).toContain('来源')

    // Case C: availability switched to 'managed'
    rerender(
      <StrictMode>
        <FilesView
          inputs={[]}
          existingFiles={[baseFile]}
          onRelocateExternal={onRelocate}
        />
      </StrictMode>,
    )
    await openDialog()
    rerender(
      <StrictMode>
        <FilesView
          inputs={[]}
          existingFiles={[{ ...baseFile, availability: 'managed' }]}
          onRelocateExternal={onRelocate}
        />
      </StrictMode>,
    )
    expect(screen.queryByRole('button', { name: '确认重新定位' })).toBeNull()
    expect(screen.getByTestId('relocate-invalidated-notice').textContent).toContain('托管')

    // Case D: Revoke onRelocateExternal (undefined) THEN restore it -> stale dialog MUST NOT resurrect!
    rerender(
      <StrictMode>
        <FilesView
          inputs={[]}
          existingFiles={[baseFile]}
          onRelocateExternal={onRelocate}
        />
      </StrictMode>,
    )
    await openDialog()
    rerender(
      <StrictMode>
        <FilesView inputs={[]} existingFiles={[baseFile]} onRelocateExternal={undefined} />
      </StrictMode>,
    )
    expect(screen.queryByRole('button', { name: '确认重新定位' })).toBeNull()
    expect(screen.getByTestId('relocate-invalidated-notice')).toBeTruthy()

    // Restore permission -> dialog MUST stay closed!
    rerender(
      <StrictMode>
        <FilesView
          inputs={[]}
          existingFiles={[baseFile]}
          onRelocateExternal={onRelocate}
        />
      </StrictMode>,
    )
    expect(screen.queryByRole('button', { name: '确认重新定位' })).toBeNull()
    expect(onRelocate).not.toHaveBeenCalled()

    // Case E: disabled=true THEN disabled=false -> stale dialog MUST NOT resurrect!
    await openDialog()
    rerender(
      <StrictMode>
        <FilesView
          inputs={[]}
          existingFiles={[baseFile]}
          onRelocateExternal={onRelocate}
          disabled={true}
        />
      </StrictMode>,
    )
    expect(screen.queryByRole('button', { name: '确认重新定位' })).toBeNull()
    rerender(
      <StrictMode>
        <FilesView
          inputs={[]}
          existingFiles={[baseFile]}
          onRelocateExternal={onRelocate}
          disabled={false}
        />
      </StrictMode>,
    )
    expect(screen.queryByRole('button', { name: '确认重新定位' })).toBeNull()
  })

  test('15. Relocate Dialog awaits receipt before closing or claiming success, and shows error alert on rejection', async () => {
    const user = userEvent.setup()
    const baseFile: ExistingFileReference = SYNTHETIC_G12_EXISTING_FILES[1]!

    let rejectFirst!: (err: Error) => void
    let resolveSecond!: () => void
    let callCount = 0

    const onRelocateExternal = vi.fn<(req: RelocateExternalRequest) => Promise<void>>(() => {
      callCount += 1
      if (callCount === 1) {
        return new Promise<void>((_, reject) => {
          rejectFirst = reject
        })
      }
      return new Promise<void>((resolve) => {
        resolveSecond = resolve
      })
    })

    render(
      <StrictMode>
        <FilesView
          inputs={[]}
          existingFiles={[baseFile]}
          onRelocateExternal={onRelocateExternal}
        />
      </StrictMode>,
    )

    const card = screen
      .getByTestId('files-existing-list')
      .querySelector(`[data-existing-file-id="${baseFile.id}"]`) as HTMLElement
    await user.click(within(card).getByRole('button', { name: `重新定位：${baseFile.label}` }))

    const locatorInput = screen.getByLabelText('新文件位置（必填）') as HTMLInputElement
    fireEvent.change(locatorInput, {
      target: { value: '//lab-nas/sem-archive/2026/pending_receipt.tif' },
    })
    await user.click(screen.getByRole('button', { name: '确认重新定位' }))

    // Before receipt: dialog MUST remain open, show waiting status, and NEVER claim updated/history preserved!
    expect(onRelocateExternal).toHaveBeenCalledTimes(1)
    expect(onRelocateExternal).toHaveBeenCalledWith({
      fileId: baseFile.id,
      expectedVersion: baseFile.version,
      sourceId: baseFile.sourceId,
      newLocator: '//lab-nas/sem-archive/2026/pending_receipt.tif',
      device: baseFile.device,
    })
    expect(screen.getByTestId('relocate-submitting-status').textContent).toContain('等待回执')
    const liveBeforeReceipt = screen.getByTestId('files-live-status').textContent ?? ''
    expect(liveBeforeReceipt).not.toContain('已重新定位')
    expect(liveBeforeReceipt).not.toContain('原历史记录已保留')
    expect(liveBeforeReceipt).not.toContain('已更新')

    // Reject first attempt with definite HTTP 409 conflict -> dialog stays open with unchanged alert and allows retry
    rejectFirst(Object.assign(new Error('HTTP 409 conflict'), { status: 409 }))
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('重新定位被拒绝，原位置与变更历史均未改变')
    })
    expect(screen.getByRole('alert').getAttribute('data-outcome-status')).toBe('definite_rejection')
    expect(screen.getByLabelText('新文件位置（必填）')).toBeTruthy()
    expect(screen.getByTestId('files-live-status').textContent).toBe('')

    // Retry and resolve -> dialog closes ONLY AFTER receipt resolves
    await user.click(screen.getByRole('button', { name: '确认重新定位' }))
    expect(screen.getByTestId('relocate-submitting-status')).toBeTruthy()
    resolveSecond()
    await waitFor(() => {
      expect(screen.queryByTestId('relocate-submitting-status')).toBeNull()
    })
    expect(screen.queryByRole('button', { name: '确认重新定位' })).toBeNull()
    expect(screen.getByTestId('files-live-status').textContent).toContain('回执')
  })

  test('16. missing callbacks disable action buttons and rejected callbacks / rejected or missing clipboard NEVER claim success', async () => {
    const user = userEvent.setup()

    // Part A: Missing callbacks disable action buttons
    const { unmount } = render(
      <StrictMode>
        <FilesView
          inputs={[SYNTHETIC_G12_INPUTS[0]!]}
          existingFiles={[SYNTHETIC_G12_EXISTING_FILES[1]!]}
        />
      </StrictMode>,
    )

    expect(
      (screen.getByRole('button', { name: /暂存托管原件（1）/ }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByRole('button', { name: /仅登记外部位置（1）/ }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (
        screen.getByRole('button', {
          name: `重新定位：${SYNTHETIC_G12_EXISTING_FILES[1]!.label}`,
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true)
    expect(
      (
        screen.getByRole('button', {
          name: `反向追溯：${SYNTHETIC_G12_EXISTING_FILES[1]!.label}`,
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true)

    // Part B: Missing navigator.clipboard NEVER announces copied
    const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    try {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: undefined,
      })
      await user.click(
        screen.getByRole('button', {
          name: `复制位置：${SYNTHETIC_G12_EXISTING_FILES[1]!.label}`,
        }),
      )
      expect(screen.getByTestId('files-action-error').textContent).toContain('剪贴板不可用或被拒绝')
      expect(screen.getByTestId('files-live-status').textContent).not.toContain('已复制')

      // Part C: Rejecting navigator.clipboard.writeText NEVER announces copied
      const rejectClipboard = vi.fn(() => Promise.reject(new Error('NotAllowedError')))
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: rejectClipboard },
      })
      await user.click(
        screen.getByRole('button', {
          name: `复制位置：${SYNTHETIC_G12_EXISTING_FILES[1]!.label}`,
        }),
      )
      await waitFor(() => {
        expect(screen.getByTestId('files-action-error').textContent).toContain('剪贴板不可用或被拒绝')
      })
      expect(rejectClipboard).toHaveBeenCalledTimes(1)
      expect(screen.getByTestId('files-live-status').textContent).not.toContain('已复制')
    } finally {
      if (originalClipboardDescriptor) {
        Object.defineProperty(navigator, 'clipboard', originalClipboardDescriptor)
      } else {
        delete (navigator as { clipboard?: unknown }).clipboard
      }
    }

    unmount()

    // Part D: Rejecting onStageManaged, onStageExternal, onOpenReverseTrace, and onCopyLocator
    const failingStageManaged = vi.fn(() => Promise.reject(new Error('upload failed')))
    const failingStageExternal = vi.fn(() => Promise.reject(new Error('register failed')))
    const failingTrace = vi.fn(() => Promise.reject(new Error('trace failed')))
    const failingCopy = vi.fn(() => Promise.reject(new Error('copy failed')))

    render(
      <StrictMode>
        <FilesView
          inputs={[SYNTHETIC_G12_INPUTS[0]!]}
          existingFiles={[SYNTHETIC_G12_EXISTING_FILES[1]!]}
          onStageManaged={failingStageManaged}
          onStageExternal={failingStageExternal}
          onOpenReverseTrace={failingTrace}
          onCopyLocator={failingCopy}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: /暂存托管原件（1）/ }))
    await waitFor(() => {
      expect(screen.getByTestId('files-action-error').textContent).toContain('暂存托管原件失败')
    })
    expect(screen.getByTestId('files-live-status').textContent).not.toContain('已暂存')

    await user.click(screen.getByRole('button', { name: /仅登记外部位置（1）/ }))
    await waitFor(() => {
      expect(screen.getByTestId('files-action-error').textContent).toContain('仅登记外部位置失败')
    })
    expect(screen.getByTestId('files-live-status').textContent).not.toContain('已提交')

    await user.click(
      screen.getByRole('button', {
        name: `反向追溯：${SYNTHETIC_G12_EXISTING_FILES[1]!.label}`,
      }),
    )
    await waitFor(() => {
      expect(screen.getByTestId('files-action-error').textContent).toContain('打开反向追溯失败')
    })
    expect(screen.getByTestId('files-live-status').textContent).not.toContain('已打开')

    await user.click(
      screen.getByRole('button', {
        name: `复制位置：${SYNTHETIC_G12_EXISTING_FILES[1]!.label}`,
      }),
    )
    await waitFor(() => {
      expect(screen.getByTestId('files-action-error').textContent).toContain('复制位置失败')
    })
    expect(screen.getByTestId('files-live-status').textContent).not.toContain('已复制')
  })

  test('17. uncontrolled async onResolveAmbiguity waits for receipt before flipping badge, ignores superseded rejections on same slot, and ignores stale settlements after batchKey switch', async () => {
    const user = userEvent.setup()
    const candidates: readonly PathMatchCandidate[] = [
      { targetId: '42', targetKind: 'sample', label: '样品42', matchTokens: ['fid'] },
      { targetId: '42', targetKind: 'run', label: '运行42', matchTokens: ['fid'] },
    ]
    const entryInput: RawPathFileInput = {
      id: 'amb-async-1',
      name: 'fid',
      relativePath: 'raw/fid',
      bytes: 128,
      hasRealPath: true,
      origin: 'directory_picker',
    }

    type Deferred = {
      resolve: () => void
      reject: (err: Error) => void
    }
    const deferreds: Deferred[] = []
    const onResolveAmbiguity = vi.fn<
      (entryId: string, decision: AmbiguityResolutionDecision) => Promise<void>
    >(
      () =>
        new Promise<void>((resolve, reject) => {
          deferreds.push({ resolve, reject })
        }),
    )

    const { rerender } = render(
      <StrictMode>
        <FilesView
          batchKey="batch-1"
          inputs={[entryInput]}
          candidates={candidates}
          onResolveAmbiguity={onResolveAmbiguity}
        />
      </StrictMode>,
    )

    const getAmbCard = () =>
      screen
        .getByTestId('files-ambiguity-panel')
        .querySelector('[data-ambiguity-id="amb-async-1"]') as HTMLElement

    // Part A: Pending Promise MUST NOT flip badge or summary-ambiguous before receipt
    await user.click(within(getAmbCard()).getByRole('button', { name: '选定归属：样品 · 样品42' }))
    expect(screen.getByTestId('summary-ambiguous').textContent).toBe('1')
    expect(within(getAmbCard()).getByText('待裁决（未自动合并）')).toBeTruthy()
    expect(within(getAmbCard()).queryByText(/已选定归属/)).toBeNull()
    expect(screen.getByTestId('files-live-status').textContent).toContain('等待回执')

    // Part B: Overlapping second click on same slot commits run:42; older click's rejection MUST NOT overwrite or error
    await user.click(within(getAmbCard()).getByRole('button', { name: '选定归属：运行 · 运行42' }))
    expect(deferreds).toHaveLength(2)

    deferreds[1]!.resolve()
    await waitFor(() => {
      expect(screen.getByTestId('summary-ambiguous').textContent).toBe('0')
      expect(within(getAmbCard()).getByText('已选定归属：运行 · 运行42')).toBeTruthy()
    })

    // Now reject superseded click #1 -> MUST NOT revert run:42 or flash actionError
    deferreds[0]!.reject(new Error('stale click 1 failed'))
    await Promise.resolve()
    await Promise.resolve()
    expect(screen.getByTestId('summary-ambiguous').textContent).toBe('0')
    expect(within(getAmbCard()).getByText('已选定归属：运行 · 运行42')).toBeTruthy()
    expect(screen.queryByTestId('files-action-error')).toBeNull()

    // Part C: Start a pending decision in batch-1, switch batchKey to batch-2, then reject old batch-1 Promise
    await user.click(within(getAmbCard()).getByRole('button', { name: '选定归属：样品 · 样品42' }))
    expect(deferreds).toHaveLength(3)

    rerender(
      <StrictMode>
        <FilesView
          batchKey="batch-2"
          inputs={[entryInput]}
          candidates={candidates}
          onResolveAmbiguity={onResolveAmbiguity}
        />
      </StrictMode>,
    )

    expect(screen.getByTestId('summary-ambiguous').textContent).toBe('1')
    expect(within(getAmbCard()).getByText('待裁决（未自动合并）')).toBeTruthy()

    deferreds[2]!.reject(new Error('batch-1 stale rejection'))
    await Promise.resolve()
    await Promise.resolve()
    expect(screen.getByTestId('summary-ambiguous').textContent).toBe('1')
    expect(within(getAmbCard()).getByText('待裁决（未自动合并）')).toBeTruthy()
    expect(screen.queryByTestId('files-action-error')).toBeNull()
  })

  test('18. stale onStageManaged and onStageExternal settlements after batchKey switch do NOT clear new batch actionPending or flash old actionError', async () => {
    const user = userEvent.setup()

    type Deferred = {
      resolve: () => void
      reject: (err: Error) => void
    }
    const managedDeferreds: Deferred[] = []
    const onStageManaged = vi.fn(
      () =>
        new Promise<void>((resolve, reject) => {
          managedDeferreds.push({ resolve, reject })
        }),
    )

    const { rerender } = render(
      <StrictMode>
        <FilesView
          batchKey="batch-1"
          inputs={[SYNTHETIC_G12_INPUTS[0]!]}
          onStageManaged={onStageManaged}
        />
      </StrictMode>,
    )

    // Start async stage in batch-1
    const stageBtn1 = screen.getByRole('button', { name: /暂存托管原件（1）/ }) as HTMLButtonElement
    await user.click(stageBtn1)
    expect(stageBtn1.disabled).toBe(true)
    expect(managedDeferreds).toHaveLength(1)

    // Switch to batch-2 -> actionPending resets synchronously, enabling batch-2 staging
    rerender(
      <StrictMode>
        <FilesView
          batchKey="batch-2"
          inputs={[SYNTHETIC_G12_INPUTS[1]!]}
          onStageManaged={onStageManaged}
        />
      </StrictMode>,
    )

    const stageBtn2 = screen.getByRole('button', { name: /暂存托管原件（1）/ }) as HTMLButtonElement
    expect(stageBtn2.disabled).toBe(false)

    // Start async stage in batch-2 -> now batch-2 is pending
    await user.click(stageBtn2)
    expect(stageBtn2.disabled).toBe(true)
    expect(managedDeferreds).toHaveLength(2)

    // Reject stale batch-1 Promise -> MUST NOT clear batch-2 actionPending or flash old error!
    managedDeferreds[0]!.reject(new Error('batch-1 stale network error'))
    await Promise.resolve()
    await Promise.resolve()
    expect(
      (screen.getByRole('button', { name: /暂存托管原件（1）/ }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(screen.queryByTestId('files-action-error')).toBeNull()

    // Now resolve batch-2 Promise -> clears pending and announces batch-2 completion cleanly
    managedDeferreds[1]!.resolve()
    await waitFor(() => {
      expect(
        (screen.getByRole('button', { name: /暂存托管原件（1）/ }) as HTMLButtonElement).disabled,
      ).toBe(false)
      expect(screen.getByTestId('files-live-status').textContent).toContain('已暂存 1 项托管原件')
    })
    expect(screen.queryByTestId('files-action-error')).toBeNull()
  })

  test('19. truncated preview (inputs.length > limits.maxEntries) targets index 0 cleanly even when an item beyond maxEntries has explicit id path-entry-1', async () => {
    const truncatedInputs: readonly RawPathFileInput[] = [
      {
        name: 'C:\\fakepath\\first_needs_manual.fid',
        locator: 'C:\\fakepath\\first_needs_manual.fid',
        hasRealPath: false,
        origin: 'file_picker',
      },
      {
        name: 'second_visible.fid',
        relativePath: 'dir/second_visible.fid',
        bytes: 64,
        hasRealPath: true,
        origin: 'directory_picker',
      },
      {
        id: 'path-entry-1',
        name: 'third_truncated_tail.fid',
        relativePath: 'dir/third_truncated_tail.fid',
        bytes: 64,
        hasRealPath: true,
        origin: 'directory_picker',
      },
    ]

    // Pure helper parity check with maxEntries = 2
    expect(resolveAllocatedInputEntryIds(truncatedInputs, 2)).toEqual([
      'path-entry-1',
      'path-entry-2',
    ])

    const { user, getInputs } = renderControlledFilesView({
      initialInputs: truncatedInputs,
      limits: { promptBytes: 1024, maxFileBytes: 4096, maxEntries: 2 },
    })

    expect(screen.getByTestId('summary-total').textContent).toBe('2')

    // Edit manual locator on visible index 0 (entryId = 'path-entry-1') -> MUST edit index 0, NOT index 2!
    const manualInput = screen.getByTestId('manual-locator-input-path-entry-1') as HTMLInputElement
    fireEvent.change(manualInput, { target: { value: 'D:/Lab/first_fixed.fid' } })
    await user.click(
      screen.getByRole('button', { name: '保存手工位置：first_needs_manual.fid' }),
    )

    const afterEdit = getInputs()
    expect(afterEdit).toHaveLength(3)
    expect(afterEdit[0]!.name).toBe('first_needs_manual.fid')
    expect(afterEdit[0]!.locator).toBe('D:/Lab/first_fixed.fid')
    expect(afterEdit[2]!.id).toBe('path-entry-1')
    expect(afterEdit[2]!.name).toBe('third_truncated_tail.fid')

    // Remove visible index 0 -> MUST remove index 0 (original filename preserved!), leaving second_visible and third_truncated_tail intact!
    await user.click(screen.getByRole('button', { name: '移除第 1 项：first_needs_manual.fid' }))
    const afterRemove = getInputs()
    expect(afterRemove.map((item) => item.name)).toEqual([
      'second_visible.fid',
      'third_truncated_tail.fid',
    ])
  })

  test('Rehearsal G12-P1b: switching batchKey clears relocate dialog/invalidation banner and discards late async onCopyLocator announcements across accounts', async () => {
    const user = userEvent.setup()
    let resolveCopy!: () => void
    const onCopyLocator = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCopy = resolve
        }),
    )
    const onRelocate = vi.fn(async () => undefined)
    const fileA: ExistingFileReference = {
      id: 'ext-a',
      sourceId: 'src-a',
      version: 1,
      label: 'alpha-secret.fid',
      basename: 'alpha-secret.fid',
      relativePath: 'D:/AccountA/SecretProject/alpha-secret.fid',
      device: 'Workstation-A',
      availability: 'external',
      isCurrentDevice: false,
      bytes: 1024,
      timestamps: { capturedAt: '2026-12-20T08:00:00Z' },
    }
    const fileB: ExistingFileReference = {
      id: 'ext-b',
      sourceId: 'src-b',
      version: 1,
      label: 'beta-public.fid',
      basename: 'beta-public.fid',
      relativePath: 'E:/AccountB/beta-public.fid',
      device: 'Workstation-B',
      availability: 'external',
      isCurrentDevice: false,
      bytes: 2048,
      timestamps: { capturedAt: '2026-12-21T08:00:00Z' },
    }

    const { rerender } = render(
      <StrictMode>
        <FilesView
          inputs={[]}
          batchKey="account-a"
          existingFiles={[fileA]}
          onCopyLocator={onCopyLocator}
          onRelocateExternal={onRelocate}
        />
      </StrictMode>,
    )

    // Start async copy + open relocate dialog in Account A
    await user.click(screen.getByRole('button', { name: '复制位置：alpha-secret.fid' }))
    expect(onCopyLocator).toHaveBeenCalledTimes(1)
    await user.click(screen.getByRole('button', { name: '重新定位：alpha-secret.fid' }))
    expect(screen.getByRole('dialog')).toBeTruthy()

    // Switch to Account B before copy settles and while relocate dialog is open
    rerender(
      <StrictMode>
        <FilesView
          inputs={[]}
          batchKey="account-b"
          existingFiles={[fileB]}
          onCopyLocator={onCopyLocator}
          onRelocateExternal={onRelocate}
        />
      </StrictMode>,
    )

    // Dialog & invalidation banner MUST NOT bleed into Account B
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByTestId('relocate-invalidated-notice')).toBeNull()

    // Settle Account A's late async copy -> Account A's secret path MUST NOT leak into Account B
    await act(async () => {
      resolveCopy()
      await Promise.resolve()
    })
    expect(document.body.textContent).not.toContain('AccountA/SecretProject')
    expect(screen.queryByTestId('relocate-invalidated-notice')).toBeNull()

    // Also test in-flight relocate receipt across A -> B -> A switch (must be discarded even after returning to A!)
    let resolveRelocate!: () => void
    const onRelocateSlow = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRelocate = resolve
        }),
    )
    rerender(
      <StrictMode>
        <FilesView
          inputs={[]}
          batchKey="account-a"
          existingFiles={[fileA]}
          onCopyLocator={onCopyLocator}
          onRelocateExternal={onRelocateSlow}
        />
      </StrictMode>,
    )
    await user.click(screen.getByRole('button', { name: '重新定位：alpha-secret.fid' }))
    const locInput = screen.getByLabelText('新文件位置（必填）') as HTMLInputElement
    fireEvent.change(locInput, { target: { value: 'D:/AccountA/NewSecret/alpha-secret.fid' } })
    await user.click(screen.getByRole('button', { name: '确认重新定位' }))
    expect(onRelocateSlow).toHaveBeenCalledTimes(1)

    // Switch A -> B -> A while relocate request is still in-flight
    rerender(
      <StrictMode>
        <FilesView
          inputs={[]}
          batchKey="account-b"
          existingFiles={[fileB]}
          onCopyLocator={onCopyLocator}
          onRelocateExternal={onRelocateSlow}
        />
      </StrictMode>,
    )
    expect(screen.queryByRole('dialog')).toBeNull()
    rerender(
      <StrictMode>
        <FilesView
          inputs={[]}
          batchKey="account-a"
          existingFiles={[fileA]}
          onCopyLocator={onCopyLocator}
          onRelocateExternal={onRelocateSlow}
        />
      </StrictMode>,
    )
    expect(screen.queryByRole('dialog')).toBeNull()

    // Late relocate completion from first Account A session MUST be discarded
    await act(async () => {
      resolveRelocate()
      await Promise.resolve()
    })
    expect(document.body.textContent).not.toContain('NewSecret')
    expect(document.body.textContent).not.toContain('已收到重新定位回执')
  })

  test('A1-F2: onResolveAmbiguity prunes slot tokens across A -> B -> A when batchKey is omitted and drops settlements after disabled=true mid-flight', async () => {
    const user = userEvent.setup()
    const candidates: readonly PathMatchCandidate[] = [
      { targetId: '42', targetKind: 'sample', label: '样品42', matchTokens: ['fid'] },
      { targetId: '42', targetKind: 'run', label: '运行42', matchTokens: ['fid'] },
    ]
    const itemA: RawPathFileInput = {
      id: 'slot-1',
      name: 'fid',
      relativePath: 'batchA/fid',
      bytes: 128,
      origin: 'directory_picker',
    }
    const itemB: RawPathFileInput = {
      id: 'slot-1',
      name: 'fid',
      relativePath: 'batchB/fid',
      bytes: 256,
      origin: 'directory_picker',
    }

    type Deferred = { resolve: () => void; reject: (err: Error) => void }
    const deferreds: Deferred[] = []
    const onResolveAmbiguity = vi.fn(
      () =>
        new Promise<void>((resolve, reject) => {
          deferreds.push({ resolve, reject })
        }),
    )

    // Omitted batchKey (undefined): start async resolve on itemA, swap to itemB, swap back to itemA
    const { rerender } = render(
      <StrictMode>
        <FilesView
          inputs={[itemA]}
          candidates={candidates}
          onResolveAmbiguity={onResolveAmbiguity}
        />
      </StrictMode>,
    )

    const getAmbCard = () =>
      screen
        .getByTestId('files-ambiguity-panel')
        .querySelector('[data-ambiguity-id="slot-1"]') as HTMLElement

    await user.click(within(getAmbCard()).getByRole('button', { name: '选定归属：样品 · 样品42' }))
    expect(deferreds).toHaveLength(1)

    // Switch A -> B -> A without batchKey
    rerender(
      <StrictMode>
        <FilesView
          inputs={[itemB]}
          candidates={candidates}
          onResolveAmbiguity={onResolveAmbiguity}
        />
      </StrictMode>,
    )
    rerender(
      <StrictMode>
        <FilesView
          inputs={[itemA]}
          candidates={candidates}
          onResolveAmbiguity={onResolveAmbiguity}
        />
      </StrictMode>,
    )

    // Settle stale A promise -> MUST NOT commit onto re-entered A!
    await act(async () => {
      deferreds[0]!.resolve()
      await Promise.resolve()
    })
    expect(screen.getByTestId('summary-ambiguous').textContent).toBe('1')
    expect(within(getAmbCard()).getByText('待裁决（未自动合并）')).toBeTruthy()
    expect(within(getAmbCard()).queryByText(/已选定归属/)).toBeNull()

    // Now start async resolve and flip disabled={true} mid-flight -> settlement MUST be dropped!
    await user.click(within(getAmbCard()).getByRole('button', { name: '选定归属：运行 · 运行42' }))
    expect(deferreds).toHaveLength(2)

    rerender(
      <StrictMode>
        <FilesView
          inputs={[itemA]}
          candidates={candidates}
          onResolveAmbiguity={onResolveAmbiguity}
          disabled={true}
        />
      </StrictMode>,
    )

    await act(async () => {
      deferreds[1]!.resolve()
      await Promise.resolve()
    })
    expect(screen.getByTestId('summary-ambiguous').textContent).toBe('1')
    expect(within(getAmbCard()).getByText('待裁决（未自动合并）')).toBeTruthy()
    expect(screen.queryByTestId('files-action-error')).toBeNull()
  })

  test('A1-F3 & A1-F5: batchKey-omitted existingFiles swap drops late copy announcement, numeric batchKey A->B->A drops epoch-1 async settlements, and batchKey change resets UI filters', async () => {
    const user = userEvent.setup()
    let resolveCopy1!: () => void
    let resolveCopy2!: () => void
    let copyCalls = 0
    const onCopyLocator = vi.fn(() => {
      copyCalls += 1
      return new Promise<void>((resolve) => {
        if (copyCalls === 1) resolveCopy1 = resolve
        else resolveCopy2 = resolve
      })
    })
    let resolveStage1!: () => void
    const onStageManaged = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveStage1 = resolve
        }),
    )

    const fileA: ExistingFileReference = {
      id: 'ext-a',
      sourceId: 'src-a',
      version: 1,
      label: 'secret-a.fid',
      basename: 'secret-a.fid',
      relativePath: 'D:/SecretAccountA/top-secret.fid',
      device: 'Dev-A',
      availability: 'external',
      isCurrentDevice: false,
    }
    const fileB: ExistingFileReference = {
      id: 'ext-b',
      sourceId: 'src-b',
      version: 1,
      label: 'public-b.fid',
      basename: 'public-b.fid',
      relativePath: 'E:/AccountB/public-b.fid',
      device: 'Dev-B',
      availability: 'missing',
      isCurrentDevice: false,
    }

    // Part A: batchKey omitted (undefined) -> replacing existingFiles drops A's late secret-path announcement
    const { rerender, unmount } = render(
      <StrictMode>
        <FilesView
          inputs={[SYNTHETIC_G12_INPUTS[0]!]}
          existingFiles={[fileA]}
          onCopyLocator={onCopyLocator}
          onStageManaged={onStageManaged}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: '复制位置：secret-a.fid' }))
    expect(onCopyLocator).toHaveBeenCalledTimes(1)

    rerender(
      <StrictMode>
        <FilesView
          inputs={[SYNTHETIC_G12_INPUTS[0]!]}
          existingFiles={[fileB]}
          onCopyLocator={onCopyLocator}
          onStageManaged={onStageManaged}
        />
      </StrictMode>,
    )

    await act(async () => {
      resolveCopy1()
      await Promise.resolve()
    })
    expect(document.body.textContent).not.toContain('SecretAccountA/top-secret.fid')
    expect(screen.getByTestId('files-live-status').textContent).toBe('')

    unmount()

    // Part B: numeric batchKey (1 -> 2 -> 1) resets filters on change AND drops epoch-1 settlements after returning to batchKey=1
    const { rerender: rerenderNumeric } = render(
      <StrictMode>
        <FilesView
          batchKey={1}
          inputs={[SYNTHETIC_G12_INPUTS[0]!]}
          existingFiles={[fileA, fileB]}
          onCopyLocator={onCopyLocator}
          onStageManaged={onStageManaged}
        />
      </StrictMode>,
    )

    // Activate non-'all' preview & existing filters
    const invalidFilterBtn = screen.getByRole('button', { name: '无效条目' })
    const missingFilterBtn = screen.getByRole('button', { name: '外链缺失' })
    await user.click(invalidFilterBtn)
    await user.click(missingFilterBtn)
    expect(invalidFilterBtn.getAttribute('aria-pressed')).toBe('true')
    expect(missingFilterBtn.getAttribute('aria-pressed')).toBe('true')

    // Start async stage & async copy in epoch 1 (batchKey=1)
    await user.click(screen.getByRole('button', { name: /暂存托管原件（1）/ }))
    await user.click(screen.getByRole('button', { name: '复制位置：public-b.fid' }))

    // Switch numeric batchKey: 1 -> 2
    rerenderNumeric(
      <StrictMode>
        <FilesView
          batchKey={2}
          inputs={[SYNTHETIC_G12_INPUTS[0]!]}
          existingFiles={[fileA, fileB]}
          onCopyLocator={onCopyLocator}
          onStageManaged={onStageManaged}
        />
      </StrictMode>,
    )

    // A1-F5: filters reset to 'all' on batchKey change
    expect(screen.getByRole('button', { name: '全部' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: '全部已登记' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: '无效条目' }).getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByRole('button', { name: '外链缺失' }).getAttribute('aria-pressed')).toBe('false')

    // Switch numeric batchKey back: 2 -> 1
    rerenderNumeric(
      <StrictMode>
        <FilesView
          batchKey={1}
          inputs={[SYNTHETIC_G12_INPUTS[0]!]}
          existingFiles={[fileA, fileB]}
          onCopyLocator={onCopyLocator}
          onStageManaged={onStageManaged}
        />
      </StrictMode>,
    )

    // Settle epoch-1 promises after returning to batchKey=1 -> MUST be dropped by batchEpochRef!
    await act(async () => {
      resolveStage1()
      resolveCopy2()
      await Promise.resolve()
    })
    expect(screen.getByTestId('files-live-status').textContent).toBe('')
  })

  test('Axis 4 safe display & A2-F1/A2-F8 UI staging: neutralizes RLO spoofing with <bdi>+[U+XXXX] without mutating raw copy/stage payloads, and blocks invalid duplicate/mixed bare staging', async () => {
    const user = userEvent.setup()

    // Pure helper checks: escapes overrides/isolates/controls, preserves benign LRM/RLM/ALM & normal text
    expect(formatSafeDisplayText('report\u202Egpj.exe')).toBe('report[U+202E]gpj.exe')
    expect(formatSafeDisplayText('a\u2066b\u2069c\u0000d\u2028e\u007Ff')).toBe(
      'a[U+2066]b[U+2069]c[U+0000]d[U+2028]e[U+007F]f',
    )
    expect(formatSafeDisplayText('LTR\u200E\u200F\u061C中文🧪')).toBe('LTR\u200E\u200F\u061C中文🧪')

    const rawSpoofPath = 'D:/Lab/report\u202Egpj.exe'
    const onCopyLocator = vi.fn()
    const onStageManaged = vi.fn()
    const onRelocateExternal = vi.fn()

    const spoofExisting: ExistingFileReference = {
      id: 'ext-rlo',
      sourceId: 'src\u202E01',
      version: 1,
      label: 'label\u202Egpj.exe',
      basename: 'report\u202Egpj.exe',
      relativePath: rawSpoofPath,
      device: 'dev\u202E01',
      availability: 'external',
      isCurrentDevice: false,
      relocationHistory: [
        {
          fromLocator: 'C:/old\u202Egpj.exe',
          toLocator: rawSpoofPath,
          changedAt: '2026-12-22T08:00:00Z',
          reason: 'note\u202Ehide',
        },
      ],
    }

    render(
      <StrictMode>
        <FilesView
          inputs={[
            {
              id: 'rlo-preview',
              name: 'report\u202Egpj.exe',
              relativePath: 'dir/report\u202Egpj.exe',
              bytes: 64,
              origin: 'directory_picker',
            },
            // A2-F1: NFC duplicate managed pair -> both invalid, excluded from staging
            { id: 'dup-1', name: 'fid', relativePath: '\u00E9/fid', bytes: 32, origin: 'directory_picker' },
            { id: 'dup-2', name: 'fid', relativePath: 'e\u0301/fid', bytes: 32, origin: 'directory_picker' },
            // A2-F8: valid managed directory entry + bare managed entry -> bare demoted to needs_manual_locator
            { id: 'dir-valid', name: 'ok.fid', relativePath: 'run1/ok.fid', bytes: 64, origin: 'directory_picker' },
            { id: 'bare-mixed', name: 'bare.txt', relativePath: null, hasRealPath: false, bytes: 64, origin: 'file_picker' },
          ]}
          existingFiles={[spoofExisting]}
          onCopyLocator={onCopyLocator}
          onStageManaged={onStageManaged}
          onRelocateExternal={onRelocateExternal}
        />
      </StrictMode>,
    )

    // Zero raw U+202E characters rendered in visible DOM text!
    expect(document.body.textContent).not.toContain('\u202E')
    const rloCard = document.querySelector('[data-entry-id="rlo-preview"]') as HTMLElement
    const rloBdi = rloCard.querySelector('bdi')
    expect(rloBdi?.textContent).toBe('report[U+202E]gpj.exe')

    // Copy button uses safe aria-label, yet passes UNMUTATED raw path to onCopyLocator!
    const copyBtn = screen.getByRole('button', { name: '复制位置：label[U+202E]gpj.exe' })
    await user.click(copyBtn)
    expect(onCopyLocator).toHaveBeenCalledWith(rawSpoofPath)
    expect(screen.getByTestId('files-live-status').textContent).toContain('D:/Lab/report[U+202E]gpj.exe')
    expect(screen.getByTestId('files-live-status').textContent).not.toContain('\u202E')

    // Open Relocate dialog -> dialog current metadata also escapes U+202E inside <bdi>
    await user.click(screen.getByRole('button', { name: '重新定位：label[U+202E]gpj.exe' }))
    expect(document.body.textContent).not.toContain('\u202E')
    expect(document.body.textContent).toContain('src[U+202E]01')
    await user.click(screen.getByRole('button', { name: '取消' }))

    // Only the 1 valid directory entry ('dir-valid') is stageable; NFC duplicates & bare-mixed entry are excluded!
    expect(screen.getByTestId('summary-needs-manual').textContent).toBe('1')
    const stageBtn = screen.getByRole('button', { name: /暂存托管原件（1）/ })
    await user.click(stageBtn)
    expect(onStageManaged).toHaveBeenCalledTimes(1)
    expect(onStageManaged.mock.calls[0]![0].map((e: PreviewedPathEntry) => e.entryId)).toEqual(['dir-valid'])
  })

  test('Codex 778cb80 G12: FilesView managed directory staging matches contracts/directory.ts across ß/SS, NFC/NFD, Greek οσ/ος, 17x120 😀 >4096 UTF-16, single-item removal, and flat legacy files', async () => {
    const user = userEvent.setup()
    const toContractEntries = (entries: readonly PreviewedPathEntry[]) =>
      entries.map((entry, idx) => ({
        localFileId: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
        name: entry.basename,
        ...(entry.normalizedPath !== null ? { relativePath: entry.normalizedPath } : {}),
        bytes: entry.bytes ?? 12,
        sha256: 'a'.repeat(64),
        mediaType: 'application/octet-stream',
      }))

    const blockedCases: readonly { readonly title: string; readonly inputs: readonly RawPathFileInput[] }[] = [
      {
        title: '1. sharp-s ß vs SS/file',
        inputs: [
          { id: 'c1-a', name: 'file', relativePath: 'ß/file', bytes: 12, origin: 'directory_picker' },
          { id: 'c1-b', name: 'file', relativePath: 'SS/file', bytes: 12, origin: 'directory_picker' },
        ],
      },
      {
        title: '2. NFC é/fid vs NFD e\\u0301/fid',
        inputs: [
          { id: 'c2-a', name: 'fid', relativePath: '\u00e9/fid', bytes: 12, origin: 'directory_picker' },
          { id: 'c2-b', name: 'fid', relativePath: 'e\u0301/fid', bytes: 12, origin: 'directory_picker' },
        ],
      },
      {
        title: '3. Greek οσ/fid vs ος/fid',
        inputs: [
          { id: 'c3-a', name: 'fid', relativePath: 'οσ/fid', bytes: 12, origin: 'directory_picker' },
          { id: 'c3-b', name: 'fid', relativePath: 'ος/fid', bytes: 12, origin: 'directory_picker' },
        ],
      },
      {
        title: '4. 17x120 😀 + fid (>4096 UTF-16 units)',
        inputs: [
          {
            id: 'c4-a',
            name: 'fid',
            relativePath: `${Array.from({ length: 17 }, () => '😀'.repeat(120)).join('/')}/fid`,
            bytes: 12,
            origin: 'directory_picker',
          },
        ],
      },
    ]

    for (const tc of blockedCases) {
      const onStageManaged = vi.fn()
      const view = render(
        <StrictMode>
          <FilesView inputs={tc.inputs} onStageManaged={onStageManaged} />
        </StrictMode>,
      )
      const stageBtn = screen.getByRole('button', { name: /暂存托管原件（0）/ }) as HTMLButtonElement
      expect(stageBtn.disabled, tc.title).toBe(true)
      view.unmount()
    }

    // Positive control 1: removing one colliding entry unblocks remaining entry with raw name intact
    const onStageUnblocked = vi.fn()
    const { rerender, unmount } = render(
      <StrictMode>
        <FilesView
          inputs={[
            { id: 'c1-a', name: 'file', relativePath: 'ß/file', bytes: 12, origin: 'directory_picker' },
            { id: 'c1-b', name: 'file', relativePath: 'SS/file', bytes: 12, origin: 'directory_picker' },
          ]}
          onStageManaged={onStageUnblocked}
        />
      </StrictMode>,
    )
    expect((screen.getByRole('button', { name: /暂存托管原件（0）/ }) as HTMLButtonElement).disabled).toBe(true)
    rerender(
      <StrictMode>
        <FilesView
          inputs={[{ id: 'c1-a', name: 'file', relativePath: 'ß/file', bytes: 12, origin: 'directory_picker' }]}
          onStageManaged={onStageUnblocked}
        />
      </StrictMode>,
    )
    await user.click(screen.getByRole('button', { name: /暂存托管原件（1）/ }))
    expect(onStageUnblocked).toHaveBeenCalledTimes(1)
    const stagedUnblocked = onStageUnblocked.mock.calls[0]![0] as readonly PreviewedPathEntry[]
    expect(stagedUnblocked[0]?.normalizedPath).toBe('ß/file')
    expect(validDirectory(toContractEntries(stagedUnblocked))).toBe(true)
    unmount()

    // Positive control 2: distinct directories a/fid & b/fid both stage and pass validDirectory
    const onStageDistinct = vi.fn()
    const distinctView = render(
      <StrictMode>
        <FilesView
          inputs={[
            { id: 'd-a', name: 'fid', relativePath: 'a/fid', bytes: 12, origin: 'directory_picker' },
            { id: 'd-b', name: 'fid', relativePath: 'b/fid', bytes: 12, origin: 'directory_picker' },
          ]}
          onStageManaged={onStageDistinct}
        />
      </StrictMode>,
    )
    await user.click(screen.getByRole('button', { name: /暂存托管原件（2）/ }))
    expect(validDirectory(toContractEntries(onStageDistinct.mock.calls[0]![0]))).toBe(true)
    distinctView.unmount()

    // Positive control 3: legacy flat same-name files (no relativePath) remain stageable and pass validDirectory
    const onStageFlat = vi.fn()
    const flatView = render(
      <StrictMode>
        <FilesView
          inputs={[
            { id: 'f-1', name: 'fid', relativePath: null, hasRealPath: false, bytes: 12, origin: 'file_picker' },
            { id: 'f-2', name: 'fid', relativePath: null, hasRealPath: false, bytes: 12, origin: 'file_picker' },
          ]}
          onStageManaged={onStageFlat}
        />
      </StrictMode>,
    )
    await user.click(screen.getByRole('button', { name: /暂存托管原件（2）/ }))
    expect(validDirectory(toContractEntries(onStageFlat.mock.calls[0]![0]))).toBe(true)
    flatView.unmount()
  })

  test('G12 511abe8 rework: manual absolute locator C:/Lab/not-raw.tif on bare raw.tif never stages bytes as not-raw.tif or mixes absolute paths, while legal relative backfill L/2/raw.tif stages cleanly', async () => {
    const makeRelFile = (content: string, name: string, rel?: string): File => {
      const f = new File([content], name, { type: 'application/octet-stream' })
      if (rel !== undefined) {
        Object.defineProperty(f, 'webkitRelativePath', { value: rel, configurable: true })
      }
      return f
    }

    const { user, onStageManaged, onStageExternal, getInputs } = renderControlledFilesView()
    const dirInput = screen.getByTestId('files-dir-input') as HTMLInputElement
    const multiInput = screen.getByTestId('files-multi-input') as HTMLInputElement

    const fidFile = makeRelFile('FID-BYTES-01', 'fid', 'L/1/fid')
    const rawFile = makeRelFile('RAW-TIF-BYTES-99', 'raw.tif')

    fireEvent.change(dirInput, { target: { files: [fidFile] } })
    fireEvent.change(multiInput, { target: { files: [rawFile] } })

    // 1. Initial staging includes ONLY fid
    await user.click(screen.getByRole('button', { name: /暂存托管原件（1）/ }))
    expect(onStageManaged).toHaveBeenCalledTimes(1)
    expect(onStageManaged.mock.calls[0]![0].map((e) => [e.basename, e.normalizedPath])).toEqual([
      ['fid', 'L/1/fid'],
    ])
    expect(onStageManaged.mock.calls[0]![1].get('directory_picker-1')).toBe(fidFile)
    expect(onStageManaged.mock.calls[0]![1].size).toBe(1)

    // 2. Manual relative leaf spoof & non-canonical syntax rejected inline without mutating raw.tif
    const manualInput = () =>
      screen.getByTestId('manual-locator-input-file_picker-2') as HTMLInputElement
    const saveRawBtn = () => screen.getByRole('button', { name: '保存手工位置：raw.tif' })

    for (const badRel of ['L/2/not-raw.tif', 'L/./raw.tif', 'L\\2\\raw.tif', 'L//raw.tif', 'L/2/raw.tif/']) {
      fireEvent.change(manualInput(), { target: { value: badRel } })
      await user.click(saveRawBtn())
      const card = document.querySelector('[data-entry-id="file_picker-2"]') as HTMLElement
      expect(card.getAttribute('data-availability'), badRel).toBe('needs_manual_locator')
      expect(within(card).getByRole('alert'), badRel).toBeTruthy()
    }

    // 3. Filling C:/Lab/not-raw.tif converts raw.tif to external_only, preserves basename='raw.tif', drops File handle
    fireEvent.change(manualInput(), { target: { value: 'C:/Lab/not-raw.tif' } })
    await user.click(saveRawBtn())

    const rawCard = document.querySelector('[data-entry-id="file_picker-2"]') as HTMLElement
    expect(rawCard.getAttribute('data-availability')).toBe('external_only')
    expect(within(rawCard).getByText('raw.tif')).toBeTruthy()
    expect(within(rawCard).getByText('C:/Lab/not-raw.tif')).toBeTruthy()
    expect(rawCard.querySelector('[data-file-handle="held"]')).toBeNull()
    expect(getInputs()[1]?.name).toBe('raw.tif')
    expect(getInputs()[1]?.externalOnly).toBe(true)

    // onStageManaged STILL stages ONLY fid (zero absolute paths, zero mislabeled raw.tif bytes)
    await user.click(screen.getByRole('button', { name: /暂存托管原件（1）/ }))
    expect(onStageManaged).toHaveBeenCalledTimes(2)
    expect(onStageManaged.mock.calls[1]![0].map((e) => [e.basename, e.normalizedPath])).toEqual([
      ['fid', 'L/1/fid'],
    ])
    expect(onStageManaged.mock.calls[1]![1].size).toBe(1)
    expect(onStageManaged.mock.calls[1]![1].get('directory_picker-1')).toBe(fidFile)
    expect(
      validDirectory(
        onStageManaged.mock.calls[1]![0].map((e) => ({
          name: e.basename,
          ...(e.normalizedPath !== null ? { relativePath: e.normalizedPath } : {}),
        })),
      ),
    ).toBe(true)

    // External-only staging includes both fid and raw.tif (with basename='raw.tif' intact)
    await user.click(screen.getByRole('button', { name: /仅登记外部位置（2）/ }))
    expect(onStageExternal).toHaveBeenCalledTimes(1)
    expect(
      onStageExternal.mock.calls[0]![0].map((e) => [e.basename, e.rawName, e.normalizedPath]),
    ).toEqual([
      ['fid', 'fid', 'L/1/fid'],
      ['raw.tif', 'raw.tif', 'C:/Lab/not-raw.tif'],
    ])

    // 4. Positive control: add another bare raw.tif, try colliding prefix L/1/fid/raw.tif (blocked), then fix to L/2/raw.tif -> stages BOTH managed with real File handles!
    const rawFile2 = makeRelFile('RAW-TIF-VALID-02', 'raw.tif')
    fireEvent.change(multiInput, { target: { files: [rawFile2] } })
    const raw2Input = () =>
      screen.getByTestId('manual-locator-input-file_picker-3') as HTMLInputElement
    const saveRaw2Btn = () => screen.getByRole('button', { name: '保存手工位置：raw.tif' })

    fireEvent.change(raw2Input(), { target: { value: 'L/1/fid/raw.tif' } })
    await user.click(saveRaw2Btn())
    expect(
      (screen.getByRole('button', { name: /暂存托管原件（0）/ }) as HTMLButtonElement).disabled,
    ).toBe(true)

    fireEvent.change(raw2Input(), { target: { value: 'L/2/raw.tif' } })
    await user.click(saveRaw2Btn())

    await user.click(screen.getByRole('button', { name: /暂存托管原件（2）/ }))
    expect(onStageManaged).toHaveBeenCalledTimes(3)
    const stagedBoth = onStageManaged.mock.calls[2]![0]
    const stagedBothFiles = onStageManaged.mock.calls[2]![1]
    expect(stagedBoth.map((e) => [e.basename, e.normalizedPath])).toEqual([
      ['fid', 'L/1/fid'],
      ['raw.tif', 'L/2/raw.tif'],
    ])
    expect(stagedBothFiles.get('directory_picker-1')).toBe(fidFile)
    expect(stagedBothFiles.get('file_picker-3')).toBe(rawFile2)
    expect(
      validDirectory(
        stagedBoth.map((e) => ({
          name: e.basename,
          ...(e.normalizedPath !== null ? { relativePath: e.normalizedPath } : {}),
        })),
      ),
    ).toBe(true)

    // 5. Removing L/1/fid while adding another bare file keeps bare file demoted because L/2/raw.tif is still a managed directory entry
    const otherBare = makeRelFile('OTHER', 'other.tif')
    fireEvent.change(multiInput, { target: { files: [otherBare] } })
    await user.click(screen.getByRole('button', { name: '移除第 1 项：fid' }))
    const otherCard = document.querySelector('[data-entry-id="file_picker-4"]') as HTMLElement
    expect(otherCard.getAttribute('data-availability')).toBe('needs_manual_locator')
  })

  test('G12 511abe8 rework edges: File handle mismatch blocking, ID-less initialManagedFiles anti-shift, truncated File retention, re-select, clearing device, and mid-flight disabled/A->B->A isolation', async () => {
    const user = userEvent.setup()

    // 1. Mismatched initialManagedFiles File.name ('spoof.tif' for 'raw.tif') is blocked from managed staging
    const validFidFile = new File(['FID-DATA'], 'fid')
    const spoofFile = new File(['RAW-DATA'], 'spoof.tif')
    const onStageMismatch = vi.fn<
      (entries: readonly PreviewedPathEntry[], files: ReadonlyMap<string, File>) => void
    >()
    const v1 = render(
      <StrictMode>
        <FilesView
          inputs={[
            { id: 'e-fid', name: 'fid', relativePath: 'L/1/fid', bytes: 8, origin: 'directory_picker' },
            { id: 'e-raw', name: 'raw.tif', relativePath: 'L/2/raw.tif', bytes: 8, origin: 'directory_picker' },
          ]}
          initialManagedFiles={
            new Map([
              ['e-fid', validFidFile],
              ['e-raw', spoofFile],
            ])
          }
          onStageManaged={onStageMismatch}
        />
      </StrictMode>,
    )
    expect(
      document.querySelector('[data-entry-id="e-raw"] [data-file-handle="mismatch"]'),
    ).toBeTruthy()
    await user.click(screen.getByRole('button', { name: /暂存托管原件（1）/ }))
    expect(onStageMismatch).toHaveBeenCalledTimes(1)
    expect(onStageMismatch.mock.calls[0]![0].map((e) => e.entryId)).toEqual(['e-fid'])
    expect(onStageMismatch.mock.calls[0]![1].get('e-fid')).toBe(validFidFile)
    expect(onStageMismatch.mock.calls[0]![1].has('e-raw')).toBe(false)
    v1.unmount()

    // 2. Deleting ID-less itemA never shifts initialManagedFiles['path-entry-1'] onto itemB even when Map is recreated inline
    const itemA: RawPathFileInput = { name: 'fid', relativePath: 'L/1/fid', bytes: 16, origin: 'directory_picker' }
    const itemB: RawPathFileInput = { name: 'fid', relativePath: 'L/2/fid', bytes: 16, origin: 'directory_picker' }
    const fileA = new File(['FIRST-BYTES-0001'], 'fid')
    const onStageShift = vi.fn<
      (entries: readonly PreviewedPathEntry[], files: ReadonlyMap<string, File>) => void
    >()
    const v2 = render(
      <StrictMode>
        <FilesView
          inputs={[itemA, itemB]}
          initialManagedFiles={new Map([['path-entry-1', fileA]])}
          onStageManaged={onStageShift}
        />
      </StrictMode>,
    )
    v2.rerender(
      <StrictMode>
        <FilesView
          inputs={[itemB]}
          initialManagedFiles={new Map([['path-entry-1', fileA]])}
          onStageManaged={onStageShift}
        />
      </StrictMode>,
    )
    await user.click(screen.getByRole('button', { name: /暂存托管原件（1）/ }))
    expect(onStageShift).toHaveBeenCalledTimes(1)
    expect(onStageShift.mock.calls[0]![1].size).toBe(0)
    v2.unmount()

    // 3. Truncated preview preserves picked File handles beyond maxEntries when earlier item is removed; re-selecting same file after delete binds new bytes
    const { onStageManaged: onStageTrunc, unmount: unmountTrunc } = renderControlledFilesView({
      limits: { promptBytes: 1024, maxFileBytes: 4096, maxEntries: 1 },
    })
    const multiInput = screen.getByTestId('files-multi-input') as HTMLInputElement
    const f1 = new File(['ONE-V1'], 'one.csv')
    const f2 = new File(['TWO-V1'], 'two.csv')
    fireEvent.change(multiInput, { target: { files: [f1, f2] } })
    await user.click(screen.getByRole('button', { name: '移除第 1 项：one.csv' }))
    await user.click(screen.getByRole('button', { name: /暂存托管原件（1）/ }))
    expect(onStageTrunc).toHaveBeenCalledTimes(1)
    expect(onStageTrunc.mock.calls[0]![1].get('file_picker-2')).toBe(f2)
    unmountTrunc()

    // 4. Clearing device in inline manual locator editor removes previous device, and over_hard_limit stays externalOnly
    const validRel = validateManualLocatorEdit('L/2/huge.bin')
    expect(validRel.ok).toBe(true)
    if (validRel.ok) {
      const updated = applyManualLocatorToInputs(
        [
          {
            id: 'big-1',
            name: 'huge.bin',
            relativePath: 'old/huge.bin',
            device: 'Old-Dev',
            bytes: 200_000_000,
            hasRealPath: false,
          },
        ],
        { entryId: 'big-1', orderIndex: 0 },
        validRel,
        { maxFileBytes: 100 * 1024 * 1024 },
      )
      expect(updated[0]?.externalOnly).toBe(true)
      expect(updated[0]?.device).toBeUndefined()
      expect(updated[0]?.relativePath).toBeNull()
    }

    // 5. Mid-flight disabled revocation & A->B->A account switch discard late async onStageManaged settlement
    let resolvePending!: () => void
    const onStageAsync = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvePending = resolve
        }),
    )
    const v5 = render(
      <StrictMode>
        <FilesView
          batchKey="acct-A"
          inputs={[SYNTHETIC_G12_INPUTS[0]!]}
          onStageManaged={onStageAsync}
        />
      </StrictMode>,
    )
    await user.click(screen.getByRole('button', { name: /暂存托管原件（1）/ }))
    v5.rerender(
      <StrictMode>
        <FilesView
          batchKey="acct-A"
          disabled={true}
          inputs={[SYNTHETIC_G12_INPUTS[0]!]}
          onStageManaged={onStageAsync}
        />
      </StrictMode>,
    )
    v5.rerender(
      <StrictMode>
        <FilesView
          batchKey="acct-A"
          disabled={false}
          inputs={[SYNTHETIC_G12_INPUTS[0]!]}
          onStageManaged={onStageAsync}
        />
      </StrictMode>,
    )
    await act(async () => {
      resolvePending()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByTestId('files-live-status').textContent).not.toContain('已暂存 1 项托管原件')

    // A -> B -> A roundtrip during pending async stage discards old acct-A settlement
    let resolveA!: () => void
    onStageAsync.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveA = resolve
        }),
    )
    await user.click(screen.getByRole('button', { name: /暂存托管原件（1）/ }))
    v5.rerender(
      <StrictMode>
        <FilesView
          batchKey="acct-B"
          inputs={[SYNTHETIC_G12_INPUTS[1]!]}
          onStageManaged={onStageAsync}
        />
      </StrictMode>,
    )
    v5.rerender(
      <StrictMode>
        <FilesView
          batchKey="acct-A"
          inputs={[SYNTHETIC_G12_INPUTS[0]!]}
          onStageManaged={onStageAsync}
        />
      </StrictMode>,
    )
    await act(async () => {
      resolveA()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByTestId('files-live-status').textContent).not.toContain('已暂存 1 项托管原件')
    v5.unmount()
  })

  test('e3f22d7 uncertain relocation outcome: post-persist TypeError(Failed to fetch) never claims unchanged, locks direct resend across close/reopen, and clears on version refresh or batchKey switch', async () => {
    const user = userEvent.setup()
    expect(classifyMutationFailure(new TypeError('Failed to fetch'))).toBe('uncertain')
    expect(classifyMutationFailure({ code: 'CONFLICT', response: { status: 504 } })).toBe('uncertain')
    expect(classifyMutationFailure({ status: 409 })).toBe('definite_rejection')

    const baseFile: ExistingFileReference = SYNTHETIC_G12_EXISTING_FILES[1]!
    let persisted = false
    const onRelocateExternal = vi.fn(async () => {
      persisted = true
      throw new TypeError('Failed to fetch')
    })

    const { rerender, unmount } = render(
      <StrictMode>
        <FilesView
          batchKey="acct-A"
          inputs={[]}
          existingFiles={[baseFile]}
          onRelocateExternal={onRelocateExternal}
        />
      </StrictMode>,
    )

    const card = () =>
      document.querySelector(`[data-existing-file-id="${baseFile.id}"]`) as HTMLElement
    await user.click(within(card()).getByRole('button', { name: `重新定位：${baseFile.label}` }))
    fireEvent.change(screen.getByLabelText('新文件位置（必填）'), {
      target: { value: '//lab-nas/sem-archive/2026/after_drop.tif' },
    })
    await user.click(screen.getByRole('button', { name: '确认重新定位' }))
    expect(persisted).toBe(true)
    expect(onRelocateExternal).toHaveBeenCalledTimes(1)

    const dialogAlert = screen.getByRole('alert')
    expect(dialogAlert.getAttribute('data-outcome-status')).toBe('uncertain')
    expect(dialogAlert.textContent).not.toContain('未改变')
    expect(dialogAlert.textContent).toContain('未收到重新定位确认回执')
    const lockedSubmit = screen.getByRole('button', {
      name: '待核对结果（不可直接重发）',
    }) as HTMLButtonElement
    expect(lockedSubmit.disabled).toBe(true)
    expect((screen.getByLabelText('新文件位置（必填）') as HTMLInputElement).disabled).toBe(true)

    // Closing dialog keeps uncertain banner and disables re-opening on the same stale file snapshot
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.getByTestId('relocate-uncertain-notice').textContent).toContain('未收到确认回执')
    const lockedCardBtn = within(card()).getByRole('button', {
      name: `重新定位：${baseFile.label}`,
    }) as HTMLButtonElement
    expect(lockedCardBtn.disabled).toBe(true)

    // Host refreshes file version -> clears uncertain lock cleanly
    const refreshedFile: ExistingFileReference = {
      ...baseFile,
      version: baseFile.version + 1,
      relativePath: '//lab-nas/sem-archive/2026/after_drop.tif',
    }
    rerender(
      <StrictMode>
        <FilesView
          batchKey="acct-A"
          inputs={[]}
          existingFiles={[refreshedFile]}
          onRelocateExternal={onRelocateExternal}
        />
      </StrictMode>,
    )
    expect(screen.queryByTestId('relocate-uncertain-notice')).toBeNull()
    expect(
      (within(card()).getByRole('button', { name: `重新定位：${baseFile.label}` }) as HTMLButtonElement)
        .disabled,
    ).toBe(false)

    // Re-trigger uncertain failure, then verify batchKey switch clears lock with zero bleed
    await user.click(within(card()).getByRole('button', { name: `重新定位：${baseFile.label}` }))
    fireEvent.change(screen.getByLabelText('新文件位置（必填）'), {
      target: { value: '//lab-nas/sem-archive/2026/after_drop_2.tif' },
    })
    await user.click(screen.getByRole('button', { name: '确认重新定位' }))
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.getByTestId('relocate-uncertain-notice')).toBeTruthy()

    rerender(
      <StrictMode>
        <FilesView
          batchKey="acct-B"
          inputs={[]}
          existingFiles={[baseFile]}
          onRelocateExternal={onRelocateExternal}
        />
      </StrictMode>,
    )
    expect(screen.queryByTestId('relocate-uncertain-notice')).toBeNull()
    unmount()
  })
})
