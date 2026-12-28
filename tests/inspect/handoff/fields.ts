import type { HandoffInput } from '../../../contracts/handoff-input.ts'
import type { Audit } from './audit.ts'

type Field = NonNullable<HandoffInput['fields']>[number]
type Evidence = HandoffInput['process']['records'][number]['evidence'][number]
type Cell = string | number | null

function precise(ref: Evidence) {
  const location = ref.location ?? ''
  if (ref.status === 'text') {
    const match = /^码点 \[(\d+), (\d+)\)$/.exec(location)
    return !!match && Number(match[1]) < Number(match[2]) &&
      !!ref.excerpt?.trim() && ref.excerpt !== '（路径或标识已隐藏）'
  }
  if (ref.status !== 'unselected') return false
  if (/^第 [1-9]\d* 页$/.test(location)) return true
  const region = /^第 [1-9]\d* 页，归一化区域 \(([^)]+)\)$/.exec(location)
  if (!region) return false
  const numbers = region[1]!.split(', ').map(Number)
  return numbers.length === 4 && numbers.every(n => n >= 0 && n <= 1) &&
    numbers[2]! > 0 && numbers[3]! > 0 && numbers[0]! + numbers[2]! <= 1 && numbers[1]! + numbers[3]! <= 1
}

// A projection supplied as a pin can itself be inconsistent. Do not let
// matching archive bytes substitute for a valid, record-local permission.
export function validFieldPins(input: HandoffInput) {
  if (!input.fields) return true
  const records = new Map(input.process.records.map(row => [row.code, row]))
  return input.fields.length > 0 && input.fields.every(field => {
    const record = records.get(field.record)
    if (!record || record.kind === 'discussion' || record.version !== field.version) return false
    const { judgment, status, sources, quantity, detection } = field
    if (judgment && (judgment === 'dispute' || judgment === 'undo-uphold') !== (status === 'disputed')) return false
    if (quantity && (judgment !== 'uphold' || !field.unit || (detection && detection !== 'quantified'))) return false
    if ((judgment === 'dispute' || judgment === 'uphold') && new Set(sources.map(s => s.code)).size < 2) return false
    if (new Set(sources.map(s => s.position)).size !== sources.length) return false
    return sources.every(s => {
      const own = record.evidence[s.position - 1]
      return !!own && own.code === s.code && own.version === s.version && (!judgment || precise(own))
    })
  })
}

const kinds = { actual: '实测', result: '结果' }
const states = { confirmed: '已确认', disputed: '有争议' }
const outcomes = {
  dispute: '标记争议', uphold: '维持原值', 'undo-dispute': '已撤销标记争议', 'undo-uphold': '已撤销维持原值',
}
const detections = {
  quantified: '已定量', pending: '待检测', received: '已收数据待分析', failed: '检测失败',
  unrecorded: '未记录', not_detected: '未检出', below_loq: '低于定量限',
}
const heading = '## 字段与判断'
const note = '按本次选定顺序编号。依据序号从 1 起，只计算该版记录自身的依据，不含事件。字段不增加运行次数。'
const stamp = (code: string, version: number) => code + ' 第 ' + version + ' 版'
const status = (f: Field) => states[f.status] + (f.detection ? ' · ' + detections[f.detection] : '')
const citations = (f: Field) => f.sources.map(ref =>
  stamp(ref.code, ref.version) + '（记录依据 ' + ref.position + '）').join('、')

function fieldLine(f: Field, index: number) {
  return ['- 字段 ' + (index + 1), stamp(f.record, f.version), kinds[f.role], status(f),
    f.judgment && outcomes[f.judgment], f.unit && '单位 ' + f.unit,
    f.quantity && '原始表达 ' + f.quantity.raw,
    f.quantity?.reference && '参比 ' + f.quantity.reference,
    '依据 ' + (citations(f) || '无')].filter(Boolean).join(' · ')
}

