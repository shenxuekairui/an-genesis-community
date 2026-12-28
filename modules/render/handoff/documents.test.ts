import { expect, test, vi } from 'vitest'
import type { CsvTable } from '../../../contracts/csv.ts'
import { handoffDocuments, type HandoffInput } from '../../../contracts/handoff-input.ts'
import { buildHandoffArchive } from '../../../server/src/exports/handoff/index.ts'
import { Audit } from '../../../tests/inspect/handoff/audit.ts'
import { checkCsv } from '../../../tests/inspect/handoff/csv.ts'
import { inspectHandoffZip } from '../../../tests/inspect/handoff/index.ts'
import { bait, old, sample } from '../../../tests/scenarios/d/inspect/example.ts'
import { parseTable } from '../../ingest/index.ts'
import { renderHandoffDocuments } from './documents.ts'
import { renderHandoff } from './index.ts'

const snapshotId = 'synthetic-24'
const asOf = '2026-12-24T03:00:00Z'
const generatedAt = '2026-12-24T03:01:00Z'
const day = (localDate: string) => ({ precision: 'day' as const, localDate })
const method = (): NonNullable<HandoffInput['method']> => ({
  scope: 'method', execution: 'planned', title: '空白对照方法', version: 4,
  steps: [{ action: '核对条件', optional: false, dependsOn: [], inputs: ['样品'], outputs: ['登记表'],
    fields: [{ label: '校正量', unit: 'mV', proposed: { role: 'planned', value: 0 } }] }],
})

function series(): HandoffInput {
  const records: HandoffInput['process']['records'] = ['A', 'B', 'C'].map((group, i) => ({
    code: 'E-0' + (17 + i), kind: 'experiment', version: i + 1, execution: 'ended',
    body: group + ' 组 · pH ' + ['1.5', '2.5', '4.2'][i], occurred: day('2026-12-22'),
    sections: { observation: i === 1 ? '中途观察到气泡' : '' }, events: [],
    evidence: [{ code: 'S-2', version: 2, status: 'text', excerpt: 'S2 纸本 −1.40 V' }],
  }))
  const b = records[1]!
  b.evidence.push({ code: 'S-4', version: 1, status: 'text', excerpt: 'S4 讨论节选 −1.50 V' },
    { code: 'S-5', version: 3, status: 'text', excerpt: 'S5 复核运行日志 −1.40 V' })
  const f1 = { code: 'S-91', version: 2 }, f2 = { code: 'S-54', version: 1 }
  b.events.push({ kind: 'return', occurred: day('2026-12-23'), body: 'L-18 已收数据，待定量',
    evidence: [{ ...f1, status: 'external', location: 'F1 · fid 原始信号' },
      { ...f2, status: 'external', location: 'F2 · acqus 采集参数' }] })
  return {
    format: 'an-genesis-handoff-input', version: 1, method: method(),
    process: { scope: 'workflow', code: 'WF-8', version: 7, title: '三组电解', question: '条件是否一致？',
      asOf, distinctRunCount: 3, records, gaps: ['无已确认产率'], todos: ['核对搅拌条件'],
      steps: [
        { action: '电解', state: 'done', records: records.map(r => r.code), parameters: '3 h，参比 Ag/AgCl' },
        { action: '核对 B 组', state: 'done', records: [b.code], decision: 'D1 采用 −1.40 V',
          reason: '纸本和运行日志一致，保留讨论中的另一说法' },
        { action: '再次核对', state: 'planned', records: [] },
      ] },
    graph: [{ dependsOn: [] }, { dependsOn: [1] }, { dependsOn: [1], retryOf: 2, optional: true }],
    runs: records.map((r, i) => ({ code: 'R-' + (i + 1), records: [r.code] })),
    measurements: [{ code: 'M-3', label: '核磁', record: b.code, run: 'R-2',
      readings: [{ label: '产率', status: 'received' }], sources: [f1, f2] }],
    analyses: [],
    sources: [{ ...f2, kind: 'external' }, { code: 'S-2', version: 2, kind: 'text' },
      { ...f1, kind: 'external' }, { code: 'S-4', version: 1, kind: 'text' }, { code: 'S-5', version: 3, kind: 'text' }],
  }
}

