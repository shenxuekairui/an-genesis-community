import assert from 'node:assert/strict'
import type { HandoffInput } from '../../contracts/handoff-input.ts'

// The operator's independent pins are the only input. The method page is
// fixed before any experiment is entered and contains no execution text.
const template = [
  '# 电解与回传复核', '',
  '> 状态：未执行（仅方法模板）。本模板仅包含已审核的方法结构、通用规则与明确选择的拟定条件，不包含任何历史记录、样品、实测结果、个人标识或附件原件，脱离应用离线可读。',
  '', '- 版本：v1', '- 范围：仅方法模板（scope: method）', '- 执行状态：未执行（planned）', '- 步骤数：2', '',
  '## 方法步骤（按快照展示顺序）', '',
  '### 步骤 1：分组电解（必选步骤）', '',
  '- 前置依赖：无', '- 输入角色：无', '- 产出角色：无', '- 参数与拟定条件：无', '',
  '### 步骤 2：核对设定与回传（必选步骤）', '',
  '- 前置依赖：步骤 1', '- 输入角色：无', '- 产出角色：无', '- 参数与拟定条件：无', '',
].join('\n')

const edition = (pin: { code: string, version: number }) => pin.code + ' 第 ' + pin.version + ' 版'
type Evidence = HandoffInput['process']['records'][number]['evidence']
const references = (items: Evidence) => '依据　' + items.map(edition).join('、') + '（详见 sources.md）'

