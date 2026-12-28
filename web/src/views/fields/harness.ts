import { createElement, StrictMode, useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  DEFAULT_HARNESS_DISPUTES,
  DEFAULT_HARNESS_RECORD_E018,
  DEFAULT_HARNESS_REVISIONS,
  DEFAULT_HARNESS_SOURCES,
} from '../detail/harness.ts'
import { FieldsView } from './FieldsView.tsx'
import type {
  CopyAsPlanPayload,
  CopyPlanSourceContext,
  FieldTemplateVersion,
  FieldsSavePayload,
  FieldsViewProps,
  RecordDetailViewProps,
  RecordFieldEntry,
  SourceRef,
} from './types.ts'

export type FieldsHarnessEventLog = {
  saves: FieldsSavePayload[]
  copiedPlans: CopyAsPlanPayload[]
  inspectedEvidence: SourceRef[]
  archiveAttempts: number
}

export type MountFieldsHarnessOptions = Partial<FieldsViewProps> & {
  failNextSave?: boolean | undefined
  failNextCopy?: boolean | undefined
  includeDetail?: boolean | undefined
}

export type FieldsHarnessHandle = {
  unmount(): void
  getLog(): FieldsHarnessEventLog
  update(next: Partial<MountFieldsHarnessOptions>): void
}

const SOURCE_TEXT_ID = '10000000-0000-4000-a000-000000000001'
const SOURCE_EXTERNAL_ID = '10000000-0000-4000-a000-000000000003'

