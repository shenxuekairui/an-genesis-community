import {
  isProcessSnapshot,
  type ProcessRecord,
  type ProcessSnapshot,
  type ProcessStep,
  type RenderProcess,
} from '../../../contracts/process.ts'
import { escapeMarkdownBlock, escapeMarkdownInline } from './escape.ts'

type EvidenceItem = ProcessRecord['evidence'][number]
type RecordEvent = ProcessRecord['events'][number]
type RecordOccurred = ProcessRecord['occurred']
type SectionKey = keyof ProcessRecord['sections']

const OFFLINE_NOTICE =
  '本文件基于已授权裁剪的固定版本快照生成，脱离应用离线可读；外部位置引用、未选择或缺失原件均未随附文件字节。'

const STEP_STATE_LABELS: Readonly<Record<ProcessStep['state'], string>> = {
  planned: '待执行',
  running: '进行中',
  done: '已完成',
  skipped: '已跳过',
  aborted: '已中止',
}

const RECORD_KIND_LABELS: Readonly<Record<ProcessRecord['kind'], string>> = {
  experiment: '实验',
  observation: '观察',
  measurement: '测量',
  discussion: '讨论',
  plan: '计划',
  todo: '待办',
  note: '普通笔记',
  reservation: '预约',
}

const EXECUTION_LABELS: Readonly<Record<ProcessRecord['execution'], string>> = {
  draft: '草稿',
  planned: '计划',
  running: '进行中',
  ended: '已结束',
  aborted: '已中止',
  cancelled: '未执行取消',
}

const EVENT_KIND_LABELS: Readonly<Record<RecordEvent['kind'], string>> = {
  observation: '观察',
  measurement: '测量',
  return: '回传',
  note: '普通笔记',
}

const EVIDENCE_STATUS_LABELS: Readonly<Record<EvidenceItem['status'], string>> = {
  text: '文字摘录（仅文本，不含原件二进制）',
  external: '仅外部位置引用（未随附原件字节，需在原设备核对）',
  unselected: '未选择随附（本次导出未包含原件字节）',
  missing: '原件缺失（未能读取，待核对补齐）',
}

const SECTION_ORDER: readonly (readonly [SectionKey, string])[] = [
  ['purpose', '目的'],
  ['plan', '计划'],
  ['procedure', '实际过程'],
  ['observation', '观察'],
  ['materials', '资料'],
  ['result', '结果'],
  ['interpretation', '解释'],
  ['todo', '待办'],
]

const MINUTE_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const SECOND_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/
const GREGORIAN_DATE = /^(\d{4})-(\d{2})-(\d{2})$/
const NON_WHITESPACE = /\S/

function invalidSnapshot(): never {
  throw new Error('INVALID_PROCESS_SNAPSHOT')
}

function hasInvalidCodeUnit(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code === 0) return true
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

function assertCleanString(value: string | undefined): void {
  if (value !== undefined && hasInvalidCodeUnit(value)) invalidSnapshot()
}

function assertValidLabel(value: string): void {
  assertCleanString(value)
  if (escapeMarkdownInline(value).length === 0) invalidSnapshot()
}

function assertOptionalLabel(value: string | undefined): void {
  if (value !== undefined) assertValidLabel(value)
}

function isValidCalendarDate(date: string): boolean {
  const match = GREGORIAN_DATE.exec(date)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (year < 1 || month < 1 || month > 12 || day < 1) return false
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  const daysInMonth = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  const maxDay = daysInMonth[month - 1]
  return maxDay !== undefined && day <= maxDay
}

function assertValidOccurred(occurred: RecordOccurred): void {
  assertOptionalLabel(occurred.zone)
  if (occurred.precision === 'unknown') {
    if (occurred.localDate !== null || occurred.localTime !== undefined) invalidSnapshot()
    return
  }
  if (occurred.localDate === null || !isValidCalendarDate(occurred.localDate)) invalidSnapshot()
  if (occurred.precision === 'day') {
    if (occurred.localTime !== undefined) invalidSnapshot()
    return
  }
  if (occurred.localTime === undefined) invalidSnapshot()
  if (occurred.precision === 'minute') {
    if (!MINUTE_TIME.test(occurred.localTime)) invalidSnapshot()
    return
  }
  if (!SECOND_TIME.test(occurred.localTime)) invalidSnapshot()
}

function assertValidEvidence(evidence: readonly EvidenceItem[]): void {
  for (const item of evidence) {
    assertValidLabel(item.code)
    assertOptionalLabel(item.location)
    assertOptionalLabel(item.excerpt)
  }
}

