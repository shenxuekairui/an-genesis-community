import { Check } from '@sinclair/typebox/value'
import { expect } from 'vitest'
import {
  handoffChoices, handoffPreview, handoffResult, type FieldGrant, type HandoffBuildRequest,
  type HandoffPreview, type HandoffResult, type HandoffSelection,
} from '../../contracts/handoff-export.ts'
import { handoffDocuments, type HandoffField, type HandoffInput } from '../../contracts/handoff-input.ts'
import { id } from '../../contracts/identity.ts'
import type { Inventory } from '../../server/src/recovery/recovery-inventory.ts'
import { inspectZip } from '../inspect/handoff/archive.ts'
import { digest } from '../inspect/handoff/audit.ts'
import { inspectHandoffZip } from '../inspect/handoff/index.ts'
import type { Actor } from './batch-fixture.ts'
import { expectedReviewFields } from './handoff-field-proof.ts'

type Send = (method: 'GET' | 'POST', path: string, status: number,
  options?: { actor?: Actor, payload?: object, key?: string | null }) => Promise<{
    headers: Record<string, unknown>, body: string, rawPayload: Buffer, json(): unknown
  }>
type Scenario = 'omitted' | 'summary' | 'quantity' | 'cut' | 'last' | 'restored'
const root = '/handoffs'
// Slot 1 is the private planned field. Filtering the menu must not move
// the actual field into that slot, even after remapping all IDs in K7.
const five: FieldGrant = { record: 'R-01', version: 5, slot: 2, quantity: false }
const six: FieldGrant = { record: 'R-02', version: 6, slot: 2, quantity: false }
const approve = { ...five, quantity: true }
const excludeSources = [{ code: 'S-03', version: 1 }]
const privateDetails = /纸本|讨论摘要|S5 人工复核|撤销本次人工核准|电位|fieldVersionId|revisionId|recordId|sourceId|operationId/

function targetOf(state: Inventory) {
  const { workflowId, version } = state.workflows[0]!.snapshot
  return { workflowId, version }
}

export async function checkFieldMenu(send: Send, state: Inventory, mode: 'live' | 'restored', other: Actor) {
  const target = targetOf(state)
  const { resolved, undone } = expectedReviewFields(mode)
  const { snapshot, committedAt } = state.workflows[0]!
  const reply = await send('POST', root + '/choices', 200, { payload: target, key: null })
  const menu = reply.json()
  if (!Check(handoffChoices, menu)) throw new Error('Invalid handoff field choices')
  expect(menu.workflow).toStrictEqual({ code: snapshot.code, version: 1, asOf: committedAt })
  expect(menu.fields).toStrictEqual([
    { ...resolved, slot: 2, canShareQuantity: mode === 'live' },
    { ...undone, slot: 2, canShareQuantity: false },
  ])
  expect(reply.body).not.toMatch(privateDetails)
  expect(reply.body).not.toMatch(/−1\.[45]0|Ag\/AgCl|核对原始日志|搅拌|workflowId/)
  const denied = await send('POST', root + '/choices', 404, { actor: other, payload: target, key: null })
  expect(denied.json()).toMatchObject({ error: { code: 'NOT_FOUND' } })
  expect(denied.body).not.toMatch(/canShareQuantity|undo-uphold|Ag\/AgCl/)

  const invalid: HandoffSelection[] = mode === 'live' ? [
    { ...target, fields: [{ ...five, version: 6 }] },
    { ...target, fields: [{ ...five, slot: 1 }] },
    { ...target, fields: [five, five] },
    { ...target, fields: [five, approve] },
    { ...target, fields: [{ ...six, quantity: true }] },
    { ...target, fields: [five], excludeSources },
    { ...target, fields: [five], steps: [2] },
    { ...target, fields: [{ ...six, record: 'R-01' }], steps: [2] },
  ] : [{ ...target, fields: [approve] }]
  for (const selection of invalid) {
    const bad = await send('POST', root + '/preview', 400, { payload: { selection }, key: null })
    expect(bad.json()).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    expect(bad.headers['x-handoff-operation']).toBeUndefined()
    expect(bad.body).not.toMatch(privateDetails)
  }
}

function scenario(state: Inventory, name: Scenario): { selection: HandoffSelection, fields?: HandoffField[] } {
  const target = targetOf(state)
  const { resolved, undone, granted, cut } = expectedReviewFields(name === 'restored' ? 'restored' : 'live')
  switch (name) {
    case 'omitted': return { selection: target }
    case 'quantity': return { selection: { ...target, fields: [approve, six] }, fields: [granted, undone] }
    case 'cut': return { selection: { ...target, excludeSources, fields: [six] }, fields: [cut] }
    case 'last': return { selection: { ...target, steps: [2], fields: [six] }, fields: [{ ...undone, record: 'R-01' }] }
    default: return { selection: { ...target, fields: [five, six] }, fields: [resolved, undone] }
  }
}