export const DEFAULT_PINNED_TEMPLATE_V1: FieldTemplateVersion = {
  templateId: 'tpl-oer-electrochem',
  title: '电化学析氧催化测试模板',
  version: 1,
  fields: [
    {
      fieldKey: 'temp_reaction',
      fieldVersionId: 'fv-temp-reaction-v1',
      version: 1,
      label: '温度',
      kind: 'quantity',
      unit: '°C',
      subject: '反应体系',
      method: '热电偶浸入液面下 2 cm',
      meaning: '电解液工作反应温度',
      archiveRecommended: true,
      showInComparison: true,
    },
    {
      fieldKey: 'temp_oven',
      fieldVersionId: 'fv-temp-oven-v1',
      version: 1,
      label: '温度',
      kind: 'quantity',
      unit: '°C',
      subject: '干燥烘箱',
      method: '烘箱内腔控温探头',
      meaning: '电极前处理烘干温度',
      archiveRecommended: false,
      showInComparison: false,
    },
    {
      fieldKey: 'preact_potential',
      fieldVersionId: 'fv-preact-potential-v1',
      version: 1,
      label: '预活化电位',
      kind: 'quantity',
      unit: 'V',
      subject: 'B组阴极',
      method: '相对 Hg/HgO 参比电极',
      meaning: '恒流前预活化设定电位',
      archiveRecommended: true,
      showInComparison: true,
    },
    {
      fieldKey: 'zero_drift_offset',
      fieldVersionId: 'fv-zero-drift-v1',
      version: 1,
      label: '基线零点漂移',
      kind: 'quantity',
      unit: 'mV',
      subject: '参比回路',
      meaning: '开路校准零点偏差（0 为有效实测零值）',
      archiveRecommended: true,
      showInComparison: true,
    },
    {
      fieldKey: 'catalyst_summary',
      fieldVersionId: 'fv-catalyst-summary-v1',
      version: 1,
      label: '催化剂批次说明',
      kind: 'text',
      archiveRecommended: true,
      showInComparison: false,
    },
    {
      fieldKey: 'electrolyte_medium',
      fieldVersionId: 'fv-electrolyte-v1',
      version: 1,
      label: '电解液介质',
      kind: 'single',
      archiveRecommended: true,
      showInComparison: true,
      options: [
        { value: 'koh_1m', label: '1.0 M KOH' },
        { value: 'koh_01m', label: '0.1 M KOH' },
        { value: 'h2so4_05m', label: '0.5 M H₂SO₄' },
      ],
    },
    {
      fieldKey: 'reference_electrode',
      fieldVersionId: 'fv-ref-electrode-v1',
      version: 1,
      label: '参比电极型号',
      kind: 'single',
      archiveRecommended: false,
      showInComparison: false,
      options: [
        { value: 'hg_hgo', label: 'Hg/HgO（碱性体系）' },
        { value: 'ag_agcl', label: 'Ag/AgCl（饱和 KCl）' },
        { value: 'sce', label: 'SCE 饱和甘汞电极' },
        { value: 'rhe', label: 'RHE 可逆氢电极' },
        { value: 'hg_hg2so4', label: 'Hg/Hg₂SO₄（酸性体系）' },
        { value: 'pt_pseudo', label: 'Pt 伪参比电极' },
      ],
    },
    {
      fieldKey: 'char_tags',
      fieldVersionId: 'fv-char-tags-v1',
      version: 1,
      label: '表征项目',
      kind: 'multiple',
      archiveRecommended: false,
      showInComparison: false,
      options: [
        { value: 'lsv', label: 'LSV 线性扫描伏安' },
        { value: 'eis', label: 'EIS 电化学阻抗谱' },
        { value: 'cv', label: 'CV 循环伏安' },
        { value: 'cp', label: 'CP 计时电位稳定性' },
      ],
    },
    {
      fieldKey: 'measured_at',
      fieldVersionId: 'fv-measured-at-v1',
      version: 1,
      label: '测试记录时间',
      kind: 'datetime',
      archiveRecommended: true,
      showInComparison: false,
    },
    {
      fieldKey: 'sample_refs',
      fieldVersionId: 'fv-sample-refs-v1',
      version: 1,
      label: '关联样品与设备',
      kind: 'reference',
      archiveRecommended: false,
      showInComparison: false,
      referenceTargets: [
        { refId: 'SMP-B-01', label: 'SMP-B-01 NiFe-LDH 电极片', refType: 'sample' },
        { refId: 'SMP-B-02', label: 'SMP-B-02 对照空白泡沫镍', refType: 'sample' },
        { refId: 'EQ-CHI760E-02', label: '电化学工作站 CHI-760E-02', refType: 'equipment' },
      ],
    },
    {
      fieldKey: 'calibration_note',
      fieldVersionId: 'fv-calibration-note-v1',
      version: 1,
      label: '归档复核结论',
      kind: 'text',
      description: '归档前建议补充参比电极校准复核结论（未填不阻塞阶段保存）',
      archiveRecommended: true,
      showInComparison: false,
    },
    {
      fieldKey: 'scan_points',
      fieldVersionId: 'fv-scan-points-v1',
      version: 1,
      label: '极化采样点表',
      kind: 'table',
      archiveRecommended: false,
      showInComparison: false,
      columns: [
        {
          columnKey: 'point_label',
          columnVersionId: 'cv-point-label-v1',
          version: 1,
          label: '测点编号',
          kind: 'text',
        },
        {
          columnKey: 'current_density',
          columnVersionId: 'cv-current-density-v1',
          version: 1,
          label: '电流密度',
          kind: 'quantity',
          unit: 'mA/cm²',
        },
        {
          columnKey: 'overpotential',
          columnVersionId: 'cv-overpotential-v1',
          version: 1,
          label: '过电位',
          kind: 'quantity',
          unit: 'mV',
        },
        {
          columnKey: 'stability_grade',
          columnVersionId: 'cv-stability-v1',
          version: 1,
          label: '稳定性评级',
          kind: 'single',
          options: [
            { value: 'stable', label: '稳定' },
            { value: 'drift', label: '轻微漂移' },
            { value: 'anomaly', label: '异常' },
          ],
        },
      ],
    },
  ],
}

export const DEFAULT_LATEST_TEMPLATE_V2: FieldTemplateVersion = {
  templateId: 'tpl-oer-electrochem',
  title: '电化学析氧催化测试模板',
  version: 2,
  fields: [
    ...DEFAULT_PINNED_TEMPLATE_V1.fields.map((field) => {
      if (field.fieldKey === 'temp_reaction') {
        return {
          ...field,
          fieldVersionId: 'fv-temp-reaction-v2',
          version: 2,
          unit: 'K',
        }
      }
      if (field.fieldKey === 'catalyst_summary') {
        return {
          ...field,
          fieldVersionId: 'fv-catalyst-summary-v2',
          version: 2,
          label: '催化剂与基底批次说明',
        }
      }
      return field
    }),
    {
      fieldKey: 'cell_resistance',
      fieldVersionId: 'fv-cell-resistance-v1',
      version: 1,
      label: '溶液欧姆内阻',
      kind: 'quantity',
      unit: 'Ω',
      subject: '反应体系',
      archiveRecommended: false,
      showInComparison: true,
    },
  ],
}

