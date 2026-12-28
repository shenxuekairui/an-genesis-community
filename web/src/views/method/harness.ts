import { createElement, StrictMode, useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MethodView } from './MethodView.tsx'
import type {
  MethodExtractionSource,
  MethodTemplateExportPayload,
  NewPlanFromMethodPayload,
} from './types.ts'

export type MethodHarnessPreset =
  | 'ac18-decoys'
  | 'ac18-clean'
  | 'ac19-compute-no-samples'

export type MethodHarnessEventLog = {
  exports: MethodTemplateExportPayload[]
  createdPlans: NewPlanFromMethodPayload[]
}

export type MountMethodHarnessOptions = {
  preset?: MethodHarnessPreset | undefined
  readOnly?: boolean | undefined
  offline?: boolean | undefined
  contextKey?: string | undefined
  failNextExport?: boolean | undefined
  failNextCreatePlan?: boolean | undefined
}

export type MethodHarnessHandle = {
  unmount(): void
  getLog(): MethodHarnessEventLog
  update(next: Partial<MountMethodHarnessOptions>): void
}

export const METHOD_PRESET_SOURCES: Readonly<Record<MethodHarnessPreset, MethodExtractionSource>> = {
  'ac18-decoys': {
    sourceWorkflowCode: 'WF-AC18-01',
    sourceWorkflowVersion: 2,
    currentMethodVersion: 2,
    title: '对照方案',
    steps: [
      {
        stepId: 'step-branch-a',
        action: '准备对照',
        optional: false,
        dependsOnIds: [],
        inputs: ['待测材料'],
        outputs: ['对照组'],
        fields: [],
        handwrittenNote: '原执行备注：2026-12-20 首轮测得温度 25 ℃（仅用于核对，不进入模板）',
        recordCodes: ['E-017'],
        sampleCodes: ['L-17'],
        actualDate: '2026-12-20',
      },
      {
        stepId: 'step-branch-b',
        action: '准备处理组（参考 E-018 / L-18，详见 PRIVATE_USER 的 PRIVATE_PATH）',
        optional: false,
        dependsOnIds: [],
        inputs: ['待测材料'],
        outputs: ['处理组'],
        fields: [],
        recordCodes: ['E-018'],
        sampleCodes: ['L-18'],
        actualDate: '2026-12-21',
        attachments: ['raw_l18_scan.png'],
      },
      {
        stepId: 'step-optional-qc',
        action: '可选质控抽检',
        optional: true,
        dependsOnIds: ['step-branch-a', 'step-branch-b'],
        inputs: ['对照组', '处理组'],
        outputs: ['质控放行结论'],
        rule: '批次变化或基线漂移时执行',
        fields: [],
        retryOfStepId: 'step-branch-b',
      },
      {
        stepId: 'step-converge',
        action: '比较',
        optional: false,
        dependsOnIds: ['step-branch-a', 'step-branch-b', 'step-optional-qc'],
        inputs: ['对照组', '处理组'],
        outputs: ['差异'],
        rule: '条件不同则分列',
        experiment: { title: '通用比较', version: 2 },
        fields: [
          { label: '偏移', unit: 'mV', plannedCandidate: 0, actualHistoricalValue: -1.42 },
          { label: '启用补偿', plannedCandidate: false, actualHistoricalValue: true },
          { label: '重复次数', actualHistoricalValue: 3 },
        ],
        recordCodes: ['E-018'],
        sampleCodes: ['L-18'],
        actualDate: '2026-12-21',
      },
    ],
    historicalStripped: {
      recordCodes: ['E-017', 'E-018'],
      sampleCodes: ['L-17', 'L-18'],
      actualDates: ['2026-12-20', '2026-12-21'],
      attachmentNames: ['raw_l18_scan.png'],
      personalIdentifiers: ['PRIVATE_USER'],
      privatePaths: ['PRIVATE_PATH'],
      discussionComments: ['PRIVATE_DISCUSSION'],
      reworkLinks: ['step-optional-qc <- retryOf(step-branch-b)'],
    },
    privateDecoys: [
      'PRIVATE_PATH',
      'PRIVATE_USER',
      'PRIVATE_DISCUSSION',
      'E-018',
      'L-18',
      'E-017',
      'L-17',
      'raw_l18_scan.png',
    ],
  },
  'ac18-clean': {
    sourceWorkflowCode: 'WF-AC18-CLEAN',
    sourceWorkflowVersion: 2,
    currentMethodVersion: 2,
    title: '对照方案',
    steps: [
      {
        stepId: 'step-branch-a',
        action: '准备对照',
        optional: false,
        dependsOnIds: [],
        inputs: ['待测材料'],
        outputs: ['对照组'],
        fields: [],
        recordCodes: ['E-017'],
        sampleCodes: ['L-17'],
        actualDate: '2026-12-20',
      },
      {
        stepId: 'step-branch-b',
        action: '准备处理组',
        optional: false,
        dependsOnIds: [],
        inputs: ['待测材料'],
        outputs: ['处理组'],
        fields: [],
        recordCodes: ['E-018'],
        sampleCodes: ['L-18'],
        actualDate: '2026-12-21',
        attachments: ['raw_l18_scan.png'],
      },
      {
        stepId: 'step-optional-qc',
        action: '可选质控抽检',
        optional: true,
        dependsOnIds: ['step-branch-a', 'step-branch-b'],
        inputs: ['对照组', '处理组'],
        outputs: ['质控放行结论'],
        rule: '批次变化或基线漂移时执行',
        fields: [],
        retryOfStepId: 'step-branch-b',
      },
      {
        stepId: 'step-converge',
        action: '比较',
        optional: false,
        dependsOnIds: ['step-branch-a', 'step-branch-b', 'step-optional-qc'],
        inputs: ['对照组', '处理组'],
        outputs: ['差异'],
        rule: '条件不同则分列',
        experiment: { title: '通用比较', version: 2 },
        fields: [
          { label: '偏移', unit: 'mV', plannedCandidate: 0, actualHistoricalValue: -1.42 },
          { label: '启用补偿', plannedCandidate: false, actualHistoricalValue: true },
          { label: '重复次数', actualHistoricalValue: 3 },
        ],
        recordCodes: ['E-018'],
        sampleCodes: ['L-18'],
        actualDate: '2026-12-21',
      },
    ],
    historicalStripped: {
      recordCodes: ['E-017', 'E-018'],
      sampleCodes: ['L-17', 'L-18'],
      actualDates: ['2026-12-20', '2026-12-21'],
      attachmentNames: ['raw_l18_scan.png'],
      personalIdentifiers: ['PRIVATE_USER'],
      privatePaths: ['PRIVATE_PATH'],
      discussionComments: ['PRIVATE_DISCUSSION'],
      reworkLinks: ['step-optional-qc <- retryOf(step-branch-b)'],
    },
    privateDecoys: [
      'PRIVATE_PATH',
      'PRIVATE_USER',
      'PRIVATE_DISCUSSION',
      'E-018',
      'L-18',
      'E-017',
      'L-17',
      'raw_l18_scan.png',
    ],
  },
  'ac19-compute-no-samples': {
    sourceWorkflowCode: 'WF-AC19-COMPUTE',
    sourceWorkflowVersion: 1,
    currentMethodVersion: 1,
    title: '数值网格参数扫描与收敛方法',
    steps: [
      {
        stepId: 'step-mesh-setup',
        action: '生成基准计算网格',
        optional: false,
        dependsOnIds: [],
        inputs: ['几何模型参数'],
        outputs: ['基准网格配置'],
        fields: [{ label: '网格阶次', plannedCandidate: 2, actualHistoricalValue: 4 }],
        recordCodes: ['C-009'],
        actualDate: '2026-12-22',
      },
      {
        stepId: 'step-param-sweep',
        action: '并行扫描边界参数',
        optional: false,
        dependsOnIds: ['step-mesh-setup'],
        inputs: ['基准网格配置', '参数扫描表'],
        outputs: ['求解残差序列'],
        rule: '各工况独立求解，不依赖物理样品',
        fields: [
          { label: '阻尼偏置', plannedCandidate: 0, actualHistoricalValue: 0.15 },
          { label: '启用自适应步长', plannedCandidate: false, actualHistoricalValue: true },
        ],
        recordCodes: ['C-009'],
        actualDate: '2026-12-22',
      },
      {
        stepId: 'step-optional-post',
        action: '可选网格无关性复核',
        optional: true,
        dependsOnIds: ['step-param-sweep'],
        inputs: ['求解残差序列'],
        outputs: ['网格敏感性报告'],
        fields: [],
      },
      {
        stepId: 'step-converge',
        action: '汇合收敛评估',
        optional: false,
        dependsOnIds: ['step-param-sweep', 'step-optional-post'],
        inputs: ['求解残差序列'],
        outputs: ['收敛判定结论'],
        experiment: { title: '通用数值收敛检验', version: 1 },
        fields: [{ label: '残差基准', plannedCandidate: 0, actualHistoricalValue: 0.0001 }],
        recordCodes: ['C-009'],
        actualDate: '2026-12-22',
        attachments: ['solver_log_009.txt'],
      },
    ],
    historicalStripped: {
      recordCodes: ['C-009'],
      sampleCodes: [],
      actualDates: ['2026-12-22'],
      attachmentNames: ['solver_log_009.txt'],
      personalIdentifiers: [],
      privatePaths: [],
      discussionComments: [],
      reworkLinks: [],
    },
    privateDecoys: [
      'PRIVATE_PATH',
      'PRIVATE_USER',
      'PRIVATE_DISCUSSION',
      'C-009',
      'solver_log_009.txt',
    ],
  },
}