// Build the offline oracle from the known fixture writes and the committed
// workflow stamp. The two revisions share a run, not two independent runs.
function expectedInput(state: Inventory, name: Scenario, fields?: HandoffField[]): HandoffInput {
  const { committedAt: asOf, snapshot: { code } } = state.workflows[0]!
  const cut = name === 'cut', last = name === 'last', partial = cut || last
  const question = '核对两次人工判断的依据'
  const codes = last ? ['R-01'] : ['R-01', 'R-02']
  const versions = last ? [6] : [5, 6]
  const sources = cut ? ['S-01', 'S-02'] : ['S-01', 'S-02', 'S-03']
  const excerpts = ['−1.40 V', '−1.50 V', '下次计划调整搅拌条件', undefined, '核对原始日志，B 组维持 −1.40 V']
  const refs = ['S-01', 'S-02', 'S-02', 'S-03', 'S-03'].slice(0, cut ? 3 : 5)
  const records: HandoffInput['process']['records'] = versions.map((version, i) => {
    const { sourceRefs } = state.records.revisions[version - 1]!.snapshot
    return {
      code: codes[i]!, version, body: 'B 组合成试验', kind: 'experiment', execution: 'ended',
      occurred: { precision: 'unknown', localDate: null }, events: [], sections: {},
      evidence: refs.map((code, j) => {
        const ref = { code, version: 1, status: 'text' as const }
        const locator = sourceRefs[j]!.locator
        if (j === 3) {
          expect(locator).toBeUndefined()
          return ref
        }
        if (locator?.kind !== 'text') throw new Error('Expected synthetic text citation')
        return { ...ref, location: '码点 [' + locator.start + ', ' + locator.end + ')', excerpt: excerpts[j]! }
      }),
    }
  })
  return {
    format: 'an-genesis-handoff-input', version: 1,
    process: {
      scope: 'workflow', code, version: 1, asOf, distinctRunCount: 1, records, todos: [],
      title: partial ? '工作流选段 ' + code : question, question: partial ? '选段未附完整研究问题' : question,
      gaps: [...(partial ? ['仅列所选范围内的步骤和依据，未列全部依赖与全局说明。'] : []),
        ...codes.map(c => c + ' 发生日期未知')],
      steps: versions.map((v, i) => ({
        action: cut ? '仅展示所选记录' : v === 5 ? '维持原值' : '撤销核准', state: 'done', records: [codes[i]!],
      })),
    },
    runs: [{ code: 'RUN-01', records: codes }], measurements: [], analyses: [],
    sources: sources.map(code => ({ code, version: 1, kind: 'text' })),
    ...(fields && { fields }),
  }
}

type PrintedField = {
  record: string, version: number, status: string, refs: string, judgment?: string, quantity?: boolean
}

// The fixture grants the second slot of each revision. S5 is citation 5,
// not the whole-source link at 4. A cropped package numbers its own rows.
function printedFields(name: Scenario): PrintedField[] {
  const pair = 'S-01 第 1 版（记录依据 1）、S-02 第 1 版（记录依据 2）'
  const confirmed = { record: 'R-01', version: 5, status: '已确认', refs: pair + '、S-03 第 1 版（记录依据 5）' }
  const disputed = { record: 'R-02', version: 6, status: '有争议', refs: pair }
  const upheld = { ...confirmed, judgment: '维持原值' }
  const reversed = { ...disputed, judgment: '已撤销维持原值' }
  switch (name) {
    case 'omitted': return []
    case 'summary': return [upheld, reversed]
    case 'quantity': return [{ ...upheld, quantity: true }, reversed]
    case 'last': return [{ ...reversed, record: 'R-01' }]
    case 'cut': return [disputed]
    case 'restored': return [confirmed, disputed]
  }
}

