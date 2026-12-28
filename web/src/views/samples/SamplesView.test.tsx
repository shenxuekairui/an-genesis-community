// @vitest-environment jsdom
import { useState } from 'react'
import { flushSync } from 'react-dom'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  exampleBlendTrace,
  exampleStationTrace,
  exampleTrace,
} from '../../../../contracts/trace-fixture.ts'
import {
  SYNTHETIC_NO_SAMPLE_TASK,
  SYNTHETIC_REVERSE_TRACE_BLEND,
  SYNTHETIC_REVERSE_TRACE_FID,
  mountSamplesViewHarness,
} from './harness.ts'
import {
  SamplesView,
  analysisVersionRefKey,
  buildReverseTraceFromSnapshot,
  canDisplaySampleConsumed,
  classifyMutationFailure,
  detectRepeatedSampleUsages,
  evaluateAnalysisSelection,
  formatOccurredSpec,
  formatSafeDisplayText,
  formatSampleEventKind,
  resolvePinnedSampleSnapshot,
  sortPhotosPreservingOrder,
  traceContainsSampleNode,
} from './index.ts'
import type {
  AnalysisVersionItem,
  AnalysisVersionRef,
  ConfirmConsumeRequest,
  NoSampleObservationPhoto,
  NoSampleTaskContext,
  ReverseTraceSectionData,
  SampleContextRecord,
  SampleUsageRef,
  TraceRef,
  TraceSnapshot,
} from './index.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const testId = (n: number) => '00000000-0000-4000-b000-' + String(n).padStart(12, '0')
const makeRef = <K extends TraceRef['kind']>(
  kind: K,
  n: number,
  version = 1,
): { readonly kind: K; readonly id: string; readonly version: number } => ({
  kind,
  id: testId(n),
  version,
})

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeSampleL18(overrides: Partial<SampleContextRecord> = {}): SampleContextRecord {
  return {
    sampleId: testId(5),
    code: 'L-18',
    label: 'L-18 电解后液样',
    currentVersion: 3,
    currentState: '转移后',
    consumed: false,
    consumedConfirmed: false,
    upstreamBatchLabel: 'P-06 合成电极批次',
    parentSamples: [
      { sampleId: testId(7), label: 'T-18 电极片', relation: '来自运行 E-018' },
      { sampleId: testId(107), label: 'M-02 母液', relation: '分装自母液' },
    ],
    childSamples: [
      { sampleId: testId(105), label: 'L-18-A 分装子样', relation: '分装产出' },
      { sampleId: testId(104), label: 'B-04 合批样', relation: '合批去向' },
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
        note: '初次取液封瓶',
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
        note: '取 0.5 mL 用于 E-018 初测',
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
        note: '转移至棕色密封管用于次日运行',
      },
    ],
    timeline: [
      {
        eventId: 'evt-1',
        kind: 'prepare',
        label: '初采制备 L-18',
        stateAfter: '制备完成',
        snapshotVersion: 1,
        occurred: {
          localDate: '2026-04-12',
          localTime: '14:00',
          zone: 'Asia/Shanghai',
          precision: 'minute',
        },
        recordedAt: '2026-04-12T06:00:00Z',
        relatedRunId: testId(6),
        relatedRunLabel: 'E-018',
      },
      {
        eventId: 'evt-2',
        kind: 'sampling',
        label: '取样用于 NMR 初测',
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
        relatedRunId: testId(6),
        relatedRunLabel: 'E-018',
      },
      {
        eventId: 'evt-3',
        kind: 'transfer',
        label: '转移至棕色避光管',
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
        relatedRunId: testId(20),
        relatedRunLabel: '重测/次日运行',
      },
    ],
    usages: [
      {
        usageId: 'usage-1',
        runId: testId(6),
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
        usageId: 'usage-2',
        runId: testId(20),
        runLabel: '重测/次日运行',
        role: '转移后复测输入',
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
        measurementId: testId(3),
        label: '初测',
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
            analysisId: testId(9),
            version: 1,
            label: '处理',
            createdAt: '2026-04-12T08:10:00Z',
            summary: '默认自动基线积分',
            sourceFileLabels: ['fid'],
          },
          {
            analysisId: testId(9),
            version: 2,
            label: '重新处理',
            createdAt: '2026-04-12T10:45:00Z',
            summary: '手动相位校正后重算',
            isLatest: true,
            sourceFileLabels: ['fid'],
          },
        ],
        selectedAnalysisRef: null,
      },
      {
        measurementId: testId(4),
        label: '重测',
        isRetest: true,
        sampleVersion: 3,
        stateAtMeasurement: '转移后',
        occurred: {
          localDate: '2026-04-13',
          localTime: '10:00',
          zone: 'Asia/Shanghai',
          precision: 'minute',
        },
        fileLabels: ['fid-retest'],
        analyses: [
          {
            analysisId: testId(10),
            version: 1,
            label: '重测处理',
            createdAt: '2026-04-13T02:40:00Z',
            isLatest: true,
            sourceFileLabels: ['fid-retest'],
          },
        ],
        selectedAnalysisRef: null,
      },
    ],
    ...overrides,
  }
}

