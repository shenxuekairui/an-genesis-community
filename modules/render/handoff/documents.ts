import type { HandoffInput } from '../../../contracts/handoff-input.ts'
import type { Reading } from '../../../contracts/measurements.ts'
import type { ProcessRecord, ProcessStep } from '../../../contracts/process.ts'
import type { WorkflowGraph } from '../../../contracts/workflow-graph.ts'
import { renderCsv } from '../csv/index.ts'
import { escapeMarkdownBlock as block, escapeMarkdownInline as inline } from '../markdown/index.ts'
import { renderTemplate } from '../template/index.ts'
import { renderHandoff } from './index.ts'

// Read the validated D06 projection once. No second read of the caller's
// object, attachment lookups, or interpretation of display codes as IDs.
type Workflow = Pick<HandoffInput, 'runs' | 'measurements' | 'analyses' | 'sources' | 'fields'> & {
  execution: Omit<HandoffInput['process'], 'steps' | 'asOf'>
  asOf: string
  steps: (ProcessStep & Partial<WorkflowGraph[number]> & { order: number })[]
  method: HandoffInput['method'] | null
}
type Ref = { code: string, version: number }
const pin = ({ code, version }: Ref) => code + ' 第 ' + version + ' 版'
const list = (values: readonly string[]) => values.join('、')
const lines = (items: string[]) => items.join('\n') + '\n'
const stamp = (w: Workflow) => pin(w.execution) + ' · 数据截至 ' + w.asOf
const stepStates = { planned: '待执行', running: '进行中', done: '已完成', skipped: '已跳过', aborted: '已中止' }
const states = { draft: '草稿', planned: '计划', running: '进行中', ended: '已结束', aborted: '已中止', cancelled: '已取消' }
const kinds = { experiment: '实验', observation: '观察', measurement: '测量', discussion: '讨论',
  plan: '计划', todo: '待办', note: '笔记', reservation: '预约' }
const events = { observation: '观察', measurement: '测量', return: '回传', note: '笔记' }
const detection = { quantified: '已定量', pending: '待检测', received: '已收数据待分析', failed: '检测失败',
  unrecorded: '未记录', not_detected: '未检出', below_loq: '低于定量限' }
const sections = { purpose: '目的', plan: '计划', procedure: '实际过程', observation: '观察',
  materials: '资料', result: '结果', interpretation: '解释', todo: '待办' }
const judgments = { dispute: '标记争议', uphold: '维持原值', 'undo-dispute': '已撤销标记争议', 'undo-uphold': '已撤销维持原值' }

// Ordinals belong to this package. The source positions came from the
// record's own evidence before grouping by source, never from its events.
function fieldDetails(field: NonNullable<Workflow['fields']>[number], index: number) {
  const status = field.status === 'confirmed' ? '已确认' : '有争议'
  return {
    number: '字段 ' + (index + 1),
    role: field.role === 'actual' ? '实测' : '结果',
    status: field.detection ? status + ' · ' + detection[field.detection] : status,
    decision: field.judgment ? judgments[field.judgment] : undefined,
    note: field.quantity?.reference ? '参比 ' + field.quantity.reference : undefined,
    refs: list(field.sources.map(ref => pin(ref) + '（记录依据 ' + ref.position + '）')),
  }
}

function showFields(out: string[], w: Workflow) {
  if (!w.fields?.length) return
  out.push('', '## 字段与判断', '',
    '按本次选定顺序编号。依据序号从 1 起，只计算该版记录自身的依据，不含事件。字段不增加运行次数。', '')
  for (const [index, field] of w.fields.entries()) {
    const { number, role, status, decision, note, refs } = fieldDetails(field, index)
    out.push('- ' + inline([number, pin({ code: field.record, version: field.version }), role, status, decision,
      field.unit && '单位 ' + field.unit, field.quantity && '原始表达 ' + field.quantity.raw, note,
      '依据 ' + (refs || '无')].filter(Boolean).join(' · ')))
  }
}

function when({ localDate, localTime, zone, precision }: ProcessRecord['occurred']) {
  const date = precision === 'unknown' || !localDate ? '日期待补' : [localDate, localTime].filter(Boolean).join(' ')
  return zone ? date + ' ' + zone : date
}

