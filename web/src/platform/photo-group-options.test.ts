import { expect, test } from 'vitest'
import type { ModelSuggestion, ModelSuggestions } from '../../../contracts/model-suggestions.ts'
import { organizePhotoReport } from './photo-ai-report.ts'
import type { AiReport } from './photo-ai-types.ts'
import { photoGroupOptions } from './photo-group-options.ts'

function item(role: ModelSuggestion['role'], value: string, page = 1, uncertain = false): ModelSuggestion {
  return {
    id: crypto.randomUUID(),
    sourceRefs: [{ sourceId: '11111111-1111-4111-8111-111111111111', version: 1,
      locator: { kind: 'page', page } }],
    role,
    value,
    reason: 'synthetic',
    uncertain,
  }
}

function comparisonReport(): AiReport {
  const input: ModelSuggestions = {
    transcript: [
      '内部示例 15',
      '纸条长度观察',
      '两组长度如何比较',
      '用同一刻度尺，保留两次独立实验记录。',
      '01 实验 / 甲',
      '甲组五分钟后长 3 cm',
      '02 实验 / 乙',
      '乙组五分钟后长 4 cm',
      '03 讨论 / 已进行',
      '讨论建议列甲作为参照',
      '缺项 未记录日期',
      '行动 下次登记日期',
    ].join('\n'),
    suggestions: [
      item('plan', '用同一刻度尺，保留两次独立实验记录。'),
      item('timepoint', '五分钟后'),
      item('observation', '甲组五分钟后长 3 cm'),
      item('observation', '乙组五分钟后长 4 cm'),
      item('interpretation', '讨论建议列甲作为参照'),
      item('observation', '未记录日期'),
      item('plan', '下次登记日期'),
    ],
  }
  return organizePhotoReport(input)
}

function makeReport(overrides: Partial<AiReport> = {}): AiReport {
  return {
    transcript: '纸条长度观察\n01 实验 / 甲\n甲组五分钟后长 3 cm\n02 实验 / 乙\n乙组五分钟后长 4 cm',
    body: '纸条长度观察',
    sections: {
      observation: [
        '图 1 · 01 实验 / 甲 · 甲组五分钟后长 3 cm',
        '图 1 · 02 实验 / 乙 · 乙组五分钟后长 4 cm',
      ].join('\n'),
    },
    warnings: ['AI 整理草稿。请对照原图核对数值、单位、否定词和各组归属。'],
    ...overrides,
  }
}

test('splits a single-page organizePhotoReport comparison sheet into independent editable drafts', () => {
  const source = comparisonReport()
  const snapshot = structuredClone(source)
  const options = photoGroupOptions(source)

  expect(options.map(option => option.label)).toEqual(['01 实验 / 甲', '02 实验 / 乙'])

  const [first, second] = options as [typeof options[number], typeof options[number]]
  expect(first.report.sections).toEqual({ observation: '图 1 · 01 实验 / 甲 · 甲组五分钟后长 3 cm' })
  expect(second.report.sections).toEqual({ observation: '图 1 · 02 实验 / 乙 · 乙组五分钟后长 4 cm' })

  expect(first.report.body.split('\n')[0]).toBe('纸条长度观察 · 01 实验 / 甲')
  expect(second.report.body.split('\n')[0]).toBe('纸条长度观察 · 02 实验 / 乙')
  expect(first.report.body).toContain('共同说明')
  expect(first.report.body).toContain('用同一刻度尺，保留两次独立实验记录。')
  expect(first.report.body).toContain('缺项 未记录日期')
  expect(first.report.transcript).toBe(source.transcript)
  expect(second.report.transcript).toBe(source.transcript)

  const firstText = JSON.stringify({ body: first.report.body, sections: first.report.sections, warnings: first.report.warnings })
  expect(firstText).not.toContain('乙组五分钟后长 4 cm')
  expect(firstText).not.toContain('讨论建议列甲作为参照')
  expect(firstText).not.toContain('下次登记日期')
  expect(firstText).not.toContain('两组长度如何比较')
  expect(firstText).not.toContain('本次将保存一份草稿')

  const warningText = first.report.warnings.join('\n')
  expect(warningText).toContain('共同说明')
  expect(warningText).toContain('已省略未分派或共同字段：实验目的、解释、待办')
  expect(warningText).toContain('不会自动保存')

  first.report.body = '已编辑'
  first.report.sections.observation = '改动'
  expect(second.report.sections.observation).toBe('图 1 · 02 实验 / 乙 · 乙组五分钟后长 4 cm')
  expect(source).toEqual(snapshot)
})

test('excludes and flags every unassigned section without copying its text', () => {
  const report = makeReport({
    sections: {
      purpose: '图 1 · 共享目的文本',
      materials: '图 1 · 共享材料文本',
      plan: '图 1 · 共享计划文本',
      procedure: '图 1 · 共享步骤文本',
      observation: [
        '图 1 · 01 实验 / 甲 · 甲组五分钟后长 3 cm',
        '图 1 · 02 实验 / 乙 · 乙组五分钟后长 4 cm',
      ].join('\n'),
      result: '图 1 · 共享结果文本',
      interpretation: '图 1 · 共享解释文本',
      todo: '图 1 · 共享待办文本',
    },
  })
  const [first] = photoGroupOptions(report)
  expect(first?.report.sections).toEqual({ observation: '图 1 · 01 实验 / 甲 · 甲组五分钟后长 3 cm' })
  const combined = JSON.stringify({ body: first?.report.body, sections: first?.report.sections, warnings: first?.report.warnings })
  for (const leaked of ['共享目的文本', '共享材料文本', '共享计划文本', '共享步骤文本', '共享结果文本', '共享解释文本', '共享待办文本']) {
    expect(combined).not.toContain(leaked)
  }
  const warningText = first?.report.warnings.join('\n') ?? ''
  for (const label of ['实验目的', '材料', '实验计划', '实验步骤', '结果', '解释', '待办']) {
    expect(warningText).toContain(label)
  }
})

