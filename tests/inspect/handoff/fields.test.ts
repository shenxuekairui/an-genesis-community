import { createHash } from 'node:crypto'
import { expect, test } from 'vitest'
import type { HandoffInput } from '../../../contracts/handoff-input.ts'
import { inspectHandoff, inspectHandoffDraft } from './index.ts'

const encode = (data: unknown) => JSON.stringify(data, null, 2) + '\n'
const asOf = '2026-12-25T10:00:00Z'
const snapshotId = 'approved-review-sample'
const code = 'WF-01'
const refs = 'S-01 第 1 版（记录依据 1）、S-02 第 2 版（记录依据 2）'
const all = refs + '、S-03 第 1 版（记录依据 4）'
const title = '## 字段与判断'
const section = title + '\n\n按本次选定顺序编号。依据序号从 1 起，只计算该版记录自身的依据，不含事件。字段不增加运行次数。\n\n' +
  '- 字段 1 · R-01 第 5 版 · 实测 · 已确认 · 已定量 · 维持原值 · 单位 V · 原始表达 -1.40 · 参比 Ag/AgCl · 依据 ' + all + '\n' +
  '- 字段 2 · R-02 第 6 版 · 实测 · 有争议 · 已撤销维持原值 · 单位 V · 依据 ' + refs + '\n' +
  '- 字段 3 · R-02 第 6 版 · 结果 · 已确认 · 未检出 · 依据 无\n'
const labels = '行类型,工作流,工作流版本,数据截止 UTC,运行编号,记录编号,记录版本,发生日期与时间,步骤,名称或行动,' +
  '步骤条件（原文含单位）,判断,原因,原文或产出,测量编号,采用分析编号,采用分析版本,读数名称,读数时点,状态,读数数值,读数单位,原始表达,来源与版本'

function csv() {
  const row = (cells: Record<number, string | number>) =>
    Array.from({ length: 24 }, (_, i) => Object.hasOwn(cells, i) ? JSON.stringify(cells[i]) : '').join(',') + '\r\n'
  const fixed = { 1: code, 2: 8, 3: asOf }
  return labels.split(',').map(label => '"' + label + '"').join(',') + '\r\n' +
    row({ ...fixed, 0: '运行', 4: 'U-01', 5: 'R-01、R-02' }) +
    row({ ...fixed, 0: '记录', 4: 'U-01', 5: 'R-01', 6: 5 }) +
    row({ ...fixed, 0: '记录', 4: 'U-01', 5: 'R-02', 6: 6 }) +
    row({ ...fixed, 0: '步骤', 8: 1, 9: '核对' }) +
    row({ ...fixed, 0: '字段', 5: 'R-01', 6: 5, 9: '字段 1 · 实测', 11: '维持原值', 13: '参比 Ag/AgCl',
      19: '已确认 · 已定量', 21: 'V', 22: "'-1.40", 23: all }) +
    row({ ...fixed, 0: '字段', 5: 'R-02', 6: 6, 9: '字段 2 · 实测', 11: '已撤销维持原值',
      19: '有争议', 21: 'V', 23: refs }) +
    row({ ...fixed, 0: '字段', 5: 'R-02', 6: 6, 9: '字段 3 · 结果', 19: '已确认 · 未检出' })
}