// Use only the independent fixture expectation. The omitted case retains
// the legacy text, including its unnumbered source links and 24 CSV columns.
function expectedDocuments(name: Scenario, { code, asOf, records, title, question, gaps, steps }: HandoffInput['process']) {
  const stamp = code + ' 第 1 版 · 数据截至 ' + asOf
  const citations = 'S-01 第 1 版、S-02 第 1 版、S-02 第 1 版' + (name === 'cut' ? '' : '、S-03 第 1 版、S-03 第 1 版')
  const pins = records.map(r => r.code + ' 第 ' + r.version + ' 版')
  const runRecords = records.map(r => r.code).join('、')
  const fields = printedFields(name)
  const fieldLines = fields.length ? [
    '## 字段与判断', '', '按本次选定顺序编号。依据序号从 1 起，只计算该版记录自身的依据，不含事件。字段不增加运行次数。', '',
    ...fields.map((f, i) => '- 字段 ' + (i + 1) + ' · ' + f.record + ' 第 ' + f.version + ' 版 · 实测 · ' + f.status +
      (f.judgment ? ' · ' + f.judgment : '') + ' · 单位 V' +
      (f.quantity ? ' · 原始表达 −1.40 · 参比 Ag/AgCl' : '') + ' · 依据 ' + f.refs),
  ] : []
  const sourceLines = ['# 来源与原件', '', stamp, '',
    '同名文件请按来源版本和槽号区分。附带情况以本次逐件清单为准。']
  for (const source of name === 'cut' ? ['S-01', 'S-02'] : ['S-01', 'S-02', 'S-03']) {
    sourceLines.push('', '## ' + source + ' 第 1 版', '', '文字来源，不含原件。', '', '引用位置', '')
    for (const [i, record] of records.entries()) {
      for (const [j, ref] of record.evidence.entries()) {
        if (ref.code !== source) continue
        const position = fields.length ? ' · 记录依据 ' + (j + 1) : ''
        const where = ref.location?.replace('[', '\\[').replace(')', '\\)')
        sourceLines.push('- 记录 ' + pins[i] + position + (where ? ' · ' + where + ' · 摘录　' + ref.excerpt : ''))
      }
    }
  }
  if (fields.length) sourceLines.push('', ...fieldLines)
  type Cells = Record<number, number | string | undefined>
  const line = (kind: string, record: string, cells: Cells) => {
    const values: Cells = { 1: kind, 2: code, 3: 1, 4: asOf, 5: kind === '字段' ? undefined : 'RUN-01', 6: record, ...cells }
    return Array.from({ length: 24 }, (_, i) => {
      const item = values[i + 1]
      return typeof item === 'string' ? '"' + item + '"' : item ?? ''
    }).join(',')
  }
  return {
    'README.md': [
      '# 交接说明 · ' + title, '', stamp, '', '研究问题　' + question, '',
      '本次范围包括 ' + records.length + ' 条记录、1 次独立运行和 0 次回传。重复引用、回传和重新分析不增加运行次数。', '',
      '已附 0 件，缺失 0 件，未选 0 件。无外部位置引用。', '',
      '## 离线阅读', '', '用 UTF-8 文本阅读器打开以下文件，无需登录。', '',
      '- run.md 按步骤列出判断、原因与原记录，末尾有 ' + gaps.length + ' 项缺口和 0 项待办。',
      '- sources.md 按来源编号、版本和文件槽定位原件，列出获准的摘录与引用位置。',
      '- template.md 注明本次未提供方法模板。',
      '- runs.csv 只按“运行”行计次。其余行列出记录、步骤、回传、测量和采用的分析，每条读数单列。' +
        '缺测或无法无损表示的数值留空，请核对状态、原始表达和单位。',
      '- workflow.json 保留关联与分析版本。manifest.json 列出生成时间、成员路径、字节数和 SHA-256。', '',
      '请保留目录层级，用清单核对附件。原件可能含私人信息，转交前请另行检查。', '',
    ].join('\n'),
    'run.md': [
      '# ' + title, '', stamp, '', '研究问题　' + question, '',
      '## 独立运行 · 1 次', '', '- RUN-01 · 记录 ' + runRecords, '',
      '## 步骤与判断', '',
      ...steps.flatMap((step, i) => ['### 步骤 ' + (i + 1) + ' · ' + step.action, '',
        '- 已完成 · 关联记录 ' + step.records[0], '']),
      '## 记录与后续事件', '',
      ...pins.flatMap(pin => ['### ' + pin + ' · 实验', '', '日期待补 · 已结束', '', 'B 组合成试验', '',
        '依据　' + citations + '（详见 sources.md）', '']),
      ...(fields.length ? [...fieldLines, ''] : []),
      '## 缺口与未决事项', '', ...gaps.map(gap => '- ' + gap), '', '## 待办', '', '暂无登记。', '',
    ].join('\n'),
    'sources.md': sourceLines.join('\n') + '\n',
    'template.md': '# 方法模板\n\n本次未提供方法模板。\n',
    'runs.csv': [
      '"行类型","工作流","工作流版本","数据截止 UTC","运行编号","记录编号","记录版本","发生日期与时间","步骤",' +
        '"名称或行动","步骤条件（原文含单位）","判断","原因","原文或产出","测量编号","采用分析编号","采用分析版本",' +
        '"读数名称","读数时点","状态","读数数值","读数单位","原始表达","来源与版本"',
      line('运行', runRecords, {}),
      ...records.map(r => line('记录', r.code,
        { 7: r.version, 8: '日期待补', 10: '实验', 14: 'B 组合成试验', 20: '已结束', 24: citations })),
      ...steps.map((step, i) => line('步骤', step.records[0]!, { 9: i + 1, 10: step.action, 20: '已完成' })),
      ...fields.map((f, i) => line('字段', f.record, {
        7: f.version, 10: '字段 ' + (i + 1) + ' · 实测', 12: f.judgment, 20: f.status, 22: 'V', 24: f.refs,
        ...(f.quantity && { 14: '参比 Ag/AgCl', 23: '−1.40' }),
      })),
    ].join('\r\n'),
  }
}

