import type { StarterTemplate } from './record-template.ts'

// Synthetic contract example only. A role describes the future input, never a
// recorded value. Every call constructs a fresh tree, including option lists.
export function exampleStarterTemplate(): StarterTemplate {
  return {
    key: 'synthetic_form', title: '合成字段示例', rowKind: 'reading',
    modules: [
      {
        key: 'setup', label: '示例设置', hidden: false,
        fields: [
          {
            key: 'question', hint: '留空或自行填写', hidden: false, compare: false, archivePrompt: false,
            definition: {
              label: '问题', meaning: '待核对的假设', subject: '示例对象', method: '文字描述',
              role: 'hypothesis', input: { kind: 'text' },
            },
          },
          {
            key: 'start_time', hidden: false, compare: false, archivePrompt: true,
            definition: {
              label: '开始时间', meaning: '预计开始的时间', subject: '示例过程', method: '选择日期与时间',
              role: 'planned', input: { kind: 'datetime' },
            },
          },
          {
            key: 'group', hidden: false, compare: true, archivePrompt: false,
            definition: {
              label: '分组', meaning: '拟采用的分组', subject: '示例对象', method: '选择一组',
              role: 'planned', input: { kind: 'single', options: ['甲组', '乙组'] },
            },
          },
        ],
      },
      {
        key: 'observations', label: '示例输入', hidden: false,
        fields: [
          {
            key: 'duration', hidden: false, compare: true, archivePrompt: true,
            definition: {
              label: '时长', meaning: '实际经过的时间', subject: '示例过程', method: '计时',
              role: 'actual', timepoint: '结束时', reference: '开始时刻', input: { kind: 'quantity', unit: 's' },
            },
          },
          {
            key: 'flags', hidden: false, compare: false, archivePrompt: false,
            definition: {
              label: '观察标记', meaning: '可同时出现的现象', subject: '示例对象', method: '勾选适用项',
              role: 'observation', input: { kind: 'multiple', options: ['间断', '波动'] },
            },
          },
          {
            key: 'basis', hidden: true, compare: false, archivePrompt: false,
            definition: {
              label: '依据', meaning: '用于解释的依据', subject: '示例结论', method: '选择引用',
              role: 'interpretation', input: { kind: 'reference' },
            },
          },
          {
            key: 'summary', hidden: false, compare: false, archivePrompt: false,
            definition: {
              label: '汇总', meaning: '按项目列出的结果', subject: '示例过程', method: '逐行填写',
              role: 'result', input: { kind: 'table', columns: [
                { key: 'item', label: '项目', input: { kind: 'text' } },
                { key: 'elapsed', label: '时长', input: { kind: 'quantity', unit: 's' } },
              ] },
            },
          },
        ],
      },
    ],
  }
}

export function exampleBlankStarterTemplate(): StarterTemplate {
  return { key: 'synthetic_blank', title: '合成空白示例', modules: [] }
}
