import { Check, Equal } from '@sinclair/typebox/value'
import { modelJob, type ModelJob } from '../../../../contracts/model-job.ts'
import { modelPreview, selectionKey, type ModelPreview, type PreviewRequest, type SelectedSource } from '../../../../contracts/model-preview.ts'
import { isModelSuggestions, type ModelSuggestion, type ModelSuggestions } from '../../../../contracts/model-suggestions.ts'

export const roles = {
  operation: '实际操作', observation: '观察', result: '结果', interpretation: '解释', hypothesis: '假设',
  plan: '后续计划', timepoint: '读数时点', duration: '实际时长', relationship: '步骤关系建议', unknown: '含义待核对',
} as const
export const destinations = {
  append: '追加到建议目标', create: '另建条目', note: '仅留作笔记', reference: '只保留引用',
  plan: '列为后续计划', step: '提交为步骤关系建议',
} as const
export const decisions = {
  propose: '拟采纳', correct: '拟更正', keep: '拟保留原值', defer: '稍后处理', reject: '拟拒绝',
} as const

// Only the host can supply an alignment after checking the record, timing,
// lineage and source revisions. No such judgement lives on ModelSuggestion.
export type ReviewFinding = Readonly<{
  id: string
  reason: string
  refs?: readonly SelectedSource[]
} & ({ kind: 'conflict', current: string } |
  { kind: 'clear' | 'same' | 'retold' | 'unassigned', current?: string })>

export type ReviewAssessment = Readonly<{
  jobId: string
  previewId: string
  revision: string
  status: 'current' | 'late' | 'stale'
  items: readonly ReviewFinding[]
}>

export type ReviewInput = Readonly<{
  job: ModelJob
  request: PreviewRequest
  preview: ModelPreview
  result: ModelSuggestions
  assessment?: ReviewAssessment
}>

export type ReviewRow = Readonly<{
  item: ModelSuggestion
  finding: ReviewFinding | undefined
  materials: readonly number[]
  routes: readonly (keyof typeof destinations)[]
  batch: boolean
  unclear: boolean
}>

export type ReviewBoard = Readonly<{
  input: ReviewInput
  rows: readonly ReviewRow[]
  stale: boolean
  key: string
}>

const readable = (value: unknown): value is string =>
  typeof value === 'string' && !!value.trim() && !/[\u0000\p{Cs}]/u.test(value)

function routes(item: ModelSuggestion, finding?: ReviewFinding): ReviewRow['routes'] {
  if (finding?.kind === 'same' || finding?.kind === 'retold') return ['reference']
  if (item.role === 'relationship') return ['step', 'reference']
  if (item.role === 'plan') return ['plan', 'note', 'reference']
  if (item.role === 'unknown') return ['note', 'reference']
  return item.targetRef && finding?.kind !== 'unassigned' ?
    ['append', 'create', 'note', 'reference'] : ['create', 'note', 'reference']
}

function priority({ item, finding, unclear }: ReviewRow) {
  if (finding?.kind === 'conflict') return 0
  if (unclear || finding?.kind === 'unassigned') return 1
  if (finding?.kind === 'same' || finding?.kind === 'retold') return 4
  return item.targetRef ? 3 : 2
}

// Use the display returned by the confirmed request. expiresAt limits a new
// submission, not review of an already completed job. Never resubmit here.
export function prepareReview(input: ReviewInput): ReviewBoard | null {
  const { job, request, preview, result, assessment } = input
  if (!Check(modelJob, job) || job.status !== 'succeeded' || !Check(modelPreview, preview) ||
      !isModelSuggestions(result, request) || job.modelId !== request.modelId || preview.modelId !== job.modelId ||
      preview.renderedInputs.context !== request.context || preview.renderedInputs.items.length !== request.sourceRefs.length) return null
  const slots = new Map(request.sourceRefs.map((ref, i) => [selectionKey(ref), i]))
  for (const [i, part] of preview.renderedInputs.items.entries()) {
    const loc = request.sourceRefs[i]!.locator
    if (!part) return null
    if (part.kind === 'text') {
      if (loc.kind !== 'text' || Array.from(part.text).length !== loc.end - loc.start ||
          /[\u0000\p{Cs}]/u.test(part.text)) return null
    } else if (loc.kind === 'text' || !part.pngBase64.startsWith('iVBORw0KGgo') ||
      part.pngBase64.length % 4 !== 0 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(part.pngBase64)) return null
  }
  const findings = new Map<string, ReviewFinding>()
  if (assessment) {
    if (assessment.jobId !== job.jobId || assessment.previewId !== preview.previewId ||
        !readable(assessment.revision) || !['current', 'late', 'stale'].includes(assessment.status) ||
        !Array.isArray(assessment.items)) return null
    for (const row of assessment.items) {
      if (!row || findings.has(row.id) || !result.suggestions.some(item => item.id === row.id) ||
          !['clear', 'same', 'retold', 'unassigned', 'conflict'].includes(row.kind) || !readable(row.reason) ||
          (row.kind === 'conflict' && !readable(row.current)) ||
          (row.current !== undefined && !readable(row.current)) ||
          (row.refs !== undefined && (!Array.isArray(row.refs) ||
            !row.refs.every((ref: SelectedSource) => request.sourceRefs.some(pin => Equal(pin, ref)))))) return null
      findings.set(row.id, row)
    }
  }
  const stale = !!assessment && assessment.status !== 'current'
  const rows = result.suggestions.map(item => {
    const finding = findings.get(item.id)
    const unclear = item.uncertain || !item.value || item.role === 'unknown'
    const refs = [...item.sourceRefs, ...(finding?.refs ?? [])]
    const materials = Array.from(new Set(refs.map(ref => slots.get(selectionKey(ref))!)))
    const batch = !stale && finding?.kind === 'clear' && finding.current === undefined && !!item.targetRef && !unclear &&
      item.role !== 'relationship' && item.role !== 'plan' && item.role !== 'hypothesis' && item.role !== 'interpretation'
    return { item, finding, materials, routes: routes(item, finding), batch, unclear }
  }).sort((a, b) => priority(a) - priority(b))
  const key = JSON.stringify([job.jobId, preview.previewId, preview.scopeDigest, assessment?.revision, assessment?.status])
  return { input, rows, stale, key }
}

export function describeSource(ref: SelectedSource) {
  const loc = ref.locator
  const where = loc.kind === 'text' ? '原文第 ' + (loc.start + 1) + ' 至 ' + loc.end + ' 字' :
    '第 ' + loc.page + ' 页' + (loc.kind === 'region' ? '选区' : '整页')
  return '第 ' + ref.version + ' 版 · ' + where
}