function checkZip(bytes: Buffer, result: HandoffResult, view: HandoffPreview,
  state: Inventory, name: Scenario, input: HandoffInput, documents: ReturnType<typeof expectedDocuments>) {
  const { snapshotId, generatedAt } = result
  expect(digest(bytes)).toStrictEqual({ bytes: result.bytes, sha256: result.sha256 })
  const forbidden = [
    '纸本', '讨论摘要', 'S5 人工复核', '撤销本次人工核准', '核对 S5 日志', 'fieldVersionId', 'canShareQuantity',
    state.workflows[0]!.snapshot.workflowId, state.records.heads[0]!.recordId,
    ...state.records.revisions.map(row => row.snapshot.revisionId),
    ...state.fields!.map(row => row.snapshot.fieldVersionId),
    ...state.sources.versions.map(row => row.detail.sourceId),
    ...(name === 'quantity' ? [] : ['Ag/AgCl', '"quantity"']),
    ...(name === 'cut' ? ['核对原始日志', '维持原值', '撤销核准', 'undo-uphold', 'S-03'] : []),
    ...(name === 'restored' ? ['"judgment"', 'undo-uphold'] : []),
  ]
  expect(inspectZip(bytes, entries => {
    expect(entries.map(([path]) => path)).toStrictEqual(handoffDocuments)
    const content = entries.filter(([path]) => path !== 'manifest.json')
    expect(content.reduce((total, [, data]) => total + data.byteLength, 0)).toBe(view.bytes)
    const text = new Map(entries.map(([path, data]) => [path, Buffer.from(data).toString('utf8')] as const))
    const json = JSON.parse(text.get('workflow.json')!)
    if (input.fields) {
      expect(json.fields).toStrictEqual(input.fields)
      expect(json.fields).toStrictEqual(view.fields)
    } else expect(json).not.toHaveProperty('fields')
    expect(json.steps).toStrictEqual(input.process.steps.map((step, i) => ({ order: i + 1, ...step })))
    expect(json.decisions).toStrictEqual([])
    for (const [i, step] of input.process.steps.entries()) {
      expect(text.get('run.md')).toContain('### 步骤 ' + (i + 1) + ' · ' + step.action)
      expect(text.get('runs.csv')).toContain('"' + step.action + '"')
    }
    // The source excerpts are separately authorized. They retain the two
    // readings even when no structured quantity or reference was shared.
    expect(text.get('sources.md')).toContain('−1.40 V')
    expect(text.get('sources.md')).toContain('−1.50 V')
    const nonEvidence = ['README.md', 'run.md', 'runs.csv', 'template.md'].map(path => text.get(path)).join('\n')
    expect(nonEvidence).not.toMatch(/[−-]1\.5/)
    if (name !== 'quantity') expect(nonEvidence).not.toMatch(/[−-]1\.4/)
    return true
  })).toBe(true)
  const audit = inspectHandoffZip(bytes, { input, snapshotId, generatedAt, forbidden, documents })
  expect(audit).toMatchObject({ ok: true, issues: [], fullyVerified: true, unpinned: [] })
  if (input.fields) {
    const { fields: _, ...omitted } = input
    const wrong = inspectHandoffZip(bytes, { input: omitted, snapshotId, generatedAt, forbidden, documents })
    expect(wrong.ok).toBe(false)
    expect(wrong.fullyVerified).toBe(false)
    expect(wrong.issues).toContainEqual(expect.objectContaining({ at: expect.stringMatching(/^workflow\.json(?:\/fields)?$/) }))
  }
  if (name === 'quantity') {
    // Same numeric value, different literal precision. The manifest and all
    // structured facts still match. Only the independent CSV text differs.
    const rounded = { ...documents, 'runs.csv': documents['runs.csv'].replace('"−1.40"', '"−1.4"') }
    const wrong = inspectHandoffZip(bytes, { input, snapshotId, generatedAt, forbidden, documents: rounded })
    expect(wrong).toMatchObject({ ok: false, fullyVerified: false, issues: [{ code: 'DOCUMENT', at: 'runs.csv' }] })
  }
}

