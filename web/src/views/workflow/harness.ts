import { createElement, StrictMode, useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { SaveState } from '../../../../contracts/core.ts'
import type { RenderProcess } from '../../../../contracts/process.ts'
import { WorkflowView, type WorkflowExportPayload } from './WorkflowView.tsx'
import type {
  WorkflowExtractMethodContext,
  WorkflowGraphSavePayload,
  WorkflowSnapshot,
  WorkflowStepRelation,
} from './workflow-state.ts'

export type WorkflowHarnessPreset = 'g07-default' | 'g14-branch-rework' | 'g14-compute-abort'

export type WorkflowHarnessEventLog = {
  saves: WorkflowSnapshot[]
  graphSaves: WorkflowGraphSavePayload[]
  methodExtractions: WorkflowExtractMethodContext[]
  exports: WorkflowExportPayload[]
  openRecords: string[]
  syncRetries: number
  conflictInspections: number
}

export type WorkflowHarnessState = {
  preset?: WorkflowHarnessPreset | undefined
  snapshot: WorkflowSnapshot
  workflowKey?: string | number | undefined
  methodLabel?: string | null | undefined
  methodVersion?: number | undefined
  stepRelations?: readonly WorkflowStepRelation[] | undefined
  enableGraphControls?: boolean | undefined
  saveState?: SaveState | undefined
  offline: boolean
  readOnly: boolean
  renderProcess?: RenderProcess | undefined
}

export type MountWorkflowHarnessOptions = Partial<WorkflowHarnessState>

export const DEFAULT_HARNESS_WORKFLOW_SNAPSHOT: WorkflowSnapshot = {
  scope: 'workflow',
  code: 'WF-2026-04',
  version: 1,
  title: 'Ni-Fe 催化剂析氧活性筛选 | <标签> 批次',
  question: '在 −1.40 V 预活化条件下，煅烧温度对过电位与 <标签> 稳定性的影响是什么？',
  asOf: '2026-04-14T08:30:00Z',
  distinctRunCount: 2,
  records: [
    {
      code: 'E-01',
      version: 2,
      kind: 'experiment',
      occurred: {
        localDate: '2026-04-12',
        localTime: '22:15',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      },
      execution: 'ended',
      body: '500 ℃ 管式炉煅烧 2 h，记录表头含 | 分隔符与 <标签> 备注；阴极预活化电位 −1.40 V。',
      sections: {
        purpose: '评估 500 ℃ 样品基础活性与重复性',
        procedure: '在 −1.40 V 预活化 10 min 后执行 LSV 扫描。',
        result: '10 mA/cm² 处过电位 248 mV | 两条平行曲线重合度良好。',
      },
      evidence: [
        {
          code: 'S-01',
          version: 1,
          status: 'text',
          excerpt: 'LSV 起始扫描记录：−1.40 V 预活化后基线平稳 <标签>',
        },
        {
          code: 'S-02',
          version: 1,
          status: 'external',
          location: '电化学工作站-2号机 / D:\\Raw\\20260412_E01.dta',
        },
        {
          code: 'S-03',
          version: 1,
          status: 'unselected',
          location: 'SEM 原始大图（本次导出未选择随附）',
        },
      ],
      events: [
        {
          kind: 'measurement',
          occurred: {
            localDate: '2026-04-13',
            localTime: '00:40',
            zone: 'Asia/Shanghai',
            precision: 'minute',
          },
          body: '跨午夜复测：10 mA/cm² 恒流保持 2 h 后电位漂移小于 3 mV。',
          evidence: [
            {
              code: 'S-04',
              version: 1,
              status: 'missing',
              location: '旧移动盘归档目录（原件已缺失）',
            },
          ],
        },
      ],
    },
    {
      code: 'E-02',
      version: 1,
      kind: 'experiment',
      occurred: {
        localDate: '2026-04-13',
        precision: 'day',
      },
      execution: 'running',
      body: '将煅烧温度提高至 600 ℃，其余配比保持一致，等待 XRD 原始谱图回传。',
      sections: {
        purpose: '验证 600 ℃ 煅烧对晶相与过电位的影响',
        materials: 'Ni(NO3)2·6H2O | Fe(NO3)3·9H2O',
        observation: '电极涂层表面呈均匀深灰色。',
      },
      evidence: [
        {
          code: 'S-05',
          version: 2,
          status: 'external',
          location: 'XRD 共享目录 / 20260413_NiFe_600C.raw',
        },
        {
          code: 'S-06',
          version: 1,
          status: 'missing',
          location: '称量记录原图（原件缺失）',
        },
      ],
      events: [],
    },
    {
      code: 'D-03',
      version: 1,
      kind: 'discussion',
      occurred: {
        localDate: null,
        precision: 'unknown',
      },
      execution: 'draft',
      body: '组会讨论：对比 E-01（−1.40 V 预活化）与 E-02，建议补充 550 ℃ 中间温度点。',
      sections: {
        interpretation: '600 ℃ 可能引起颗粒团聚，需要比表面积测试确认。',
        todo: '预约 BET 测试并补充 550 ℃ 样品。',
      },
      evidence: [
        {
          code: 'S-07',
          version: 1,
          status: 'unselected',
        },
      ],
      events: [
        {
          kind: 'note',
          occurred: {
            localDate: null,
            precision: 'unknown',
          },
          body: '会后补充说明：白板照片未记录拍摄日期。',
          evidence: [],
        },
      ],
    },
  ],
  steps: [
    {
      action: '制备 500 ℃ 基准样品并执行 −1.40 V 预活化',
      state: 'done',
      records: ['E-01'],
      input: 'Ni/Fe 前驱体 2:1',
      parameters: '500 ℃ · 2 h · 预活化 −1.40 V',
      output: '过电位 248 mV | <标签> 基线稳定',
    },
    {
      action: '提高煅烧温度至 600 ℃ 进行对照实验',
      state: 'running',
      records: ['E-02'],
      input: '同批次 Ni/Fe 前驱体',
      parameters: '600 ℃ · 2 h',
      output: '初步电化学曲线待复核',
      next: '等待 XRD 原始谱图回传',
    },
    {
      action: '结合 500 ℃ 跨午夜复测与组会讨论确定下一梯度',
      state: 'planned',
      records: ['E-01', 'D-03'],
      decision: '补充 550 ℃ 中间温度点',
      reason: 'E-01 在 500 ℃ 表现稳定，但 600 ℃ 存在颗粒团聚风险',
      next: '安排 550 ℃ 制备与 BET 表征',
    },
  ],
  gaps: [
    'E-02 的 XRD 与 BET 数据尚未回填，暂无法确认晶粒尺寸变化',
    'D-03 白板讨论的原始日期未记录',
  ],
  todos: [
    '补充 550 ℃ 中间温度对照实验并沿用 −1.40 V 预活化流程',
    '核查 S-04 与 S-06 缺失原件是否可从仪器端找回',
  ],
}

export const G14_BRANCH_REWORK_SNAPSHOT: WorkflowSnapshot = {
  scope: 'workflow',
  code: 'WF-2026-14A',
  version: 1,
  title: '双分支催化剂筛选与高电位耐久验证',
  question: '并行对照制备经可选质控汇合后，优选电极在高电位耐久测试中止时如何无损返工？',
  asOf: '2026-04-20T09:00:00Z',
  distinctRunCount: 3,
  records: [
    {
      code: 'E-14A',
      version: 1,
      kind: 'experiment',
      occurred: {
        localDate: '2026-04-18',
        localTime: '09:30',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      },
      execution: 'ended',
      body: 'A 组对照电极制备完成，负载量 1.0 mg/cm²。',
      sections: {
        purpose: '建立 A 组基准对照组',
        result: '涂层均匀，初始过电位 252 mV。',
      },
      evidence: [
        {
          code: 'S-14A',
          version: 1,
          status: 'text',
          excerpt: 'A 组 10 mA/cm² 处过电位 252 mV',
        },
      ],
      events: [],
    },
    {
      code: 'E-14B',
      version: 1,
      kind: 'experiment',
      occurred: {
        localDate: '2026-04-18',
        localTime: '10:15',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      },
      execution: 'ended',
      body: 'B 组梯度掺杂处理完成，载量与 A 组一致。',
      sections: {
        purpose: '制备 B 组处理组电极',
        result: '初始过电位降至 236 mV。',
      },
      evidence: [
        {
          code: 'S-14B',
          version: 1,
          status: 'external',
          location: '电化学工作站-3号机 / 20260418_E14B.dta',
        },
      ],
      events: [],
    },
    {
      code: 'M-14Q',
      version: 1,
      kind: 'measurement',
      occurred: {
        localDate: '2026-04-18',
        localTime: '14:00',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      },
      execution: 'ended',
      body: '可选质控复核：确认 B 组电极接触电阻与比表面积在允差范围内。',
      sections: {
        result: '溶液内阻 1.8 Ω，满足高电位耐久测试前置条件。',
      },
      evidence: [
        {
          code: 'S-14Q',
          version: 1,
          status: 'text',
          excerpt: 'EIS 高频截距 1.8 Ω',
        },
      ],
      events: [],
    },
    {
      code: 'E-14C',
      version: 1,
      kind: 'experiment',
      occurred: {
        localDate: '2026-04-19',
        localTime: '16:20',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      },
      execution: 'aborted',
      body: '高电位 1.80 V 恒电位耐久测试进行至 42 min 时电位漂移超过阈值，已中止本次尝试。',
      sections: {
        observation: '参比电极液接界面气泡积聚导致电位跳变 +45 mV。',
        result: '本次耐久尝试中止，保留原始异常曲线用于排查。',
      },
      evidence: [
        {
          code: 'S-14C',
          version: 1,
          status: 'external',
          location: '电化学工作站-3号机 / 20260419_E14C_aborted.dta',
        },
      ],
      events: [],
    },
  ],
  steps: [
    {
      action: '准备 A 组对照',
      state: 'done',
      records: ['E-14A'],
      input: '基础 Ni-Fe 前驱体',
      parameters: '500 ℃ · 2 h',
      output: 'A 组对照电极',
    },
    {
      action: '准备 B 组处理',
      state: 'done',
      records: ['E-14B'],
      input: '掺杂改性前驱体',
      parameters: '500 ℃ · 2 h · 梯度退火',
      output: 'B 组处理电极',
    },
    {
      action: '可选质控复核',
      state: 'done',
      records: ['M-14Q'],
      input: 'B 组处理电极',
      parameters: 'EIS 100 kHz–0.1 Hz',
      output: '内阻 1.8 Ω（合格）',
    },
    {
      action: '汇合对照评估',
      state: 'planned',
      records: ['E-14A', 'E-14B', 'M-14Q'],
      decision: '优选 B 组进入高电位耐久测试',
    },
    {
      action: '高电位耐久测试',
      state: 'aborted',
      records: ['E-14C'],
      input: '汇合优选批次电极',
      parameters: '1.80 V vs RHE · 恒电位 4 h',
      reason: '电位漂移超阈值，中止本次尝试',
    },
  ],
  gaps: ['高电位耐久测试尚未获得完整 4 h 稳定曲线'],
  todos: ['基于中止步骤发起返工并重新排气校准参比电极'],
}

export const G14_BRANCH_REWORK_RELATIONS: readonly WorkflowStepRelation[] = [
  {
    stepId: 'step-branch-a',
    optional: false,
    dependsOnIds: [],
  },
  {
    stepId: 'step-branch-b',
    optional: false,
    dependsOnIds: [],
  },
  {
    stepId: 'step-optional-qc',
    optional: true,
    dependsOnIds: ['step-branch-b'],
  },
  {
    stepId: 'step-converge',
    optional: false,
    dependsOnIds: ['step-branch-a', 'step-branch-b', 'step-optional-qc'],
  },
  {
    stepId: 'step-aborted',
    optional: false,
    dependsOnIds: ['step-converge'],
  },
]

export const G14_COMPUTE_ABORT_SNAPSHOT: WorkflowSnapshot = {
  scope: 'workflow',
  code: 'WF-2026-DFT-01',
  version: 1,
  title: 'NiFeOOH 表面第一性原理结构弛豫计算',
  question: '在无物理样品的纯计算流程中，截断能与步长调整能否使自洽迭代在 120 步内收敛？',
  asOf: '2026-04-21T11:30:00Z',
  distinctRunCount: 2,
  records: [
    {
      code: 'C-01',
      version: 1,
      kind: 'plan',
      occurred: {
        localDate: '2026-04-21',
        localTime: '09:10',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      },
      execution: 'ended',
      body: '纯计算任务（无物理样品）：生成初始构型文件与周期性边界条件输入脚本。',
      sections: {
        purpose: '确定 DFT 网格密度、截断能与收敛阈值',
        procedure: '配置 5×5×1 k 点网格、ENCUT=500 eV、EDIFF=1E-5 eV。',
        result: '输入脚本静态校验通过，可直接提交计算队列。',
      },
      evidence: [
        {
          code: 'F-01',
          version: 1,
          status: 'text',
          excerpt: 'INCAR: ENCUT = 500, EDIFF = 1E-5, IBRION = 2, POTIM = 0.5',
        },
      ],
      events: [],
    },
    {
      code: 'C-02',
      version: 1,
      kind: 'experiment',
      occurred: {
        localDate: '2026-04-21',
        localTime: '10:45',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      },
      execution: 'aborted',
      body: '纯计算运行（无物理样品）：电子自洽迭代至第 60 步仍剧烈震荡未收敛，中止本次计算。',
      sections: {
        purpose: '执行第一性原理几何弛豫并获取收敛轨迹',
        observation: '能量残差在 1E-2 eV 附近往复震荡，未达到 1E-5 eV 收敛判据。',
        result: '本次运行已中止，未产出最终收敛轨迹。',
      },
      evidence: [
        {
          code: 'F-02',
          version: 1,
          status: 'external',
          location: 'HPC 作业目录 /scratch/dft/NiFeOOH_run01/OUTCAR',
        },
      ],
      events: [],
    },
  ],
  steps: [
    {
      action: '配置网格与边界参数',
      state: 'done',
      records: ['C-01'],
      input: '初始构型文件 POSCAR',
      parameters: 'ENCUT=500 eV · 5×5×1 k-mesh',
      output: '输入脚本 INCAR/KPOINTS',
    },
    {
      action: '执行第一性原理弛豫计算',
      state: 'aborted',
      records: ['C-02'],
      input: '输入脚本 INCAR/KPOINTS',
      parameters: 'ALGO=Normal · POTIM=0.5 · NELM=60',
      reason: '自洽迭代未收敛，需调整步长返工',
    },
  ],
  gaps: ['尚未完成降低步长（POTIM=0.2）后的返工收敛验证'],
  todos: ['基于中止步骤发起返工并调小步长重新提交计算作业'],
}

export const G14_COMPUTE_ABORT_RELATIONS: readonly WorkflowStepRelation[] = [
  {
    stepId: 'step-compute-prep',
    optional: false,
    dependsOnIds: [],
    inputRoles: ['初始构型文件'],
    outputRoles: ['输入脚本'],
  },
  {
    stepId: 'step-compute-run',
    optional: false,
    dependsOnIds: ['step-compute-prep'],
    inputRoles: ['输入脚本'],
    outputRoles: ['收敛轨迹'],
  },
]

function resolvePresetDefaults(preset: WorkflowHarnessPreset | undefined): {
  snapshot: WorkflowSnapshot
  methodLabel: string | null
  methodVersion?: number | undefined
  stepRelations?: readonly WorkflowStepRelation[] | undefined
  enableGraphControls?: boolean | undefined
} {
  if (preset === 'g14-branch-rework') {
    return {
      snapshot: G14_BRANCH_REWORK_SNAPSHOT,
      methodLabel: '催化剂筛选方法模板 v1',
      methodVersion: 1,
      stepRelations: G14_BRANCH_REWORK_RELATIONS,
      enableGraphControls: true,
    }
  }
  if (preset === 'g14-compute-abort') {
    return {
      snapshot: G14_COMPUTE_ABORT_SNAPSHOT,
      methodLabel: null,
      stepRelations: G14_COMPUTE_ABORT_RELATIONS,
      enableGraphControls: true,
    }
  }
  return {
    snapshot: DEFAULT_HARNESS_WORKFLOW_SNAPSHOT,
    methodLabel: null,
  }
}

// Dev / Playwright mount harness strictly inside web/src/views/workflow/.
// Zero network requests; never imported by web/src/main.tsx or bundled into production builds.
export function mountWorkflowViewHarness(
  container: HTMLElement,
  options: MountWorkflowHarnessOptions = {},
): {
  log: WorkflowHarnessEventLog
  setState: (patch: Partial<WorkflowHarnessState>) => void
  getState: () => WorkflowHarnessState
  unmount: () => void
} {
  const log: WorkflowHarnessEventLog = {
    saves: [],
    graphSaves: [],
    methodExtractions: [],
    exports: [],
    openRecords: [],
    syncRetries: 0,
    conflictInspections: 0,
  }

  const presetDefaults = resolvePresetDefaults(options.preset)
  const resolvedStepRelations =
    options.stepRelations !== undefined ? options.stepRelations : presetDefaults.stepRelations
  const resolvedEnableGraphControls =
    options.enableGraphControls !== undefined
      ? options.enableGraphControls
      : presetDefaults.enableGraphControls
  const resolvedMethodVersion =
    options.methodVersion !== undefined ? options.methodVersion : presetDefaults.methodVersion

  let currentState: WorkflowHarnessState = {
    ...(options.preset !== undefined ? { preset: options.preset } : {}),
    snapshot: options.snapshot ?? presetDefaults.snapshot,
    ...(options.workflowKey !== undefined ? { workflowKey: options.workflowKey } : {}),
    methodLabel: options.methodLabel === undefined ? presetDefaults.methodLabel : options.methodLabel,
    ...(resolvedMethodVersion !== undefined ? { methodVersion: resolvedMethodVersion } : {}),
    ...(resolvedStepRelations !== undefined ? { stepRelations: resolvedStepRelations } : {}),
    ...(resolvedEnableGraphControls !== undefined
      ? { enableGraphControls: resolvedEnableGraphControls }
      : {}),
    ...(options.saveState !== undefined ? { saveState: options.saveState } : {}),
    offline: options.offline ?? false,
    readOnly: options.readOnly ?? false,
    ...(options.renderProcess !== undefined ? { renderProcess: options.renderProcess } : {}),
  }

  let pushStateToReact: ((next: WorkflowHarnessState) => void) | null = null

  function updateState(patch: Partial<WorkflowHarnessState>) {
    if (patch.preset !== undefined && patch.preset !== currentState.preset) {
      const nextDefaults = resolvePresetDefaults(patch.preset)
      currentState = {
        ...currentState,
        ...patch,
        preset: patch.preset,
        snapshot: patch.snapshot ?? nextDefaults.snapshot,
        methodLabel: patch.methodLabel === undefined ? nextDefaults.methodLabel : patch.methodLabel,
        methodVersion:
          patch.methodVersion !== undefined ? patch.methodVersion : nextDefaults.methodVersion,
        stepRelations:
          patch.stepRelations !== undefined ? patch.stepRelations : nextDefaults.stepRelations,
        enableGraphControls:
          patch.enableGraphControls !== undefined
            ? patch.enableGraphControls
            : nextDefaults.enableGraphControls,
      }
    } else {
      currentState = { ...currentState, ...patch }
    }
    pushStateToReact?.(currentState)
  }

  function Harness() {
    const [state, setReactState] = useState<WorkflowHarnessState>(currentState)
    const [status, setStatus] = useState('ready')

    useEffect(() => {
      pushStateToReact = setReactState
      return () => {
        if (pushStateToReact === setReactState) {
          pushStateToReact = null
        }
      }
    }, [])

    const isGraphMode = Boolean(
      state.enableGraphControls || state.stepRelations !== undefined,
    )

    return createElement(
      'main',
      {
        lang: 'zh-CN',
        style: { padding: '12px', maxWidth: '1120px', margin: '0 auto' },
      },
      createElement(WorkflowView, {
        snapshot: state.snapshot,
        workflowKey: state.workflowKey,
        methodLabel: state.methodLabel,
        methodVersion: state.methodVersion,
        stepRelations: state.stepRelations,
        enableGraphControls: state.enableGraphControls,
        saveState: state.saveState,
        offline: state.offline,
        readOnly: state.readOnly,
        renderProcess: state.renderProcess,
        onSaveWorkflow: isGraphMode
          ? undefined
          : (next) => {
              log.saves.push(next)
              const bumped: WorkflowSnapshot = {
                ...next,
                version: next.version + 1,
              }
              updateState({
                snapshot: bumped,
                saveState: { state: 'synced' },
              })
              setStatus(`saved:${bumped.code}:v${bumped.version}:steps=${bumped.steps.length}`)
            },
        onSaveWorkflowGraph: isGraphMode
          ? (payload) => {
              log.graphSaves.push(payload)
              log.saves.push(payload.snapshot)
              const bumped: WorkflowSnapshot = {
                ...payload.snapshot,
                version: payload.snapshot.version + 1,
              }
              updateState({
                snapshot: bumped,
                stepRelations: payload.stepRelations,
                saveState: { state: 'synced' },
              })
              setStatus(`saved-graph:${bumped.code}:v${bumped.version}:steps=${bumped.steps.length}`)
            }
          : undefined,
        onExtractMethod: isGraphMode
          ? (context) => {
              log.methodExtractions.push(context)
              setStatus(
                `extracted-method:${context.snapshot.code}:steps=${context.snapshot.steps.length}`,
              )
            }
          : undefined,
        onExportMarkdown: (payload) => {
          log.exports.push(payload)
          setStatus(`exported:${payload.scope}:len=${payload.markdown.length}`)
        },
        onOpenRecord: (code) => {
          log.openRecords.push(code)
          setStatus(`open-record:${code}`)
        },
        onRetrySync: () => {
          log.syncRetries += 1
          setStatus('retry-sync')
        },
        onInspectConflict: () => {
          log.conflictInspections += 1
          setStatus('inspect-conflict')
        },
      }),
      createElement('output', { 'data-testid': 'harness-status' }, status),
    )
  }

  const root: Root = createRoot(container)
  root.render(createElement(StrictMode, null, createElement(Harness)))

  return {
    log,
    setState: updateState,
    getState: () => currentState,
    unmount: () => {
      pushStateToReact = null
      root.unmount()
    },
  }
}