export const DEFAULT_FIELDS_ENTRIES: readonly RecordFieldEntry[] = [
  {
    fieldKey: 'temp_reaction',
    fieldVersionId: 'fv-temp-reaction-v1',
    version: 1,
    value: { kind: 'quantity', raw: '25.0', unit: '°C' },
    blankDisposition: 'filled',
    compareColumn: true,
  },
  {
    fieldKey: 'temp_oven',
    fieldVersionId: 'fv-temp-oven-v1',
    version: 1,
    value: { kind: 'quantity', raw: '60', unit: '°C' },
    blankDisposition: 'filled',
    compareColumn: false,
  },
  {
    fieldKey: 'preact_potential',
    fieldVersionId: 'fv-preact-potential-v1',
    version: 1,
    value: { kind: 'quantity', raw: '-1.40', unit: 'V' },
    blankDisposition: 'filled',
    status: 'disputed',
    disputeNote: '手写实验本记作 -1.40 V，工作站参数头导出为 -1.50 V，请点击证据核对原件。',
    evidenceRefs: [
      { sourceId: SOURCE_TEXT_ID, version: 1, locator: { kind: 'text', start: 0, end: 24 } },
      { sourceId: SOURCE_EXTERNAL_ID, version: 1 },
    ],
    compareColumn: true,
  },
  {
    fieldKey: 'zero_drift_offset',
    fieldVersionId: 'fv-zero-drift-v1',
    version: 1,
    value: { kind: 'quantity', raw: '0', unit: 'mV' },
    blankDisposition: 'filled',
    compareColumn: true,
  },
  {
    fieldKey: 'catalyst_summary',
    fieldVersionId: 'fv-catalyst-summary-v1',
    version: 1,
    value: { kind: 'text', value: 'NiFe-LDH / 泡沫镍基底（批次 B-202604）' },
    blankDisposition: 'filled',
  },
  {
    fieldKey: 'electrolyte_medium',
    fieldVersionId: 'fv-electrolyte-v1',
    version: 1,
    value: { kind: 'single', value: 'koh_1m' },
    blankDisposition: 'filled',
    compareColumn: true,
  },
  {
    fieldKey: 'reference_electrode',
    fieldVersionId: 'fv-ref-electrode-v1',
    version: 1,
    value: { kind: 'single', value: 'hg_hgo' },
    blankDisposition: 'filled',
  },
  {
    fieldKey: 'char_tags',
    fieldVersionId: 'fv-char-tags-v1',
    version: 1,
    value: { kind: 'multiple', values: ['lsv', 'eis'] },
    blankDisposition: 'filled',
  },
  {
    fieldKey: 'measured_at',
    fieldVersionId: 'fv-measured-at-v1',
    version: 1,
    value: {
      kind: 'datetime',
      value: {
        localDate: '2026-04-12',
        localTime: '22:15',
        zone: 'Asia/Shanghai',
        precision: 'minute',
      },
    },
    blankDisposition: 'filled',
  },
  {
    fieldKey: 'sample_refs',
    fieldVersionId: 'fv-sample-refs-v1',
    version: 1,
    value: {
      kind: 'reference',
      refs: [{ refId: 'SMP-B-01', label: 'SMP-B-01 NiFe-LDH 电极片', refType: 'sample' }],
    },
    blankDisposition: 'filled',
  },
  {
    fieldKey: 'calibration_note',
    fieldVersionId: 'fv-calibration-note-v1',
    version: 1,
    value: { kind: 'text', value: null },
    blankDisposition: 'kept_blank',
  },
  {
    fieldKey: 'scan_points',
    fieldVersionId: 'fv-scan-points-v1',
    version: 1,
    value: {
      kind: 'table',
      rows: [
        {
          rowId: 'pt-1',
          cells: {
            point_label: { kind: 'text', value: 'P-1' },
            current_density: { kind: 'quantity', raw: '10', unit: 'mA/cm²' },
            overpotential: { kind: 'quantity', raw: '246', unit: 'mV' },
            stability_grade: { kind: 'single', value: 'stable' },
          },
        },
        {
          rowId: 'pt-2',
          cells: {
            point_label: { kind: 'text', value: 'P-0（零电流基线）' },
            current_density: { kind: 'quantity', raw: '0.00', unit: 'mA/cm²' },
            overpotential: { kind: 'quantity', raw: '0', unit: 'mV' },
            stability_grade: { kind: 'single', value: 'stable' },
          },
        },
      ],
    },
    blankDisposition: 'filled',
  },
]