function makeNoSampleTask(): NoSampleTaskContext {
  return {
    taskId: 'task-ac19-ac20',
    title: '站点计算与野外多日观测任务',
    siteOrConfigName: '北坡观测站 S-04 / 配置 cfg-v3',
    reason: '纯数值模拟与野外现场巡检均不涉及实体样品流转。',
    observations: [
      {
        observationId: 'obs-ac19',
        label: 'AC19 站点计算（中止后重跑与二次分析）',
        kind: 'compute_run',
        runLabel: '站点计算',
        siteOrConfigLabel: '配置 cfg-v3',
        occurred: {
          localDate: '2026-04-10',
          localTime: '21:10',
          zone: 'Asia/Shanghai',
          precision: 'minute',
        },
        note: '首次运行中止后调整步长重跑，并追加第二版后处理分析。',
        photos: [],
        analyses: [
          {
            analysisId: testId(303),
            version: 1,
            label: '初版计算汇总',
            createdAt: '2026-04-10T14:20:00Z',
          },
          {
            analysisId: testId(303),
            version: 2,
            label: '补充边界校正分析',
            createdAt: '2026-04-11T02:00:00Z',
            isLatest: true,
          },
        ],
        selectedAnalysisRef: null,
      },
      {
        observationId: 'obs-ac20',
        label: 'AC20 北坡多日现场观测（第 1 观测日）',
        kind: 'field_observation',
        siteOrConfigLabel: '北坡观测站 S-04',
        occurred: {
          localDate: '2026-04-11',
          precision: 'day',
        },
        note: '第 1 观测日离线连拍两张现场状态照片，于 2026-04-13 回到实验室后同步。',
        // Deliberately reversed order in input to verify strict sorting by orderIndex
        photos: [
          {
            photoId: 'photo-b',
            orderIndex: 2,
            filename: 'field-day1-second.jpg',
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
            photoId: 'photo-a',
            orderIndex: 1,
            filename: 'field-day1-first.jpg',
            availability: 'managed',
            capturedAt: '2026-04-11T16:42:00+08:00',
            occurred: {
              localDate: '2026-04-11',
              localTime: '16:39',
              zone: 'Asia/Shanghai',
              precision: 'minute',
            },
            syncedAt: '2026-04-13T09:14:00+08:00',
          },
        ],
      },
      {
        observationId: 'obs-ac20-day2',
        label: 'AC20 北坡多日现场观测（第 2 观测日）',
        kind: 'field_observation',
        siteOrConfigLabel: '北坡观测站 S-04',
        occurred: {
          localDate: '2026-04-12',
          precision: 'day',
        },
        note: '第 2 观测日离线补拍两张气象标尺照片，同样于 2026-04-13 统一同步。',
        photos: [
          {
            photoId: 'photo-d2-b',
            orderIndex: 2,
            filename: 'field-day2-second.jpg',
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
            photoId: 'photo-d2-a',
            orderIndex: 1,
            filename: 'field-day2-first.jpg',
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
    reverseTrace: buildReverseTraceFromSnapshot(exampleStationTrace()),
  }
}

const ANALYSIS_A_V1: AnalysisVersionItem = {
  analysisId: 'A',
  version: 1,
  label: '方法一初算',
  createdAt: '2026-04-12T08:00:00Z',
}

const ANALYSIS_A_V2: AnalysisVersionItem = {
  analysisId: 'A',
  version: 2,
  label: '方法一修订',
  createdAt: '2026-04-12T09:00:00Z',
}

const ANALYSIS_B_V1: AnalysisVersionItem = {
  analysisId: 'B',
  version: 1,
  label: '方法二初算',
  createdAt: '2026-04-12T08:30:00Z',
}

describe('samples-state pure helpers', () => {
  test('resolvePinnedSampleSnapshot preserves historical state without substituting currentState', () => {
    const sample = makeSampleL18()

    const current = resolvePinnedSampleSnapshot(sample, null)
    expect(current.version).toBe(3)
    expect(current.stateLabel).toBe('转移后')
    expect(current.isHistoricalView).toBe(false)
    expect(current.isPinned).toBe(false)

    const pinnedV2 = resolvePinnedSampleSnapshot(sample, 2)
    expect(pinnedV2.version).toBe(2)
    expect(pinnedV2.stateLabel).toBe('取样后')
    expect(pinnedV2.isHistoricalView).toBe(true)
    expect(pinnedV2.isPinned).toBe(true)
    expect(pinnedV2.currentState).toBe('转移后')
    expect(pinnedV2.missingRequestedVersion).toBeNull()

    // Missing historical version must never silently display currentState ('转移后')
    const missingV99 = resolvePinnedSampleSnapshot(sample, 99)
    expect(missingV99.version).toBe(99)
    expect(missingV99.stateLabel).not.toBe('转移后')
    expect(missingV99.isHistoricalView).toBe(true)
    expect(missingV99.missingRequestedVersion).toBe(99)
  })

  test('detectRepeatedSampleUsages identifies distinct historical states for repeated usages', () => {
    const sample = makeSampleL18()
    const summary = detectRepeatedSampleUsages(sample.usages)

    expect(summary.totalUsages).toBe(2)
    expect(summary.isRepeated).toBe(true)
    expect(summary.hasDistinctStates).toBe(true)
    expect(summary.distinctStates.map((item) => [item.sampleVersion, item.stateAtUse])).toEqual([
      [2, '取样后'],
      [3, '转移后'],
    ])
  })

  test('evaluateAnalysisSelection never auto-promotes latest and uses full (analysisId, version) refs', () => {
    const sample = makeSampleL18()
    const firstMeasurement = sample.measurements[0]!

    expect(analysisVersionRefKey({ analysisId: 'A', version: 1 })).toBe('A@v1')

    const unselected = evaluateAnalysisSelection(firstMeasurement)
    expect(unselected.status).toBe('unselected')
    expect(unselected.selected).toBeNull()
    expect(unselected.latest?.version).toBe(2)

    const v1Chosen = evaluateAnalysisSelection({
      ...firstMeasurement,
      selectedAnalysisRef: { analysisId: testId(9), version: 1 },
    })
    expect(v1Chosen.status).toBe('newer_available')
    expect(v1Chosen.selected?.analysisId).toBe(testId(9))
    expect(v1Chosen.selected?.version).toBe(1)
    expect(v1Chosen.latest?.version).toBe(2)

    const v2Chosen = evaluateAnalysisSelection({
      ...firstMeasurement,
      selectedAnalysisRef: { analysisId: testId(9), version: 2 },
    })
    expect(v2Chosen.status).toBe('confirmed')
    expect(v2Chosen.selected?.version).toBe(2)

    const invalidChosen = evaluateAnalysisSelection({
      ...firstMeasurement,
      selectedAnalysisRef: { analysisId: testId(9), version: 99 },
    })
    expect(invalidChosen.status).toBe('invalid_selection')
    expect(invalidChosen.selected).toBeNull()
  })

  test('evaluateAnalysisSelection fails closed to ambiguous on A@1 & B@1 bare version collision regardless of input order', () => {
    const forwardBare = evaluateAnalysisSelection({
      analyses: [ANALYSIS_A_V1, ANALYSIS_B_V1],
      selectedAnalysisVersion: 1,
    })
    const reversedBare = evaluateAnalysisSelection({
      analyses: [ANALYSIS_B_V1, ANALYSIS_A_V1],
      selectedAnalysisVersion: 1,
    })

    expect(forwardBare.status).toBe('ambiguous')
    expect(forwardBare.selected).toBeNull()
    expect(forwardBare.hasMultipleAnalysisIds).toBe(true)
    expect(reversedBare.status).toBe('ambiguous')
    expect(reversedBare.selected).toBeNull()
    expect(reversedBare.availableVersions).toEqual(forwardBare.availableVersions)

    // Full ref selects unambiguously and is order-independent
    const forwardRefA = evaluateAnalysisSelection({
      analyses: [ANALYSIS_A_V1, ANALYSIS_B_V1],
      selectedAnalysisRef: { analysisId: 'A', version: 1 },
    })
    const reversedRefA = evaluateAnalysisSelection({
      analyses: [ANALYSIS_B_V1, ANALYSIS_A_V1],
      selectedAnalysisRef: { analysisId: 'A', version: 1 },
    })
    expect(forwardRefA.status).toBe('confirmed')
    expect(forwardRefA.selected?.analysisId).toBe('A')
    expect(reversedRefA.status).toBe('confirmed')
    expect(reversedRefA.selected?.analysisId).toBe('A')

    // Per-analysisId latest comparison: A@1 has newer A@2, while B@1 is confirmed latest in group B
    const multiGroupA1 = evaluateAnalysisSelection({
      analyses: [ANALYSIS_B_V1, ANALYSIS_A_V2, ANALYSIS_A_V1],
      selectedAnalysisRef: { analysisId: 'A', version: 1 },
    })
    expect(multiGroupA1.status).toBe('newer_available')
    expect(multiGroupA1.selected).toEqual(ANALYSIS_A_V1)
    expect(multiGroupA1.latest).toEqual(ANALYSIS_A_V2)

    const multiGroupB1 = evaluateAnalysisSelection({
      analyses: [ANALYSIS_B_V1, ANALYSIS_A_V2, ANALYSIS_A_V1],
      selectedAnalysisRef: { analysisId: 'B', version: 1 },
    })
    expect(multiGroupB1.status).toBe('confirmed')
    expect(multiGroupB1.selected).toEqual(ANALYSIS_B_V1)
    expect(multiGroupB1.latest).toEqual(ANALYSIS_B_V1)

    // Duplicate (analysisId, version) entries also fail closed into ambiguous
    const dupFullRef = evaluateAnalysisSelection({
      analyses: [ANALYSIS_A_V1, { ...ANALYSIS_A_V1, label: '重复副本' }],
      selectedAnalysisRef: { analysisId: 'A', version: 1 },
    })
    expect(dupFullRef.status).toBe('ambiguous')
    expect(dupFullRef.selected).toBeNull()
  })

  test('evaluateAnalysisSelection handles prototype property names (toString, constructor) without Object.prototype collisions', () => {
    const toStringV1: AnalysisVersionItem = {
      analysisId: 'toString',
      version: 1,
      label: '原型同名分析一',
      createdAt: '2026-04-12T08:00:00Z',
    }
    const toStringV2: AnalysisVersionItem = {
      analysisId: 'toString',
      version: 2,
      label: '原型同名分析二',
      createdAt: '2026-04-12T09:00:00Z',
    }
    const constructorV1: AnalysisVersionItem = {
      analysisId: 'constructor',
      version: 1,
      label: '构造器同名分析',
      createdAt: '2026-04-12T08:30:00Z',
    }

    const confirmedToString = evaluateAnalysisSelection({
      analyses: [toStringV1],
      selectedAnalysisRef: { analysisId: 'toString', version: 1 },
    })
    expect(confirmedToString.status).toBe('confirmed')
    expect(confirmedToString.selected).toEqual(toStringV1)
    expect(Object.getPrototypeOf(confirmedToString.latestByAnalysisId)).toBeNull()
    expect(Object.hasOwn(confirmedToString.latestByAnalysisId, 'toString')).toBe(true)
    expect(confirmedToString.latestByAnalysisId['toString']).toEqual(toStringV1)

    const multiProto = evaluateAnalysisSelection({
      analyses: [toStringV1, toStringV2, constructorV1],
      selectedAnalysisRef: { analysisId: 'constructor', version: 1 },
    })
    expect(multiProto.status).toBe('confirmed')
    expect(multiProto.selected).toEqual(constructorV1)
    expect(multiProto.latestByAnalysisId['constructor']).toEqual(constructorV1)
    expect(multiProto.latestByAnalysisId['toString']).toEqual(toStringV2)

    const newerToString = evaluateAnalysisSelection({
      analyses: [toStringV1, toStringV2, constructorV1],
      selectedAnalysisRef: { analysisId: 'toString', version: 1 },
    })
    expect(newerToString.status).toBe('newer_available')
    expect(newerToString.selected).toEqual(toStringV1)
    expect(newerToString.latest).toEqual(toStringV2)
  })

  test('canDisplaySampleConsumed enforces R09 explicit confirmation guard', () => {
    expect(canDisplaySampleConsumed({ consumed: false, consumedConfirmed: false })).toBe(false)
    expect(canDisplaySampleConsumed({ consumed: false, consumedConfirmed: true })).toBe(false)
    expect(canDisplaySampleConsumed({ consumed: true, consumedConfirmed: false })).toBe(false)
    expect(canDisplaySampleConsumed({ consumed: true, consumedConfirmed: undefined })).toBe(false)
    expect(canDisplaySampleConsumed({ consumed: true, consumedConfirmed: true })).toBe(true)
  })

  test('sortPhotosPreservingOrder sorts strictly by orderIndex and formats capture/occurred/sync independently', () => {
    const rawPhotos: readonly NoSampleObservationPhoto[] = [
      {
        photoId: 'p2',
        orderIndex: 2,
        filename: 'second.jpg',
        availability: 'managed',
        capturedAt: '2026-04-11T16:45:00+08:00',
        occurred: { localDate: '2026-04-11', precision: 'day' },
        syncedAt: '2026-04-13T09:15:00+08:00',
      },
      {
        photoId: 'p1',
        orderIndex: 1,
        filename: 'first.jpg',
        availability: 'external',
        capturedAt: '2026-04-11T16:42:00+08:00',
        occurred: {
          localDate: '2026-04-11',
          localTime: '16:40',
          zone: 'Asia/Shanghai',
          precision: 'minute',
        },
        syncedAt: null,
      },
    ]

    const sorted = sortPhotosPreservingOrder(rawPhotos)
    expect(sorted.map((p) => p.photoId)).toEqual(['p1', 'p2'])
    expect(sorted[0]!.sequenceNumber).toBe(1)
    expect(sorted[0]!.capturedLabel).toContain('2026-04-11 16:42:00')
    expect(sorted[0]!.occurredLabel).toContain('2026-04-11 16:40')
    expect(sorted[0]!.syncedLabel).toBe('未同步')
    expect(sorted[1]!.sequenceNumber).toBe(2)
    expect(sorted[1]!.occurredLabel).toBe('2026-04-11')
    expect(sorted[1]!.syncedLabel).toContain('2026-04-13 09:15:00')
  })

  test('formatOccurredSpec, formatSampleEventKind, traceContainsSampleNode, and buildReverseTraceFromSnapshot match contracts/trace-fixture', () => {
    expect(formatOccurredSpec({ localDate: null, precision: 'unknown' })).toContain('时间未知')
    expect(formatOccurredSpec({ localDate: '2026-04-12', precision: 'day' })).toBe('2026-04-12')
    expect(formatSampleEventKind('prepare')).toBe('制备')
    expect(formatSampleEventKind('split')).toBe('分装')
    expect(formatSampleEventKind('blend')).toBe('合批')
    expect(formatSampleEventKind('consume')).toBe('消耗确认')

    const linear = buildReverseTraceFromSnapshot(exampleTrace())
    expect(linear.truncated).toBe(false)
    expect(linear.paths).toHaveLength(1)
    expect(linear.paths[0]!.direction).toBe('upstream')
    expect(linear.paths[0]!.steps.map((s) => s.label)).toEqual([
      'fid',
      '初测',
      'L-18',
      'E-018',
      'T-18',
      'P-06',
    ])
    expect(linear.downstreamPaths).toHaveLength(1)
    expect(linear.downstreamPaths![0]!.direction).toBe('downstream')
    expect(linear.downstreamPaths![0]!.steps.map((s) => s.label)).toEqual(['fid', '重新处理'])
    expect(traceContainsSampleNode(linear)).toBe(true)

    const blend = buildReverseTraceFromSnapshot(exampleBlendTrace())
    expect(blend.truncated).toBe(false)
    expect(blend.paths).toHaveLength(2)
    expect(blend.downstreamPaths).toBeUndefined()
    expect(blend.paths.map((p) => p.steps.map((s) => s.label))).toEqual([
      ['同名原件', '谱图第三版', '合批后测量', '合批', '分装 A', '母液', '合成批次'],
      ['同名原件', '谱图第三版', '合批后测量', '合批', '分装 B', '母液', '合成批次'],
    ])
    expect(traceContainsSampleNode(blend)).toBe(true)

    const station = buildReverseTraceFromSnapshot(exampleStationTrace())
    expect(station.truncated).toBe(true)
    expect(station.paths).toHaveLength(1)
    expect(station.paths[0]!.direction).toBe('upstream')
    expect(station.paths[0]!.steps.map((s) => s.ref.kind)).toEqual(['file'])
    expect(station.downstreamPaths).toHaveLength(1)
    expect(station.downstreamPaths![0]!.direction).toBe('downstream')
    expect(station.downstreamPaths![0]!.steps.map((s) => s.ref.kind)).toEqual([
      'file',
      'run',
      'analysis',
    ])
    expect(station.downstreamPaths![0]!.steps[0]!.availability).toBe('missing')
    expect(traceContainsSampleNode(station)).toBe(false)
  })

  test('buildReverseTraceFromSnapshot safely terminates on cycles, enforces maxPaths truncation, and handles single-node 0-edge snapshots', () => {
    const refA = makeRef('run', 501, 1)
    const refB = makeRef('run', 502, 1)
    const refC = makeRef('run', 503, 1)

    // (a) Cyclic graph A -> B -> C -> A terminates cleanly without infinite loop
    const cyclicSnapshot: TraceSnapshot = {
      root: refA,
      truncated: false,
      nodes: [
        { ...refA, label: '节点 A' },
        { ...refB, label: '节点 B' },
        { ...refC, label: '节点 C' },
      ],
      edges: [
        { id: testId(601), from: refA, to: refB, role: '步骤一' },
        { id: testId(602), from: refB, to: refC, role: '步骤二' },
        { id: testId(603), from: refC, to: refA, role: '回环' },
      ],
    }
    const cyclicResult = buildReverseTraceFromSnapshot(cyclicSnapshot)
    expect(cyclicResult.truncated).toBe(false)
    expect(cyclicResult.paths).toHaveLength(1)
    expect(cyclicResult.paths[0]!.steps.map((step) => step.label)).toEqual([
      '节点 A',
      '节点 C',
      '节点 B',
    ])

    // (b) maxPaths truncation sets truncated: true when branch count exceeds maxPaths
    const cappedBlend = buildReverseTraceFromSnapshot(exampleBlendTrace(), 1)
    expect(cappedBlend.truncated).toBe(true)
    expect(cappedBlend.paths).toHaveLength(1)

    // (c) Single-node snapshot with 0 edges yields one single-step path and truncated: false
    const singleNodeRef = makeRef('file', 701, 1)
    const singleSnapshot: TraceSnapshot = {
      root: singleNodeRef,
      truncated: false,
      nodes: [{ ...singleNodeRef, label: '孤立配置文件', availability: 'managed' }],
      edges: [],
    }
    const singleResult = buildReverseTraceFromSnapshot(singleSnapshot)
    expect(singleResult.truncated).toBe(false)
    expect(singleResult.paths).toHaveLength(1)
    expect(singleResult.paths[0]!.steps).toHaveLength(1)
    expect(singleResult.paths[0]!.steps[0]!.label).toBe('孤立配置文件')
  })

  test('formatSafeDisplayText visibly escapes stateful bidi overrides/isolates and control chars while preserving benign directional marks', () => {
    // Stateful bidi overrides (U+202A..U+202E) & isolates (U+2066..U+2069)
    expect(
      formatSafeDisplayText('a\u202Ab\u202Bc\u202Cd\u202De\u202Ef\u2066g\u2067h\u2068i\u2069j'),
    ).toBe(
      'a[U+202A]b[U+202B]c[U+202C]d[U+202D]e[U+202E]f[U+2066]g[U+2067]h[U+2068]i[U+2069]j',
    )

    // C0 controls, NUL, DEL/C1 controls, and Unicode line/paragraph separators
    expect(formatSafeDisplayText('\u0000\u0009\u000A\u001B\u001F\u007F\u009F\u2028\u2029')).toBe(
      '[U+0000][U+0009][U+000A][U+001B][U+001F][U+007F][U+009F][U+2028][U+2029]',
    )

    // Benign directional marks (LRM U+200E, RLM U+200F, ALM U+061C) and normal printable text preserved
    const benign = 'L-18\u200E 电解液 \u200Fعينة\u061C 100%!'
    expect(formatSafeDisplayText(benign)).toBe(benign)
  })

  test('harness reverse traces strictly separate source/1 (fid) and file/101 (blend) roots', () => {
    expect(SYNTHETIC_REVERSE_TRACE_FID.root).toEqual(makeRef('source', 1, 1))
    expect(SYNTHETIC_REVERSE_TRACE_FID.paths).toHaveLength(1)
    const fidAllIds = SYNTHETIC_REVERSE_TRACE_FID.paths.flatMap((p) =>
      p.steps.map((s) => `${s.ref.kind}/${s.ref.id}`),
    )
    expect(fidAllIds).not.toContain(`file/${testId(101)}`)

    expect(SYNTHETIC_REVERSE_TRACE_BLEND.root).toEqual(makeRef('file', 101, 1))
    expect(SYNTHETIC_REVERSE_TRACE_BLEND.paths).toHaveLength(2)
    const blendAllIds = SYNTHETIC_REVERSE_TRACE_BLEND.paths.flatMap((p) =>
      p.steps.map((s) => `${s.ref.kind}/${s.ref.id}`),
    )
    expect(blendAllIds).not.toContain(`source/${testId(1)}`)
  })
})

describe('SamplesView — historical state pinning, repeated usages, lineage, and consume confirmation', () => {
  test('pins back to v2 取样后 without replacing with current v3 转移后, and returns to current state', async () => {
    const user = userEvent.setup()
    const onPinVersion = vi.fn<(version: number | null) => void>()

    function ControlledWrapper() {
      const [pinned, setPinned] = useState<number | null>(null)
      return (
        <SamplesView
          mode="sample"
          sample={makeSampleL18()}
          pinnedVersion={pinned}
          onPinVersion={(v) => {
            setPinned(v)
            onPinVersion(v)
          }}
        />
      )
    }

    render(<ControlledWrapper />)

    const rootEl = screen.getByTestId('samples-view')
    expect(rootEl.getAttribute('data-view-mode')).toBe('sample')
    expect(screen.getByTestId('current-state-banner').textContent).toContain('v3 · 转移后')
    expect(screen.queryByTestId('historical-pin-banner')).toBeNull()

    await user.click(screen.getByRole('button', { name: 'v2 · 取样后' }))
    expect(onPinVersion).toHaveBeenCalledWith(2)

    const banner = screen.getByTestId('historical-pin-banner')
    expect(banner.textContent).toContain('正在查看历史状态：v2 · 取样后 — 未被当前状态替换')
    expect(banner.textContent).toContain('取 0.5 mL 用于 E-018 初测')

    // Only one 返回当前状态 button inside historical-pin-section (deduplicated)
    const pinSection = screen.getByTestId('historical-pin-section')
    expect(within(pinSection).getAllByRole('button', { name: '返回当前状态' })).toHaveLength(1)

    // Timeline renders transitions with occurred and recordedAt
    const timeline = screen.getByTestId('sample-timeline-section')
    expect(
      within(timeline).getByText(
        (_, element) =>
          element?.tagName === 'P' && /制备完成 → 取样后/.test(element.textContent ?? ''),
      ),
    ).toBeTruthy()
    expect(
      within(timeline).getByText(
        (_, element) =>
          element?.tagName === 'P' && /取样后 → 转移后/.test(element.textContent ?? ''),
      ),
    ).toBeTruthy()

    // Return to current state
    await user.click(within(banner).getByRole('button', { name: '返回当前状态' }))
    expect(onPinVersion).toHaveBeenLastCalledWith(null)
    expect(screen.queryByTestId('historical-pin-banner')).toBeNull()
    expect(screen.getByTestId('current-state-banner').textContent).toContain('v3 · 转移后')
  })

  test('same sample used twice across two runs with distinct states pins each respective version', async () => {
    const user = userEvent.setup()
    const onSelectUsage = vi.fn<(usage: SampleUsageRef) => void>()
    const onPinVersion = vi.fn<(version: number | null) => void>()

    function ControlledWrapper() {
      const [pinned, setPinned] = useState<number | null>(null)
      return (
        <SamplesView
          mode="sample"
          sample={makeSampleL18()}
          pinnedVersion={pinned}
          onPinVersion={(v) => {
            setPinned(v)
            onPinVersion(v)
          }}
          onSelectUsage={onSelectUsage}
        />
      )
    }

    render(<ControlledWrapper />)

    expect(screen.getByTestId('repeated-usage-badge').textContent).toContain('同样品多次输入（共 2 次）')

    const usage1Row = screen.getByTestId('usage-item-usage-1')
    const usage2Row = screen.getByTestId('usage-item-usage-2')
    expect(usage1Row.textContent).toContain('E-018')
    expect(usage1Row.textContent).toContain('v2 · 取样后')
    expect(usage2Row.textContent).toContain('重测/次日运行')
    expect(usage2Row.textContent).toContain('v3 · 转移后')

    // Click first usage -> pins v2 取样后
    await user.click(within(usage1Row).getByRole('button', { name: /回到当时状态/ }))
    expect(onSelectUsage).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ usageId: 'usage-1', sampleVersion: 2 }),
    )
    expect(onPinVersion).toHaveBeenNthCalledWith(1, 2)
    expect(screen.getByTestId('historical-pin-banner').textContent).toContain('v2 · 取样后')

    // Click second usage -> pins v3 转移后
    await user.click(within(usage2Row).getByRole('button', { name: /回到当时状态/ }))
    expect(onSelectUsage).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ usageId: 'usage-2', sampleVersion: 3 }),
    )
    expect(onPinVersion).toHaveBeenNthCalledWith(2, 3)
    expect(screen.queryByTestId('historical-pin-banner')).toBeNull()
    expect(screen.getByTestId('current-state-banner').textContent).toContain('v3 · 转移后')
  })

  test('renders split/blend lineage and sends { sampleId, expectedVersion } on R09 consume confirmation', async () => {
    const user = userEvent.setup()
    const onConfirmConsume = vi.fn<(request: ConfirmConsumeRequest) => void>()

    function ControlledWrapper() {
      const [sample, setSample] = useState<SampleContextRecord>(() =>
        makeSampleL18({ consumed: true, consumedConfirmed: false }),
      )
      return (
        <SamplesView
          mode="sample"
          sample={sample}
          onConfirmConsume={(request) => {
            onConfirmConsume(request)
            setSample((prev) => ({ ...prev, consumed: true, consumedConfirmed: true }))
          }}
        />
      )
    }

    render(<ControlledWrapper />)

    // Lineage section renders split & blend parent-child links
    const lineage = screen.getByTestId('sample-lineage-section')
    expect(lineage.textContent).toContain('T-18 电极片')
    expect(lineage.textContent).toContain('M-02 母液')
    expect(lineage.textContent).toContain('分装自母液')
    expect(lineage.textContent).toContain('L-18-A 分装子样')
    expect(lineage.textContent).toContain('B-04 合批样')
    expect(lineage.textContent).toContain('合批去向')

    // Unconfirmed consumed flag MUST NOT be displayed as confirmed consumed
    expect(screen.queryByTestId('sample-consumed-badge')).toBeNull()
    expect(screen.getByTestId('sample-consume-unconfirmed-badge').textContent).toContain(
      '待确认消耗（未标记为已消耗）',
    )

    // Open confirmation dialog and cancel via 取消 button -> onConfirmConsume must NOT fire
    await user.click(screen.getByRole('button', { name: '确认消耗' }))
    expect(screen.getByText('确认样品已消耗')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(onConfirmConsume).not.toHaveBeenCalled()
    expect(screen.queryByTestId('sample-consumed-badge')).toBeNull()

    // Re-open and dismiss with Escape key -> keeps sample unconfirmed and does NOT fire onConfirmConsume
    await user.click(screen.getByRole('button', { name: '确认消耗' }))
    await user.keyboard('{Escape}')
    expect(onConfirmConsume).not.toHaveBeenCalled()
    expect(screen.queryByTestId('sample-consumed-badge')).toBeNull()

    // Re-open and confirm -> passes { sampleId, expectedVersion: 3 }, updates badge, and moves focus to fallback heading
    await user.click(screen.getByRole('button', { name: '确认消耗' }))
    await user.click(screen.getByRole('button', { name: '确认已消耗' }))
    expect(onConfirmConsume).toHaveBeenCalledTimes(1)
    expect(onConfirmConsume).toHaveBeenCalledWith({
      sampleId: testId(5),
      expectedVersion: 3,
    })
    expect(screen.getByTestId('sample-consumed-badge').textContent).toContain('已确认消耗')
    expect(screen.queryByRole('button', { name: '确认消耗' })).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'L-18 电解后液样' }))
  })

  test('invalidates open consume dialog when same sampleId bumps version (v3 -> v4) and never submits stale confirmation', async () => {
    const user = userEvent.setup()
    const onConfirmConsume = vi.fn<(request: ConfirmConsumeRequest) => void>()

    const initialSample = makeSampleL18({
      currentVersion: 3,
      currentState: '转移后',
      consumed: true,
      consumedConfirmed: false,
    })

    const { rerender } = render(
      <SamplesView
        mode="sample"
        sample={initialSample}
        onConfirmConsume={onConfirmConsume}
      />,
    )

    await user.click(screen.getByRole('button', { name: '确认消耗' }))
    expect(screen.getByRole('button', { name: '确认已消耗' })).toBeTruthy()

    // Same sampleId advances to v4 while confirmation dialog is open
    rerender(
      <SamplesView
        mode="sample"
        sample={{
          ...initialSample,
          currentVersion: 4,
          currentState: '再次分装后',
        }}
        onConfirmConsume={onConfirmConsume}
      />,
    )

    // Dialog is invalidated and closed, warning notice shown, handler NOT invoked
    expect(screen.getByTestId('consume-invalidated-notice').textContent).toContain(
      '旧确认已废弃',
    )
    expect(screen.queryByRole('button', { name: '确认已消耗' })).toBeNull()
    expect(onConfirmConsume).not.toHaveBeenCalled()
  })

  test('invalidates open consume dialog on permission revoke and NEVER re-opens when permission is restored', async () => {
    const user = userEvent.setup()
    const firstHandler = vi.fn<(request: ConfirmConsumeRequest) => void>()
    const restoredHandler = vi.fn<(request: ConfirmConsumeRequest) => void>()
    const sample = makeSampleL18({ consumed: true, consumedConfirmed: false })

    const { rerender } = render(
      <SamplesView mode="sample" sample={sample} onConfirmConsume={firstHandler} />,
    )

    await user.click(screen.getByRole('button', { name: '确认消耗' }))
    expect(screen.getByRole('button', { name: '确认已消耗' })).toBeTruthy()

    // Revoke permission (onConfirmConsume -> undefined)
    rerender(<SamplesView mode="sample" sample={sample} onConfirmConsume={undefined} />)
    expect(screen.getByTestId('consume-invalidated-notice').textContent).toContain(
      '旧确认已废弃',
    )
    expect(screen.queryByRole('button', { name: '确认已消耗' })).toBeNull()

    // Restore permission -> old confirmation stays discarded and dialog stays CLOSED
    rerender(<SamplesView mode="sample" sample={sample} onConfirmConsume={restoredHandler} />)
    expect(screen.queryByRole('button', { name: '确认已消耗' })).toBeNull()
    expect(firstHandler).not.toHaveBeenCalled()
    expect(restoredHandler).not.toHaveBeenCalled()
  })

  test('consume dialog enforces receipt-before-success on async promise, shows error on rejection, and ignores stale completion', async () => {
    const user = userEvent.setup()
    const deferredFail = createDeferred<void>()
    const deferredOk = createDeferred<void>()
    const onConfirmConsume = vi
      .fn<(request: ConfirmConsumeRequest) => Promise<void>>()
      .mockReturnValueOnce(deferredFail.promise)
      .mockReturnValueOnce(deferredOk.promise)

    const sample = makeSampleL18({ consumed: true, consumedConfirmed: false })
    const { container } = render(
      <SamplesView mode="sample" sample={sample} onConfirmConsume={onConfirmConsume} />,
    )

    await user.click(screen.getByRole('button', { name: '确认消耗' }))
    await user.click(screen.getByRole('button', { name: '确认已消耗' }))

    expect(onConfirmConsume).toHaveBeenCalledWith({
      sampleId: testId(5),
      expectedVersion: 3,
    })

    // Before receipt: pending status visible, button disabled, NEVER claim confirmed or history preserved
    expect(screen.getByTestId('consume-submitting-status').textContent).toContain('等待回执')
    expect(screen.queryByTestId('sample-consumed-badge')).toBeNull()
    const liveStatus = container.querySelector('[role="status"]')
    expect(liveStatus?.textContent ?? '').not.toContain('已确认消耗')
    expect(liveStatus?.textContent ?? '').not.toContain('已保留历史')
    const waitBtn = screen.getByRole('button', { name: '等待回执…' }) as HTMLButtonElement
    expect(waitBtn.disabled).toBe(true)

    // Definite client rejection (HTTP 409) -> shows unchanged alert, keeps dialog open, allows retry
    await act(async () => {
      deferredFail.reject(Object.assign(new Error('version conflict'), { status: 409 }))
      await Promise.resolve()
    })

    expect(screen.getByTestId('consume-error-alert').getAttribute('data-outcome-status')).toBe(
      'definite_rejection',
    )
    expect(screen.getByTestId('consume-error-alert').textContent).toContain(
      '消耗确认被拒绝，样品状态未变更',
    )
    expect(screen.queryByTestId('sample-consumed-badge')).toBeNull()

    // Retry and resolve cleanly -> closes dialog and announces receipt (host still controls badge)
    await user.click(screen.getByRole('button', { name: '确认已消耗' }))
    await act(async () => {
      deferredOk.resolve()
      await Promise.resolve()
    })

    expect(screen.queryByRole('button', { name: '确认已消耗' })).toBeNull()
    expect(liveStatus?.textContent).toContain('消耗确认回执')
    expect(screen.queryByTestId('sample-consumed-badge')).toBeNull()
  })

  test('in-flight async consume confirmation is discarded cleanly if sample version bumps before receipt', async () => {
    const user = userEvent.setup()
    const deferred = createDeferred<void>()
    const onConfirmConsume = vi.fn(() => deferred.promise)
    const sample = makeSampleL18({ currentVersion: 3, consumed: true, consumedConfirmed: false })

    const { rerender } = render(
      <SamplesView mode="sample" sample={sample} onConfirmConsume={onConfirmConsume} />,
    )

    await user.click(screen.getByRole('button', { name: '确认消耗' }))
    await user.click(screen.getByRole('button', { name: '确认已消耗' }))
    expect(screen.getByTestId('consume-submitting-status')).toBeTruthy()

    // Version bumps mid-flight -> dialog immediately invalidated
    rerender(
      <SamplesView
        mode="sample"
        sample={{ ...sample, currentVersion: 4, currentState: '外部更新后' }}
        onConfirmConsume={onConfirmConsume}
      />,
    )
    expect(screen.getByTestId('consume-invalidated-notice')).toBeTruthy()

    // Stale promise resolves later -> ignored cleanly, invalidation notice stays intact
    await act(async () => {
      deferred.resolve()
      await Promise.resolve()
    })
    expect(screen.getByTestId('consume-invalidated-notice')).toBeTruthy()
    expect(screen.queryByTestId('sample-consumed-badge')).toBeNull()
  })

  test('microtask settlement immediately after flushSync invalidation never overwrites consume or analysis invalidation state', async () => {
    const user = userEvent.setup()

    // (a) Consume dialog: flushSync version bump + immediate microtask resolution (before passive useEffect)
    const consumeDeferred = createDeferred<void>()
    const onConfirmConsume = vi.fn(() => consumeDeferred.promise)
    let triggerVersionBump!: () => void

    function ConsumeRaceHarness() {
      const [sample, setSample] = useState<SampleContextRecord>(() =>
        makeSampleL18({ currentVersion: 3, consumed: true, consumedConfirmed: false }),
      )
      triggerVersionBump = () => {
        flushSync(() => {
          setSample((prev) => ({
            ...prev,
            currentVersion: 4,
            currentState: '并发升版后',
          }))
        })
      }
      return (
        <SamplesView
          mode="sample"
          sample={sample}
          onConfirmConsume={onConfirmConsume}
        />
      )
    }

    const { container } = render(<ConsumeRaceHarness />)
    await user.click(screen.getByRole('button', { name: '确认消耗' }))
    await user.click(screen.getByRole('button', { name: '确认已消耗' }))
    expect(screen.getByTestId('consume-submitting-status')).toBeTruthy()

    await act(async () => {
      // Synchronous commit via flushSync + immediate microtask settlement before passive effects
      triggerVersionBump()
      consumeDeferred.resolve()
      await consumeDeferred.promise
      await Promise.resolve()
    })

    expect(screen.getByTestId('consume-invalidated-notice').textContent).toContain('旧确认已废弃')
    const consumeLiveText = container.querySelector('[role="status"]')?.textContent ?? ''
    expect(consumeLiveText).toContain('旧确认已废弃')
    expect(consumeLiveText).not.toContain('消耗确认回执')

    // (b) Analysis selection: flushSync permission revoke + immediate microtask resolution
    cleanup()
    const selectDeferred = createDeferred<void>()
    const onSelectAnalysis = vi.fn(() => selectDeferred.promise)
    let triggerRevokeSelect!: () => void

    function AnalysisRaceHarness() {
      const [allowSelect, setAllowSelect] = useState(true)
      triggerRevokeSelect = () => {
        flushSync(() => {
          setAllowSelect(false)
        })
      }
      return (
        <SamplesView
          mode="sample"
          sample={makeSampleL18()}
          onSelectAnalysisVersion={allowSelect ? onSelectAnalysis : undefined}
        />
      )
    }

    const { container: c2 } = render(<AnalysisRaceHarness />)
    const firstMeas = screen.getByTestId(`measurement-item-${testId(3)}`)
    await user.click(within(firstMeas).getByRole('button', { name: /v1 处理/ }))
    expect(within(firstMeas).getByTestId(`analysis-pending-${testId(3)}`)).toBeTruthy()

    await act(async () => {
      triggerRevokeSelect()
      selectDeferred.resolve()
      await selectDeferred.promise
      await Promise.resolve()
    })

    expect(within(firstMeas).getByTestId(`analysis-error-${testId(3)}`).textContent).toContain(
      '旧选择请求已失效',
    )
    expect(within(firstMeas).queryByTestId(`analysis-pending-${testId(3)}`)).toBeNull()
    const selectLiveText = c2.querySelector('[role="status"]')?.textContent ?? ''
    expect(selectLiveText).not.toContain('分析版本选择回执')
  })

  test('hides 确认消耗 and disables read-only controls when mutation handlers are omitted or throwing', async () => {
    const user = userEvent.setup()
    const { container } = render(
      <SamplesView
        mode="sample"
        sample={makeSampleL18({ consumed: true, consumedConfirmed: false })}
        reverseTrace={SYNTHETIC_REVERSE_TRACE_FID}
      />,
    )

    expect(screen.queryByRole('button', { name: '确认消耗' })).toBeNull()
    expect(screen.getByTestId('sample-consume-unconfirmed-badge').textContent).toContain(
      '待确认消耗（未标记为已消耗）',
    )

    // Without onSelectAnalysisVersion / onPinVersion / onSelectTraceNode, buttons are disabled & live region stays clean
    const firstMeas = screen.getByTestId(`measurement-item-${testId(3)}`)
    const analysisBtn = within(firstMeas).getByRole('button', {
      name: /v1 处理/,
    }) as HTMLButtonElement
    expect(analysisBtn.disabled).toBe(true)

    const pinBtn = screen.getByRole('button', { name: 'v2 · 取样后' }) as HTMLButtonElement
    expect(pinBtn.disabled).toBe(true)

    const liveRegion = container.querySelector('[role="status"]')
    expect(liveRegion?.textContent).toBe('')

    // Throwing callbacks do not announce misleading success
    cleanup()
    const throwingPin = vi.fn(() => {
      throw new Error('pin failed')
    })
    const { container: c2 } = render(
      <SamplesView mode="sample" sample={makeSampleL18()} onPinVersion={throwingPin} />,
    )
    await user.click(screen.getByRole('button', { name: 'v2 · 取样后' }))
    expect(throwingPin).toHaveBeenCalledWith(2)
    expect(c2.querySelector('[role="status"]')?.textContent).toContain('失败')
    expect(c2.querySelector('[role="status"]')?.textContent).not.toContain('已切换查看')
  })
})