function assertValidRecord(record: ProcessRecord): void {
  assertValidLabel(record.code)
  assertCleanString(record.body)
  assertValidOccurred(record.occurred)
  for (const [key] of SECTION_ORDER) {
    assertCleanString(record.sections[key])
  }
  assertValidEvidence(record.evidence)
  for (const event of record.events) {
    assertValidOccurred(event.occurred)
    assertCleanString(event.body)
    assertValidEvidence(event.evidence)
  }
}

function assertValidSnapshot(snapshot: unknown): asserts snapshot is ProcessSnapshot {
  if (!isProcessSnapshot(snapshot)) invalidSnapshot()
  assertValidLabel(snapshot.title)
  assertCleanString(snapshot.asOf)
  for (const gap of snapshot.gaps) assertValidLabel(gap)
  for (const todo of snapshot.todos) assertValidLabel(todo)
  if (snapshot.scope === 'record') {
    assertValidRecord(snapshot.record)
    return
  }
  assertValidLabel(snapshot.code)
  assertValidLabel(snapshot.question)
  for (const step of snapshot.steps) {
    assertValidLabel(step.action)
    for (const ref of step.records) assertValidLabel(ref)
    assertOptionalLabel(step.input)
    assertOptionalLabel(step.parameters)
    assertOptionalLabel(step.output)
    assertOptionalLabel(step.decision)
    assertOptionalLabel(step.reason)
    assertOptionalLabel(step.next)
  }
  for (const record of snapshot.records) {
    assertValidRecord(record)
  }
}

function formatOccurred(occurred: RecordOccurred): string {
  const zoneSuffix = occurred.zone !== undefined ? ` ${escapeMarkdownInline(occurred.zone)}` : ''
  if (occurred.precision === 'unknown' || occurred.localDate === null) {
    const unknownZone = occurred.zone !== undefined ? `；时区：${escapeMarkdownInline(occurred.zone)}` : ''
    return `日期待补（精度：未知，未推断发生日${unknownZone}）`
  }
  if (occurred.precision === 'day') {
    return `${occurred.localDate}${zoneSuffix}（精度：仅日期，未补造具体时刻）`
  }
  const time = occurred.localTime ?? ''
  const precisionLabel = occurred.precision === 'minute' ? '分钟' : '秒'
  return `${occurred.localDate} ${time}${zoneSuffix}（精度：${precisionLabel}）`
}

function renderEvidenceList(evidence: readonly EvidenceItem[]): string {
  return evidence
    .map(item => {
      const parts = [
        `${escapeMarkdownInline(item.code)}（v${item.version}）：${EVIDENCE_STATUS_LABELS[item.status]}`,
      ]
      if (item.location !== undefined) parts.push(`位置：${escapeMarkdownInline(item.location)}`)
      if (item.excerpt !== undefined) parts.push(`摘录：${escapeMarkdownInline(item.excerpt)}`)
      return `- ${parts.join('；')}`
    })
    .join('\n')
}

function renderBodyBlock(body: string): string {
  if (!NON_WHITESPACE.test(body)) return '（无正文）'
  const escaped = escapeMarkdownBlock(body)
  return NON_WHITESPACE.test(escaped) ? escaped : '（无正文）'
}

function renderRecordDetail(record: ProcessRecord): string {
  const blocks: string[] = [
    `### ${escapeMarkdownInline(record.code)}（v${record.version}）`,
    [
      `- **记录类型**：${RECORD_KIND_LABELS[record.kind]}`,
      `- **执行状态**：${EXECUTION_LABELS[record.execution]}`,
      `- **发生日期**：${formatOccurred(record.occurred)}`,
    ].join('\n'),
    '#### 正文',
    renderBodyBlock(record.body),
  ]

  const sectionBlocks: string[] = []
  for (const [key, label] of SECTION_ORDER) {
    const content = record.sections[key]
    if (content === undefined || !NON_WHITESPACE.test(content)) continue
    const escaped = escapeMarkdownBlock(content)
    if (!NON_WHITESPACE.test(escaped)) continue
    sectionBlocks.push(`##### ${label}`, escaped)
  }
  if (sectionBlocks.length > 0) {
    blocks.push('#### 分节内容', ...sectionBlocks)
  }

  blocks.push('#### 证据清单')
  blocks.push(record.evidence.length > 0 ? renderEvidenceList(record.evidence) : '无登记证据。')

  blocks.push('#### 后续事件')
  if (record.events.length === 0) {
    blocks.push('无后续事件。')
  } else {
    for (let i = 0; i < record.events.length; i++) {
      const event = record.events[i]
      if (!event) continue
      blocks.push(`##### 事件 ${i + 1}：${EVENT_KIND_LABELS[event.kind]}`)
      const meta = [`- **事件发生日期**：${formatOccurred(event.occurred)}`]
      if (event.evidence.length === 0) meta.push('- **事件证据**：无登记证据。')
      blocks.push(meta.join('\n'))
      blocks.push(renderBodyBlock(event.body))
      if (event.evidence.length > 0) {
        blocks.push('**事件证据**：', renderEvidenceList(event.evidence))
      }
    }
  }

  return blocks.join('\n\n')
}

