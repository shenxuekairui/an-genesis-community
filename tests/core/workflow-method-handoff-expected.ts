import type { HandoffInput } from '../../contracts/handoff-input.ts'

// The operator enters both revisions. No preview, ZIP member or production
// renderer supplies expected text. Only the plan code and commit time vary.
type Method = NonNullable<HandoffInput['method']>
function blank(title: string, version: number, actions: string[]): Method {
  return {
    scope: 'method', execution: 'planned', title, version,
    steps: actions.map(action => ({ action, optional: false, dependsOn: [], inputs: [], outputs: [], fields: [] })),
  }
}

export const v1 = blank('过滤复核法', 1, ['准备滤纸', '检查滤液'])
export const v2 = blank('离心复核法', 2, ['准备离心管', '检查上清液'])
export const planOnly = '本批另备滤纸'
export const title = '过滤复核法 · 新计划'
export const templateText = [
  '# 过滤复核法', '',
  '> 状态：未执行（仅方法模板）。本模板仅包含已审核的方法结构、通用规则与明确选择的拟定条件，不包含任何历史记录、样品、实测结果、个人标识或附件原件，脱离应用离线可读。',
  '', '- 版本：v1', '- 范围：仅方法模板（scope: method）', '- 执行状态：未执行（planned）', '- 步骤数：2', '',
  '## 方法步骤（按快照展示顺序）', '',
  '### 步骤 1：准备滤纸（必选步骤）', '',
  '- 前置依赖：无', '- 输入角色：无', '- 产出角色：无', '- 参数与拟定条件：无', '',
  '### 步骤 2：检查滤液（必选步骤）', '',
  '- 前置依赖：无', '- 输入角色：无', '- 产出角色：无', '- 参数与拟定条件：无', '',
].join('\n')

export function expectedHandoff(code: string, asOf: string) {
  // The plan's own revision is 2. Its first action differs from both methods.
  const cutoff = code + ' 第 2 版 · 数据截至 ' + asOf
  const input: HandoffInput = {
    format: 'an-genesis-handoff-input', version: 1, method: v1,
    process: {
      scope: 'workflow', code, version: 2, asOf, title, question: title,
      steps: [
        { action: planOnly, state: 'planned', records: [] },
        { action: '检查滤液', state: 'planned', records: [] },
      ],
      distinctRunCount: 0, records: [], gaps: [], todos: ['第 1 步 本批另备滤纸', '第 2 步 检查滤液'],
    },
    graph: [{ dependsOn: [] }, { dependsOn: [] }],
    runs: [], measurements: [], analyses: [], sources: [],
  }
  const documents = {
    'template.md': templateText,
    'README.md': [
      '# 交接说明 · ' + title, '', cutoff, '', '研究问题　' + title, '',
      '本次范围包括 0 条记录、0 次独立运行和 0 次回传。重复引用、回传和重新分析不增加运行次数。', '',
      '已附 0 件，缺失 0 件，未选 0 件。无外部位置引用。', '',
      '## 离线阅读', '', '用 UTF-8 文本阅读器打开以下文件，无需登录。', '',
      '- run.md 按步骤列出判断、原因与原记录，末尾有 0 项缺口和 2 项待办。',
      '- sources.md 按来源编号、版本和文件槽定位原件，列出获准的摘录与引用位置。',
      '- template.md 提供第 1 版空白方法，可据此另拟计划。',
      '- runs.csv 只按“运行”行计次。其余行列出记录、步骤、回传、测量和采用的分析，每条读数单列。' +
        '缺测或无法无损表示的数值留空，请核对状态、原始表达和单位。',
      '- workflow.json 保留关联与分析版本。manifest.json 列出生成时间、成员路径、字节数和 SHA-256。', '',
      '请保留目录层级，用清单核对附件。原件可能含私人信息，转交前请另行检查。', '',
    ].join('\n'),
    'run.md': [
      '# ' + title, '', cutoff, '', '研究问题　' + title, '',
      '## 独立运行 · 0 次', '', '本次范围内没有独立运行。', '', '## 步骤与判断', '',
      '### 步骤 1 · 本批另备滤纸', '', '- 待执行 · 无关联记录', '',
      '### 步骤 2 · 检查滤液', '', '- 待执行 · 无关联记录', '',
      '## 记录与后续事件', '', '本次范围内没有关联记录。', '',
      '## 缺口与未决事项', '', '暂无登记。', '', '## 待办', '',
      '- 第 1 步 本批另备滤纸', '- 第 2 步 检查滤液', '',
    ].join('\n'),
    'sources.md': [
      '# 来源与原件', '', cutoff, '', '同名文件请按来源版本和槽号区分。附带情况以本次逐件清单为准。', '',
      '本次范围内没有登记来源。', '',
    ].join('\n'),
    'runs.csv': [
      '"行类型","工作流","工作流版本","数据截止 UTC","运行编号","记录编号","记录版本","发生日期与时间","步骤",' +
        '"名称或行动","步骤条件（原文含单位）","判断","原因","原文或产出","测量编号","采用分析编号","采用分析版本",' +
        '"读数名称","读数时点","状态","读数数值","读数单位","原始表达","来源与版本"',
      ...['本批另备滤纸', '检查滤液'].map((action, i) => [
        '"步骤"', '"' + code + '"', 2, '"' + asOf + '"', '', '', '', '', i + 1, '"' + action + '"',
        '', '', '', '', '', '', '', '', '', '"待执行"', '', '', '', '',
      ].join(',')),
    ].join('\r\n'),
  }
  return { input, documents }
}