export async function checkFieldPackage(send: Send, state: Inventory, name: Scenario, other: Actor) {
  const { selection, fields } = scenario(state, name)
  const input = expectedInput(state, name, fields)
  const documents = expectedDocuments(name, input.process)
  if (name === 'omitted') {
    const ordinary = await send('POST', root + '/preview', 200, { payload: { selection }, key: null })
    const summary = ordinary.json()
    if (!Check(handoffPreview, summary)) throw new Error('Invalid default handoff preview')
    expect(summary).not.toHaveProperty('documents')
    expect(summary).not.toHaveProperty('fields')
    expect(ordinary.body).not.toMatch(privateDetails)
    expect(ordinary.body).not.toMatch(/−1\.[45]0|Ag\/AgCl|"quantity"|维持原值|撤销核准|核对原始日志|搅拌/)
  }
  const reply = await send('POST', root + '/preview', 200, { payload: { selection, includeDocuments: true }, key: null })
  const view = reply.json(), key = reply.headers['x-handoff-operation']
  if (!Check(handoffPreview, view) || !Check(id, key)) throw new Error('Invalid field handoff preview')
  expect(view.preview.workflow).toStrictEqual({ code: input.process.code, version: 1, asOf: input.process.asOf })
  expect(view.preview.stepOrders).toStrictEqual(selection.steps ?? [1, 2])
  expect(view.counts).toStrictEqual({ steps: input.process.steps.length, records: input.process.records.length,
    sources: input.sources.length, distinctRuns: 1, events: 0, measurements: 0, analysisVersions: 0, discussions: 0 })
  expect(view.byteScope).toBe('content')
  expect(view.preview.items).toStrictEqual([])
  expect(reply.body).not.toMatch(privateDetails)
  // Use the same independent, fixture-derived oracle as the ZIP audit.
  // Never use a preview to fill in an omitted or cropped part of a package.
  const { documents: actual, ...metadata } = view
  expect(actual).toStrictEqual(documents)
  if (name === 'cut') {
    expect(JSON.stringify(actual)).not.toMatch(/S-03|核对原始日志|维持原值|撤销核准|核对两次人工判断的依据/)
  }
  if (name === 'last') {
    expect(JSON.stringify(actual)).not.toMatch(/R-02|第 5 版|步骤 1 · 维持原值|核对两次人工判断的依据/)
  }
  if (fields) expect(view.fields).toStrictEqual(fields)
  else expect(view).not.toHaveProperty('fields')
  if (name !== 'quantity') {
    // Source excerpts retain their numbers. Neither the field metadata nor
    // the reading files may acquire an unapproved structured quantity.
    expect(JSON.stringify(metadata)).not.toMatch(/−1\.[45]0|Ag\/AgCl|"quantity"/)
    expect(reply.body).not.toMatch(/Ag\/AgCl|"quantity"/)
  }

  const payload: HandoffBuildRequest = {
    selection, selected: [], confirmed: true, preview: view.preview.token, allowMissing: false,
  }
  if (name === 'summary') {
    // A valid additional grant still requires a new preview. The original
    // confirmed payload remains usable with its own operation after refusal.
    const changed = { ...payload, selection: { ...selection, fields: [approve, six] } }
    const stale = await send('POST', root, 409, { key, payload: changed })
    expect(stale.json()).toMatchObject({ error: { code: 'STALE_PREVIEW' } })
  }
  const built = await send('POST', root, 201, { key, payload })
  const result = built.json()
  if (!Check(handoffResult, result)) throw new Error('Invalid handoff receipt')
  expect(result).toMatchObject({ snapshotId: view.snapshotId, generatedAt: view.generatedAt, missing: 0 })
  const path = root + '/' + result.snapshotId + '/download'
  if (name === 'quantity') {
    const denial = await send('GET', path, 404, { actor: other })
    expect(denial.json()).toMatchObject({ error: { code: 'NOT_FOUND' } })
    expect(denial.body).not.toMatch(/Ag\/AgCl|−1\.40|uphold/)
  }
  const file = await send('GET', path, 200)
  expect(file.headers['content-type']).toBe('application/zip')
  expect(Number(file.headers['content-length'])).toBe(result.bytes)
  checkZip(file.rawPayload, result, view, state, name, input, documents)
}
