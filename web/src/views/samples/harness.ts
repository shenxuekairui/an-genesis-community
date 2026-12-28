import { createElement, StrictMode, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SamplesView } from './SamplesView.tsx'
import type {
  AnalysisVersionRef,
  ConfirmConsumeRequest,
  NoSampleTaskContext,
  ReverseTraceSectionData,
  SampleContextRecord,
  SampleUsageRef,
  SamplesViewMode,
  TraceRef,
} from './types.ts'

const id = (n: number) => '00000000-0000-4000-b000-' + String(n).padStart(12, '0')
const ref = <K extends TraceRef['kind']>(kind: K, n: number, version = 1): TraceRef => ({
  kind,
  id: id(n),
  version,
})

export const SYNTHETIC_SAMPLE_L18: SampleContextRecord = {
  sampleId: id(5),
  code: 'L-18',
  label: 'L-18 电解后液样',
  currentVersion: 3,
  currentState: '转移后',
  consumed: true,
  consumedConfirmed: false,
  upstreamBatchLabel: 'P-06 合成电极批次',
  parentSamples: [
    { sampleId: id(7), label: 'T-18 电极片（使用时）', relation: '取样自运行 E-018' },
    { sampleId: id(107), label: 'M-02 电解母液', relation: '分装来源' },
  ],
  childSamples: [
    { sampleId: id(105), label: 'L-18-A 分装子样', relation: '分装产出' },
    { sampleId: id(104), label: 'B-04 合批混合样', relation: '合批去向' },
  ],
  historicalSnapshots: [
    {
      version: 1,
      stateLabel: '制备完成',
      recordedAt: '2026-04-12T06:00:00Z',
      occurred: {
        localDate: '2026-04-12',
        localTime: '14:00',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      },
      note: '自 E-018 电解槽初采装瓶',
    },
    {
      version: 2,
      stateLabel: '取样后',
      recordedAt: '2026-04-12T06:35:00Z',
      occurred: {
        localDate: '2026-04-12',
        localTime: '14:30',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      },
      note: '已取 0.5 mL 用于 NMR 初测，余液原瓶低温静置',
    },
    {
      version: 3,
      stateLabel: '转移后',
      recordedAt: '2026-04-13T01:20:00Z',
      occurred: {
        localDate: '2026-04-13',
        localTime: '09:15',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      },
      note: '转移至棕色密封管用于次日重测与分装',
    },
  ],
  timeline: [
    {
      eventId: 'evt-prepare',
      kind: 'prepare',
      label: '从 E-018 电解槽初采留样',
      stateAfter: '制备完成',
      snapshotVersion: 1,
      occurred: {
        localDate: '2026-04-12',
        localTime: '14:00',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      },
      recordedAt: '2026-04-12T06:00:00Z',
      relatedRunId: id(6),
      relatedRunLabel: 'E-018',
      parentSampleIds: ['T-18'],
    },
    {
      eventId: 'evt-sampling',
      kind: 'sampling',
      label: '取样送检 NMR 初测',
      stateBefore: '制备完成',
      stateAfter: '取样后',
      snapshotVersion: 2,
      occurred: {
        localDate: '2026-04-12',
        localTime: '14:30',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      },
      recordedAt: '2026-04-12T06:35:00Z',
      relatedRunId: id(6),
      relatedRunLabel: 'E-018',
    },
    {
      eventId: 'evt-transfer',
      kind: 'transfer',
      label: '避光转移并分装留存',
      stateBefore: '取样后',
      stateAfter: '转移后',
      snapshotVersion: 3,
      occurred: {
        localDate: '2026-04-13',
        localTime: '09:15',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      },
      recordedAt: '2026-04-13T01:20:00Z',
      relatedRunId: id(20),
      relatedRunLabel: 'E-019 次日复测',
      childSampleIds: ['L-18-A', 'B-04'],
    },
  ],
  usages: [
    {
      usageId: 'use-e018',
      runId: id(6),
      runLabel: 'E-018',
      role: '初测取样输入',
      sampleVersion: 2,
      stateAtUse: '取样后',
      occurred: {
        localDate: '2026-04-12',
        localTime: '14:30',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      },
    },
    {
      usageId: 'use-e019',
      runId: id(20),
      runLabel: 'E-019 次日复测',
      role: '转移后重测输入',
      sampleVersion: 3,
      stateAtUse: '转移后',
      occurred: {
        localDate: '2026-04-13',
        localTime: '09:30',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      },
    },
  ],
  measurements: [
    {
      measurementId: id(3),
      label: '初测（NMR 1H）',
      isRetest: false,
      sampleVersion: 2,
      stateAtMeasurement: '取样后',
      occurred: {
        localDate: '2026-04-12',
        localTime: '15:00',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      },
      fileLabels: ['fid'],
      analyses: [
        {
          analysisId: id(9),
          version: 1,
          label: '处理',
          createdAt: '2026-04-12T08:10:00Z',
          summary: '默认自动相位与基线校正结果',
          sourceFileLabels: ['fid'],
        },
        {
          analysisId: id(9),
          version: 2,
          label: '重新处理',
          createdAt: '2026-04-12T10:45:00Z',
          summary: '手动基线修正并重新积分目标峰',
          isLatest: true,
          sourceFileLabels: ['fid'],
        },
      ],
      selectedAnalysisRef: null,
    },
    {
      measurementId: id(4),
      label: '重测（转移后 NMR 1H）',
      isRetest: true,
      sampleVersion: 3,
      stateAtMeasurement: '转移后',
      occurred: {
        localDate: '2026-04-13',
        localTime: '10:05',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      },
      fileLabels: ['fid（重测原件）'],
      analyses: [
        {
          analysisId: id(10),
          version: 1,
          label: '重测初算',
          createdAt: '2026-04-13T03:00:00Z',
          summary: '重测独立谱图积分结果，未覆盖初测',
          isLatest: true,
          sourceFileLabels: ['fid（重测原件）'],
        },
      ],
      selectedAnalysisRef: null,
    },
  ],
}