function read(csv: string) {
  const audit = new Audit([])
  checkCsv(audit, csv)
  expect(audit.issues).toEqual([])
  const table = parseTable(csv, 'csv')
  expect(table.issues.filter(issue => issue.severity === 'error')).toEqual([])
  return table.rows.map(row => Object.fromEntries(row.map((cell, i) => [table.columns[i]!.text, cell.text])))
}

function withFields(): HandoffInput {
  const refs = [{ code: 'S-01', version: 2 }, { code: 'S-02', version: 2 }, { code: 'S-03', version: 2 }] as const
  const occurred = day('2026-12-22')
  const [paper, note, log] = refs
  const event = { code: 'S-04', version: 1 }
  return {
    format: 'an-genesis-handoff-input', version: 1, method: method(),
    process: {
      scope: 'workflow', code: 'W-01', version: 2, title: '核对过程', question: '条件是否一致？',
      asOf, distinctRunCount: 1, gaps: [], todos: [],
      steps: [{ action: '核对', state: 'done', records: ['R-01'] }],
      records: [{
        code: 'R-01', version: 5, kind: 'experiment', execution: 'ended', occurred, sections: {}, body: '合成记录',
        evidence: [
          { ...paper, status: 'text', location: '码点 [0, 2)', excerpt: '纸本' },
          { ...note, status: 'text', location: '码点 [3, 5)', excerpt: '讨论' },
          { ...log, status: 'text' },
          { ...log, status: 'text', location: '码点 [1, 3)', excerpt: '日志' },
        ],
        events: [{ kind: 'return', occurred, body: '回传', evidence: [{ ...event, status: 'external' }] }],
      }],
    },
    sources: [...refs.map(ref => ({ ...ref, kind: 'text' as const })), { ...event, kind: 'external' }],
    runs: [{ code: 'U-01', records: ['R-01'] }], measurements: [], analyses: [],
    fields: [
      { record: 'R-01', version: 5, role: 'actual', status: 'confirmed', unit: 'V', detection: 'quantified',
        sources: [{ ...paper, position: 1 }, { ...note, position: 2 }, { ...log, position: 4 }],
        judgment: 'uphold', quantity: { raw: '-1.400', reference: 'Ag/AgCl' } },
      { record: 'R-01', version: 5, role: 'result', status: 'confirmed', unit: '%', detection: 'below_loq', sources: [] },
    ],
  }
}

