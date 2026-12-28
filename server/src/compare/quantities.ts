import type { FieldValue } from '../../../contracts/field-value.ts'
import { disputedExclusion, type ReportResult, type ReportSnapshot } from '../../../contracts/report.ts'
import { compareDecimal } from '../../../contracts/structured-search.ts'

type Group = ReportSnapshot['comparisons'][number]
type Row = Group['rows'][number]
type State = NonNullable<FieldValue['detection']>

// Inputs are server-side projections of authorized pins. Neither the role nor
// the approval flags can be supplied by the caller of the compare endpoint.
export type QuantityFact = {
  subject: string, refs: readonly string[], metric: string, meaning: string,
  object: string, method: string, target?: string, timepoint?: string, reference?: string,
  role: FieldValue['role'], decision: FieldValue['status'] | 'absent' | 'reading', disputed: boolean | null,
  detection: State, raw?: string, unit?: string, blocked?: string,
  // Readings without a field definition have no shared semantic identity.
  isolated?: string,
}

export const detectionLabels = {
  unrecorded: '未记录', pending: '待检测', received: '已收数据待分析',
  failed: '检测失败', not_detected: '未检出', below_loq: '低于定量限',
} as const

const roles = {
  actual: '实测', result: '结果', planned: '计划', observation: '观察',
  interpretation: '解释', hypothesis: '假设',
}
const decisions = {
  pending: '待确认', disputed: '有争议', rejected: '已拒绝', superseded: '已被修订',
}

const clean = (s?: string) => s?.trim().normalize('NFC') ?? ''
const unknown = (s: string) => /^(?:|[?？—-]+|未知|不详|未(?:知晓|填写|记录|指定|知|确定|说明)|待(?:补|定|确认)|无|无参比|参比未知|unknown|unspecified|n\/?a|null)$/i.test(s)

// SI symbols are case sensitive. The only scale change supported here is
// amount concentration for the same identified substance, expressed in mM.
function concentration(unit: string) {
  switch (unit) {
    case 'M': case 'mol/L': case 'mol/l': return 3
    case 'mM': case 'mmol/L': case 'mmol/l': return 0
    default: return undefined
  }
}

function numberFor(raw: string, scale: number) {
  if (raw.length > 256 || !/^[+−-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/.test(raw)) return null
  const [digits, power = '0'] = raw.replace('−', '-').split(/[eE]/)
  const decimal = digits + 'e' + (BigInt(power) + BigInt(scale))
  const value = Number(decimal)
  // The reporting contract transports JSON numbers. Do not turn underflow
  // into a measured zero or collapse distinct source values by rounding.
  if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER ||
      compareDecimal(decimal, String(value)) !== 0) return null
  return value === 0 ? 0 : value
}

function project(f: QuantityFact, scale: number, problem?: string): ReportResult {
  const { role, decision, disputed, detection, raw, unit } = f
  const original = raw === undefined ? undefined : raw + (unit ? ' ' + unit : '')
  const exclude = (reason: string): ReportResult =>
    ({ state: 'excluded', reason, ...(original?.trim() && { original }) })
  if (disputed || decision === 'disputed') return exclude(disputedExclusion)
  // Neither recording a reading nor selecting an analysis certifies the
  // individual number. Preserve the observation, never invent a review.
  if (decision === 'reading') return detection === 'quantified'
    ? exclude('读数缺少已确认且无争议的依据') : { state: detection }
  if (decision !== 'confirmed' && decision !== 'absent') return exclude(decisions[decision])
  if (role !== 'actual' && role !== 'result') return exclude(roles[role] + '不属于实测或结果')
  if (f.blocked) return exclude(f.blocked)
  if (decision === 'absent') return { state: 'unrecorded' }
  if (disputed !== false) return exclude('争议状态未核实')
  if (detection !== 'quantified') return { state: detection }
  if (problem) return exclude(problem)
  if (raw === undefined || !original || !clean(unit)) return exclude('缺少明确数值或单位')
  const value = numberFor(raw, scale)
  if (value === null) return exclude('数值无法按简报精度无损表示')
  return { state: 'quantified', value, original, role, decision, disputed: false }
}

export function compareQuantities(facts: readonly QuantityFact[]): ReportSnapshot['comparisons'] {
  const groups = new Map<string, { metric: string, context: string, unit?: string, rows: Row[] }>()
  const targets = new Map<string, number>()
  for (const f of facts) {
    const metric = clean(f.metric)
    const meaning = clean(f.meaning)
    const object = clean(f.object)
    const method = clean(f.method)
    const time = clean(f.timepoint)
    const reference = clean(f.reference)
    const unit = clean(f.unit)
    const shift = concentration(unit)
    const potential = /电位|电势|potential/i.test(metric + ' ' + meaning) || /^(?:[munµμ]?V|伏|伏特|毫伏)$/.test(unit)
    const needsReference = potential || f.reference !== undefined
    const unknownObject = shift !== undefined && (unknown(object) || /^(?:样品|溶液|物质|对象|待测物|未指定物质)$/.test(object))
    const problem = needsReference && unknown(reference) ? '参比未知，无法比较'
      : unknownObject ? '物质不明确，无法比较浓度' : undefined
    const result = project(f, shift ?? 0, problem)
    // An excluded raw value is never labelled as a converted quantity.
    const canonical = shift !== undefined && result.state === 'quantified' ? 'mM' : unit
    // As in fields/versions.ts, a change of display label does not change meaning.
    const key = JSON.stringify([meaning, object, f.target, method, f.role, time, needsReference,
      reference, canonical, f.isolated])
    let group = groups.get(key)
    if (!group) {
      if (f.target && !targets.has(f.target)) targets.set(f.target, targets.size + 1)
      const context = [
        roles[f.role], meaning !== metric && '含义 ' + meaning,
        '对象 ' + object, f.target && '对象引用 ' + targets.get(f.target),
        '方法 ' + method, time && '时点 ' + time, needsReference && '参比 ' + (reference || '未知'),
        f.isolated && '缺少共用字段定义，单列 ' + f.isolated,
      ].filter(Boolean).join(' · ')
      group = { metric, context, ...(canonical && { unit: canonical }), rows: [] }
      groups.set(key, group)
    }
    group.rows.push({ subject: f.subject, refs: [...new Set(f.refs)], result })
  }
  return [...groups.values()]
}

// Filtering is a preview operation. The frozen citations and the unfiltered
// report must not be rewritten when a user switches detection states.
export function filterComparisons(snapshot: ReportSnapshot, states: readonly ReportResult['state'][]) {
  const chosen = new Set(states)
  return snapshot.comparisons.flatMap(group => {
    const rows = group.rows.filter(r => !chosen.size || chosen.has(r.result.state))
    return rows.length ? [{ ...group, rows }] : []
  })
}