export const DEFAULT_COPY_PLAN_SOURCE: CopyPlanSourceContext = {
  sourceRecordId: DEFAULT_HARNESS_RECORD_E018.recordId,
  sourceDisplayCode: 'E-018',
  sourceTitle: 'E-018 B组电解预活化与阻抗测试',
  steps: [
    { stepId: 'step-clean', title: '步骤 1：电极超声清洗与 60 °C 预烘' },
    { stepId: 'step-preact', title: '步骤 2：1.0 M KOH 体系恒流预活化 10 min' },
    { stepId: 'step-lsv-eis', title: '步骤 3：执行 LSV 极化扫描与 EIS 阻抗测定' },
  ],
  proposedConditions: [
    {
      id: 'cond-electrolyte',
      fieldKey: 'electrolyte_medium',
      label: '拟用电解液介质',
      value: '1.0 M KOH',
      role: 'planned',
    },
    {
      id: 'cond-temp',
      fieldKey: 'temp_reaction',
      label: '拟定反应体系目标温度',
      value: '25',
      unit: '°C',
      role: 'planned',
    },
  ],
  hasActualDates: true,
  hasActualValues: true,
  sampleCount: 1,
  attachmentCount: 3,
  hasRunHistory: true,
}

export const DEFAULT_EMBEDDED_DETAIL_PROPS: RecordDetailViewProps = {
  record: DEFAULT_HARNESS_RECORD_E018,
  recordKey: 'detail-e018',
  displayCode: 'E-018',
  title: 'E-018 B组电解预活化与阻抗测试',
  topicLabel: 'Ni-Fe 析氧催化剂筛选',
  sources: DEFAULT_HARNESS_SOURCES,
  revisions: DEFAULT_HARNESS_REVISIONS,
  disputes: DEFAULT_HARNESS_DISPUTES,
}

type HarnessInternalState = {
  props: FieldsViewProps
  failNextSave: boolean
  failNextCopy: boolean
  includeDetail: boolean
}

function buildInitialProps(options: MountFieldsHarnessOptions): FieldsViewProps {
  const includeDetail = options.includeDetail ?? true
  const detailProps =
    options.detailProps !== undefined
      ? options.detailProps
      : includeDetail
        ? DEFAULT_EMBEDDED_DETAIL_PROPS
        : undefined

  return {
    recordId: options.recordId ?? DEFAULT_HARNESS_RECORD_E018.recordId,
    contextKey: options.contextKey ?? 'fields-e018',
    displayCode: options.displayCode ?? 'E-018',
    title: options.title ?? 'E-018 结构化字段与模板管理',
    pinnedTemplate: options.pinnedTemplate ?? DEFAULT_PINNED_TEMPLATE_V1,
    latestTemplate:
      options.latestTemplate !== undefined ? options.latestTemplate : DEFAULT_LATEST_TEMPLATE_V2,
    entries: options.entries ?? DEFAULT_FIELDS_ENTRIES,
    ...(options.temporaryFields !== undefined
      ? { temporaryFields: options.temporaryFields }
      : {}),
    ...(options.historicalDefinitions !== undefined
      ? { historicalDefinitions: options.historicalDefinitions }
      : {}),
    copyPlanSource: options.copyPlanSource ?? DEFAULT_COPY_PLAN_SOURCE,
    ...(detailProps !== undefined ? { detailProps } : {}),
    ...(options.saveState !== undefined ? { saveState: options.saveState } : {}),
    offline: options.offline ?? false,
    readOnly: options.readOnly ?? false,
    ...(options.onSaveFields !== undefined ? { onSaveFields: options.onSaveFields } : {}),
    ...(options.onCopyAsPlan !== undefined ? { onCopyAsPlan: options.onCopyAsPlan } : {}),
    ...(options.onInspectEvidence !== undefined
      ? { onInspectEvidence: options.onInspectEvidence }
      : {}),
    ...(options.onArchiveCheck !== undefined ? { onArchiveCheck: options.onArchiveCheck } : {}),
    ...(options.onRetrySync !== undefined ? { onRetrySync: options.onRetrySync } : {}),
  }
}