type HarnessInternalState = {
  preset: MethodHarnessPreset
  readOnly: boolean
  offline: boolean
  contextKey: string
}

// Synthetic StrictMode dev / Playwright harness strictly inside web/src/views/method/.
// Zero /api/ network requests; never imported by web/src/main.tsx.
export function mountMethodViewHarness(
  container: HTMLElement,
  options: MountMethodHarnessOptions = {},
): MethodHarnessHandle {
  const log: MethodHarnessEventLog = {
    exports: [],
    createdPlans: [],
  }

  let shouldFailNextExport = Boolean(options.failNextExport)
  let shouldFailNextCreatePlan = Boolean(options.failNextCreatePlan)

  let currentState: HarnessInternalState = {
    preset: options.preset ?? 'ac18-decoys',
    readOnly: options.readOnly ?? false,
    offline: options.offline ?? false,
    contextKey: options.contextKey ?? `harness-${options.preset ?? 'ac18-decoys'}`,
  }

  let pushStateToReact: ((next: HarnessInternalState) => void) | null = null

  function update(next: Partial<MountMethodHarnessOptions>) {
    if (next.failNextExport !== undefined) {
      shouldFailNextExport = next.failNextExport
    }
    if (next.failNextCreatePlan !== undefined) {
      shouldFailNextCreatePlan = next.failNextCreatePlan
    }
    const nextPreset = next.preset ?? currentState.preset
    const nextContextKey =
      next.contextKey !== undefined
        ? next.contextKey
        : next.preset !== undefined && next.preset !== currentState.preset
          ? `harness-${next.preset}`
          : currentState.contextKey

    currentState = {
      preset: nextPreset,
      readOnly: next.readOnly ?? currentState.readOnly,
      offline: next.offline ?? currentState.offline,
      contextKey: nextContextKey,
    }
    pushStateToReact?.(currentState)
  }

  function Harness() {
    const [state, setReactState] = useState<HarnessInternalState>(currentState)

    useEffect(() => {
      pushStateToReact = setReactState
      return () => {
        if (pushStateToReact === setReactState) {
          pushStateToReact = null
        }
      }
    }, [])

    const source = METHOD_PRESET_SOURCES[state.preset]

    return createElement(
      'main',
      {
        lang: 'zh-CN',
        style: { padding: '16px', maxWidth: '1040px', margin: '0 auto' },
      },
      createElement(MethodView, {
        contextKey: state.contextKey,
        source,
        readOnly: state.readOnly,
        offline: state.offline,
        onExportMethodTemplate: async (payload) => {
          log.exports.push(payload)
          if (shouldFailNextExport) {
            shouldFailNextExport = false
            throw { code: 'TEMPORARY_FAILURE' }
          }
        },
        onCreatePlanFromMethod: async (payload) => {
          log.createdPlans.push(payload)
          if (shouldFailNextCreatePlan) {
            shouldFailNextCreatePlan = false
            throw { code: 'TEMPORARY_FAILURE' }
          }
        },
      }),
    )
  }

  const root: Root = createRoot(container)
  root.render(createElement(StrictMode, null, createElement(Harness)))

  return {
    unmount: () => {
      pushStateToReact = null
      root.unmount()
    },
    getLog: () => ({
      exports: [...log.exports],
      createdPlans: [...log.createdPlans],
    }),
    update,
  }
}
