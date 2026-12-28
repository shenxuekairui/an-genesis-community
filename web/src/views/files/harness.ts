import { createElement, StrictMode, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { FilesView } from './FilesView.tsx'
import type {
  AmbiguityResolutionDecision,
  ExistingFileReference,
  FilesHierarchyMode,
  PathMatchCandidate,
  PathPreviewLimits,
  PreviewedPathEntry,
  RawPathFileInput,
  RelocateExternalRequest,
  ReverseTraceTarget,
} from './types.ts'

export const SYNTHETIC_G12_CANDIDATES: readonly PathMatchCandidate[] = [
  {
    targetId: 'run-e018-l18',
    targetKind: 'sample',
    label: 'L-18（B 组苹果酸电解）',
    matchTokens: ['NMR_L18', 'L-18', 'fid'],
    contextLabel: '2026-12-22 恒电位运行',
  },
  {
    targetId: 'run-e019-l18-recheck',
    targetKind: 'measurement',
    label: 'L-18 复测核磁（次日回传）',
    matchTokens: ['NMR_L18', 'fid'],
    contextLabel: '2026-12-23 Bruker-400 复测',
  },
  {
    targetId: 'site-ac20-north',
    targetKind: 'site',
    label: '北坡观测点 S-02（AC20 现场巡检）',
    matchTokens: ['site_north', 'obs'],
    contextLabel: '多图现场观察',
  },
]

export const SYNTHETIC_G12_INPUTS: readonly RawPathFileInput[] = [
  {
    id: 'g12-nmr-1',
    name: 'fid',
    relativePath: 'NMR_L18/1/fid',
    device: 'Bruker-400',
    bytes: 4_194_304,
    mediaType: 'application/octet-stream',
    hasRealPath: true,
    origin: 'directory_picker',
    timestamps: {
      capturedAt: '2026-12-23T09:10:00+08:00',
      occurred: {
        localDate: '2026-12-22',
        localTime: '14:20',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      },
      syncedAt: null,
    },
  },
  {
    id: 'g12-nmr-2',
    name: 'fid',
    relativePath: 'NMR_L18/2/fid',
    device: 'Bruker-400',
    bytes: 5_242_880,
    mediaType: 'application/octet-stream',
    hasRealPath: true,
    origin: 'directory_picker',
    timestamps: {
      capturedAt: '2026-12-23T09:35:00+08:00',
      occurred: {
        localDate: '2026-12-22',
        localTime: '14:20',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      },
      syncedAt: null,
    },
  },
  {
    id: 'g12-denied',
    name: 'protected_calibration.raw',
    relativePath: 'NMR_L18/restricted/protected_calibration.raw',
    device: 'Bruker-400',
    bytes: null,
    permissionDenied: true,
    origin: 'directory_picker',
  },
  {
    id: 'g12-fakepath',
    name: 'C:\\fakepath\\gel_scan_raw.tif',
    locator: 'C:\\fakepath\\gel_scan_raw.tif',
    bytes: 2_048_000,
    mediaType: 'image/tiff',
    hasRealPath: false,
    origin: 'file_picker',
  },
  {
    id: 'g12-ac20-photo-1',
    name: 'obs_01.jpg',
    relativePath: 'site_north/obs_01.jpg',
    device: '野外手机-A',
    bytes: 1_850_000,
    mediaType: 'image/jpeg',
    hasRealPath: true,
    origin: 'directory_picker',
    timestamps: {
      capturedAt: '2026-12-20T08:15:00+08:00',
      occurred: {
        localDate: '2026-12-19',
        precision: 'day',
      },
      syncedAt: '2026-12-21T19:40:00+08:00',
    },
  },
  {
    id: 'g12-ac20-photo-2',
    name: 'obs_02.jpg',
    relativePath: 'site_north/obs_02.jpg',
    device: '野外手机-A',
    bytes: 1_920_000,
    mediaType: 'image/jpeg',
    hasRealPath: true,
    origin: 'directory_picker',
    timestamps: {
      capturedAt: '2026-12-20T08:18:00+08:00',
      occurred: {
        localDate: '2026-12-20',
        precision: 'day',
      },
      syncedAt: '2026-12-21T19:42:00+08:00',
    },
  },
]

export const SYNTHETIC_G12_EXISTING_FILES: readonly ExistingFileReference[] = [
  {
    id: 'ext-bruker-other-device',
    sourceId: '00000000-0000-4000-a000-000000000101',
    version: 1,
    label: 'L-18 核磁原始采集包（仪器工作站）',
    basename: 'fid',
    relativePath: 'D:/BrukerData/2026/NMR_L18/1/fid',
    device: '核磁工作站-400MHz',
    availability: 'external',
    isCurrentDevice: false,
    bytes: 4_194_304,
    orderIndex: 0,
    timestamps: {
      capturedAt: '2026-12-23T09:10:00+08:00',
      occurred: {
        localDate: '2026-12-22',
        localTime: '14:20',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      },
      syncedAt: '2026-12-23T10:05:00+08:00',
    },
    traceRoot: {
      kind: 'source',
      id: '00000000-0000-4000-a000-000000000101',
      version: 1,
    },
  },
  {
    id: 'ext-missing-nas',
    sourceId: '00000000-0000-4000-a000-000000000102',
    version: 2,
    label: 'SEM 大体积电镜原片（已迁移外链）',
    basename: 'T18_surface_50kx.tif',
    relativePath: '//lab-nas/sem-temp/T18_surface_50kx.tif',
    device: '实验室共享盘-NAS',
    availability: 'missing',
    isCurrentDevice: false,
    bytes: 162_000_000,
    orderIndex: 1,
    relocationHistory: [
      {
        fromLocator: 'E:/SEM_Capture/T18_surface_50kx.tif',
        toLocator: '//lab-nas/sem-temp/T18_surface_50kx.tif',
        changedAt: '2026-12-22T20:00:00+08:00',
        reason: '电镜机本地磁盘清理，临时迁移至共享盘',
      },
    ],
    traceRoot: {
      kind: 'source',
      id: '00000000-0000-4000-a000-000000000102',
      version: 2,
    },
  },
  {
    id: 'managed-ac20-01',
    sourceId: '00000000-0000-4000-a000-000000000103',
    version: 1,
    label: '北坡观测点记录本扫描页',
    basename: 'page_34_site_north.jpg',
    relativePath: 'site_north/page_34_site_north.jpg',
    device: '本机浏览器',
    availability: 'managed',
    isCurrentDevice: true,
    bytes: 1_120_000,
    orderIndex: 2,
    traceRoot: {
      kind: 'file',
      id: '00000000-0000-4000-a000-000000000103',
      version: 1,
    },
  },
]

export type FilesHarnessEventLog = {
  resolutions: { readonly entryId: string, readonly decision: AmbiguityResolutionDecision }[]
  stagedManaged: (readonly PreviewedPathEntry[])[]
  stagedManagedFiles: ReadonlyMap<string, File>[]
  stagedExternal: (readonly PreviewedPathEntry[])[]
  relocations: RelocateExternalRequest[]
  copiedLocators: string[]
  reverseTraces: ReverseTraceTarget[]
  cancels: number
}

export type MountFilesHarnessOptions = {
  readonly inputs?: readonly RawPathFileInput[] | undefined
  readonly batchKey?: string | undefined
  readonly candidates?: readonly PathMatchCandidate[] | undefined
  readonly existingFiles?: readonly ExistingFileReference[] | undefined
  readonly limits?: PathPreviewLimits | undefined
  readonly initialMode?: FilesHierarchyMode | undefined
}

// Dev / Playwright mount harness strictly inside web/src/views/files/.
// Never imported by FilesView.tsx, index.ts, or production bundles.
export function mountFilesViewHarness(
  container: HTMLElement,
  options: MountFilesHarnessOptions = {},
): { log: FilesHarnessEventLog, unmount: () => void } {
  const log: FilesHarnessEventLog = {
    resolutions: [],
    stagedManaged: [],
    stagedManagedFiles: [],
    stagedExternal: [],
    relocations: [],
    copiedLocators: [],
    reverseTraces: [],
    cancels: 0,
  }

  function Harness() {
    const [inputs, setInputs] = useState<readonly RawPathFileInput[]>(
      options.inputs ?? SYNTHETIC_G12_INPUTS,
    )
    const [existingFiles, setExistingFiles] = useState<readonly ExistingFileReference[]>(
      options.existingFiles ?? SYNTHETIC_G12_EXISTING_FILES,
    )
    const [resolutions, setResolutions] = useState<
      Readonly<Record<string, AmbiguityResolutionDecision>>
    >({})
    const [status, setStatus] = useState('ready')

    return createElement(
      'main',
      { lang: 'zh-CN', style: { padding: '12px', maxWidth: '1080px', margin: '0 auto' } },
      createElement(FilesView, {
        inputs,
        batchKey: options.batchKey,
        onInputsChange: setInputs,
        candidates: options.candidates ?? SYNTHETIC_G12_CANDIDATES,
        limits: options.limits,
        existingFiles,
        initialMode: options.initialMode ?? 'flat',
        resolutions,
        onResolveAmbiguity: (entryId, decision) => {
          log.resolutions.push({ entryId, decision })
          setResolutions((prev) => ({ ...prev, [entryId]: decision }))
          const detail =
            decision.action === 'select_candidate'
              ? `${decision.action}:${decision.candidateKind}:${decision.candidateId}`
              : decision.action
          setStatus(`resolved:${entryId}:${detail}`)
        },
        onStageManaged: (entries, filesByEntryId) => {
          log.stagedManaged.push(entries)
          log.stagedManagedFiles.push(new Map(filesByEntryId))
          setStatus(`staged-managed:${entries.length}:files:${filesByEntryId.size}`)
        },
        onStageExternal: (entries) => {
          log.stagedExternal.push(entries)
          setStatus(`staged-external:${entries.length}`)
        },
        onRelocateExternal: (req) => {
          log.relocations.push(req)
          setExistingFiles((prev) =>
            prev.map((file) => {
              if (
                file.id !== req.fileId ||
                file.version !== req.expectedVersion ||
                file.sourceId !== req.sourceId
              ) {
                return file
              }
              const prevHistory = file.relocationHistory ?? []
              return {
                ...file,
                version: file.version + 1,
                relativePath: req.newLocator,
                device: req.device ?? file.device,
                availability: 'external',
                relocationHistory: [
                  ...prevHistory,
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
          setStatus(`relocated:${req.fileId}:v${req.expectedVersion}:${req.newLocator}`)
        },
        onCopyLocator: (locator) => {
          log.copiedLocators.push(locator)
          setStatus(`copied:${locator}`)
        },
        onOpenReverseTrace: (target) => {
          log.reverseTraces.push(target)
          setStatus(`trace:${target.fileId ?? target.entryId ?? target.label}`)
        },
        onCancel: () => {
          log.cancels += 1
          setStatus('cancelled')
        },
      }),
      createElement('output', { 'data-testid': 'harness-status' }, status),
    )
  }

  const root: Root = createRoot(container)
  root.render(createElement(StrictMode, null, createElement(Harness)))
  return {
    log,
    unmount: () => root.unmount(),
  }
}