// Decode the visible inline text at each record pin. Matching a source
// heading alone cannot distinguish several excerpts of the same version.
function checkLocations(audit: Audit, lines: string[], input: HandoffInput) {
  const inline = (text: string) => text.replace(/[\p{Cs}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, '')
    .replace(/[\r\n\t\u2028\u2029]+/g, ' ').trim()
  const wanted = new Map<string, { source: string, detail: string }>()
  for (const record of input.process.records) {
    record.evidence.forEach((ref, index) => {
      const key = stamp(record.code, record.version) + ' · 记录依据 ' + (index + 1)
      const detail = (ref.location ? ' · ' + inline(ref.location) : '') +
        (ref.excerpt ? ' · 摘录　' + inline(ref.excerpt) : '')
      wanted.set(key, { source: stamp(ref.code, ref.version), detail })
    })
  }
  let source = ''
  for (const [i, line] of lines.entries()) {
    if (line.startsWith('## ')) source = line.slice(3)
    if (!line.startsWith('- 记录 ')) continue
    const row = /^- 记录 ([A-Z0-9-]+ 第 \d+ 版 · 记录依据 \d+)(.*)$/.exec(line)
    const pin = row && wanted.get(row[1]!)
    if (!row || !pin) { audit.fail('UNEXPECTED', 'sources.md/' + i); continue }
    wanted.delete(row[1]!)
    const detail = row[2]!.replace(/\\(.)/gu, '$1')
      .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
    if (pin.source !== source || pin.detail !== detail) audit.fail('MISMATCH', 'sources.md/' + i)
  }
  if (wanted.size) audit.fail('MISSING', 'sources.md/evidence')
}

export function checkFieldText(audit: Audit, path: string, text: string, input: HandoffInput) {
  const lines = text.split('\n')
  const at = path + '/fields'
  const start = lines.indexOf(heading)
  const field = /^- 字段 \d+ · [A-Z0-9-]+ 第 \d+ 版 · /
  if (!input.fields || (path !== 'run.md' && path !== 'sources.md')) {
    if (start >= 0 || lines.some(line => field.test(line))) audit.fail('UNEXPECTED', at)
    return
  }
  if (start < 0) return audit.fail('MISSING', at)
  const end = start + 4 + input.fields.length
  audit.compare(at, [heading, '', note, '', ...input.fields.map(fieldLine), ''], lines.slice(start, end + 1))
  if (lines.some((line, i) => (i < start || i > end) && (line === heading || field.test(line)))) {
    audit.fail('UNEXPECTED', at)
  }
  if (path === 'sources.md') {
    if (end + 1 !== lines.length) audit.fail('UNEXPECTED', at)
    checkLocations(audit, lines.slice(0, start), input)
  } else {
    const next = input.measurements.length ? '## 测量' : input.analyses.length ? '## 分析版本' : '## 缺口与未决事项'
    const records = lines.indexOf('## 记录与后续事件')
    if (records < 0 || records >= start || lines.indexOf(next) !== end + 1) audit.fail('DOCUMENT', at)
  }
}

const header = ['行类型', '工作流', '工作流版本', '数据截止 UTC', '运行编号', '记录编号', '记录版本',
  '发生日期与时间', '步骤', '名称或行动', '步骤条件（原文含单位）', '判断', '原因', '原文或产出',
  '测量编号', '采用分析编号', '采用分析版本', '读数名称', '读数时点', '状态', '读数数值', '读数单位',
  '原始表达', '来源与版本']

export function checkFieldRows(audit: Audit, rows: Cell[][], input: HandoffInput, protect: (value: Cell) => Cell) {
  const at = 'runs.csv/fields'
  const first = rows.findIndex(row => row[0] === '字段')
  if (!input.fields) {
    if (first > 0 && rows[0]![0] === '行类型') audit.fail('UNEXPECTED', at)
    return
  }
  audit.compare('runs.csv/0', header, rows[0])
  if (first < 1) return audit.fail('MISSING', at)
  const { code, version, asOf } = input.process
  const ordinary = input.runs.length + input.process.steps.length +
    input.process.records.reduce((n, r) => n + 1 + r.events.filter(event => event.kind === 'return').length, 0) +
    input.measurements.reduce((n, m) => n + Math.max(1, m.readings.length), 0) +
    input.analyses.reduce((n, a) => n + (a.selected ? Math.max(1, a.readings.length) : 0), 0)
  if (first !== ordinary + 1) audit.fail('CSV', at)
  // A field is neither a new run nor a numeric measurement. Its literal
  // value belongs in the guarded text column, retaining sign and precision.
  audit.compare(at, input.fields.map((f, index) => [
    '字段', code, version, asOf, null, f.record, f.version, null, null,
    '字段 ' + (index + 1) + ' · ' + kinds[f.role], null, f.judgment ? outcomes[f.judgment] : null, null,
    f.quantity?.reference ? '参比 ' + f.quantity.reference : null, null, null, null, null, null,
    status(f), null, f.unit ?? null, protect(f.quantity?.raw ?? null), citations(f) || null,
  ]), rows.slice(first))
}