describe('SamplesView — retest measurements, full AnalysisVersionRef (A@1 vs B@1), and real-root reverse trace', () => {
  test('distinguishes 初测 vs 重测 and passes full AnalysisVersionRef without silently promoting latest', async () => {
    const user = userEvent.setup()
    const onSelectAnalysisVersion = vi.fn<
      (measurementId: string, selection: AnalysisVersionRef) => void
    >()

    function ControlledWrapper() {
      const [sample, setSample] = useState<SampleContextRecord>(() => makeSampleL18())
      return (
        <SamplesView
          mode="sample"
          sample={sample}
          onSelectAnalysisVersion={(measurementId, selection) => {
            onSelectAnalysisVersion(measurementId, selection)
            setSample((prev) => ({
              ...prev,
              measurements: prev.measurements.map((m) =>
                m.measurementId === measurementId
                  ? { ...m, selectedAnalysisRef: selection, selectedAnalysisVersion: undefined }
                  : m,
              ),
            }))
          }}
        />
      )
    }

    render(<ControlledWrapper />)

    const firstCard = screen.getByTestId(`measurement-item-${testId(3)}`)
    const retestCard = screen.getByTestId(`measurement-item-${testId(4)}`)

    expect(firstCard.textContent).toContain('初测')
    expect(retestCard.textContent).toContain('重测')
    expect(retestCard.textContent).toContain('重测新增测量，不覆盖原测')

    // Initially unselected: must warn and never auto-confirm v2
    expect(firstCard.textContent).toContain('未选定采用版本 — 不默认把最后一次处理当作最终结论')
    expect(
      within(firstCard).getByRole('button', { name: /v2 重新处理/ }).getAttribute('aria-pressed'),
    ).toBe('false')

    // Select v1 处理 while v2 重新处理 exists -> passes full ref, shows newer_available
    await user.click(within(firstCard).getByRole('button', { name: /v1 处理/ }))
    expect(onSelectAnalysisVersion).toHaveBeenCalledWith(testId(3), {
      analysisId: testId(9),
      version: 1,
    })
    expect(firstCard.textContent).toContain('当前采用 v1 · 处理（存在更新版本 v2 · 重新处理）')
    expect(
      within(firstCard).getByRole('button', { name: /v1 处理/ }).getAttribute('aria-pressed'),
    ).toBe('true')
    expect(
      within(firstCard).getByRole('button', { name: /v2 重新处理/ }).getAttribute('aria-pressed'),
    ).toBe('false')

    // Explicitly select v2 重新处理 -> confirmed
    await user.click(within(firstCard).getByRole('button', { name: /v2 重新处理/ }))
    expect(onSelectAnalysisVersion).toHaveBeenLastCalledWith(testId(3), {
      analysisId: testId(9),
      version: 2,
    })
    expect(firstCard.textContent).toContain('已选定采用版本：v2 · 重新处理')
    expect(
      within(firstCard).getByRole('button', { name: /v2 重新处理/ }).getAttribute('aria-pressed'),
    ).toBe('true')
  })

  test('sample mode A@1 vs B@1: bare version 1 renders ambiguous with NEITHER active; full ref activates ONLY chosen analysis regardless of order', async () => {
    const user = userEvent.setup()
    const onSelectAnalysisVersion = vi.fn<
      (measurementId: string, selection: AnalysisVersionRef) => void
    >()

    const makeCollisionSample = (
      analyses: readonly AnalysisVersionItem[],
      selectedRef: AnalysisVersionRef | null,
      legacyVersion?: number | null,
    ): SampleContextRecord =>
      makeSampleL18({
        measurements: [
          {
            measurementId: 'meas-ab',
            label: '双方法初测',
            occurred: { localDate: '2026-04-12', precision: 'day' },
            fileLabels: ['fid'],
            analyses,
            selectedAnalysisRef: selectedRef,
            selectedAnalysisVersion: legacyVersion,
          },
        ],
      })

    // 1. Legacy bare version 1 -> ambiguous banner, NEITHER A@1 nor B@1 active (both orders)
    const { rerender } = render(
      <SamplesView
        mode="sample"
        sample={makeCollisionSample([ANALYSIS_A_V1, ANALYSIS_B_V1], null, 1)}
        onSelectAnalysisVersion={onSelectAnalysisVersion}
      />,
    )

    const card = screen.getByTestId('measurement-item-meas-ab')
    expect(within(card).getByTestId('analysis-ambiguous-banner-meas-ab')).toBeTruthy()
    const btnA = within(card).getByRole('button', { name: /A · v1 方法一初算/ })
    const btnB = within(card).getByRole('button', { name: /B · v1 方法二初算/ })
    expect(btnA.getAttribute('aria-pressed')).toBe('false')
    expect(btnB.getAttribute('aria-pressed')).toBe('false')
    expect(within(card).queryByText('已采用')).toBeNull()

    // Reversed input order [B@1, A@1] produces identical ambiguous result
    rerender(
      <SamplesView
        mode="sample"
        sample={makeCollisionSample([ANALYSIS_B_V1, ANALYSIS_A_V1], null, 1)}
        onSelectAnalysisVersion={onSelectAnalysisVersion}
      />,
    )
    expect(within(card).getByTestId('analysis-ambiguous-banner-meas-ab')).toBeTruthy()
    expect(
      within(card).getByRole('button', { name: /A · v1 方法一初算/ }).getAttribute('aria-pressed'),
    ).toBe('false')
    expect(
      within(card).getByRole('button', { name: /B · v1 方法二初算/ }).getAttribute('aria-pressed'),
    ).toBe('false')

    // 2. Clicking A@1 sends full { analysisId: 'A', version: 1 }
    await user.click(within(card).getByRole('button', { name: /A · v1 方法一初算/ }))
    expect(onSelectAnalysisVersion).toHaveBeenCalledWith('meas-ab', {
      analysisId: 'A',
      version: 1,
    })

    // 3. Passing full selectedAnalysisRef activates ONLY A@1 (NOT B@1) in both array orderings
    for (const ordered of [
      [ANALYSIS_A_V1, ANALYSIS_B_V1],
      [ANALYSIS_B_V1, ANALYSIS_A_V1],
    ] as const) {
      rerender(
        <SamplesView
          mode="sample"
          sample={makeCollisionSample(ordered, { analysisId: 'A', version: 1 }, null)}
          onSelectAnalysisVersion={onSelectAnalysisVersion}
        />,
      )
      expect(within(card).queryByTestId('analysis-ambiguous-banner-meas-ab')).toBeNull()
      expect(
        within(card).getByRole('button', { name: /A · v1 方法一初算/ }).getAttribute('aria-pressed'),
      ).toBe('true')
      expect(
        within(card).getByRole('button', { name: /B · v1 方法二初算/ }).getAttribute('aria-pressed'),
      ).toBe('false')
      expect(within(card).getAllByText('已采用')).toHaveLength(1)
    }
  })

  test('async/failing onSelectAnalysisVersion never claims adopted before receipt and shows error on failure', async () => {
    const user = userEvent.setup()
    const deferredReject = createDeferred<void>()
    const onSelect = vi.fn(() => deferredReject.promise)

    const { container } = render(
      <SamplesView
        mode="sample"
        sample={makeSampleL18()}
        onSelectAnalysisVersion={onSelect}
      />,
    )

    const firstCard = screen.getByTestId(`measurement-item-${testId(3)}`)
    const btnV1 = within(firstCard).getByRole('button', { name: /v1 处理/ }) as HTMLButtonElement
    await user.click(btnV1)

    // Pending before receipt: buttons disabled, NOT marked aria-pressed="true", NOT adopted
    expect(within(firstCard).getByTestId(`analysis-pending-${testId(3)}`)).toBeTruthy()
    expect(btnV1.disabled).toBe(true)
    expect(btnV1.getAttribute('aria-pressed')).toBe('false')
    expect(within(firstCard).queryByText('已采用')).toBeNull()
    expect(container.querySelector('[role="status"]')?.textContent ?? '').not.toContain('回执')

    // Reject with unknown/network error -> uncertain outcome alert, NOT adopted, does NOT claim unchanged, locks direct resend
    await act(async () => {
      deferredReject.reject(new Error('save failed'))
      await Promise.resolve()
    })

    const errBanner = within(firstCard).getByTestId(`analysis-error-${testId(3)}`)
    expect(errBanner.getAttribute('data-outcome-status')).toBe('uncertain')
    expect(errBanner.textContent).not.toContain('未变更')
    expect(errBanner.textContent).toContain('未收到确认回执')
    expect(btnV1.disabled).toBe(true)
    expect(btnV1.getAttribute('aria-pressed')).toBe('false')
    expect(within(firstCard).queryByText('已采用')).toBeNull()
  })

  test('renders real-root linear & blend traces separately, and NEVER says 完整链路 when truncated is true', async () => {
    const user = userEvent.setup()
    const onSelectTraceNode = vi.fn<(ref: TraceRef) => void>()

    // 1. Truncated multi-path trace (2 blend paths with truncated: true) MUST NOT say 完整链路 anywhere
    const blendTrace = buildReverseTraceFromSnapshot(exampleBlendTrace())
    const truncatedBlend: ReverseTraceSectionData = {
      ...blendTrace,
      truncated: true,
    }

    const { rerender } = render(
      <SamplesView
        mode="sample"
        sample={makeSampleL18()}
        reverseTrace={truncatedBlend}
        onSelectTraceNode={onSelectTraceNode}
      />,
    )

    const traceSection = screen.getByTestId('reverse-trace-section')
    expect(screen.getByTestId('reverse-trace-truncated-banner').textContent).toContain(
      '部分追溯结果（已截断）',
    )
    expect(screen.getByTestId('reverse-trace-completeness-badge').textContent).toContain(
      '部分链路（已截断）',
    )
    expect(traceSection.textContent).not.toContain('完整链路')

    // 2. Non-truncated multi-path blend trace renders 多分支完整链路 and both split/blend branches
    rerender(
      <SamplesView
        mode="sample"
        sample={makeSampleL18()}
        reverseTrace={SYNTHETIC_REVERSE_TRACE_BLEND}
        onSelectTraceNode={onSelectTraceNode}
      />,
    )

    expect(screen.getByTestId('reverse-trace-completeness-badge').textContent).toContain(
      '多分支完整链路',
    )
    const pathsList = screen.getByTestId('reverse-trace-paths')
    const branchA = within(pathsList).getByTestId('trace-path-path-blend-a')
    const branchB = within(pathsList).getByTestId('trace-path-path-blend-b')
    expect(branchA.textContent).toContain('分装 A')
    expect(branchB.textContent).toContain('分装 B')
    expect(within(branchA).getByRole('button', { name: /分装 A.*经由：混合/ })).toBeTruthy()

    // 3. Separate fid root trace (source/1/v1) renders ONLY L-18 linear path and clickable TraceRef
    rerender(
      <SamplesView
        mode="sample"
        sample={makeSampleL18()}
        reverseTrace={SYNTHETIC_REVERSE_TRACE_FID}
        onSelectTraceNode={onSelectTraceNode}
      />,
    )

    const mainPath = screen.getByTestId('trace-path-path-l18-main')
    expect(mainPath.textContent).toContain('L-18')
    expect(mainPath.textContent).toContain('E-018')
    expect(mainPath.textContent).toContain('T-18')
    expect(mainPath.textContent).toContain('P-06')
    expect(screen.queryByTestId('trace-path-path-blend-a')).toBeNull()

    const roleLabelEl = within(mainPath).getByText('原始谱')
    expect(roleLabelEl.closest('[aria-hidden="true"]')).toBeNull()
    expect(within(mainPath).getByRole('button', { name: /P-06.*经由：制备/ })).toBeTruthy()

    await user.click(within(mainPath).getByRole('button', { name: /T-18/ }))
    expect(onSelectTraceNode).toHaveBeenCalledWith(makeRef('sample', 7, 1))
  })
})

