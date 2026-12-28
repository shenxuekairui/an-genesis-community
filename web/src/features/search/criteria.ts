import { validCriteria, type StructuredCriteria } from '../../../../contracts/structured-search.ts'
import { formatFindExecution } from '../../views/find/find-state.ts'

export const detectionLabels = {
  quantified: '定量', unrecorded: '未记录', pending: '待测', received: '已回传',
  failed: '检测失败', not_detected: '未检出', below_loq: '低于定量限',
}
export const statusLabels = {
  confirmed: '已确认', planned: '计划值', disputed: '有争议', pending: '待确认', rejected: '已拒绝',
  superseded: '已替代', other: '其他原值',
}

// Only infer an exact pH expression with its own unit, or an explicit
// "字段 = 数字 单位". Bare identifiers and file names remain literal.
export function parseCriteria(query: string): StructuredCriteria | null {
  const text = query.trim()
  // Match the two grammars separately. A generic field name must not eat
  // the decimal digits of a bare pH query before validation can see them.
  const match = /^(?:(.+?)\s+)?(pH)\s*(=|>=|<=|>|<|≥|≤)?\s*([+−-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(?:\s+(pH))?$/i.exec(text)
    ?? /^(?:(.+?)\s+)?([^\s=<>≥≤]+)\s*(=|>=|<=|>|<|≥|≤)\s*([+−-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s+([^\s]+)$/.exec(text)
  if (!match) return null
  const [, prefix, name, op, raw, suffix] = match
  const ph = name!.toLowerCase() === 'ph'
  if (!ph && (!op || !suffix)) return null
  if (ph && suffix && suffix !== 'pH') return null
  const criteria = {
    ...(prefix && { keyword: prefix.trim() }),
    field: {
      label: ph ? 'pH' : name!, unit: suffix ?? 'pH',
      ...(!['<', '<=', '≤'].includes(op ?? '') && { min: raw! }),
      ...(!['>', '>=', '≥'].includes(op ?? '') && { max: raw! }),
      ...(op === '>' && { minExclusive: true }), ...(op === '<' && { maxExclusive: true }),
    },
  }
  return validCriteria(criteria) ? criteria : null
}

export function chips(c: StructuredCriteria, folder?: string) {
  const result: { key: keyof StructuredCriteria, label: string }[] = []
  if (c.keyword) result.push({ key: 'keyword', label: '关键词 ' + c.keyword })
  if (c.field) {
    const { label, unit, min, max, minExclusive, maxExclusive, detection } = c.field
    const interval = min && min === max ? '= ' + min :
      [min && (minExclusive ? '> ' : '≥ ') + min, max && (maxExclusive ? '< ' : '≤ ') + max].filter(Boolean).join(' 且 ')
    result.push({ key: 'field', label: [label, interval, unit, detection && detectionLabels[detection]].filter(Boolean).join(' ') })
  }
  if (c.sample) result.push({ key: 'sample', label: '样品 ' + c.sample })
  if (c.execution) result.push({ key: 'execution', label: formatFindExecution(c.execution) })
  if (c.folderId) result.push({ key: 'folderId', label: folder ?? '指定目录' })
  return result
}