function guide(w: Workflow) {
  const { title, question, distinctRunCount, records, gaps, todos } = w.execution
  const returns = records.reduce((n, row) => n + row.events.filter(e => e.kind === 'return').length, 0)
  const counts = { included: 0, missing: 0, unselected: 0, external: 0 }
  for (const source of w.sources) {
    if (source.kind === 'external') counts.external++
    if (source.kind === 'managed') for (const file of source.files) counts[file.status]++
  }
  return lines([
    '# 交接说明 · ' + inline(title), '', stamp(w), '', '研究问题　' + inline(question), '',
    '本次范围包括 ' + records.length + ' 条记录、' + distinctRunCount + ' 次独立运行和 ' + returns + ' 次回传。' +
      '重复引用、回传和重新分析不增加运行次数。', '',
    '已附 ' + counts.included + ' 件，缺失 ' + counts.missing + ' 件，未选 ' + counts.unselected + ' 件。' +
      (counts.external ? '另有 ' + counts.external + ' 处仅引用外部位置，需回原设备核对。' : '无外部位置引用。'), '',
    '## 离线阅读', '',
    '用 UTF-8 文本阅读器打开以下文件，无需登录。', '',
    '- run.md 按步骤列出判断、原因与原记录，末尾有 ' + gaps.length + ' 项缺口和 ' + todos.length + ' 项待办。',
    '- sources.md 按来源编号、版本和文件槽定位原件，列出获准的摘录与引用位置。',
    '- template.md ' + (w.method ? '提供第 ' + w.method.version + ' 版空白方法，可据此另拟计划。' : '注明本次未提供方法模板。'),
    '- runs.csv 只按“运行”行计次。其余行列出记录、步骤、回传、测量和采用的分析，每条读数单列。' +
      '缺测或无法无损表示的数值留空，请核对状态、原始表达和单位。',
    '- workflow.json 保留关联与分析版本。manifest.json 列出生成时间、成员路径、字节数和 SHA-256。', '',
    '请保留目录层级，用清单核对附件。原件可能含私人信息，转交前请另行检查。',
  ])
}

// The process renderer for a standalone export describes pre-selection
// evidence. In a handoff a single source can have three different file
// outcomes. Resolve those only in sources.md, never by replacing user text.
function sources(w: Workflow) {
  const uses = new Map<string, string[]>()
  function cite(ref: Ref & { location?: string, excerpt?: string }, from: string) {
    const key = pin(ref)
    const rows = uses.get(key) ?? []
    rows.push('- ' + from + (ref.location ? ' · ' + inline(ref.location) : '') +
      (ref.excerpt ? ' · 摘录　' + inline(ref.excerpt) : ''))
    uses.set(key, rows)
  }
  for (const record of w.execution.records) {
    for (const [i, ref] of record.evidence.entries()) {
      cite(ref, '记录 ' + pin(record) + (w.fields?.length ? ' · 记录依据 ' + (i + 1) : ''))
    }
    record.events.forEach((event, i) => {
      for (const ref of event.evidence) cite(ref, pin(record) + ' · 事件 ' + (i + 1) + ' ' + events[event.kind])
    })
  }
  for (const m of w.measurements) for (const ref of m.sources) cite(ref, '测量 ' + m.code + ' · ' + inline(m.label))
  const out = ['# 来源与原件', '', stamp(w), '',
    '同名文件请按来源版本和槽号区分。附带情况以本次逐件清单为准。']
  if (!w.sources.length) out.push('', '本次范围内没有登记来源。')
  for (const s of w.sources) {
    out.push('', '## ' + pin(s), '')
    if (s.kind === 'text') out.push('文字来源，不含原件。')
    if (s.kind === 'external') out.push('仅引用外部位置，未附原件。请回原设备核对。')
    if (s.kind === 'managed') {
      for (const [i, file] of s.files.entries()) {
        const detail = file.status === 'included'
          ? '已附 · ' + file.path + ' · ' + file.bytes + ' 字节 · SHA-256 ' + file.sha256
          : file.status === 'missing' ? '缺失，未附原件，待补取' : '未选择，未附原件'
        out.push('- 槽 ' + (i + 1) + ' · ' + inline(file.name) + ' · ' + detail)
      }
    }
    out.push('', '引用位置', '')
    for (const item of uses.get(pin(s)) ?? []) out.push(item)
  }
  showFields(out, w)
  return lines(out)
}

function showReadings(out: string[], readings: Reading[]) {
  if (!readings.length) out.push('未登记读数。')
  for (const r of readings) {
    const value = r.status === 'quantified' ? ' · ' + r.raw + ' ' + inline(r.unit) : ''
    out.push('- ' + inline(r.label) + (r.timepoint ? ' · ' + inline(r.timepoint) : '') + ' · ' + detection[r.status] + value)
  }
}