test('AC29 only selected fields add ordered judgments to the three execution formats, never the template', () => {
  const input = withFields()
  const before = structuredClone(input)
  const plain = structuredClone(input)
  delete plain.fields
  const legacy = renderHandoff(plain)
  const plan = renderHandoff(input)
  expect(JSON.parse(legacy.workflowJson)).not.toHaveProperty('fields')
  expect(plan.workflowJson).toBe(JSON.stringify({ ...JSON.parse(legacy.workflowJson), fields: input.fields }, null, 2) + '\n')
  expect(plan.manifestDraft).toEqual(legacy.manifestDraft)
  expect(plan.paths).toEqual(legacy.paths)

  const original = renderHandoffDocuments(plain)
  const docs = renderHandoffDocuments(input)
  expect(docs['template.md']).toBe(original['template.md'])
  expect(docs['README.md']).toBe(original['README.md'])
  expect(Object.values(original).join('')).not.toMatch(/字段与判断|记录依据|原始表达 -1\.400|维持原值/)
  const refs = 'S-01 第 2 版（记录依据 1）、S-02 第 2 版（记录依据 2）、S-03 第 2 版（记录依据 4）'
  const rows = [
    '- 字段 1 · R-01 第 5 版 · 实测 · 已确认 · 已定量 · 维持原值 · 单位 V · 原始表达 -1.400 · 参比 Ag/AgCl · 依据 ' + refs,
    '- 字段 2 · R-01 第 5 版 · 结果 · 已确认 · 低于定量限 · 单位 % · 依据 无',
  ]
  for (const doc of [docs['run.md'], docs['sources.md']]) {
    expect(doc.match(/^## 字段与判断$/gm)).toHaveLength(1)
    expect(doc.split('\n').filter(line => line.startsWith('- 字段 '))).toEqual(rows)
  }
  expect(docs['sources.md']).toContain('- 记录 R-01 第 5 版 · 记录依据 3\n- 记录 R-01 第 5 版 · 记录依据 4 · 码点')
  expect(docs['sources.md']).toContain('- R-01 第 5 版 · 事件 1 回传\n')
  expect(docs['runs.csv'].startsWith(original['runs.csv'] + '\r\n')).toBe(true)
  const table = read(docs['runs.csv'])
  expect(table.filter(row => row.行类型 === '运行')).toHaveLength(1)
  expect(table.filter(row => row.行类型 === '回传')).toHaveLength(1)
  const base = { 行类型: '字段', 记录编号: 'R-01', 记录版本: '5', 工作流版本: '2', 运行编号: '', 读数数值: '', 原因: '' }
  expect(table.slice(-2)).toMatchObject([
    { ...base, 名称或行动: '字段 1 · 实测', 判断: '维持原值', 原文或产出: '参比 Ag/AgCl',
      状态: '已确认 · 已定量', 读数单位: 'V', 原始表达: "'-1.400", 来源与版本: refs },
    { ...base, 名称或行动: '字段 2 · 结果', 判断: '', 原文或产出: '',
      状态: '已确认 · 低于定量限', 读数单位: '%', 原始表达: '', 来源与版本: '' },
  ])
  expect(input).toStrictEqual(before)
})

test('AC29 disputes, reversals and withheld quantities never imply a public value', () => {
  for (const [judgment, status, decision] of [
    ['dispute', 'disputed', '标记争议'], ['uphold', 'confirmed', '维持原值'],
    ['undo-dispute', 'confirmed', '已撤销标记争议'], ['undo-uphold', 'disputed', '已撤销维持原值'],
  ] as const) {
    const input = withFields()
    const field = input.fields![0]!
    field.judgment = judgment
    field.status = status
    delete field.quantity
    delete field.detection
    const state = status === 'confirmed' ? '已确认' : '有争议'
    const docs = renderHandoffDocuments(input)
    for (const doc of [docs['run.md'], docs['sources.md']]) {
      expect(doc).toContain('实测 · ' + state + ' · ' + decision + ' · 单位 V · 依据 ')
      expect(doc).not.toMatch(/原始表达|Ag\/AgCl|-1\.400/)
    }
    expect(read(docs['runs.csv']).find(row => row.名称或行动 === '字段 1 · 实测'))
      .toMatchObject({ 状态: state, 判断: decision, 原始表达: '', 读数数值: '', 原文或产出: '' })
    expect(JSON.parse(renderHandoff(input).workflowJson).fields[0]).not.toHaveProperty('quantity')
  }
})

test('AC29 blocks private field metadata and an event substituted for a record citation before rendering', () => {
  const input = withFields()
  const field = input.fields![0]!
  for (const extra of [{ reason: bait }, { fieldVersionId: bait }, { version: 4 },
    { sources: [...field.sources.slice(0, 2), { code: 'S-03', version: 2, position: 3 }] },
    { sources: [{ code: 'S-04', version: 1, position: 1 }, ...field.sources.slice(1)] }]) {
    const changed = { ...input, fields: [{ ...field, ...extra }] }
    expect(() => renderHandoff(changed)).toThrow(/^INVALID_HANDOFF_INPUT$/)
    expect(() => renderHandoffDocuments(changed)).toThrow(/^INVALID_HANDOFF_INPUT$/)
  }
})

test('AC29 keeps D1 and all three sources, one return and three runs without synthesizing file aliases', async () => {
  const input = series()
  const before = structuredClone(input)
  const documents = renderHandoffDocuments(input)
  expect(input).toStrictEqual(before)
  expect(documents).toStrictEqual(renderHandoffDocuments(before))
  expect(Object.keys(documents)).toEqual(handoffDocuments.slice(0, 5))
  const { 'run.md': run, 'sources.md': sources, 'template.md': template, 'README.md': guide } = documents
  for (const text of [guide, run, sources]) expect(text).toContain('WF-8 第 7 版 · 数据截至 ' + asOf)
  expect(guide).toContain('3 次独立运行和 1 次回传')
  expect(guide).toContain('已附 0 件，缺失 0 件，未选 0 件。另有 2 处仅引用')
  for (const text of ['A 组 · pH 1.5', 'B 组 · pH 2.5', 'C 组 · pH 4.2', '3 h，参比 Ag/AgCl',
    'E-018 第 2 版', 'D1 采用 −1.40 V', '纸本和运行日志一致', '前置步骤　1', '重做自步骤 2',
    '回传 · 2026-12-23', 'L-18 已收数据，待定量', '无已确认产率', '核对搅拌条件']) expect(run).toContain(text)
  expect(sources).toMatch(/S-54 第 1 版\n\n仅引用外部位置，未附原件。请回原设备核对。[^#]+F2 · acqus/)
  expect(sources).toMatch(/S-91 第 2 版\n\n仅引用外部位置，未附原件。请回原设备核对。[^#]+F1 · fid/)
  for (const ref of before.process.records[1]!.evidence) expect(sources).toContain(ref.excerpt!)
  expect(sources).not.toContain('files/')
  expect(template).toContain('未执行')
  expect(template).toContain('拟定条件（planned）：0 mV')
  expect(template).not.toMatch(/E-018|D1|L-18|S-4|Ag\/AgCl|2026-|运行日志|三组电解/)
  const rows = read(documents['runs.csv'])
  expect(rows.filter(r => r.行类型 === '运行').map(r => r.运行编号)).toEqual(['R-1', 'R-2', 'R-3'])
  expect(rows.filter(r => r.行类型 === '回传')).toMatchObject([{ 运行编号: 'R-2', 记录版本: '2', 发生日期与时间: '2026-12-23' }])
  expect(rows.find(r => r.步骤 === '2')).toMatchObject({ 运行编号: 'R-2', 判断: 'D1 采用 −1.40 V',
    原因: before.process.steps[1]!.reason })
  expect(rows.find(r => r.测量编号 === 'M-3')).toMatchObject({ 读数数值: '', 状态: '已收数据待分析' })
  const readAttachment = vi.fn(() => new Uint8Array())
  const archive = await buildHandoffArchive({ input, documents, generatedAt, snapshotId, readAttachment })
  expect(readAttachment).not.toHaveBeenCalled()
  expect(inspectHandoffZip(archive.zip, { input, generatedAt, snapshotId, forbidden: [bait],
    templateForbidden: ['E-018', 'L-18', 'D1'] })).toMatchObject({ ok: true, fullyVerified: false, issues: [],
    external: [{ code: 'S-54', version: 1 }, { code: 'S-91', version: 2 }] })
})

test('AC30 confirms each slot independently of its name, original evidence status and other source versions', async () => {
  const { expected: { input }, files } = sample()
  input.process.records[0]!.evidence.push({ code: 'S-4', version: 3, status: 'unselected' },
    { code: 'S-4', version: 1, status: 'missing' })
  input.sources.push({ code: 'S-4', version: 1, kind: 'managed', files: [{ name: 'fid', status: 'unselected' }] })
  const documents = renderHandoffDocuments(input)
  expect(documents['README.md']).toContain('已附 1 件，缺失 1 件，未选 2 件')
  expect(documents['template.md']).toContain('未提供')
  expect(documents['template.md']).not.toContain(old)
  expect(documents['run.md']).not.toMatch(/未选择随附|原件缺失/)
  const sources = documents['sources.md']
  expect(sources).toContain('槽 1 · fid · 缺失')
  expect(sources).toContain('槽 2 · fid · 已附 · files/000001.bin · 7 字节 · SHA-256')
  expect(sources).toContain('槽 3 · fid · 未选择')
  expect(sources).toContain('## S-4 第 1 版\n\n- 槽 1 · fid · 未选择')
  expect(sources.match(/files\//g)).toHaveLength(1)
  const readAttachment = vi.fn(({ path }: { path: string }) => files.get(path)!)
  const { zip } = await buildHandoffArchive({ input, documents, generatedAt, snapshotId, readAttachment })
  expect(readAttachment).toHaveBeenCalledTimes(1)
  expect(readAttachment.mock.calls[0]![0]).toMatchObject({ code: 'S-4', version: 3, slot: 2 })
  expect(inspectHandoffZip(zip, { input, generatedAt, snapshotId, forbidden: [bait], templateForbidden: [old] }))
    .toMatchObject({ ok: true, fullyVerified: false, issues: [],
      missing: [{ code: 'S-4', version: 3, slot: 1 }],
      unselected: [{ code: 'S-4', version: 3, slot: 3 }, { code: 'S-4', version: 1, slot: 1 }] })
})

test('never carries excluded discussion or old execution text across independent projections', () => {
  const original = series()
  const expanded = structuredClone(original)
  expanded.process.records.push({ code: 'R-88', version: 1, execution: 'draft', kind: 'discussion',
    body: bait, occurred: day('2026-12-22'), evidence: [], events: [], sections: {} })
  expanded.process.steps[1]!.records.push('R-88')
  const first = renderHandoffDocuments(expanded)
  expect(first['run.md']).toContain(bait)
  const clean = renderHandoffDocuments(original)
  expect(Object.values(clean).join('')).not.toContain(bait)
  expect(first['template.md']).toBe(clean['template.md'])
  original.process.steps[1]!.reason = '另一个修订'
  expect(clean['run.md']).not.toContain('另一个修订')
  expect(renderHandoffDocuments(original)['run.md']).toContain('另一个修订')
})

test('only the selected revision feeds analysis rows, no implicit latest and no duplicate runs', () => {
  const { expected: { input } } = sample()
  const latest = input.analyses[1]!
  latest.readings = [{ status: 'quantified', label: '重算', raw: '42.10', unit: 'mM' }]
  const first = renderHandoffDocuments(input)
  expect(first['run.md']).toContain('A-1 第 1 版 · 本次采用')
  expect(first['run.md']).toContain('A-1 第 2 版 · 未采用')
  expect(first['run.md']).toContain('42.10 mM')
  expect(first['runs.csv']).not.toContain('42.10')
  const rows = read(first['runs.csv'])
  expect(rows.filter(row => row.行类型 === '运行')).toHaveLength(1)
  expect(rows.filter(row => row.行类型 === '分析')).toMatchObject([
    { 采用分析版本: '1', 读数数值: '0', 原始表达: '0.00', 读数单位: 'mM' },
  ])
  input.analyses[0]!.selected = false
  expect(read(renderHandoffDocuments(input)['runs.csv']).some(row => row.行类型 === '分析')).toBe(false)
  latest.selected = true
  expect(read(renderHandoffDocuments(input)['runs.csv']).find(row => row.行类型 === '分析'))
    .toMatchObject({ 采用分析版本: '2', 读数数值: '42.1', 原始表达: '42.10' })
})

test('standalone measurements keep precision, missing states and formula protection without a fictitious run', () => {
  const { expected: { input } } = sample(true)
  input.process.records[0]!.kind = 'observation'
  input.process.distinctRunCount = 0
  input.runs = []
  input.analyses = []
  const m = input.measurements[0]!
  delete m.run
  m.label = '　＝IF(1,"甲","乙")\r\n🧪'
  m.readings = [
    ...['−1.40', '-0.0200', '+0.000002', '9007199254740993', '1e-500', '1e309'].map(raw =>
      ({ label: '电位', raw, unit: 'V', status: 'quantified' as const, timepoint: '3 h' })),
    { label: '浓度', status: 'below_loq' }, { label: '浓度', status: 'not_detected' },
  ]
  const documents = renderHandoffDocuments(input)
  expect(documents['run.md']).toContain('独立测量，未关联运行')
  expect(documents['run.md']).toContain('日期待补')
  const rows = read(documents['runs.csv'])
  expect(rows.every(r => r.运行编号 === '')).toBe(true)
  const measured = rows.filter(r => r.行类型 === '测量')
  expect(measured[0]).toMatchObject({ 名称或行动: "'" + m.label, 读数时点: '3 h' })
  expect(measured.map(r => r.读数数值)).toEqual(['-1.4', '-0.02', '0.000002', '', '', '', '', ''])
  expect(measured.map(r => r.原始表达)).toEqual(['−1.40', "'-0.0200", "'+0.000002", '9007199254740993', '1e-500', '1e309', '', ''])
  expect(measured.slice(-2).map(r => r.状态)).toEqual(['低于定量限', '未检出'])
  expect(documents['runs.csv']).toContain(',-1.4,')
})

test('Markdown keeps approved prose inert in the guide, graph, record, source and analysis', () => {
  const { expected: { input } } = sample()
  const unsafe = '<img src=x> ![x](https://example.invalid) www.example.invalid mailto:x@y.invalid\n## 越界标题'
  input.process.title = unsafe
  input.graph![0]!.inputs = [unsafe]
  input.process.records[0]!.body = unsafe
  input.process.records[0]!.evidence[0]!.excerpt = unsafe
  input.analyses[0]!.body = unsafe
  const documents = renderHandoffDocuments(input)
  for (const text of [documents['README.md'], documents['run.md'], documents['sources.md']]) {
    expect(text).toContain('&lt;img src=x&gt;')
    expect(text).not.toMatch(/<img|!\[|\]\(|https?:\/\/|www\.|mailto:|x@y|^## 越界标题/m)
  }
})

test.each(['E-018', '实测值 38.5 mV', 'NMR_L18/1/fid'])('a method containing %s blocks all five documents', leaked => {
  const input = series()
  input.method!.steps[0]!.outputs.push(leaked)
  expect(() => renderHandoffDocuments(input)).toThrow(/^INVALID_HANDOFF_INPUT$/)
})

test('ambiguous selections, unapproved fields and read hooks fail before emitting text', () => {
  const { expected: { input } } = sample()
  input.analyses[1]!.selected = true
  expect(() => renderHandoffDocuments(input)).toThrow(/^INVALID_HANDOFF_INPUT$/)
  input.analyses[1]!.selected = false
  Object.assign(input.sources[0]!, { privateDiscussion: bait })
  expect(() => renderHandoffDocuments(input)).toThrow(/^INVALID_HANDOFF_INPUT$/)
  const other = series()
  const hidden = vi.fn(() => bait)
  Object.defineProperty(other.process, 'title', { get: hidden, enumerable: true })
  expect(() => renderHandoffDocuments(other)).toThrow(/^INVALID_HANDOFF_INPUT$/)
  expect(hidden).not.toHaveBeenCalled()
})

test('G33 compares a plan-only ZIP with five independent texts and a typed row, even after rehashing a bad document', async () => {
  const input: HandoffInput = {
    format: 'an-genesis-handoff-input', version: 1, runs: [], measurements: [], analyses: [], sources: [],
    process: { scope: 'workflow', code: 'WF-1', version: 3, title: '复核计划', question: '是否复测？', asOf,
      records: [], gaps: [], todos: [], distinctRunCount: 0, steps: [{ action: '复核', state: 'planned', records: [] }] },
  }
  const headers = [
    '行类型', '工作流', '工作流版本', '数据截止 UTC', '运行编号', '记录编号', '记录版本', '发生日期与时间',
    '步骤', '名称或行动', '步骤条件（原文含单位）', '判断', '原因', '原文或产出', '测量编号', '采用分析编号',
    '采用分析版本', '读数名称', '读数时点', '状态', '读数数值', '读数单位', '原始表达', '来源与版本',
  ]
  const csv: CsvTable = {
    columns: headers.map((header, index) => ({ header, kind: [2, 6, 8, 16, 20].includes(index) ? 'number' : 'text' })),
    rows: [['步骤', 'WF-1', 3, asOf, null, null, null, null, 1, '复核', null, null, null, null, null,
      null, null, null, null, '待执行', null, null, null, null]],
  }
  // These pins are authored here, never read back from the generated archive.
  const documents = {
    'README.md': '# 交接说明 · 复核计划\n\nWF-1 第 3 版 · 数据截至 2026-12-24T03:00:00Z\n\n研究问题　是否复测？\n\n' +
      '本次范围包括 0 条记录、0 次独立运行和 0 次回传。重复引用、回传和重新分析不增加运行次数。\n\n' +
      '已附 0 件，缺失 0 件，未选 0 件。无外部位置引用。\n\n' +
      '## 离线阅读\n\n用 UTF-8 文本阅读器打开以下文件，无需登录。\n\n' +
      '- run.md 按步骤列出判断、原因与原记录，末尾有 0 项缺口和 0 项待办。\n' +
      '- sources.md 按来源编号、版本和文件槽定位原件，列出获准的摘录与引用位置。\n' +
      '- template.md 注明本次未提供方法模板。\n' +
      '- runs.csv 只按“运行”行计次。其余行列出记录、步骤、回传、测量和采用的分析，每条读数单列。' +
      '缺测或无法无损表示的数值留空，请核对状态、原始表达和单位。\n' +
      '- workflow.json 保留关联与分析版本。manifest.json 列出生成时间、成员路径、字节数和 SHA-256。\n\n' +
      '请保留目录层级，用清单核对附件。原件可能含私人信息，转交前请另行检查。\n',
    'run.md': '# 复核计划\n\nWF-1 第 3 版 · 数据截至 2026-12-24T03:00:00Z\n\n研究问题　是否复测？\n\n' +
      '## 独立运行 · 0 次\n\n本次范围内没有独立运行。\n\n## 步骤与判断\n\n### 步骤 1 · 复核\n\n' +
      '- 待执行 · 无关联记录\n\n## 记录与后续事件\n\n本次范围内没有关联记录。\n\n' +
      '## 缺口与未决事项\n\n暂无登记。\n\n## 待办\n\n暂无登记。\n',
    'template.md': '# 方法模板\n\n本次未提供方法模板。\n',
    'sources.md': '# 来源与原件\n\nWF-1 第 3 版 · 数据截至 2026-12-24T03:00:00Z\n\n' +
      '同名文件请按来源版本和槽号区分。附带情况以本次逐件清单为准。\n\n本次范围内没有登记来源。\n',
    'runs.csv': '"' + headers.join('","') + '"\r\n' +
      ['"步骤"', '"WF-1"', '3', '"2026-12-24T03:00:00Z"', '', '', '', '', '1', '"复核"', '', '', '', '',
        '', '', '', '', '', '"待执行"', '', '', '', ''].join(','),
  }
  const expected = { input, snapshotId, generatedAt, forbidden: [bait], documents, csv }
  const actual = renderHandoffDocuments(input)
  const pack = async (texts: typeof actual) => buildHandoffArchive({
    input, snapshotId, generatedAt, documents: texts, readAttachment: () => { throw Error('NO_FILES') },
  })
  expect(inspectHandoffZip((await pack(actual)).zip, expected)).toMatchObject({ fullyVerified: true, issues: [] })
  const changed = await pack({ ...actual, 'run.md': actual['run.md'].replace('待执行', '已完成') })
  expect(inspectHandoffZip(changed.zip, expected)).toMatchObject({
    fullyVerified: false, issues: [{ code: 'DOCUMENT', at: 'run.md' }],
  })
})