function renderStep(step: ProcessStep, index: number): string {
  const refs = step.records.length > 0 ? step.records.map(escapeMarkdownInline).join('、') : '无'
  const lines = [
    `- **步骤状态**：${STEP_STATE_LABELS[step.state]}`,
    `- **关联记录**：${refs}`,
  ]
  if (step.input !== undefined) lines.push(`- **输入**：${escapeMarkdownInline(step.input)}`)
  if (step.parameters !== undefined) lines.push(`- **参数**：${escapeMarkdownInline(step.parameters)}`)
  if (step.output !== undefined) lines.push(`- **产出**：${escapeMarkdownInline(step.output)}`)
  if (step.decision !== undefined) lines.push(`- **判断**：${escapeMarkdownInline(step.decision)}`)
  if (step.reason !== undefined) lines.push(`- **原因**：${escapeMarkdownInline(step.reason)}`)
  if (step.next !== undefined) lines.push(`- **下一步**：${escapeMarkdownInline(step.next)}`)
  return [`### 步骤 ${index + 1}：${escapeMarkdownInline(step.action)}`, lines.join('\n')].join('\n\n')
}

function renderGapsAndTodos(gaps: readonly string[], todos: readonly string[]): string[] {
  const blocks: string[] = ['## 缺口与未决事项']
  blocks.push(
    gaps.length > 0 ? gaps.map(gap => `- ${escapeMarkdownInline(gap)}`).join('\n') : '无已登记缺口。',
  )
  blocks.push('## 待办事项')
  blocks.push(
    todos.length > 0 ? todos.map(todo => `- [ ] ${escapeMarkdownInline(todo)}`).join('\n') : '无待办事项。',
  )
  return blocks
}

export const renderProcess: RenderProcess = (snapshot: ProcessSnapshot): string => {
  assertValidSnapshot(snapshot)

  if (snapshot.scope === 'record') {
    const blocks: string[] = [
      `# ${escapeMarkdownInline(snapshot.title)}`,
      [
        '- **导出范围**：单条记录过程快照',
        `- **记录编号**：${escapeMarkdownInline(snapshot.record.code)}（固定版本 v${snapshot.record.version}）`,
        `- **数据截至时间（UTC）**：${snapshot.asOf}`,
        `- **去重独立运行数**：${snapshot.distinctRunCount}（按原运行去重）`,
        `- **离线可读说明**：${OFFLINE_NOTICE}`,
      ].join('\n'),
      '## 记录与固定版本明细',
      renderRecordDetail(snapshot.record),
      ...renderGapsAndTodos(snapshot.gaps, snapshot.todos),
    ]
    return blocks.join('\n\n') + '\n'
  }

  const blocks: string[] = [
    `# ${escapeMarkdownInline(snapshot.title)}`,
    [
      '- **导出范围**：工作流过程快照',
      `- **工作流编号**：${escapeMarkdownInline(snapshot.code)}（固定版本 v${snapshot.version}）`,
      `- **数据截至时间（UTC）**：${snapshot.asOf}`,
      `- **去重独立运行数**：${snapshot.distinctRunCount}（按原运行去重；步骤重排或多次引用同一记录不增加运行次数）`,
      '- **方法模板**：未绑定方法模板（仅呈现本次实际过程）',
      `- **离线可读说明**：${OFFLINE_NOTICE}`,
      `- **研究问题**：${escapeMarkdownInline(snapshot.question)}`,
    ].join('\n'),
    '## 执行步骤（按快照展示顺序）',
  ]

  if (snapshot.steps.length === 0) {
    blocks.push('暂无已记录步骤。')
  } else {
    for (let i = 0; i < snapshot.steps.length; i++) {
      const step = snapshot.steps[i]
      if (step) blocks.push(renderStep(step, i))
    }
  }

  blocks.push('## 关联记录与固定版本明细')
  if (snapshot.records.length === 0) {
    blocks.push('暂无关联记录。')
  } else {
    for (const record of snapshot.records) {
      blocks.push(renderRecordDetail(record))
    }
  }

  blocks.push(...renderGapsAndTodos(snapshot.gaps, snapshot.todos))
  return blocks.join('\n\n') + '\n'
}