function processText(w: Workflow) {
  const flow = w.execution
  const out = ['# ' + inline(flow.title), '', stamp(w), '', '研究问题　' + inline(flow.question), '',
    '## 独立运行 · ' + flow.distinctRunCount + ' 次', '']
  if (!w.runs.length) out.push('本次范围内没有独立运行。')
  for (const run of w.runs) out.push('- ' + run.code + ' · 记录 ' + list(run.records))
  out.push('', '## 步骤与判断')
  if (!w.steps.length) out.push('', '本次范围内没有步骤。')
  for (const s of w.steps) {
    out.push('', '### 步骤 ' + s.order + ' · ' + inline(s.action), '',
      '- ' + stepStates[s.state] + (s.optional ? ' · 可选' : '') +
        (s.records.length ? ' · 关联记录 ' + list(s.records) : ' · 无关联记录'))
    if (s.dependsOn?.length) out.push('- 前置步骤　' + s.dependsOn.join('、'))
    if (s.retryOf) out.push('- 重做自步骤 ' + s.retryOf)
    if (s.inputs?.length) out.push('- 输入角色　' + list(s.inputs.map(inline)))
    if (s.outputs?.length) out.push('- 产出角色　' + list(s.outputs.map(inline)))
    for (const [label, text] of [['输入', s.input], ['条件', s.parameters], ['产出', s.output],
      ['判断', s.decision], ['原因', s.reason], ['下一步', s.next]] as const) {
      if (text) out.push('- ' + label + '　' + inline(text))
    }
  }
  function evidence(items: ProcessRecord['evidence']) {
    if (items.length) out.push('', '依据　' + list(items.map(pin)) + '（详见 sources.md）')
  }
  out.push('', '## 记录与后续事件')
  if (!flow.records.length) out.push('', '本次范围内没有关联记录。')
  for (const r of flow.records) {
    out.push('', '### ' + pin(r) + ' · ' + kinds[r.kind], '', inline(when(r.occurred)) + ' · ' + states[r.execution])
    if (r.body.trim()) out.push('', block(r.body))
    for (const key of Object.keys(sections) as (keyof typeof sections)[]) {
      const text = r.sections[key]
      if (text?.trim()) out.push('', '#### ' + sections[key], '', block(text))
    }
    evidence(r.evidence)
    r.events.forEach((e, i) => {
      out.push('', '#### 事件 ' + (i + 1) + ' · ' + events[e.kind] + ' · ' + inline(when(e.occurred)), '', block(e.body))
      evidence(e.evidence)
    })
  }
  showFields(out, w)
  if (w.measurements.length) out.push('', '## 测量')
  for (const m of w.measurements) {
    out.push('', '### ' + m.code + ' · ' + inline(m.label), '',
      '记录 ' + m.record + (m.run ? ' · 运行 ' + m.run : ' · 独立测量，未关联运行'), '')
    showReadings(out, m.readings)
    if (m.sources.length) out.push('', '来源　' + list(m.sources.map(pin)))
  }
  if (w.analyses.length) out.push('', '## 分析版本')
  for (const a of w.analyses) {
    out.push('', '### ' + pin(a) + ' · ' + (a.selected ? '本次采用' : '未采用') + ' · ' + inline(a.label), '',
      '输入运行 ' + (list(a.runs) || '无') + ' · 输入测量 ' + (list(a.measurements) || '无'), '')
    if (a.body.trim()) out.push(block(a.body), '')
    showReadings(out, a.readings)
  }
  for (const [heading, items] of [['缺口与未决事项', flow.gaps], ['待办', flow.todos]] as const) {
    out.push('', '## ' + heading, '')
    if (!items.length) out.push('暂无登记。')
    for (const text of items) out.push('- ' + inline(text))
  }
  return lines(out)
}

// Long form keeps one row per run, even for repeated steps, several
// measurements, or one analysis spanning multiple runs. Never parse prose.
const columns = [
  ['type', '行类型', 'text'], ['flow', '工作流', 'text'], ['version', '工作流版本', 'number'],
  ['asOf', '数据截止 UTC', 'text'], ['run', '运行编号', 'text'], ['record', '记录编号', 'text'],
  ['revision', '记录版本', 'number'], ['date', '发生日期与时间', 'text'], ['step', '步骤', 'number'],
  ['label', '名称或行动', 'text'], ['parameters', '步骤条件（原文含单位）', 'text'],
  ['decision', '判断', 'text'], ['reason', '原因', 'text'], ['note', '原文或产出', 'text'],
  ['measurement', '测量编号', 'text'], ['analysis', '采用分析编号', 'text'], ['edition', '采用分析版本', 'number'],
  ['metric', '读数名称', 'text'], ['time', '读数时点', 'text'], ['status', '状态', 'text'],
  ['value', '读数数值', 'number'], ['unit', '读数单位', 'text'], ['raw', '原始表达', 'text'],
  ['refs', '来源与版本', 'text'],
] as const
type Row = Partial<Record<typeof columns[number][0], string | number | undefined>>

