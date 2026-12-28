import { expect, test } from 'vitest'
import { isProcessSnapshot, type ProcessStep } from '../../../contracts/process.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import type { WorkflowDetail } from '../../../contracts/workflows.ts'
import { projectPinnedWorkflow, projectProcess } from './process-projection.ts'

const id = (n: number) => '00000000-0000-4000-a000-' + String(n).padStart(12, '0')
const asOf = '2024-03-02T00:00:00.000Z'
const single = { scope: 'record' as const, title: '合成记录', asOf }
const steps: ProcessStep[] = [
  { action: '首轮测量', state: 'done', records: ['E-01'] },
  { action: '讨论复测条件', state: 'done', records: ['D-03', 'E-01'] },
  { action: '复测', state: 'done', records: ['E-02'], reason: '检查重复性' },
  { action: '比较两次读数', state: 'planned', records: ['E-02', 'E-01'] },
]
const workflow = {
  scope: 'workflow' as const, title: '合成流程', asOf,
  code: 'WF-01', version: 3, question: '两次读数是否一致？', steps,
}

function records() {
  const base: RecordDetail = {
    recordId: id(3), revisionId: id(13), version: 1,
    createdAt: '2024-02-29T22:00:00.000Z', modifiedAt: '2024-02-29T22:00:00.000Z',
    kind: 'discussion', execution: 'draft', body: '讨论是否复测，发生日期待核实。',
    occurred: { localDate: null, precision: 'unknown' }, sections: {}, events: [],
    sourceRefs: [], relatedIds: [], mergedIds: [], mergedInto: null, filing: 'unfiled',
  }
  const first: RecordDetail = {
    ...base, kind: 'experiment', execution: 'ended', runId: id(21),
    recordId: id(1), revisionId: id(11), version: 2,
    createdAt: '2024-02-29T15:59:30.000Z', modifiedAt: '2024-02-29T16:01:10.000Z',
    body: '  首测 🧪\r\n−1.40 V\n', sections: { observation: '读数稳定' },
    occurred: { localDate: '2024-02-29', localTime: '23:59', zone: 'Asia/Shanghai', precision: 'minute' },
    events: [{
      id: id(31), kind: 'measurement', recordedAt: '2024-02-29T16:01:10.000Z', body: '跨午夜补读',
      occurred: { localDate: '2024-03-01', localTime: '00:01:04', zone: 'Asia/Shanghai', precision: 'second' },
    }],
  }
  const second: RecordDetail = {
    ...base, kind: 'experiment', execution: 'ended', runId: id(22),
    recordId: id(2), revisionId: id(12), version: 3,
    createdAt: '2024-03-01T01:00:00.000Z', modifiedAt: asOf,
    body: '复测 −1.39 V', occurred: { localDate: '2024-03-01', precision: 'day' },
  }
  return new Map<string, RecordDetail>([['D-03', base], ['E-02', second], ['E-01', first]])
}

test('repeated references and reordered steps preserve two runs, pinned text and real local dates', () => {
  const rows = records()
  const before = structuredClone(rows)
  for (const order of [steps, [...steps].reverse()]) {
    const selection = { ...workflow, steps: structuredClone(order) }
    const snapshot = projectProcess(selection, rows, [])
    expect(isProcessSnapshot(snapshot)).toBe(true)
    if (snapshot.scope !== 'workflow') throw new Error('Expected workflow')
    expect(snapshot).toMatchObject({ ...workflow, steps: order, distinctRunCount: 2 })
    expect(snapshot.steps).toEqual(order)
    expect(snapshot.records).toHaveLength(3)
    for (const [code, row] of before) {
      const { version, kind, execution, occurred, body, sections } = row
      const projected = snapshot.records.find(entry => entry.code === code)
      expect(projected).toMatchObject({ version, kind, execution, occurred, body, sections })
      expect(projected?.occurred).toEqual(occurred)
      expect(projected?.events.map(({ kind, occurred, body }) => ({ kind, occurred, body }))).toEqual(
        row.events.map(({ kind, occurred, body }) => ({ kind, occurred, body })),
      )
    }
    expect(rows).toEqual(before)
    expect(selection.steps).toEqual(order)
  }
})