// Dev / Playwright mount harness strictly inside web/src/views/fields/.
// Zero /api/ network requests; never imported by web/src/main.tsx or production bundles.
export function mountFieldsViewHarness(
  container: HTMLElement,
  options: MountFieldsHarnessOptions = {},
): FieldsHarnessHandle {
  const log: FieldsHarnessEventLog = {
    saves: [],
    copiedPlans: [],
    inspectedEvidence: [],
    archiveAttempts: 0,
  }

  let currentState: HarnessInternalState = {
    props: buildInitialProps(options),
    failNextSave: options.failNextSave ?? false,
    failNextCopy: options.failNextCopy ?? false,
    includeDetail: options.includeDetail ?? true,
  }

  let pushState: ((next: HarnessInternalState) => void) | null = null

  function update(next: Partial<MountFieldsHarnessOptions>) {
    const nextIncludeDetail = next.includeDetail ?? currentState.includeDetail
    const mergedOptions: MountFieldsHarnessOptions = {
      ...currentState.props,
      ...next,
      includeDetail: nextIncludeDetail,
      ...(next.includeDetail === false && next.detailProps === undefined
        ? { detailProps: undefined }
        : {}),
    }
    currentState = {
      props: buildInitialProps(mergedOptions),
      failNextSave: next.failNextSave ?? currentState.failNextSave,
      failNextCopy: next.failNextCopy ?? currentState.failNextCopy,
      includeDetail: nextIncludeDetail,
    }
    pushState?.(currentState)
  }

  function Harness() {
    const [state, setState] = useState<HarnessInternalState>(currentState)
    const [status, setStatus] = useState('ready')

    useEffect(() => {
      pushState = setState
      return () => {
        if (pushState === setState) {
          pushState = null
        }
      }
    }, [])

    const handleSaveFields: NonNullable<FieldsViewProps['onSaveFields']> = async (payload) => {
      if (currentState.failNextSave) {
        currentState = { ...currentState, failNextSave: false }
        setStatus('save-failed')
        const err = Object.assign(new Error('RAW_INTERNAL_SAVE_SECRET_SHOULD_NOT_LEAK'), {
          code: 'TEMPORARY_FAILURE',
        })
        throw err
      }
      log.saves.push(payload)
      setStatus(`saved:${log.saves.length}`)
      if (state.props.onSaveFields) {
        return await state.props.onSaveFields(payload)
      }
      return { savedAt: '2026-04-13T10:30:00Z' }
    }

    const handleCopyAsPlan: NonNullable<FieldsViewProps['onCopyAsPlan']> = async (payload) => {
      if (currentState.failNextCopy) {
        currentState = { ...currentState, failNextCopy: false }
        setStatus('copy-failed')
        const err = Object.assign(new Error('RAW_INTERNAL_COPY_SECRET_SHOULD_NOT_LEAK'), {
          code: 'TEMPORARY_FAILURE',
        })
        throw err
      }
      log.copiedPlans.push(payload)
      setStatus(`copied:${log.copiedPlans.length}`)
      if (state.props.onCopyAsPlan) {
        return await state.props.onCopyAsPlan(payload)
      }
      return {
        newPlanRecordId: `90000000-0000-4000-a000-${String(log.copiedPlans.length).padStart(12, '0')}`,
        displayCode: `P-00${log.copiedPlans.length}`,
      }
    }

    const handleInspectEvidence = (ref: SourceRef) => {
      log.inspectedEvidence.push(ref)
      setStatus(`inspected:${ref.sourceId}`)
      state.props.onInspectEvidence?.(ref)
    }

    const handleArchiveCheck: NonNullable<FieldsViewProps['onArchiveCheck']> = (summary) => {
      log.archiveAttempts += 1
      setStatus(`archive-check:${log.archiveAttempts}:${summary.isComplete ? 'complete' : 'incomplete'}`)
      state.props.onArchiveCheck?.(summary)
    }

    return createElement(
      'main',
      {
        lang: 'zh-CN',
        style: { padding: '12px', maxWidth: '1120px', margin: '0 auto' },
      },
      createElement(FieldsView, {
        ...state.props,
        onSaveFields: handleSaveFields,
        onCopyAsPlan: handleCopyAsPlan,
        onInspectEvidence: handleInspectEvidence,
        onArchiveCheck: handleArchiveCheck,
      }),
      createElement('output', { 'data-testid': 'fields-harness-status' }, status),
    )
  }

  const root: Root = createRoot(container)
  root.render(createElement(StrictMode, null, createElement(Harness)))

  return {
    unmount: () => {
      pushState = null
      root.unmount()
    },
    getLog: () => log,
    update,
  }
}