// Real-root reverse trace #1: strictly rooted at source/1/v1 (fid).
export const SYNTHETIC_REVERSE_TRACE_FID: ReverseTraceSectionData = {
  root: ref('source', 1, 1),
  rootLabel: 'fid',
  truncated: false,
  paths: [
    {
      pathId: 'path-l18-main',
      direction: 'upstream',
      steps: [
        { ref: ref('source', 1, 1), label: 'fid', availability: 'external' },
        { ref: ref('measurement', 3, 1), label: '初测', edgeRoleFromPrev: '原始谱' },
        {
          ref: ref('sample', 5, 2),
          label: 'L-18',
          state: '取样后',
          edgeRoleFromPrev: '初测',
        },
        { ref: ref('run', 6, 1), label: 'E-018', edgeRoleFromPrev: '取样' },
        {
          ref: ref('sample', 7, 1),
          label: 'T-18',
          state: '使用时',
          edgeRoleFromPrev: '输入',
        },
        { ref: ref('run', 8, 1), label: 'P-06', edgeRoleFromPrev: '制备' },
      ],
    },
  ],
}

// Real-root reverse trace #2: strictly rooted at file/101/v1 (合批同名原件) with dual split/blend branches.
export const SYNTHETIC_REVERSE_TRACE_BLEND: ReverseTraceSectionData = {
  root: ref('file', 101, 1),
  rootLabel: '同名原件',
  truncated: false,
  paths: [
    {
      pathId: 'path-blend-a',
      direction: 'upstream',
      steps: [
        { ref: ref('file', 101, 1), label: '同名原件', availability: 'managed' },
        {
          ref: ref('source', 102, 3),
          label: '谱图第三版',
          availability: 'managed',
          edgeRoleFromPrev: '托管原件',
        },
        { ref: ref('measurement', 103, 1), label: '合批后测量', edgeRoleFromPrev: '原始谱' },
        {
          ref: ref('sample', 104, 2),
          label: '合批',
          state: '测量时',
          edgeRoleFromPrev: '取用',
        },
        {
          ref: ref('sample', 105, 1),
          label: '分装 A',
          state: '混合前',
          edgeRoleFromPrev: '混合',
        },
        {
          ref: ref('sample', 107, 4),
          label: '母液',
          state: '分装时',
          edgeRoleFromPrev: '分装',
        },
        { ref: ref('run', 108, 1), label: '合成批次', edgeRoleFromPrev: '制备' },
      ],
    },
    {
      pathId: 'path-blend-b',
      direction: 'upstream',
      steps: [
        { ref: ref('file', 101, 1), label: '同名原件', availability: 'managed' },
        {
          ref: ref('source', 102, 3),
          label: '谱图第三版',
          availability: 'managed',
          edgeRoleFromPrev: '托管原件',
        },
        { ref: ref('measurement', 103, 1), label: '合批后测量', edgeRoleFromPrev: '原始谱' },
        {
          ref: ref('sample', 104, 2),
          label: '合批',
          state: '测量时',
          edgeRoleFromPrev: '取用',
        },
        {
          ref: ref('sample', 106, 1),
          label: '分装 B',
          state: '混合前',
          edgeRoleFromPrev: '混合',
        },
        {
          ref: ref('sample', 107, 4),
          label: '母液',
          state: '分装时',
          edgeRoleFromPrev: '分装',
        },
        { ref: ref('run', 108, 1), label: '合成批次', edgeRoleFromPrev: '制备' },
      ],
    },
  ],
}