describe('SamplesView — no-sample mode (AC19/AC20 two dates, A@1 vs B@1) & missing-sample separation', () => {
  test('renders no-sample context, AC19 full-ref selection, AC20 TWO observation dates distinct from sync date, and downstream missing-file trace with ZERO sample nodes', async () => {
    const user = userEvent.setup()
    const onSelectAnalysisVersion = vi.fn<
      (id: string, selection: AnalysisVersionRef) => void
    >()
    const onSelectTraceNode = vi.fn<(ref: TraceRef) => void>()

    function ControlledNoSample() {
      const [task, setTask] = useState<NoSampleTaskContext>(() => makeNoSampleTask())
      return (
        <SamplesView
          mode="no_sample"
          noSampleTask={task}
          onSelectAnalysisVersion={(obsId, selection) => {
            onSelectAnalysisVersion(obsId, selection)
            setTask((prev) => ({
              ...prev,
              observations: prev.observations.map((obs) =>
                obs.observationId === obsId
                  ? { ...obs, selectedAnalysisRef: selection, selectedAnalysisVersion: undefined }
                  : obs,
              ),
            }))
          }}
          onSelectTraceNode={onSelectTraceNode}
        />
      )
    }

    const { container } = render(<ControlledNoSample />)

    const rootEl = screen.getByTestId('samples-view')
    expect(rootEl.getAttribute('data-view-mode')).toBe('no_sample')

    // Explicit no-sample banner
    expect(screen.getByTestId('no-sample-context-banner').textContent).toContain(
      '本任务不含实体样品，按配置/站点与原件上下文追溯，不补造样品节点',
    )

    // AC19 compute run explicit full-ref analysis selection
    const ac19Card = screen.getByTestId('no-sample-observation-obs-ac19')
    expect(ac19Card.textContent).toContain('站点计算')
    expect(ac19Card.textContent).toContain('未选定采用版本 — 不默认把最后一次处理当作最终结论')
    await user.click(within(ac19Card).getByRole('button', { name: /v2 补充边界校正分析/ }))
    expect(onSelectAnalysisVersion).toHaveBeenCalledWith('obs-ac19', {
      analysisId: testId(303),
      version: 2,
    })
    expect(ac19Card.textContent).toContain('已选定采用版本：v2 · 补充边界校正分析')

    // AC20 Day 1 (2026-04-11) & Day 2 (2026-04-12) both preserved distinctly from sync date (2026-04-13)
    const day1Card = screen.getByTestId('no-sample-observation-obs-ac20')
    const day2Card = screen.getByTestId('no-sample-observation-obs-ac20-day2')
    expect(day1Card.textContent).toContain('2026-04-11')
    expect(day2Card.textContent).toContain('2026-04-12')

    const day1Photos = within(screen.getByTestId('ordered-photos-obs-ac20')).getAllByRole('listitem')
    expect(day1Photos).toHaveLength(2)
    expect(day1Photos[0]!.getAttribute('data-order-index')).toBe('1')
    expect(day1Photos[0]!.textContent).toContain('field-day1-first.jpg')
    expect(day1Photos[0]!.textContent).toContain('2026-04-11 16:42:00')
    expect(day1Photos[0]!.textContent).toContain('2026-04-11 16:39')
    expect(day1Photos[0]!.textContent).toContain('2026-04-13 09:14:00')
    expect(day1Photos[1]!.textContent).toContain('field-day1-second.jpg')

    const day2Photos = within(screen.getByTestId('ordered-photos-obs-ac20-day2')).getAllByRole(
      'listitem',
    )
    expect(day2Photos).toHaveLength(2)
    expect(day2Photos[0]!.getAttribute('data-order-index')).toBe('1')
    expect(day2Photos[0]!.textContent).toContain('field-day2-first.jpg')
    expect(day2Photos[0]!.textContent).toContain('2026-04-12 10:14:00')
    expect(day2Photos[0]!.textContent).toContain('2026-04-12 10:12')
    expect(day2Photos[0]!.textContent).toContain('2026-04-13 09:16:00')
    expect(day2Photos[1]!.textContent).toContain('field-day2-second.jpg')

    // Reverse trace shows truncated warning + downstream section + missing config file, with ZERO sample nodes
    const traceSection = screen.getByTestId('reverse-trace-section')
    expect(screen.getByTestId('reverse-trace-truncated-banner').textContent).toContain(
      '部分追溯结果（已截断）',
    )
    expect(traceSection.textContent).not.toContain('完整链路')
    expect(screen.getByTestId('reverse-trace-downstream-section').textContent).toContain(
      '下游关联链',
    )

    const missingNodeBtn = screen.getByRole('button', { name: /同名原件.*原件缺失/ })
    await user.click(missingNodeBtn)
    expect(onSelectTraceNode).toHaveBeenCalledWith(makeRef('file', 301, 1))
    expect(screen.getByRole('button', { name: /站点计算.*经由：输入配置/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /计算结果.*经由：输出/ })).toBeTruthy()

    expect(container.querySelectorAll('[data-trace-kind="sample"]')).toHaveLength(0)
    expect(screen.queryByTestId('historical-pin-section')).toBeNull()
    expect(screen.queryByTestId('sample-timeline-section')).toBeNull()
  })

  test('no_sample mode A@1 vs B@1: bare version 1 fails closed to ambiguous and full ref selects ONLY target analysis', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn<(id: string, selection: AnalysisVersionRef) => void>()

    const makeCollisionNoSampleTask = (
      analyses: readonly AnalysisVersionItem[],
      selectedRef: AnalysisVersionRef | null,
      legacyVersion?: number | null,
    ): NoSampleTaskContext => ({
      taskId: 'task-ab-collision',
      title: '双分析器无样品计算任务',
      siteOrConfigName: '配置 cfg-ab',
      reason: '验证无样品模式下相同版本号不同 analysisId 歧义处理。',
      observations: [
        {
          observationId: 'obs-ab',
          label: '双求解器网格计算',
          kind: 'compute_run',
          siteOrConfigLabel: '配置 cfg-ab',
          occurred: { localDate: '2026-04-11', precision: 'day' },
          photos: [],
          analyses,
          selectedAnalysisRef: selectedRef,
          selectedAnalysisVersion: legacyVersion,
        },
      ],
    })

    const { rerender } = render(
      <SamplesView
        mode="no_sample"
        noSampleTask={makeCollisionNoSampleTask([ANALYSIS_A_V1, ANALYSIS_B_V1], null, 1)}
        onSelectAnalysisVersion={onSelect}
      />,
    )

    const obsCard = screen.getByTestId('no-sample-observation-obs-ab')
    expect(within(obsCard).getByTestId('analysis-ambiguous-banner-obs-ab')).toBeTruthy()
    expect(
      within(obsCard).getByRole('button', { name: /A · v1 方法一初算/ }).getAttribute('aria-pressed'),
    ).toBe('false')
    expect(
      within(obsCard).getByRole('button', { name: /B · v1 方法二初算/ }).getAttribute('aria-pressed'),
    ).toBe('false')

    await user.click(within(obsCard).getByRole('button', { name: /B · v1 方法二初算/ }))
    expect(onSelect).toHaveBeenCalledWith('obs-ab', { analysisId: 'B', version: 1 })

    rerender(
      <SamplesView
        mode="no_sample"
        noSampleTask={makeCollisionNoSampleTask(
          [ANALYSIS_B_V1, ANALYSIS_A_V1],
          { analysisId: 'B', version: 1 },
          null,
        )}
        onSelectAnalysisVersion={onSelect}
      />,
    )

    expect(within(obsCard).queryByTestId('analysis-ambiguous-banner-obs-ab')).toBeNull()
    expect(
      within(obsCard).getByRole('button', { name: /B · v1 方法二初算/ }).getAttribute('aria-pressed'),
    ).toBe('true')
    expect(
      within(obsCard).getByRole('button', { name: /A · v1 方法一初算/ }).getAttribute('aria-pressed'),
    ).toBe('false')
    expect(within(obsCard).getAllByText('已采用')).toHaveLength(1)
  })

  test('distinguishes missing sample details (mode="sample", sample=undefined) from explicit no_sample and NEVER shows stale reverseTrace', () => {
    const { container } = render(
      <SamplesView
        mode="sample"
        sample={undefined}
        reverseTrace={SYNTHETIC_REVERSE_TRACE_FID}
      />,
    )

    expect(screen.getByTestId('samples-view').getAttribute('data-view-mode')).toBe(
      'sample_missing',
    )
    expect(screen.getByTestId('sample-missing-state').textContent).toContain(
      '不会将其误判为无样品任务',
    )
    expect(screen.queryByTestId('no-sample-context-banner')).toBeNull()
    expect(screen.queryByTestId('reverse-trace-section')).toBeNull()
    expect(container.querySelectorAll('[data-trace-kind="sample"]')).toHaveLength(0)
  })

  test('mode="no_sample" never displays a stale sample-bearing reverseTrace when task is absent or lacks its own trace', () => {
    // (a) noSampleTask absent with leftover reverseTrace prop
    const { rerender, container } = render(
      <SamplesView
        mode="no_sample"
        noSampleTask={undefined}
        reverseTrace={SYNTHETIC_REVERSE_TRACE_FID}
      />,
    )
    expect(screen.getByTestId('no-sample-context-banner')).toBeTruthy()
    expect(screen.queryByTestId('reverse-trace-section')).toBeNull()
    expect(container.querySelectorAll('[data-trace-kind="sample"]')).toHaveLength(0)

    // (b) noSampleTask present without reverseTrace, while leftover sample reverseTrace prop still passed
    rerender(
      <SamplesView
        mode="no_sample"
        noSampleTask={{
          ...SYNTHETIC_NO_SAMPLE_TASK,
          reverseTrace: undefined,
        }}
        reverseTrace={SYNTHETIC_REVERSE_TRACE_FID}
      />,
    )
    expect(screen.queryByTestId('reverse-trace-section')).toBeNull()
    expect(container.querySelectorAll('[data-trace-kind="sample"]')).toHaveLength(0)

    // (c) SYNTHETIC_NO_SAMPLE_TASK renders both AC20 observation dates (2026-04-11 & 2026-04-12) distinct from 2026-04-13 sync
    rerender(
      <SamplesView mode="no_sample" noSampleTask={SYNTHETIC_NO_SAMPLE_TASK} />,
    )
    expect(screen.getByTestId('no-sample-observation-obs-ac20-field').textContent).toContain(
      '2026-04-11',
    )
    expect(screen.getByTestId('no-sample-observation-obs-ac20-field-day2').textContent).toContain(
      '2026-04-12',
    )
    expect(screen.getByTestId('no-sample-observation-obs-ac20-field-day2').textContent).toContain(
      '2026-04-13',
    )
    expect(container.querySelectorAll('[data-trace-kind="sample"]')).toHaveLength(0)
  })
})