// Independently prepared public pins and reader-facing texts. No host,
// renderer or supplied archive is used to derive the expected field rows.
function packet() {
  const source = (code: string, version: number) => ({ code, version, kind: 'text' as const })
  const sources = [source('S-01', 1), source('S-02', 2), source('S-03', 1), source('S-04', 1)]
  const evidence = [
    { code: 'S-01', version: 1, status: 'text' as const, location: '码点 [0, 2)', excerpt: '纸本' },
    { code: 'S-02', version: 2, status: 'text' as const, location: '码点 [1, 3)', excerpt: '说明' },
    { code: 'S-03', version: 1, status: 'text' as const },
    { code: 'S-03', version: 1, status: 'text' as const, location: '码点 [2, 4)', excerpt: '复核' },
  ]
  const occurred = { localDate: null, precision: 'unknown' as const }
  const event = { kind: 'note' as const, body: '补记', occurred, evidence: [
    { code: 'S-04', version: 1, status: 'text' as const, location: '码点 [0, 2)', excerpt: '事件' },
  ] }
  const records = ['R-01', 'R-02'].map((code, i) => ({
    code, version: 5 + i, kind: 'experiment' as const, execution: 'ended' as const, occurred,
    body: '核对', sections: {}, evidence, events: i ? [] : [event],
  }))
  const execution = { scope: 'workflow' as const, code, version: 8, question: '是否保留原值',
    title: '交接核对', records, distinctRunCount: 1, gaps: [], todos: [] }
  const step = { action: '核对', state: 'done' as const, records: ['R-01', 'R-02'] }
  const runs = [{ code: 'U-01', records: step.records }]
  const prior = [{ code: 'S-01', version: 1, position: 1 }, { code: 'S-02', version: 2, position: 2 }]
  const fields: NonNullable<HandoffInput['fields']> = [
    { record: 'R-01', version: 5, role: 'actual', status: 'confirmed', detection: 'quantified', judgment: 'uphold',
      unit: 'V', quantity: { raw: '-1.40', reference: 'Ag/AgCl' },
      sources: [...prior, { code: 'S-03', version: 1, position: 4 }] },
    { record: 'R-02', version: 6, role: 'actual', status: 'disputed', unit: 'V', judgment: 'undo-uphold', sources: prior },
    { record: 'R-02', version: 6, role: 'result', status: 'confirmed', detection: 'not_detected', sources: [] },
  ]
  const input: HandoffInput = { format: 'an-genesis-handoff-input', version: 1,
    process: { ...execution, asOf, steps: [step] }, runs, sources, measurements: [], analyses: [], fields }
  const json = structuredClone({ format: 'eln-handoff', formatVersion: 1, asOf, method: null, execution,
    steps: [{ order: 1, ...step }], decisions: [], externalFiles: [], runs, measurements: [], analyses: [], sources, fields })
  const sourcesText = ['## S-01 第 1 版', '## S-02 第 2 版', '## S-03 第 1 版'].map((heading, i) =>
    heading + '\n\n' + ['R-01 第 5 版', 'R-02 第 6 版'].map(record => {
      const pin = '- 记录 ' + record + ' · 记录依据 '
      return pin + ['1 · 码点 \\[0, 2\\) · 摘录　纸本', '2 · 码点 \\[1, 3\\) · 摘录　说明',
        '3\n' + pin + '4 · 码点 \\[2, 4\\) · 摘录　复核'][i] + '\n'
    }).join('')).join('\n') + '\n## S-04 第 1 版\n\n- R-01 第 5 版 · 事件 1 笔记 · 码点 \\[0, 2\\) · 摘录　事件\n'
  const documents = {
    'README.md': '# 说明\n', 'run.md': '## 记录与后续事件\n\n核对\n\n' + section + '\n## 缺口与未决事项\n',
    'template.md': '未提供方法模板。\n', 'sources.md': sourcesText + '\n' + section, 'runs.csv': csv(),
  }
  const files = { ...documents }
  // Calculate a fresh manifest even for incorrect content. A digest mismatch
  // alone would prove nothing about independent document verification.
  function build() {
    const data = new Map<string, Buffer>()
    for (const [path, text] of Object.entries(files)) data.set(path, Buffer.from(text))
    data.set('workflow.json', Buffer.from(encode(json)))
    const entries = [...data].map(([path, bytes]) => ({ path, status: 'included', bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex') }))
    const format = { format: 'eln-handoff-manifest', formatVersion: 1, asOf }
    data.set('manifest.json', Buffer.from(encode({ ...format, snapshotId, generatedAt: asOf, entries })))
    const draft = { paths: [...data.keys()], workflowJson: encode(json), manifestDraft: { ...format,
      entries: entries.map(({ path, status }) => ({ path, status })) } }
    return { data, draft }
  }
  return { input, files, json, draft: () => inspectHandoffDraft(build().draft, input),
    inspect: (full = false) => inspectHandoff(build().data, { snapshotId, input, forbidden: [], ...(full && { documents }) }) }
}

test('verified and reversed editions retain distinct local evidence, protected decimal text and one run', () => {
  const sample = packet()
  expect(sample.draft()).toEqual({ ok: true, issues: [] })
  expect(sample.inspect()).toMatchObject({ ok: true, fullyVerified: false })
  expect(sample.inspect(true)).toMatchObject({ ok: true, fullyVerified: true })
})

test('a matching expectation cannot authorize event evidence, a whole source, repeated positions or an undone value', () => {
  const changes: ((f: NonNullable<HandoffInput['fields']>) => void)[] = [
    f => { f[0]!.version++ },
    f => { f[0]!.sources[0]!.code = 'S-04' },
    f => { f[0]!.sources[2]!.position = 3 },
    f => { f[0]!.sources.push(f[0]!.sources[1]!) },
    f => { f[1]!.status = 'confirmed' },
    f => { f[1]!.quantity = { raw: '-1.40' } },
  ]
  for (const change of changes) {
    const { input, draft } = packet()
    change(input.fields!)
    expect(draft().issues).toContainEqual({ code: 'INVALID_EXPECTATION', at: 'input' })
  }
})

test('the draft and final JSON must match the exact approved fields', () => {
  const changes: ((f: NonNullable<HandoffInput['fields']>) => void)[] = [
    f => { f.pop() }, f => { f.push(f[1]!) }, f => { f[0]!.version++ },
    f => { f[0]!.sources[2]!.position = 3 }, f => { f[1]!.judgment = 'uphold' },
    f => { f[1]!.quantity = { raw: '999.000' } },
  ]
  for (const change of changes) {
    const { draft, json, inspect } = packet()
    change(json.fields)
    expect(draft().ok).toBe(false)
    expect(inspect().ok).toBe(false)
  }
})

test('a confirmed judgment does not itself grant publication of the value or reference', () => {
  const { input, json, inspect } = packet()
  delete input.fields![0]!.quantity
  delete json.fields[0]!.quantity
  const { issues } = inspect()
  for (const at of ['run.md/fields', 'sources.md/fields', 'runs.csv/fields']) {
    expect(issues.some(issue => issue.at.startsWith(at))).toBe(true)
  }
  expect(issues.some(issue => issue.code === 'DIGEST' || issue.at.startsWith('workflow.json'))).toBe(false)
})

test('unpinned Markdown still rejects additional fields, wrong decisions and a different excerpt of the same source', () => {
  for (const path of ['run.md', 'sources.md'] as const) {
    for (const [from, to] of [['已撤销维持原值', '维持原值'], ['-1.40', '-1.4'], ['记录依据 4', '记录依据 3'],
      ['有争议', '有争议 · 原始表达 999.000'], [title, section + title]] as const) {
      const { files, inspect } = packet()
      files[path] = files[path].replace(from, to)
      expect(inspect().ok).toBe(false)
    }
  }
  const { files, inspect } = packet()
  files['sources.md'] = files['sources.md'].replace('2, 4', '1, 3')
  expect(inspect().ok).toBe(false)
})

test('unpinned CSV rejects hidden changes even when all member hashes have been recomputed', () => {
  for (const [from, to] of [['"R-01",5,,,"字段', '"R-01",6,,,"字段'], ['已撤销维持原值', '维持原值'],
    ["'-1.40", "'-1.4"], ['记录依据 4', '记录依据 3'], ['"有争议",,"V",,', '"有争议",,"V","999.000",'],
    ['"有争议",,"V"', '"有争议",0,"V"'], ['"字段 3 · 结果"', '"字段 4 · 结果"']] as const) {
    const { files, inspect } = packet()
    expect(files['runs.csv']).toContain(from)
    files['runs.csv'] = files['runs.csv'].replace(from, to)
    expect(inspect().ok).toBe(false)
  }
})