test('a single pinned version may be exactly at cutoff, while a discussion contributes no run', () => {
  const rows = records()
  for (const [code, count] of [['E-02', 1], ['D-03', 0]] as const) {
    const row = rows.get(code)!
    const snapshot = projectProcess(single, new Map([[code, row]]), [])
    expect(isProcessSnapshot(snapshot)).toBe(true)
    expect(snapshot).toMatchObject({
      ...single, distinctRunCount: count, record: { code, version: row.version, occurred: row.occurred, body: row.body },
    })
  }
  expect(() => projectProcess(single, new Map(), [])).toThrow()
  expect(() => projectProcess(single, rows, [])).toThrow()
})

test('selecting a retelling discloses only its chosen text, never its parent ID or range', () => {
  const row = records().get('D-03')!
  const sourceId = id(88)
  const text = '🧪引用原文之外'
  row.sourceRefs = [{ sourceId, version: 1, locator: { kind: 'text', start: 1, end: 3 } }]
  const result = projectProcess(single, new Map([['D-03', row]]), [{
    sourceId, version: 1, parentVersion: null, createdAt: row.createdAt, note: null, files: [],
    source: { kind: 'text', text, derivedFrom: {
      sourceId: id(89), version: 7, locator: { kind: 'text', start: 123, end: 456 },
    } },
  }])
  expect(isProcessSnapshot(result)).toBe(true)
  expect(result).toMatchObject({ record: { evidence: [{ code: 'S-01', version: 1, excerpt: '引用' }] } })
  for (const excluded of [id(88), id(89), '原文之外', 'derivedFrom', '123', '456']) {
    expect(JSON.stringify(result)).not.toContain(excluded)
  }
})

test('rejects invalid calendar dates, inconsistent precision and post-cutoff records or events', () => {
  const first = records().get('E-01')!
  const event = first.events[0]!
  const late = '2024-03-02T00:00:00.001Z'
  const badDate = { localDate: '2023-02-29', precision: 'day' as const }
  const invalid: RecordDetail[] = [
    { ...first, createdAt: late, modifiedAt: late },
    { ...first, modifiedAt: late },
    { ...first, modifiedAt: '2024-02-30T00:00:00.000Z' },
    { ...first, occurred: badDate },
    { ...first, occurred: { ...first.occurred, localTime: '23:59:00' } },
    { ...first, events: [{ ...event, occurred: badDate }] },
    { ...first, events: [{ ...event, recordedAt: late }] },
  ]
  for (const row of invalid) {
    expect(() => projectProcess(single, new Map([['E-01', row]]), [])).toThrow()
  }
  expect(() => projectProcess({ ...workflow, asOf: '2024-02-31T00:00:00Z' }, records(), [])).toThrow()
})

test('neither a forged discussion run nor an ended experiment without a run can affect the count', () => {
  const rows = records()
  const discussion = rows.get('D-03')!
  for (const execution of ['draft', 'ended'] as const) {
    rows.set('D-03', { ...discussion, execution, runId: id(99) })
    expect(() => projectProcess(workflow, rows, [])).toThrow()
  }
  rows.set('D-03', discussion)
  const first = rows.get('E-01')!
  delete first.runId
  expect(() => projectProcess(workflow, rows, [])).toThrow()
})

test('rejects dangling step references, duplicate codes within a step and unselected rows', () => {
  const rows = records()
  for (const records of [['E-01', 'D-99'], ['E-01', 'E-01']]) {
    const extra: ProcessStep = { action: '复核', state: 'planned', records }
    expect(() => projectProcess({ ...workflow, steps: [...steps, extra] }, rows, [])).toThrow()
  }
  const withoutDiscussion = steps.filter(step => !step.records.includes('D-03'))
  expect(() => projectProcess({ ...workflow, steps: withoutDiscussion }, rows, [])).toThrow()
})

test('different records cannot collapse into one run or share a revision or event identity', () => {
  for (const collision of ['run', 'revision', 'event']) {
    const rows = records()
    const first = rows.get('E-01')!
    const second = rows.get('E-02')!
    if (collision === 'run') second.runId = first.runId!
    if (collision === 'revision') second.revisionId = first.revisionId
    if (collision === 'event') second.events = structuredClone(first.events)
    expect(() => projectProcess(workflow, rows, []), collision).toThrow('INVALID_PROCESS_INPUT')
  }
})