export function blindDocuments(input: HandoffInput) {
  const { process: flow, method, sources, runs } = input
  const [electrolysis, review] = flow.steps
  // Display numbers follow sorted revision identities. B alone has the
  // second revision, the decision evidence and next day's return.
  const b = flow.records.find(record => record.version === 2)
  const nextDay = b?.events[0]
  assert(flow.version === 2 && flow.records.length === 3 && flow.distinctRunCount === 3 &&
    runs.length === 3 && runs.every(run => run.records.length === 1) && !input.measurements.length &&
    !input.analyses.length && !input.fields?.length && flow.gaps.length === 1 && flow.todos.length === 1)
  assert(b && nextDay?.kind === 'return' && nextDay.occurred.localDate === '2026-12-23' &&
    b.events.length === 1 && b.evidence.length === 6 && nextDay.evidence.length === 2 &&
    flow.records.every(record => record.kind === 'experiment' && record.execution === 'ended' &&
      record.occurred.localDate === '2026-12-22' && (record === b ||
        (record.version === 1 && !record.events.length && !record.evidence.length))))
  assert(electrolysis?.state === 'done' && electrolysis.records.length === 3 &&
    review?.state === 'done' && review.records.length === 1 && review.records[0] === b.code &&
    review.decision && review.reason && flow.steps.length === 2)
  assert(method?.version === 1 && method.title === '电解与回传复核' && method.steps.length === 2 &&
    method.steps[0]?.action === '分组电解' && method.steps[1]?.action === '核对设定与回传' &&
    method.steps.every(step => !step.optional && !step.inputs.length && !step.outputs.length &&
      !step.fields.length && !step.experiment && !step.rule))
  assert.deepEqual(method.steps.map(step => step.dependsOn), [[], [1]])
  assert.deepEqual(input.graph?.map(step => step.dependsOn), [[], [1]])

  const cutoff = edition(flow) + ' · 数据截至 ' + flow.asOf
  const heading = ['', cutoff, '', '研究问题　' + flow.question, '']
  const guide = [
    '# 交接说明 · ' + flow.title, ...heading,
    '本次范围包括 3 条记录、3 次独立运行和 1 次回传。重复引用、回传和重新分析不增加运行次数。', '',
    '已附 1 件，缺失 1 件，未选 1 件。另有 2 处仅引用外部位置，需回原设备核对。', '',
    '## 离线阅读', '', '用 UTF-8 文本阅读器打开以下文件，无需登录。', '',
    '- run.md 按步骤列出判断、原因与原记录，末尾有 1 项缺口和 1 项待办。',
    '- sources.md 按来源编号、版本和文件槽定位原件，列出获准的摘录与引用位置。',
    '- template.md 提供第 1 版空白方法，可据此另拟计划。',
    '- runs.csv 只按“运行”行计次。其余行列出记录、步骤、回传、测量和采用的分析，每条读数单列。' +
      '缺测或无法无损表示的数值留空，请核对状态、原始表达和单位。',
    '- workflow.json 保留关联与分析版本。manifest.json 列出生成时间、成员路径、字节数和 SHA-256。', '',
    '请保留目录层级，用清单核对附件。原件可能含私人信息，转交前请另行检查。', '',
  ]

  const run = [
    '# ' + flow.title, ...heading,
    '## 独立运行 · 3 次', '',
    ...runs.map(row => '- ' + row.code + ' · 记录 ' + row.records[0]), '',
    '## 步骤与判断', '',
    '### 步骤 1 · ' + electrolysis.action, '', '- 已完成 · 关联记录 ' + electrolysis.records.join('、'), '',
    '### 步骤 2 · ' + review.action, '', '- 已完成 · 关联记录 ' + b.code,
    '- 前置步骤　1', '- 判断　' + review.decision, '- 原因　' + review.reason, '',
    '## 记录与后续事件', '',
  ]
  for (const record of flow.records) {
    run.push('### ' + edition(record) + ' · 实验', '', '2026-12-22 · 已结束', '', record.body, '')
    if (record === b) run.push(references(b.evidence), '', '#### 事件 1 · 回传 · 2026-12-23', '',
      nextDay.body, '', references(nextDay.evidence), '')
  }
  run.push('## 缺口与未决事项', '', '- ' + flow.gaps[0], '', '## 待办', '', '- ' + flow.todos[0], '')

  const locations = ['# 来源与原件', '', cutoff, '',
    '同名文件请按来源版本和槽号区分。附带情况以本次逐件清单为准。', '']
  const origin = '- 记录 ' + edition(b)
  assert(sources.length === 6 && sources.filter(item => item.kind === 'text').length === 3 &&
    sources.filter(item => item.kind === 'external').length === 2)
  for (const source of sources) {
    const ref = b.evidence.find(item => edition(item) === edition(source))
    assert(ref)
    locations.push('## ' + edition(source), '')
    if (source.kind === 'text') {
      assert(ref.excerpt && ref.location && /^码点 \[0, \d+\)$/.test(ref.location))
      const where = ref.location.replace('[', '\\[').replace(')', '\\)')
      locations.push('文字来源，不含原件。', '', '引用位置', '',
        origin + ' · ' + where + ' · 摘录　' + ref.excerpt, '')
    } else if (source.kind === 'external') {
      assert(nextDay.evidence.some(item => edition(item) === edition(source)))
      locations.push('仅引用外部位置，未附原件。请回原设备核对。', '', '引用位置', '',
        origin, '- ' + edition(b) + ' · 事件 1 回传', '')
    } else if (source.kind === 'managed') {
      const [lost, file, omitted] = source.files
      assert(source.files.length === 3 && lost?.status === 'missing' && file?.status === 'included' &&
        omitted?.status === 'unselected' && file.path === 'files/000001.bin')
      locations.push('- 槽 1 · ' + lost.name + ' · 缺失，未附原件，待补取',
        '- 槽 2 · ' + file.name + ' · 已附 · files/000001.bin · ' + file.bytes + ' 字节 · SHA-256 ' + file.sha256,
        '- 槽 3 · ' + omitted.name + ' · 未选择，未附原件', '', '引用位置', '', origin, '')
    }
  }
  return {
    'README.md': guide.join('\n'), 'run.md': run.join('\n'), 'template.md': template, 'sources.md': locations.join('\n'),
  }
}