export const SYNTHETIC_NO_SAMPLE_TASK: NoSampleTaskContext = {
  taskId: 'task-station-ac19-ac20',
  title: '北坡观测站点计算与连续多日现场观测',
  siteOrConfigName: '北坡气象站 S-04 / 网格配置 cfg-v3',
  reason: '包含无样品纯数值计算运行（AC19）与连续多日现场多图观测（AC20），全程无实体样品流转。',
  observations: [
    {
      observationId: 'obs-ac19-compute',
      label: 'AC19 站点网格计算（中止后重跑与二次分析）',
      kind: 'compute_run',
      runLabel: '站点计算',
      siteOrConfigLabel: '网格配置 cfg-v3（首次中止，二次完成）',
      occurred: {
        localDate: '2026-04-10',
        localTime: '21:10',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      },
      note: '首轮参数步长过大中止后调整配置重跑，新增补充分析版本，不自动覆盖原分析。',
      photos: [],
      analyses: [
        {
          analysisId: id(303),
          version: 1,
          label: '初版后处理',
          createdAt: '2026-04-10T14:20:00Z',
          summary: '默认滤波参数输出',
          sourceFileLabels: ['同名原件'],
        },
        {
          analysisId: id(303),
          version: 2,
          label: '补充边界校正分析',
          createdAt: '2026-04-11T02:00:00Z',
          summary: '去除异常漂移段后的补充分析版本',
          isLatest: true,
          sourceFileLabels: ['同名原件'],
        },
      ],
      selectedAnalysisRef: null,
    },
    {
      observationId: 'obs-ac20-field',
      label: 'AC20 站点多日现场巡检与多图采集（第 1 观测日）',
      kind: 'field_observation',
      siteOrConfigLabel: '北坡观测站点 S-04',
      occurred: {
        localDate: '2026-04-11',
        precision: 'day',
      },
      note: '第 1 观测日（2026-04-11）离线连拍 2 张现场照片，于 2026-04-13 回到实验室后同步，保持原始拍摄顺序与三类独立时间。',
      photos: [
        {
          photoId: 'photo-2',
          orderIndex: 2,
          filename: 'site-s04-panel-02.jpg',
          availability: 'managed',
          capturedAt: '2026-04-11T16:45:00+08:00',
          occurred: {
            localDate: '2026-04-11',
            localTime: '16:40',
            zone: 'Asia/Shanghai',
            precision: 'minute',
          },
          syncedAt: '2026-04-13T09:15:00+08:00',
        },
        {
          photoId: 'photo-1',
          orderIndex: 1,
          filename: 'site-s04-sensor-01.jpg',
          availability: 'managed',
          capturedAt: '2026-04-11T16:42:00+08:00',
          occurred: {
            localDate: '2026-04-11',
            localTime: '16:40',
            zone: 'Asia/Shanghai',
            precision: 'minute',
          },
          syncedAt: '2026-04-13T09:14:00+08:00',
        },
      ],
    },
    {
      observationId: 'obs-ac20-field-day2',
      label: 'AC20 站点多日现场巡检与多图采集（第 2 观测日）',
      kind: 'field_observation',
      siteOrConfigLabel: '北坡观测站点 S-04',
      occurred: {
        localDate: '2026-04-12',
        precision: 'day',
      },
      note: '第 2 观测日（2026-04-12）离线补拍 2 张标尺与天况照片，同样于 2026-04-13 同步，不与第 1 观测日或同步日混并。',
      photos: [
        {
          photoId: 'photo-day2-2',
          orderIndex: 2,
          filename: 'site-s04-day2-sky-02.jpg',
          availability: 'managed',
          capturedAt: '2026-04-12T10:18:00+08:00',
          occurred: {
            localDate: '2026-04-12',
            localTime: '10:15',
            zone: 'Asia/Shanghai',
            precision: 'minute',
          },
          syncedAt: '2026-04-13T09:17:00+08:00',
        },
        {
          photoId: 'photo-day2-1',
          orderIndex: 1,
          filename: 'site-s04-day2-gauge-01.jpg',
          availability: 'managed',
          capturedAt: '2026-04-12T10:14:00+08:00',
          occurred: {
            localDate: '2026-04-12',
            localTime: '10:12',
            zone: 'Asia/Shanghai',
            precision: 'minute',
          },
          syncedAt: '2026-04-13T09:16:00+08:00',
        },
      ],
    },
  ],
  reverseTrace: {
    root: ref('file', 301, 1),
    rootLabel: '同名原件',
    truncated: true,
    paths: [],
    downstreamPaths: [
      {
        pathId: 'station-path-1',
        direction: 'downstream',
        steps: [
          { ref: ref('file', 301, 1), label: '同名原件', availability: 'missing' },
          { ref: ref('run', 302, 1), label: '站点计算', edgeRoleFromPrev: '输入配置' },
          { ref: ref('analysis', 303, 1), label: '计算结果', edgeRoleFromPrev: '输出' },
        ],
      },
    ],
  },
}