describe('mountSamplesViewHarness', () => {
  test('mounts sample mode with separated real roots, switches to blend root and no_sample mode, and unmounts cleanly', async () => {
    const user = userEvent.setup()
    const host = document.createElement('div')
    document.body.appendChild(host)

    let harness: ReturnType<typeof mountSamplesViewHarness> | null = null
    try {
      act(() => {
        harness = mountSamplesViewHarness(host, { initialMode: 'sample' })
      })

      const viewInSampleMode = within(host).getByTestId('samples-view')
      expect(viewInSampleMode.getAttribute('data-view-mode')).toBe('sample')
      expect(within(host).getByText('L-18 电解后液样')).toBeTruthy()
      // Default root is source/1 (fid) — blend file/101 paths are NOT mixed in
      expect(within(host).getByTestId('trace-path-path-l18-main')).toBeTruthy()
      expect(within(host).queryByTestId('trace-path-path-blend-a')).toBeNull()

      // Switch to real root file/101 (blend) -> shows ONLY blend dual paths
      await user.click(
        within(host).getByRole('button', { name: '溯源起点：合批同名原件（file/101）' }),
      )
      expect(within(host).getByTestId('trace-path-path-blend-a')).toBeTruthy()
      expect(within(host).getByTestId('trace-path-path-blend-b')).toBeTruthy()
      expect(within(host).queryByTestId('trace-path-path-l18-main')).toBeNull()

      // Switch to no_sample mode -> shows both AC20 observation days and zero sample nodes
      await user.click(within(host).getByRole('button', { name: '切换至无样品任务（AC19/AC20）' }))

      const viewInNoSampleMode = within(host).getByTestId('samples-view')
      expect(viewInNoSampleMode.getAttribute('data-view-mode')).toBe('no_sample')
      expect(within(host).getByTestId('no-sample-context-banner').textContent).toContain(
        '本任务不含实体样品，按配置/站点与原件上下文追溯，不补造样品节点',
      )
      expect(within(host).getByTestId('ordered-photos-obs-ac20-field')).toBeTruthy()
      expect(within(host).getByTestId('ordered-photos-obs-ac20-field-day2')).toBeTruthy()
      expect(host.querySelectorAll('[data-trace-kind="sample"]')).toHaveLength(0)
      expect(within(host).getByTestId('harness-status').textContent).toBe('mode:no_sample')
    } finally {
      act(() => {
        harness?.unmount()
      })
      expect(host.innerHTML).toBe('')
      host.remove()
    }
  })

  test('Rehearsal G12-P2: explicit contextKey isolates account switches cleanly and truncated ReverseTracePanel does not claim global origin', async () => {
    const user = userEvent.setup()
    const stationTrace = buildReverseTraceFromSnapshot(exampleStationTrace())
    expect(stationTrace.truncated).toBe(true)

    const { rerender } = render(
      <SamplesView
        mode="no_sample"
        contextKey="space-a"
        noSampleTask={SYNTHETIC_NO_SAMPLE_TASK}
        reverseTrace={stationTrace}
      />,
    )

    expect(document.body.textContent).not.toContain('起点即当前最上游节点')
    expect(document.body.textContent).toContain('快照已截断，不可推断为全局最上游节点')

    // Switching contextKey with an open consume dialog must clear state without bleeding an invalidation banner
    const sampleA = makeSampleL18({
      sampleId: 'sample-ctx-a',
      code: 'L-A',
      label: 'L-A',
      currentVersion: 1,
      currentState: '可用',
      consumed: false,
      consumedConfirmed: false,
    })
    rerender(
      <SamplesView
        mode="sample"
        contextKey="space-a"
        sample={sampleA}
        onConfirmConsume={vi.fn(async () => undefined)}
      />,
    )
    await user.click(screen.getByRole('button', { name: '确认消耗' }))
    expect(screen.getByRole('dialog')).toBeTruthy()

    rerender(
      <SamplesView
        mode="sample"
        contextKey="space-b"
        sample={undefined}
        onConfirmConsume={vi.fn(async () => undefined)}
      />,
    )
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.body.textContent).not.toContain('旧确认已废弃')

    // In-flight consume & analysis selection with COLLIDING sampleId & measurementId across A -> B -> A
    const deferredConsume = createDeferred<void>()
    const deferredAnalysis = createDeferred<void>()
    const sharedSampleA = makeSampleL18({
      sampleId: 'sample-shared-id',
      code: 'L-SECRET-A',
      label: 'A号秘密样品',
      currentVersion: 1,
      currentState: '可用',
      consumed: false,
      consumedConfirmed: false,
      measurements: [
        {
          measurementId: 'meas-shared-id',
          label: 'A号秘密谱图',
          occurred: { localDate: '2026-12-20', precision: 'day' },
          fileLabels: ['fid'],
          analyses: [
            {
              analysisId: '00000000-0000-4000-b000-000000009001',
              version: 1,
              label: 'A号机密分析',
              createdAt: '2026-12-20T09:00:00Z',
            },
          ],
          selectedAnalysisRef: null,
        },
      ],
    })
    const sharedSampleB = makeSampleL18({
      sampleId: 'sample-shared-id',
      code: 'L-PUBLIC-B',
      label: 'B号公开样品',
      currentVersion: 1,
      currentState: '可用',
      consumed: false,
      consumedConfirmed: false,
      measurements: [
        {
          measurementId: 'meas-shared-id',
          label: 'B号公开谱图',
          occurred: { localDate: '2026-12-21', precision: 'day' },
          fileLabels: ['fid'],
          analyses: [
            {
              analysisId: '00000000-0000-4000-b000-000000009002',
              version: 1,
              label: 'B号公开分析',
              createdAt: '2026-12-21T09:00:00Z',
            },
          ],
          selectedAnalysisRef: null,
        },
      ],
    })

    const onConfirmConsume = vi.fn(() => deferredConsume.promise)
    const onSelectAnalysis = vi.fn(() => deferredAnalysis.promise)

    rerender(
      <SamplesView
        mode="sample"
        contextKey="space-a"
        sample={sharedSampleA}
        onConfirmConsume={onConfirmConsume}
        onSelectAnalysisVersion={onSelectAnalysis}
      />,
    )

    // Trigger in-flight analysis selection AND in-flight consume confirmation in Account A
    await user.click(screen.getByRole('button', { name: /v1 A号机密分析/ }))
    expect(screen.getByTestId('analysis-pending-meas-shared-id')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '确认消耗' }))
    await user.click(screen.getByRole('button', { name: '确认已消耗' }))
    expect(onConfirmConsume).toHaveBeenCalledTimes(1)
    expect(onSelectAnalysis).toHaveBeenCalledTimes(1)

    // Switch to Account B with identical sampleId & measurementId -> pending states & errors MUST clear immediately
    rerender(
      <SamplesView
        mode="sample"
        contextKey="space-b"
        sample={sharedSampleB}
        onConfirmConsume={onConfirmConsume}
        onSelectAnalysisVersion={onSelectAnalysis}
      />,
    )
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByTestId('analysis-pending-meas-shared-id')).toBeNull()
    expect(screen.queryByTestId('analysis-error-meas-shared-id')).toBeNull()
    expect(screen.queryByTestId('consume-invalidated-notice')).toBeNull()

    // Late receipts from Account A settling while in Account B MUST be completely discarded
    await act(async () => {
      deferredAnalysis.resolve()
      deferredConsume.resolve()
      await Promise.resolve()
    })
    expect(document.body.textContent).not.toContain('A号机密分析')
    expect(document.body.textContent).not.toContain('L-SECRET-A')
    expect(document.body.textContent).not.toContain('已收到样品')
  })
})