// Only populate a numeric cell when G32's decimal spelling would preserve
// the value. Keep the exact input text too, including trailing zeroes.
function decimal(value: string) {
  const [mantissa, exponent] = value.split(/[eE]/)
  const digits = mantissa!.replace('.', '').replace(/^[+-]?0*/, '')
  if (!digits) return '0'
  const significant = digits.replace(/0+$/, '')
  const power = Number(exponent ?? 0) - (mantissa!.split('.')[1]?.length ?? 0) + digits.length - significant.length
  return (value.startsWith('-') ? '-' : '') + significant + 'e' + power
}

function runsTable(w: Workflow) {
  const rows: Row[] = []
  const byRecord = new Map<string, string>()
  for (const run of w.runs) {
    rows.push({ type: '运行', run: run.code, record: list(run.records) })
    for (const code of run.records) byRecord.set(code, run.code)
  }
  for (const r of w.execution.records) {
    const item = { run: byRecord.get(r.code), record: r.code, revision: r.version }
    rows.push({ ...item, type: '记录', label: kinds[r.kind], status: states[r.execution], date: when(r.occurred),
      note: r.body, refs: list(r.evidence.map(pin)) || undefined })
    for (const e of r.events) {
      if (e.kind === 'return') rows.push({ ...item, type: '回传', date: when(e.occurred),
        note: e.body, refs: list(e.evidence.map(pin)) || undefined })
    }
  }
  for (const s of w.steps) {
    const runs = new Set(s.records.flatMap(code => byRecord.get(code) ?? []))
    rows.push({ type: '步骤', step: s.order, label: s.action, run: list([...runs]) || undefined,
      record: list(s.records) || undefined, status: stepStates[s.state], parameters: s.parameters,
      decision: s.decision, reason: s.reason, note: s.output })
  }
  function readings(row: Row, values: Reading[]) {
    if (!values.length) rows.push({ ...row, status: '未登记读数' })
    for (const r of values) {
      const item = { ...row, metric: r.label, time: r.timepoint, status: detection[r.status] }
      if (r.status === 'quantified') {
        const text = r.raw.replace(/^−/, '-')
        const n = Number(text)
        const value = Number.isFinite(n) && decimal(String(n)) === decimal(text) ? n : undefined
        rows.push({ ...item, value, unit: r.unit, raw: r.raw })
      } else rows.push(item)
    }
  }
  for (const m of w.measurements) readings({ type: '测量', run: m.run, measurement: m.code,
    record: m.record, label: m.label, refs: list(m.sources.map(pin)) || undefined }, m.readings)
  for (const a of w.analyses) {
    if (a.selected) readings({ type: '分析', run: list(a.runs) || undefined, measurement: list(a.measurements) || undefined,
      analysis: a.code, edition: a.version, label: a.label }, a.readings)
  }
  // A field is not a measurement or a new execution. Keep even signed
  // quantities in the guarded text column, with no numeric conversion.
  for (const [index, field] of (w.fields ?? []).entries()) {
    const { number, role, status, decision, note, refs } = fieldDetails(field, index)
    rows.push({ type: '字段', record: field.record, revision: field.version, label: number + ' · ' + role,
      status, decision, note, unit: field.unit, raw: field.quantity?.raw, refs: refs || undefined })
  }
  const { code: flow, version } = w.execution
  if (!rows.length) rows.push({ type: '范围' })
  return renderCsv({
    columns: columns.map(([, header, kind]) => ({ header, kind })),
    rows: rows.map(row => {
      const stamped: Row = { ...row, flow, version, asOf: w.asOf }
      return columns.map(([key]) => stamped[key] ?? null)
    }),
  })
}

// Authorization, redaction and the decision to accept missing files belong to
// the host. The template must have no fallback to the execution or its graph.
export function renderHandoffDocuments(input: HandoffInput) {
  const w: Workflow = JSON.parse(renderHandoff(input).workflowJson)
  const documents = {
    'README.md': guide(w),
    'run.md': processText(w),
    'template.md': w.method ? renderTemplate(w.method) : '# 方法模板\n\n本次未提供方法模板。\n',
    'sources.md': sources(w),
    'runs.csv': runsTable(w),
  }
  if (Object.values(documents).some(text => /[\u0000-\u0008\u000b\u000c\u000e-\u001f\p{Cs}]/u.test(text))) {
    throw new Error('INVALID_HANDOFF_INPUT')
  }
  return documents
}