export type SamplesHarnessTraceRoot = 'fid' | 'blend'

export type SamplesHarnessEventLog = {
  pinnedVersions: (number | null)[]
  selectedAnalyses: { measurementId: string; selection: AnalysisVersionRef }[]
  selectedTraceNodes: TraceRef[]
  confirmedConsumes: ConfirmConsumeRequest[]
  selectedUsages: SampleUsageRef[]
}

export type MountSamplesHarnessOptions = {
  initialMode?: SamplesViewMode | undefined
  initialTraceRoot?: SamplesHarnessTraceRoot | undefined
  sample?: SampleContextRecord | undefined
  noSampleTask?: NoSampleTaskContext | undefined
  reverseTrace?: ReverseTraceSectionData | undefined
  initialPinnedVersion?: number | null | undefined
}

const HARNESS_BTN_STYLE = {
  minHeight: '44px',
  padding: '8px 14px',
  borderRadius: '8px',
  border: '1px solid #b4c8c0',
  background: '#ffffff',
  color: '#183035',
  fontSize: '14px',
  fontWeight: 600,
  cursor: 'pointer',
} as const

// Dev / Playwright mount harness strictly inside web/src/views/samples/.
// Never imported by SamplesView.tsx, index.ts, or production bundles.
export function mountSamplesViewHarness(
  container: HTMLElement,
  options: MountSamplesHarnessOptions = {},
): { log: SamplesHarnessEventLog; unmount: () => void } {
  const log: SamplesHarnessEventLog = {
    pinnedVersions: [],
    selectedAnalyses: [],
    selectedTraceNodes: [],
    confirmedConsumes: [],
    selectedUsages: [],
  }

  function Harness() {
    const [mode, setMode] = useState<SamplesViewMode>(options.initialMode ?? 'sample')
    const [traceRoot, setTraceRoot] = useState<SamplesHarnessTraceRoot>(
      options.initialTraceRoot ?? 'fid',
    )
    const [sampleState, setSampleState] = useState<SampleContextRecord>(
      options.sample ?? SYNTHETIC_SAMPLE_L18,
    )
    const [noSampleState, setNoSampleState] = useState<NoSampleTaskContext>(
      options.noSampleTask ?? SYNTHETIC_NO_SAMPLE_TASK,
    )
    const [pinnedVersion, setPinnedVersion] = useState<number | null>(
      options.initialPinnedVersion ?? null,
    )
    const [status, setStatus] = useState('ready')

    const activeSampleTrace =
      options.reverseTrace ??
      (traceRoot === 'blend' ? SYNTHETIC_REVERSE_TRACE_BLEND : SYNTHETIC_REVERSE_TRACE_FID)

    return createElement(
      'main',
      {
        lang: 'zh-CN',
        style: { padding: '12px', maxWidth: '1120px', margin: '0 auto' },
      },
      createElement(
        'div',
        {
          style: {
            display: 'flex',
            flexWrap: 'wrap',
            gap: '8px',
            marginBottom: '12px',
          },
        },
        createElement(
          'button',
          {
            type: 'button',
            style: HARNESS_BTN_STYLE,
            'aria-pressed': mode === 'sample',
            onClick: () => {
              setMode('sample')
              setStatus('mode:sample')
            },
          },
          '切换至样品上下文（L-18）',
        ),
        createElement(
          'button',
          {
            type: 'button',
            style: HARNESS_BTN_STYLE,
            'aria-pressed': mode === 'no_sample',
            onClick: () => {
              setMode('no_sample')
              setStatus('mode:no_sample')
            },
          },
          '切换至无样品任务（AC19/AC20）',
        ),
        mode === 'sample' && options.reverseTrace === undefined
          ? createElement(
              'button',
              {
                type: 'button',
                style: HARNESS_BTN_STYLE,
                'aria-pressed': traceRoot === 'fid',
                onClick: () => {
                  setTraceRoot('fid')
                  setStatus('trace-root:fid')
                },
              },
              '溯源起点：fid（source/1）',
            )
          : null,
        mode === 'sample' && options.reverseTrace === undefined
          ? createElement(
              'button',
              {
                type: 'button',
                style: HARNESS_BTN_STYLE,
                'aria-pressed': traceRoot === 'blend',
                onClick: () => {
                  setTraceRoot('blend')
                  setStatus('trace-root:blend')
                },
              },
              '溯源起点：合批同名原件（file/101）',
            )
          : null,
      ),
      createElement(SamplesView, {
        mode,
        sample: mode === 'sample' ? sampleState : undefined,
        noSampleTask: mode === 'no_sample' ? noSampleState : undefined,
        reverseTrace: mode === 'sample' ? activeSampleTrace : noSampleState.reverseTrace,
        pinnedVersion,
        onPinVersion: (version) => {
          log.pinnedVersions.push(version)
          setPinnedVersion(version)
          setStatus(`pin:${version === null ? 'current' : `v${version}`}`)
        },
        onSelectAnalysisVersion: (measurementId, selection) => {
          log.selectedAnalyses.push({ measurementId, selection })
          setSampleState((prev) => ({
            ...prev,
            measurements: prev.measurements.map((item) =>
              item.measurementId === measurementId
                ? {
                    ...item,
                    selectedAnalysisRef: selection,
                    selectedAnalysisVersion: undefined,
                  }
                : item,
            ),
          }))
          setNoSampleState((prev) => ({
            ...prev,
            observations: prev.observations.map((obs) =>
              obs.observationId === measurementId
                ? {
                    ...obs,
                    selectedAnalysisRef: selection,
                    selectedAnalysisVersion: undefined,
                  }
                : obs,
            ),
          }))
          setStatus(`analysis:${measurementId}:${selection.analysisId}@v${selection.version}`)
        },
        onSelectTraceNode: (traceRef) => {
          log.selectedTraceNodes.push(traceRef)
          setStatus(`trace:${traceRef.kind}/${traceRef.id}/v${traceRef.version}`)
        },
        onConfirmConsume: (request) => {
          log.confirmedConsumes.push(request)
          setSampleState((prev) =>
            prev.sampleId === request.sampleId &&
            prev.currentVersion === request.expectedVersion
              ? { ...prev, consumed: true, consumedConfirmed: true }
              : prev,
          )
          setStatus(`consume-confirmed:${request.sampleId}:v${request.expectedVersion}`)
        },
        onSelectUsage: (usage) => {
          log.selectedUsages.push(usage)
          setStatus(`usage:${usage.usageId}:v${usage.sampleVersion}`)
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
