import assert from 'node:assert/strict'
import type { CsvTable } from '../../contracts/csv.ts'
import type { HandoffInput } from '../../contracts/handoff-input.ts'

const headers = [
  '行类型', '工作流', '工作流版本', '数据截止 UTC', '运行编号', '记录编号', '记录版本', '发生日期与时间',
  '步骤', '名称或行动', '步骤条件（原文含单位）', '判断', '原因', '原文或产出', '测量编号', '采用分析编号',
  '采用分析版本', '读数名称', '读数时点', '状态', '读数数值', '读数单位', '原始表达', '来源与版本',
] as const
type Column = typeof headers[number]
type Cell = string | number | null
const numeric = new Set<Column>(['工作流版本', '记录版本', '步骤', '采用分析版本', '读数数值'])

function citations(refs: { code: string, version: number }[]) {
  return refs.map(ref => ref.code + ' 第 ' + ref.version + ' 版').join('、') || null
}

function quote(cell: Cell) {
  if (cell === null) return ''
  if (typeof cell === 'number') return String(cell)
  // This exercise uses plain prose. Guarded text has separate G32 cases.
  return '"' + cell.replaceAll('"', '""') + '"'
}

// Input comes solely from the coordinator's fixture and fixed version pins.
// A return uses its own citations, but keeps the parent record's version and run.
export function blindCsv(input: HandoffInput): { csv: CsvTable, text: string } {
  const { process: flow, runs } = input
  assert.equal(runs.length, 3)
  assert.equal(flow.records.length, 3)
  assert.equal(flow.steps.length, 2)
  assert.equal(input.measurements.length + input.analyses.length + (input.fields?.length ?? 0), 0)
  const rows: Cell[][] = []
  function add(kind: '运行' | '记录' | '回传' | '步骤', cells: Partial<Record<Column, Cell>>) {
    const row = { ...cells, 行类型: kind, 工作流: flow.code, 工作流版本: flow.version, '数据截止 UTC': flow.asOf }
    rows.push(headers.map(header => row[header] ?? null))
  }

  const runByRecord = new Map<string, string>()
  for (const run of runs) {
    assert.equal(run.records.length, 1)
    const record = run.records[0]!
    runByRecord.set(record, run.code)
    add('运行', { 运行编号: run.code, 记录编号: record })
  }
  assert.equal(runByRecord.size, 3)
  function runOf(code: string) {
    const run = runByRecord.get(code)
    assert(run, 'Expected an independent run for every experiment')
    return run
  }

  for (const record of flow.records) {
    assert.equal(record.kind, 'experiment')
    assert.equal(record.execution, 'ended')
    assert.equal(record.occurred.precision, 'day')
    const parent = { 运行编号: runOf(record.code), 记录编号: record.code, 记录版本: record.version }
    add('记录', {
      ...parent, 发生日期与时间: record.occurred.localDate, 名称或行动: '实验', 状态: '已结束',
      原文或产出: record.body, 来源与版本: citations(record.evidence),
    })
    for (const event of record.events) {
      if (event.kind !== 'return') continue
      assert.equal(event.occurred.precision, 'day')
      add('回传', {
        ...parent, 发生日期与时间: event.occurred.localDate, 原文或产出: event.body,
        来源与版本: citations(event.evidence),
      })
    }
  }
  assert.equal(rows.length, 7, 'Expected three runs, three experiments and one return')

  for (const [i, step] of flow.steps.entries()) {
    assert.equal(step.state, 'done')
    add('步骤', {
      步骤: i + 1, 运行编号: step.records.map(runOf).join('、'), 记录编号: step.records.join('、'),
      名称或行动: step.action, 判断: step.decision ?? null, 原因: step.reason ?? null, 状态: '已完成',
    })
  }

  const csv: CsvTable = {
    columns: headers.map(header => ({ header, kind: numeric.has(header) ? 'number' : 'text' })),
    rows,
  }
  const text = [headers, ...rows].map(row => row.map(quote).join(',')).join('\r\n')
  return { csv, text }
}