test('each event occurs only once and remains immutable in later selected versions', () => {
  const first = records().get('E-01')!
  const event = first.events[0]!
  const later = { ...first, version: 5, revisionId: id(97), modifiedAt: asOf }
  const added = { ...event, id: id(32), body: '次日补注', recordedAt: asOf }
  const view = { ...workflow, steps: [{ ...steps[0]!, records: ['E-01', 'E-05'] }] }
  const exportVersions = (change: Partial<RecordDetail>) => projectProcess(view,
    new Map([['E-05', { ...later, ...change }], ['E-01', first]]), [])
  const good = exportVersions({ events: [event, added] })
  expect(good).toMatchObject({ distinctRunCount: 1, records: [{ version: 5 }, { version: 2 }] })
  for (const events of [[], [event, event], [added, event], [{ ...event, body: '替换原观察' }]]) {
    expect(() => exportVersions({ events })).toThrow('INVALID_PROCESS_INPUT')
  }
  expect(() => exportVersions({ revisionId: first.revisionId })).toThrow('INVALID_PROCESS_INPUT')
  expect(() => exportVersions({ execution: 'running' })).toThrow()
  expect(() => exportVersions({ kind: 'plan' })).toThrow('INVALID_PROCESS_INPUT')
})

test('recorded times must fit the selected revision, independent of the stated observation date', () => {
  const first = records().get('E-01')!
  const event = first.events[0]!
  for (const recordedAt of ['2024-02-29T15:59:29.999999Z', '2024-02-29T16:01:10.000001Z']) {
    const row = { ...first, events: [{ ...event, recordedAt }] }
    expect(() => projectProcess(single, new Map([['E-01', row]]), [])).toThrow('INVALID_PROCESS_INPUT')
  }
})

function pinned() {
  const rows = [...records().values()]
  const ref = ({ recordId, version }: RecordDetail) => ({ recordId, version })
  const [discussion, second, first] = rows.map(ref)
  const flow: WorkflowDetail = {
    workflowId: id(50), code: 'WF-01', version: 4, question: workflow.question, title: workflow.title,
    gaps: ['缺仪器编号'], todos: ['等待返样', '等待返样'],
    steps: [
      { id: id(51), order: 1, action: '初测', state: 'done', recordRefs: [first!, discussion!] },
      { id: id(52), order: 2, action: '复测', state: 'done', recordRefs: [second!, first!], reason: '核对重复性' },
    ],
  }
  return { rows, flow }
}

test('A07 resolves ordered pins by identity, never by row order, and preserves manual follow-up', () => {
  const { rows, flow } = pinned()
  const view = projectPinnedWorkflow(flow, asOf, asOf, rows, [])
  expect(isProcessSnapshot(view)).toBe(true)
  expect(view.distinctRunCount).toBe(2)
  expect(view.steps.map(s => s.records)).toEqual([['R-01', 'R-03'], ['R-02', 'R-01']])
  expect(view.steps[1]?.reason).toBe('核对重复性')
  expect(view.gaps).toEqual(['缺仪器编号', 'R-03 发生日期未知'])
  expect(view.todos).toEqual(['等待返样', '等待返样'])
  expect(JSON.stringify(view)).not.toContain('00000000-0000-4000')
  const reversed = flow.steps.toReversed().map((step, i) => ({ ...step, order: i + 1 }))
  const shifted = projectPinnedWorkflow({ ...flow, steps: reversed }, asOf, asOf, rows.toReversed(), [])
  expect(shifted).toEqual({ ...view, steps: view.steps.toReversed() })
  flow.todos.length = 0
  rows[0]!.body = '新内容'
  expect(view.todos).toHaveLength(2)
  expect(JSON.stringify(view)).not.toContain('新内容')
})

test('A07 refuses missing, duplicated, substituted or extra revisions and an impossible cutoff', () => {
  const { rows, flow } = pinned()
  const latest = { ...rows[0]!, revisionId: id(77), version: 2 }
  for (const input of [rows.slice(1), [...rows, rows[0]!], [latest, ...rows.slice(1)], [...rows, latest]]) {
    expect(() => projectPinnedWorkflow(flow, asOf, asOf, input, [])).toThrow()
  }
  const earlier = '2024-03-01T23:59:59.999999Z'
  expect(() => projectPinnedWorkflow(flow, earlier, asOf, rows, [])).toThrow()
  expect(() => projectPinnedWorkflow(flow, asOf, earlier, rows, [])).toThrow()
  expect(() => projectPinnedWorkflow({ ...flow, steps: flow.steps.toReversed() }, asOf, asOf, rows, [])).toThrow()
  const empty = projectPinnedWorkflow({ ...flow, steps: [] }, asOf, asOf, [], [])
  expect(empty).toMatchObject({ records: [], steps: [], distinctRunCount: 0 })
})