describe('SamplesView — A1-F1 analysis isolation, A1-F4 injective contextKey & consume isolation, and Axis 4 safe display', () => {
  test('A1-F1 (sample mode): isolates AnalysisSelectorBlock on A -> B and A -> B -> A with colliding measurementId', async () => {
    const user = userEvent.setup()
    const deferredResolveA = createDeferred<void>()
    const deferredRejectA = createDeferred<void>()
    const deferredFreshA = createDeferred<void>()
    const onSelectA = vi
      .fn<(measurementId: string, selection: AnalysisVersionRef) => Promise<void>>()
      .mockReturnValueOnce(deferredResolveA.promise)
      .mockReturnValueOnce(deferredRejectA.promise)
      .mockReturnValueOnce(deferredFreshA.promise)
    const onSelectB = vi.fn<
      (measurementId: string, selection: AnalysisVersionRef) => Promise<void>
    >(async () => undefined)

    const sharedMeasId = 'shared-meas-collision'
    const sampleA = makeSampleL18({
      sampleId: 'sample-a',
      code: 'A-01',
      label: '账号 A 样品',
      measurements: [
        {
          ...makeSampleL18().measurements[0]!,
          measurementId: sharedMeasId,
          label: '账号 A 初测',
        },
      ],
    })
    const sampleB = makeSampleL18({
      sampleId: 'sample-b',
      code: 'B-01',
      label: '账号 B 样品',
      measurements: [
        {
          ...makeSampleL18().measurements[0]!,
          measurementId: sharedMeasId,
          label: '账号 B 初测',
        },
      ],
    })

    const { container, rerender } = render(
      <SamplesView
        mode="sample"
        contextKey="account-a"
        sample={sampleA}
        onSelectAnalysisVersion={onSelectA}
      />,
    )

    // Start pending analysis selection on Account A
    const measCardA = screen.getByTestId(`measurement-item-${sharedMeasId}`)
    await user.click(within(measCardA).getByRole('button', { name: /v1 处理/ }))
    expect(within(measCardA).getByTestId(`analysis-pending-${sharedMeasId}`)).toBeTruthy()
    expect(
      (within(measCardA).getByRole('button', { name: /v1 处理/ }) as HTMLButtonElement).disabled,
    ).toBe(true)

    // Switch A -> B with colliding measurementId: NO pending bleed, NO disabled bleed, NO error alert
    rerender(
      <SamplesView
        mode="sample"
        contextKey="account-b"
        sample={sampleB}
        onSelectAnalysisVersion={onSelectB}
      />,
    )
    const measCardB = screen.getByTestId(`measurement-item-${sharedMeasId}`)
    expect(within(measCardB).queryByTestId(`analysis-pending-${sharedMeasId}`)).toBeNull()
    expect(within(measCardB).queryByTestId(`analysis-error-${sharedMeasId}`)).toBeNull()
    expect(
      (within(measCardB).getByRole('button', { name: /v1 处理/ }) as HTMLButtonElement).disabled,
    ).toBe(false)

    // Switch B -> A while deferredResolveA is STILL in flight: fresh state, no bleed
    rerender(
      <SamplesView
        mode="sample"
        contextKey="account-a"
        sample={sampleA}
        onSelectAnalysisVersion={onSelectA}
      />,
    )
    const measCardAReturned = screen.getByTestId(`measurement-item-${sharedMeasId}`)
    expect(within(measCardAReturned).queryByTestId(`analysis-pending-${sharedMeasId}`)).toBeNull()
    expect(within(measCardAReturned).queryByTestId(`analysis-error-${sharedMeasId}`)).toBeNull()
    expect(
      (within(measCardAReturned).getByRole('button', { name: /v1 处理/ }) as HTMLButtonElement)
        .disabled,
    ).toBe(false)

    // Late resolution from pre-switch Account A MUST be discarded cleanly
    await act(async () => {
      deferredResolveA.resolve()
      await Promise.resolve()
    })
    expect(container.querySelector('[role="status"]')?.textContent ?? '').not.toContain('回执')
    expect(within(measCardAReturned).queryByTestId(`analysis-error-${sharedMeasId}`)).toBeNull()

    // Second pass: A (pending reject) -> read-only B (handler undefined) -> A, then reject old promise
    await user.click(within(measCardAReturned).getByRole('button', { name: /v1 处理/ }))
    expect(within(measCardAReturned).getByTestId(`analysis-pending-${sharedMeasId}`)).toBeTruthy()

    // Switch to read-only B (onSelectAnalysisVersion=undefined): MUST NOT flash invalidation alert into B
    rerender(
      <SamplesView
        mode="sample"
        contextKey="account-b"
        sample={sampleB}
        onSelectAnalysisVersion={undefined}
      />,
    )
    const measCardBReadOnly = screen.getByTestId(`measurement-item-${sharedMeasId}`)
    expect(within(measCardBReadOnly).queryByTestId(`analysis-pending-${sharedMeasId}`)).toBeNull()
    expect(within(measCardBReadOnly).queryByTestId(`analysis-error-${sharedMeasId}`)).toBeNull()

    // Switch back to A and start a fresh request, then reject the stale pre-switch request
    rerender(
      <SamplesView
        mode="sample"
        contextKey="account-a"
        sample={sampleA}
        onSelectAnalysisVersion={onSelectA}
      />,
    )
    const measCardA2 = screen.getByTestId(`measurement-item-${sharedMeasId}`)
    await user.click(within(measCardA2).getByRole('button', { name: /v2 重新处理/ }))
    expect(within(measCardA2).getByTestId(`analysis-pending-${sharedMeasId}`)).toBeTruthy()

    await act(async () => {
      deferredRejectA.reject(new Error('stale A rejection'))
      await Promise.resolve()
    })
    // Fresh request stays pending, stale rejection produces NO error and NO failure announcement
    expect(within(measCardA2).getByTestId(`analysis-pending-${sharedMeasId}`)).toBeTruthy()
    expect(within(measCardA2).queryByTestId(`analysis-error-${sharedMeasId}`)).toBeNull()
    expect(container.querySelector('[role="status"]')?.textContent ?? '').not.toContain('失败')

    // Cleanly resolve fresh request
    await act(async () => {
      deferredFreshA.resolve()
      await Promise.resolve()
    })
    expect(within(measCardA2).queryByTestId(`analysis-pending-${sharedMeasId}`)).toBeNull()
    expect(container.querySelector('[role="status"]')?.textContent ?? '').toContain('回执')
  })

  test('A1-F1 (no_sample mode): isolates AnalysisSelectorBlock on A -> B and A -> B -> A with colliding observationId', async () => {
    const user = userEvent.setup()
    const deferredResolveA = createDeferred<void>()
    const deferredRejectA = createDeferred<void>()
    const onSelectA = vi
      .fn<(obsId: string, selection: AnalysisVersionRef) => Promise<void>>()
      .mockReturnValueOnce(deferredResolveA.promise)
      .mockReturnValueOnce(deferredRejectA.promise)
    const onSelectB = vi.fn<(obsId: string, selection: AnalysisVersionRef) => Promise<void>>(
      async () => undefined,
    )

    const sharedObsId = 'shared-obs-collision'
    const baseTask = makeNoSampleTask()
    const baseObs = baseTask.observations[0]!
    const taskA: NoSampleTaskContext = {
      ...baseTask,
      taskId: 'task-a',
      title: '账号 A 无样品任务',
      observations: [{ ...baseObs, observationId: sharedObsId, label: '账号 A 计算' }],
    }
    const taskB: NoSampleTaskContext = {
      ...baseTask,
      taskId: 'task-b',
      title: '账号 B 无样品任务',
      observations: [{ ...baseObs, observationId: sharedObsId, label: '账号 B 计算' }],
    }

    const { container, rerender } = render(
      <SamplesView
        mode="no_sample"
        contextKey="account-a"
        noSampleTask={taskA}
        onSelectAnalysisVersion={onSelectA}
      />,
    )

    const obsCardA = screen.getByTestId(`no-sample-observation-${sharedObsId}`)
    await user.click(within(obsCardA).getByRole('button', { name: /v1 初版计算汇总/ }))
    expect(within(obsCardA).getByTestId(`analysis-pending-${sharedObsId}`)).toBeTruthy()
    expect(
      (within(obsCardA).getByRole('button', { name: /v1 初版计算汇总/ }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)

    // Switch A -> B: no pending bleed, buttons enabled, no error alert
    rerender(
      <SamplesView
        mode="no_sample"
        contextKey="account-b"
        noSampleTask={taskB}
        onSelectAnalysisVersion={onSelectB}
      />,
    )
    const obsCardB = screen.getByTestId(`no-sample-observation-${sharedObsId}`)
    expect(within(obsCardB).queryByTestId(`analysis-pending-${sharedObsId}`)).toBeNull()
    expect(within(obsCardB).queryByTestId(`analysis-error-${sharedObsId}`)).toBeNull()
    expect(
      (within(obsCardB).getByRole('button', { name: /v1 初版计算汇总/ }) as HTMLButtonElement)
        .disabled,
    ).toBe(false)

    // Switch B -> A while deferredResolveA is pending, then resolve stale promise -> discarded
    rerender(
      <SamplesView
        mode="no_sample"
        contextKey="account-a"
        noSampleTask={taskA}
        onSelectAnalysisVersion={onSelectA}
      />,
    )
    await act(async () => {
      deferredResolveA.resolve()
      await Promise.resolve()
    })
    expect(container.querySelector('[role="status"]')?.textContent ?? '').not.toContain('回执')

    // Second pass: pending A -> read-only B -> A, then reject stale promise -> discarded without alert bleed
    const obsCardAReturn = screen.getByTestId(`no-sample-observation-${sharedObsId}`)
    await user.click(within(obsCardAReturn).getByRole('button', { name: /v2 补充边界校正分析/ }))
    expect(within(obsCardAReturn).getByTestId(`analysis-pending-${sharedObsId}`)).toBeTruthy()

    rerender(
      <SamplesView
        mode="no_sample"
        contextKey="account-b"
        noSampleTask={taskB}
        onSelectAnalysisVersion={undefined}
      />,
    )
    const obsCardBReadOnly = screen.getByTestId(`no-sample-observation-${sharedObsId}`)
    expect(within(obsCardBReadOnly).queryByTestId(`analysis-error-${sharedObsId}`)).toBeNull()

    rerender(
      <SamplesView
        mode="no_sample"
        contextKey="account-a"
        noSampleTask={taskA}
        onSelectAnalysisVersion={onSelectA}
      />,
    )
    await act(async () => {
      deferredRejectA.reject(new Error('stale no-sample reject'))
      await Promise.resolve()
    })
    const obsCardAFinal = screen.getByTestId(`no-sample-observation-${sharedObsId}`)
    expect(within(obsCardAFinal).queryByTestId(`analysis-error-${sharedObsId}`)).toBeNull()
    expect(container.querySelector('[role="status"]')?.textContent ?? '').not.toContain('失败')
  })

  test('A1-F4: injective contextKey prevents delimiter collisions and rejects A -> B -> A late consume receipts', async () => {
    const user = userEvent.setup()

    // (a) Delimiter collision resistance: ("a|sample:b", sampleId="c") vs ("a", sampleId="b|sample:c")
    const deferredCollision = createDeferred<void>()
    const onConfirmCollision = vi.fn(() => deferredCollision.promise)

    const sampleLeft = makeSampleL18({
      sampleId: 'c',
      code: 'COLL-1',
      label: '分隔符碰撞测试样',
      currentVersion: 1,
      currentState: '在用',
      consumed: false,
      consumedConfirmed: false,
    })
    const sampleRight = makeSampleL18({
      sampleId: 'b|sample:c',
      code: 'COLL-1',
      label: '分隔符碰撞测试样',
      currentVersion: 1,
      currentState: '在用',
      consumed: false,
      consumedConfirmed: false,
    })

    const { container, rerender } = render(
      <SamplesView
        mode="sample"
        contextKey="a|sample:b"
        sample={sampleLeft}
        onConfirmConsume={onConfirmCollision}
      />,
    )

    await user.click(screen.getByRole('button', { name: '确认消耗' }))
    await user.click(screen.getByRole('button', { name: '确认已消耗' }))
    expect(screen.getByTestId('consume-submitting-status')).toBeTruthy()

    // Switch to colliding delimiter tuple: must be recognized as a distinct contextKey (NO invalidation notice bleed)
    rerender(
      <SamplesView
        mode="sample"
        contextKey="a"
        sample={sampleRight}
        onConfirmConsume={onConfirmCollision}
      />,
    )
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByTestId('consume-invalidated-notice')).toBeNull()

    await act(async () => {
      deferredCollision.resolve()
      await Promise.resolve()
    })
    expect(container.querySelector('[role="status"]')?.textContent ?? '').not.toContain(
      '消耗确认回执',
    )

    // (b) A -> B -> A consume late receipt rejection (both resolve and reject)
    const deferredResolveA = createDeferred<void>()
    const deferredRejectA = createDeferred<void>()
    const onConfirmA = vi
      .fn<(request: ConfirmConsumeRequest) => Promise<void>>()
      .mockReturnValueOnce(deferredResolveA.promise)
      .mockReturnValueOnce(deferredRejectA.promise)

    const sampleA = makeSampleL18({
      sampleId: 'sample-aba-a',
      code: 'ABA-A',
      label: '往返测试样 A',
      currentVersion: 2,
      currentState: '取样后',
      consumed: false,
      consumedConfirmed: false,
    })
    const sampleB = makeSampleL18({
      sampleId: 'sample-aba-b',
      code: 'ABA-B',
      label: '往返测试样 B',
      currentVersion: 2,
      currentState: '取样后',
      consumed: false,
      consumedConfirmed: false,
    })

    rerender(
      <SamplesView
        mode="sample"
        contextKey="space-a"
        sample={sampleA}
        onConfirmConsume={onConfirmA}
      />,
    )
    await user.click(screen.getByRole('button', { name: '确认消耗' }))
    await user.click(screen.getByRole('button', { name: '确认已消耗' }))
    expect(screen.getByTestId('consume-submitting-status')).toBeTruthy()

    // A -> B -> A while deferredResolveA is still in flight
    rerender(
      <SamplesView
        mode="sample"
        contextKey="space-b"
        sample={sampleB}
        onConfirmConsume={onConfirmA}
      />,
    )
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByTestId('consume-invalidated-notice')).toBeNull()

    rerender(
      <SamplesView
        mode="sample"
        contextKey="space-a"
        sample={sampleA}
        onConfirmConsume={onConfirmA}
      />,
    )
    expect(screen.queryByRole('dialog')).toBeNull()

    // Re-open fresh dialog on A before stale deferredResolveA settles: stale resolve MUST NOT close it or announce receipt
    await user.click(screen.getByRole('button', { name: '确认消耗' }))
    expect(screen.getByRole('dialog')).toBeTruthy()

    await act(async () => {
      deferredResolveA.resolve()
      await Promise.resolve()
    })
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(container.querySelector('[role="status"]')?.textContent ?? '').not.toContain(
      '消耗确认回执',
    )

    // Submit second consume on A (deferredRejectA), switch A -> B -> A, then reject stale promise
    await user.click(screen.getByRole('button', { name: '确认已消耗' }))
    expect(screen.getByTestId('consume-submitting-status')).toBeTruthy()

    rerender(
      <SamplesView
        mode="sample"
        contextKey="space-b"
        sample={sampleB}
        onConfirmConsume={onConfirmA}
      />,
    )
    rerender(
      <SamplesView
        mode="sample"
        contextKey="space-a"
        sample={sampleA}
        onConfirmConsume={onConfirmA}
      />,
    )

    await act(async () => {
      deferredRejectA.reject(new Error('stale A consume reject'))
      await Promise.resolve()
    })
    expect(screen.queryByTestId('consume-error-alert')).toBeNull()
    expect(container.querySelector('[role="status"]')?.textContent ?? '').not.toContain(
      '消耗确认失败',
    )
  })

  test('Axis 4: isolates untrusted text in <bdi>, preserves LRM/RLM/ALM, visibly escapes RLO/controls, and NEVER mutates callback payloads', async () => {
    const user = userEvent.setup()
    const rawSampleId = 'sample-raw-\u202E-id'
    const rawMeasurementId = 'meas-raw-\u202E-id'
    const rawAnalysisId = 'ana-\u202E-raw'
    const rawTraceNodeRef: TraceRef = { kind: 'sample', id: 'trace-\u202E-node', version: 2 }

    const rawUsage: SampleUsageRef = {
      usageId: 'usage-bidi',
      runId: 'run-\u202E-1',
      runLabel: 'Run\u202E-Spoof\u200E',
      role: '角色\u202E输入',
      sampleVersion: 2,
      stateAtUse: '取样\u202E态\u200F',
      occurred: { localDate: '2026-04-12', precision: 'day' },
    }

    const sampleWithBidi: SampleContextRecord = makeSampleL18({
      sampleId: rawSampleId,
      code: 'L-18\u200E\u202E',
      label: '液样\u200E\u200F\u061C\u202E\u0007安全展示',
      currentVersion: 2,
      currentState: '当前\u202E态',
      consumed: false,
      consumedConfirmed: false,
      upstreamBatchLabel: '批次\u202E来源',
      parentSamples: [{ sampleId: 'p-1', label: '父样\u202E甲', relation: '来自\u202E分装' }],
      childSamples: [{ sampleId: 'c-1', label: '子样\u202E乙', relation: '去向\u202E合批' }],
      historicalSnapshots: [
        {
          version: 1,
          stateLabel: '制备\u202E初态',
          recordedAt: '2026-04-12T06:00:00Z',
          note: '快照\u202E备注',
        },
        {
          version: 2,
          stateLabel: '当前\u202E态',
          recordedAt: '2026-04-12T07:00:00Z',
          note: '当前\u202E备注',
        },
      ],
      timeline: [
        {
          eventId: 'evt-bidi',
          kind: 'transfer',
          label: '转移\u202E事件',
          stateBefore: '旧态\u200F\u202E前',
          stateAfter: '\u200E新态\u061C后',
          snapshotVersion: 2,
          occurred: { localDate: '2026-04-12', precision: 'day' },
          recordedAt: '2026-04-12T07:00:00Z',
          relatedRunLabel: '运行\u202E关联',
        },
      ],
      usages: [rawUsage],
      measurements: [
        {
          measurementId: rawMeasurementId,
          label: '初测\u202E标签',
          sampleVersion: 2,
          stateAtMeasurement: '测量\u202E状态',
          occurred: { localDate: '2026-04-12', precision: 'day' },
          fileLabels: ['raw\u202E.fid'],
          analyses: [
            {
              analysisId: rawAnalysisId,
              version: 1,
              label: '分析\u202E版本',
              createdAt: '2026-04-12T08:00:00Z',
              summary: '摘要\u202E说明',
              sourceFileLabels: ['input\u202E.fid'],
            },
          ],
          selectedAnalysisRef: null,
        },
      ],
    })

    const traceWithBidi: ReverseTraceSectionData = {
      root: rawTraceNodeRef,
      rootLabel: '起点\u202E原件',
      truncated: false,
      paths: [
        {
          pathId: 'bidi-path',
          direction: 'upstream',
          steps: [
            {
              ref: rawTraceNodeRef,
              label: '节点\u202E标签',
              state: '节点\u202E状态',
              edgeRoleFromPrev: '边\u202E角色',
            },
          ],
        },
      ],
    }

    const onSelectUsage = vi.fn<(usage: SampleUsageRef) => void>()
    const onPinVersion = vi.fn<(version: number | null) => void>()
    const onSelectAnalysisVersion = vi.fn<
      (measurementId: string, selection: AnalysisVersionRef) => void
    >()
    const onSelectTraceNode = vi.fn<(ref: TraceRef) => void>()
    const onConfirmConsume = vi.fn<(request: ConfirmConsumeRequest) => void>()

    const { container, rerender } = render(
      <SamplesView
        mode="sample"
        sample={sampleWithBidi}
        reverseTrace={traceWithBidi}
        onSelectUsage={onSelectUsage}
        onPinVersion={onPinVersion}
        onSelectAnalysisVersion={onSelectAnalysisVersion}
        onSelectTraceNode={onSelectTraceNode}
        onConfirmConsume={onConfirmConsume}
      />,
    )

    // No raw RLO (\u202E) or BEL control (\u0007) leaks into rendered DOM textContent
    const renderedText = container.textContent ?? ''
    expect(renderedText).not.toContain('\u202E')
    expect(renderedText).not.toContain('\u0007')
    expect(renderedText).toContain('[U+202E]')
    expect(renderedText).toContain('[U+0007]')

    // Sample header label wrapped in <bdi>, preserving benign LRM/RLM/ALM marks while escaping RLO/control
    const heading = screen.getByRole('heading', { level: 2 })
    const headingBdi = heading.querySelector('bdi')
    expect(headingBdi).not.toBeNull()
    expect(headingBdi?.textContent).toBe('液样\u200E\u200F\u061C[U+202E][U+0007]安全展示')

    // Timeline transition isolates BOTH stateBefore and stateAfter in separate <bdi> around →
    const evtCard = screen.getByTestId('timeline-event-evt-bidi')
    const transitionP = evtCard.querySelector('p')
    expect(transitionP).not.toBeNull()
    const transitionBdis = Array.from(transitionP!.querySelectorAll('bdi'))
    expect(transitionBdis).toHaveLength(2)
    expect(transitionBdis[0]!.textContent).toBe('旧态\u200F[U+202E]前')
    expect(transitionBdis[1]!.textContent).toBe('\u200E新态\u061C后')
    expect(transitionP!.textContent).toBe('状态变化：旧态\u200F[U+202E]前 → \u200E新态\u061C后')

    // Callback payloads remain 100% raw and unmutated
    await user.click(
      within(screen.getByTestId('usage-item-usage-bidi')).getByRole('button', {
        name: /回到当时状态/,
      }),
    )
    expect(onSelectUsage).toHaveBeenCalledWith(rawUsage)
    expect(onPinVersion).toHaveBeenCalledWith(2)

    await user.click(
      within(screen.getByTestId(`measurement-item-${rawMeasurementId}`)).getByRole('button', {
        name: /v1 分析\[U\+202E\]版本/,
      }),
    )
    expect(onSelectAnalysisVersion).toHaveBeenCalledWith(rawMeasurementId, {
      analysisId: rawAnalysisId,
      version: 1,
    })

    await user.click(
      within(screen.getByTestId('reverse-trace-section')).getByRole('button', {
        name: /节点\[U\+202E\]标签/,
      }),
    )
    expect(onSelectTraceNode).toHaveBeenCalledWith(rawTraceNodeRef)

    await user.click(screen.getByRole('button', { name: '确认消耗' }))
    await user.click(screen.getByRole('button', { name: '确认已消耗' }))
    expect(onConfirmConsume).toHaveBeenCalledWith({
      sampleId: rawSampleId,
      expectedVersion: 2,
    })

    // No-sample mode also wraps untrusted fields in <bdi> and escapes stateful bidi overrides
    const noSampleWithBidi: NoSampleTaskContext = {
      taskId: 'task-bidi',
      title: '无样品\u202E标题\u200E',
      siteOrConfigName: '配置\u202E名称',
      reason: '原因\u202E说明',
      observations: [
        {
          observationId: 'obs-bidi',
          label: '观测\u202E条目',
          kind: 'field_observation',
          runLabel: '运行\u202E标签',
          siteOrConfigLabel: '站点\u202E标签',
          occurred: { localDate: '2026-04-12', precision: 'day' },
          note: '备注\u202E内容',
          photos: [
            {
              photoId: 'ph-bidi',
              orderIndex: 1,
              filename: 'img\u202Egpj.exe',
              availability: 'managed',
              occurred: { localDate: '2026-04-12', precision: 'day' },
            },
          ],
        },
      ],
    }

    rerender(<SamplesView mode="no_sample" noSampleTask={noSampleWithBidi} />)
    const noSampleText = container.textContent ?? ''
    expect(noSampleText).not.toContain('\u202E')
    expect(noSampleText).toContain('img[U+202E]gpj.exe')
    expect(screen.getByRole('heading', { level: 2 }).querySelector('bdi')?.textContent).toBe(
      '无样品[U+202E]标题\u200E',
    )
    expect(
      screen.getByTestId('no-sample-observation-obs-bidi').querySelectorAll('bdi').length,
    ).toBeGreaterThanOrEqual(5)
  })

  test('e3f22d7 uncertain outcomes: post-persist TypeError(Failed to fetch) on consume & analysis selection never claims unchanged, blocks direct resend, clears on host refresh/context switch, while definite rejection allows retry', async () => {
    const user = userEvent.setup()

    // 0. Classifier unit checks (cyclic, throwing getter, conflicting 504 wrapper, definite 409/422)
    expect(classifyMutationFailure(new TypeError('Failed to fetch'))).toBe('uncertain')
    expect(classifyMutationFailure(new Error('network failure'))).toBe('uncertain')
    expect(classifyMutationFailure({ code: 'CONFLICT', response: { status: 504 } })).toBe('uncertain')
    expect(classifyMutationFailure({ status: 409, cause: { code: 'ETIMEDOUT' } })).toBe('uncertain')
    const throwingGetter = {
      status: 409,
      get response() {
        throw new Error('unreadable')
      },
    }
    expect(classifyMutationFailure(throwingGetter)).toBe('uncertain')
    const cyclicDefinite: { status: number; cause?: unknown } = { status: 409 }
    cyclicDefinite.cause = cyclicDefinite
    expect(classifyMutationFailure(cyclicDefinite)).toBe('definite_rejection')
    expect(classifyMutationFailure({ status: 422, code: 'VALIDATION_ERROR' })).toBe('definite_rejection')
    expect(classifyMutationFailure({ persisted: false })).toBe('definite_rejection')

    // 1. Consume: simulate backend persistence followed by TypeError('Failed to fetch')
    let backendConsumed = false
    const onConfirmConsume = vi.fn(async () => {
      backendConsumed = true
      throw new TypeError('Failed to fetch')
    })
    const sampleV3 = makeSampleL18({ currentVersion: 3, consumed: true, consumedConfirmed: false })
    const { rerender, unmount } = render(
      <SamplesView
        mode="sample"
        contextKey="acct-A"
        sample={sampleV3}
        onConfirmConsume={onConfirmConsume}
      />,
    )

    await user.click(screen.getByRole('button', { name: '确认消耗' }))
    await user.click(screen.getByRole('button', { name: '确认已消耗' }))
    expect(backendConsumed).toBe(true)
    expect(onConfirmConsume).toHaveBeenCalledTimes(1)

    const alertInDialog = screen.getByTestId('consume-error-alert')
    expect(alertInDialog.getAttribute('data-outcome-status')).toBe('uncertain')
    expect(alertInDialog.textContent).not.toContain('未变更')
    expect(alertInDialog.textContent).not.toContain('已确认消耗')
    expect(alertInDialog.textContent).toContain('未收到消耗确认回执')
    const lockedSubmitBtn = screen.getByRole('button', {
      name: '待核对结果（不可直接重发）',
    }) as HTMLButtonElement
    expect(lockedSubmitBtn.disabled).toBe(true)

    // Closing the dialog keeps the uncertain banner & disables re-opening to prevent direct resend
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.getByTestId('consume-uncertain-banner').textContent).toContain('未收到回执')
    const lockedTrigger = screen.getByRole('button', { name: '待核对消耗状态' }) as HTMLButtonElement
    expect(lockedTrigger.disabled).toBe(true)

    // Switching contextKey clears uncertain lock with zero bleed into Account B
    rerender(
      <SamplesView
        mode="sample"
        contextKey="acct-B"
        sample={sampleV3}
        onConfirmConsume={onConfirmConsume}
      />,
    )
    expect(screen.queryByTestId('consume-uncertain-banner')).toBeNull()
    expect((screen.getByRole('button', { name: '确认消耗' }) as HTMLButtonElement).disabled).toBe(false)
    unmount()

    // 2. Analysis selection: definite rejection (409) allows retry -> success; TypeError('Failed to fetch') locks buttons until host refreshes
    const onSelect = vi
      .fn<(_measurementId: string, _sel: AnalysisVersionRef) => Promise<void>>()
      .mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409 }))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))

    const sampleAnalysis = makeSampleL18()
    const measId = sampleAnalysis.measurements[0]!.measurementId
    const v2 = render(
      <SamplesView
        mode="sample"
        contextKey="acct-A"
        sample={sampleAnalysis}
        onSelectAnalysisVersion={onSelect}
      />,
    )
    const card = () => screen.getByTestId(`measurement-item-${measId}`)
    const v1Btn = () => within(card()).getByRole('button', { name: /v1 处理/ }) as HTMLButtonElement
    const v2Btn = () => within(card()).getByRole('button', { name: /v2 重新处理/ }) as HTMLButtonElement

    // Definite rejection -> shows '当前采用版本未变更', buttons remain clickable
    await user.click(v1Btn())
    expect(within(card()).getByTestId(`analysis-error-${measId}`).getAttribute('data-outcome-status')).toBe(
      'definite_rejection',
    )
    expect(within(card()).getByTestId(`analysis-error-${measId}`).textContent).toContain('当前采用版本未变更')
    expect(v1Btn().disabled).toBe(false)

    // Retry succeeds cleanly
    await user.click(v1Btn())
    expect(within(card()).queryByTestId(`analysis-error-${measId}`)).toBeNull()

    // Post-persist TypeError('Failed to fetch') -> uncertain lock disables all buttons
    await user.click(v2Btn())
    const uncAlert = within(card()).getByTestId(`analysis-error-${measId}`)
    expect(uncAlert.getAttribute('data-outcome-status')).toBe('uncertain')
    expect(uncAlert.textContent).not.toContain('未变更')
    expect(uncAlert.textContent).toContain('未收到确认回执')
    expect(v1Btn().disabled).toBe(true)
    expect(v2Btn().disabled).toBe(true)
    expect(onSelect).toHaveBeenCalledTimes(3)

    // Host refreshes with persisted selectedAnalysisRef -> clears uncertain lock cleanly
    const refreshedSample: SampleContextRecord = {
      ...sampleAnalysis,
      measurements: sampleAnalysis.measurements.map((m, idx) =>
        idx === 0
          ? {
              ...m,
              selectedAnalysisRef: {
                analysisId: m.analyses[1]!.analysisId,
                version: m.analyses[1]!.version,
              },
            }
          : m,
      ),
    }
    v2.rerender(
      <SamplesView
        mode="sample"
        contextKey="acct-A"
        sample={refreshedSample}
        onSelectAnalysisVersion={onSelect}
      />,
    )
    expect(within(card()).queryByTestId(`analysis-error-${measId}`)).toBeNull()
    expect(v2Btn().disabled).toBe(false)
    v2.unmount()
  })
})