test('supports heading variants, fallback titles, middle dots in observations, and up to 8 groups', () => {
  const eight = Array.from({ length: 8 }, (_, i) => `图 1 · ${String(i + 1).padStart(2, '0')} 样品：S${i + 1} · 读数 ${i + 1} · 无沉淀`)
  const options = photoGroupOptions(makeReport({
    body: '图 1 · 记录要求 · 保留独立记录。',
    sections: { observation: eight.join('\n') },
  }))
  expect(options).toHaveLength(8)
  expect(options[0]?.label).toBe('01 样品：S1')
  expect(options[0]?.report.body).toContain('照片实验记录 · 图 1 · 01 样品：S1')
  expect(options[0]?.report.body).toContain('共同说明')
  expect(options[0]?.report.sections.observation).toBe(eight[0])

  const alt = photoGroupOptions(makeReport({
    body: '',
    sections: {
      observation: [
        '图 1 · 1. 试验：加热 · 60 °C 变澄',
        '图 1 · 2、组别 / 对照 · 未变色',
      ].join('\n'),
    },
    warnings: ['AI 整理草稿。', '部分时间没有明确归属，请对照原图确认对应组别。', '图 1 有建议未填入。请从转写定位，对照原图补充。'],
  }))
  expect(alt.map(option => option.label)).toEqual(['1. 试验：加热', '2、组别 / 对照'])
  expect(alt[0]?.report.body).toBe('照片实验记录 · 图 1 · 1. 试验：加热')
  expect(alt[0]?.report.warnings.join('\n')).toContain('部分时间没有明确归属')
  expect(alt[0]?.report.warnings.join('\n')).toContain('图 1 有建议未填入')
})

test('fails closed to [] on multi-page inputs, out-of-range counts, and ambiguous grouping', () => {
  const multiInput = organizePhotoReport({
    transcript: '纸条长度观察\n01 实验 / 甲\n甲组长 3 cm\n02 实验 / 乙\n乙组长 4 cm',
    suggestions: [item('observation', '甲组长 3 cm'), item('observation', '乙组长 4 cm')],
  }, 2)
  expect(photoGroupOptions(multiInput)).toEqual([])

  const nine = Array.from({ length: 9 }, (_, i) => `图 1 · 0${i + 1} 实验 / G${i + 1} · 读数 ${i + 1}`).join('\n')
  const oversized = '图 1 · 01 实验 / 甲 · ' + '甲'.repeat(20_000) + '\n图 1 · 02 实验 / 乙 · 乙组长 4 cm'

  const invalidCases: AiReport[] = [
    makeReport({ sections: {} }),
    makeReport({ sections: { observation: '图 1 · 01 实验 / 甲 · 甲组长 3 cm' } }),
    makeReport({ sections: { observation: nine } }),
    makeReport({ sections: { observation: '图 1 · 01 实验 / 甲 · 甲组长 3 cm\n图 2 · 02 实验 / 乙 · 乙组长 4 cm' } }),
    makeReport({ sections: { observation: '图 1、2 · 01 实验 / 甲 · 甲组长 3 cm\n图 1 · 02 实验 / 乙 · 乙组长 4 cm' } }),
    makeReport({ sections: { observation: makeReport().sections.observation!, result: '图 2 · 均值 3.5 cm' } }),
    makeReport({ body: '照片实验记录 · 图 1、2' }),
    makeReport({ body: '纸条长度观察\n图 2 · 缺项 未记录日期' }),
    makeReport({ warnings: ['图 2 有建议未填入。请从转写定位，对照原图补充。'] }),
    makeReport({ warnings: ['图 1、2 有建议未填入。请从转写定位，对照原图补充。'] }),
    makeReport({ sections: { observation: '图 1 · 甲组长 3 cm\n图 1 · 02 实验 / 乙 · 乙组长 4 cm' } }),
    makeReport({ sections: { observation: '图 1 · 01 实验 / 甲 · 甲组长 3 cm\n\n图 1 · 02 实验 / 乙 · 乙组长 4 cm' } }),
    makeReport({ sections: { observation: '图 1 · 01 实验 / 甲 · 甲组长 3 cm\n图 1 · 01 实验 / 甲 · 甲组长 5 cm' } }),
    makeReport({ sections: { observation: '图 1 · 01 实验 / 甲 · 甲组长 3 cm\n图 1 · 01 实验/甲 · 甲组长 5 cm' } }),
    makeReport({ sections: { observation: '图 1 · 01 讨论 / 复盘 · 建议重做\n图 1 · 02 实验 / 乙 · 乙组长 4 cm' } }),
    makeReport({ sections: { observation: '图 1 · 01 实验 / 甲 · \n图 1 · 02 实验 / 乙 · 乙组长 4 cm' } }),
    makeReport({ sections: { observation: '图 1 · 01 实验 / 甲 · 02 实验 / 乙 · 混合文本\n图 1 · 03 实验 / 丙 · 丙组长 5 cm' } }),
    makeReport({ sections: { observation: `图 1 · 01 实验 / ${'长'.repeat(60)} · 甲组长 3 cm\n图 1 · 02 实验 / 乙 · 乙组长 4 cm` } }),
    makeReport({ body: '纸条\u202e观察' }),
    makeReport({ sections: { observation: oversized } }),
  ]

  for (const invalid of invalidCases) {
    expect(photoGroupOptions(invalid)).toEqual([])
  }
})
