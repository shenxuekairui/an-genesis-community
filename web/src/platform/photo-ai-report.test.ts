import { expect, test } from 'vitest'
import type { ModelSuggestion, ModelSuggestions } from '../../../contracts/model-suggestions.ts'
import { organizePhotoReport } from './photo-ai-report.ts'

function item(role: ModelSuggestion['role'], value: string | undefined, page = 1, uncertain = false): ModelSuggestion {
  return {
    id: crypto.randomUUID(), sourceRefs: [{ sourceId: '11111111-1111-4111-8111-111111111111', version: 1,
      locator: { kind: 'page', page } }], role, ...(value === undefined ? {} : { value }), reason: '模型给出的理由不是原文', uncertain,
  }
}

test('two bottles keep both time spans, the negation, unit, missing condition and future plan', () => {
  const input: ModelSuggestions = {
    transcript: '蓝瓶取样 2.0 mL，静置 10 分钟后仍为浅蓝色。\n白瓶取样 2.0 mL，静置 10 分钟后未变色。\n未记录室温\n下次观察前登记室温',
    suggestions: [
      item('operation', '蓝瓶取样 2.0 mL'), item('duration', '10 分钟'), item('observation', '仍为浅蓝色'),
      item('operation', '白瓶取样 2.0 mL', 2), item('duration', '10 分钟', 2), item('observation', '未变色', 2),
      item('observation', '未记录室温', 2), item('plan', '下次观察前登记室温', 2),
    ],
  }
  const before = structuredClone(input)
  const { sections, warnings, transcript } = organizePhotoReport(input)
  expect(sections.procedure).toContain('蓝瓶取样 2.0 mL')
  expect(sections.procedure).toContain('白瓶取样 2.0 mL')
  expect(sections.procedure?.match(/10 分钟/g)).toHaveLength(2)
  expect(sections.procedure).toMatch(/图 1[^\n]*10 分钟/)
  expect(sections.procedure).toMatch(/图 2[^\n]*10 分钟/)
  expect(sections.observation).toContain('未变色')
  expect(sections.observation).toContain('未记录室温')
  expect(sections.plan).toContain('下次观察前登记室温')
  expect(sections.todo).toBeUndefined()
  expect(warnings.join('')).toContain('核对')
  expect(transcript).toBe(input.transcript)
  expect(input).toEqual(before)
})

test('same page, identical durations stay separate and are flagged for attribution', () => {
  const report = organizePhotoReport({ transcript: '第一组 10 min\n第二组 10 min',
    suggestions: [item('duration', '10 min'), item('duration', '10 min')] })
  expect(report.sections.procedure?.match(/10 min/g)).toHaveLength(2)
  expect(report.warnings.join('')).toContain('相同内容已逐条保留')
})

test('ambiguous, unsupported and ungrounded suggestions cannot populate factual fields', () => {
  const report = organizePhotoReport({ transcript: '温度读数模糊，可能是 22 °C。\n未检出沉淀。',
    suggestions: [item('result', '22 °C', 1, true), item('operation', '33 °C'),
      item('unknown', undefined, 1, true), item('relationship', '温度读数模糊')] })
  expect(report.sections).toEqual({})
  expect(report.body).not.toMatch(/22 °C|33 °C|温度读数模糊/)
  expect(report.warnings.join('')).toContain('图 1')
  expect(JSON.stringify(report)).not.toContain('模型给出的理由')
})

test('an excerpt cannot strip a negative, change a unit or reclassify a future action as executed', () => {
  const report = organizePhotoReport({ transcript: '样品未变色\n取样 12.0 mL\n计划复测',
    suggestions: [item('observation', '变色'), item('operation', '2.0 mL'), item('operation', '复测'), item('operation', '计划复测')] })
  expect(report.sections.observation ?? '').not.toMatch(/(?<!未)变色/)
  expect(report.sections.procedure ?? '').not.toMatch(/(?<!1)2\.0 mL|复测/)
})

test('distinguish timepoint, result, hypothesis and interpretation, without publishing a relationship', () => {
  const result = item('result', 'ΔE = 1.25', 2)
  result.sourceRefs.push({ ...result.sourceRefs[0]!, locator: { kind: 'page', page: 3 } })
  const report = organizePhotoReport({ transcript: '上午九点\nΔE = 1.25\n可能有光照影响\n对照组偏暗',
    suggestions: [item('timepoint', '上午九点'), result, item('hypothesis', '可能有光照影响'),
      item('interpretation', '对照组偏暗')] })
  expect(report.sections.procedure).toContain('时点')
  expect(report.sections.result).toMatch(/图 2、3.*ΔE = 1\.25/)
  expect(report.sections.interpretation).toContain('假设')
  expect(report.sections.interpretation).toContain('解释')
  expect(report).not.toHaveProperty('execution')
})

test('no candidates keeps the transcript available for manual review and provides no guessed fields', () => {
  for (const transcript of ['短转写 3.0 μL', '', '温'.repeat(30000)]) {
    const report = organizePhotoReport({ transcript, suggestions: [] })
    expect(report.transcript).toBe(transcript)
    expect(report.sections).toEqual({})
    expect(report.warnings.join('')).toContain('核对')
    expect(new TextEncoder().encode(JSON.stringify({ body: report.body, sections: report.sections })).length)
      .toBeLessThan(60 * 1024)
  }
})

test('oversized records keep the full original transcript and explicitly request manual shortening', () => {
  const value = '观察'.repeat(2000)
  const report = organizePhotoReport({ transcript: value, suggestions: Array.from({ length: 6 }, () => item('observation', value)) })
  expect(report.transcript).toBe(value)
  expect(report.warnings.join('')).toContain('过长')
  expect(report.sections).toEqual({})
})

test('a comparison sheet keeps its question, numbered observations, discussion, missing data and next action separate', () => {
  const input: ModelSuggestions = {
    transcript: [
      '内部示例 15', '纸条长度观察', '两组长度如何比较', '用同一刻度尺，保留两次独立实验记录。',
      '01 实验 / 甲', '甲组放置五分钟后长 3 cm', '02 实验 / 乙', '乙组放置五分钟后长 4 cm',
      '03 讨论 / 已进行', '讨论建议列甲作为参照', '缺项 未记录日期', '行动 下次登记日期',
    ].join('\n'),
    suggestions: [
      item('plan', '用同一刻度尺，保留两次独立实验记录。'), item('timepoint', '放置五分钟后'),
      item('observation', '甲组放置五分钟后长 3 cm'), item('observation', '乙组放置五分钟后长 4 cm'),
      item('interpretation', '讨论建议列甲作为参照'), item('observation', '未记录日期'), item('plan', '下次登记日期'),
    ],
  }
  const { body, sections, warnings } = organizePhotoReport(input)
  expect(body.split('\n')[0]).toBe('纸条长度观察')
  expect(body).toContain('用同一刻度尺')
  expect(body).toContain('缺项')
  expect(body).toContain('未记录日期')
  expect(sections.purpose).toContain('两组长度如何比较')
  expect(sections.observation).toMatch(/01 实验 \/ 甲[^\n]*甲组放置五分钟后长 3 cm/)
  expect(sections.observation).toMatch(/02 实验 \/ 乙[^\n]*乙组放置五分钟后长 4 cm/)
  expect(sections.observation).not.toContain('未记录')
  expect(sections.interpretation).toContain('讨论 / 已进行')
  expect(sections.todo).toContain('下次登记日期')
  expect(sections.procedure).toBeUndefined()
  expect(sections.result).toBeUndefined()
  expect(sections.plan).toBeUndefined()
  expect(warnings.join('')).toContain('一份草稿')
})

test('ambiguous pages and uncertain headings cannot assign a topic or a group to unrelated values', () => {
  const transcript = '甲组观察\n两次观察如何比较\n01 实验 / 甲\n清澈\n02 实验 / 乙\n清澈'
  const same = item('observation', '清澈')
  const one = organizePhotoReport({ transcript, suggestions: [same, item('unknown', '甲组观察', 1, true)] })
  expect(one.sections.observation).not.toContain('实验 /')
  expect(one.body).not.toContain('甲组观察')
  const many = organizePhotoReport({ transcript, suggestions: [same, item('observation', '清澈', 2)] }, 2)
  expect(many.body).not.toContain('甲组观察')
  expect(many.sections.purpose).toBeUndefined()
  const partlyRead = organizePhotoReport({ transcript, suggestions: [same] }, 2)
  expect(partlyRead.sections.purpose).toBeUndefined()
})

test('a missing result or a planned action cannot become a measurement via its label', () => {
  const report = organizePhotoReport({ transcript: '缺项：未记录质量\n行动：重新称量\n预计温度可能升高',
    suggestions: [item('result', '未记录质量'), item('operation', '重新称量'), item('result', '可能升高', 1, true)] })
  expect(report.sections.procedure).toBeUndefined()
  expect(report.sections.result).toBeUndefined()
  expect(report.sections.todo).toContain('重新称量')
  expect(report.body).toContain('缺项')
})

test('full-line labels and partial observations retain their original roles and group context', () => {
  const input = {
    transcript: '样条长度对照表\n应如何比较\n01 实验 / 甲\n甲组五分钟后长 3 cm\n02 实验 / 乙\n乙组五分钟后长 4 cm\n缺项：未登记时间\n缺项：未记录温度\n行动：下次复查',
    suggestions: [item('observation', '应如何比较'), item('observation', '3 cm'), item('observation', '4 cm'),
      item('duration', '五分钟'), item('result', '缺项：未登记时间'), item('operation', '行动：下次复查')],
  }
  const { body, sections } = organizePhotoReport(input)
  expect(body).toContain('样条长度对照表')
  expect(body).toContain('缺项：未登记时间')
  expect(body).toContain('缺项：未记录温度')
  expect(sections.result).toBeUndefined()
  expect(sections.procedure).toBeUndefined()
  expect(sections.purpose).toContain('应如何比较')
  expect(sections.observation).not.toContain('如何')
  expect(sections.observation).toContain('甲组五分钟后长 3 cm')
  expect(sections.observation).toContain('乙组五分钟后长 4 cm')
  expect(sections.todo).toContain('下次复查')
})

test('a paraphrased or absent recording instruction is kept verbatim as context only', () => {
  const instruction = '相同光线下比较，保留两次独立实验记录。'
  for (const extra of [[], [item('operation', '在相同光线下比较，保留两次独立实验记录')],
    [item('operation', instruction)], [item('plan', instruction)]]) {
    const report = organizePhotoReport({ transcript: instruction + '\n纸张平整',
      suggestions: [item('observation', '纸张平整'), ...extra] })
    expect(report.body.split(instruction)).toHaveLength(2)
    expect(report.body).not.toContain('在相同光线下')
    expect(report.sections.procedure).toBeUndefined()
    expect(report.sections.plan).toBeUndefined()
    expect(report.warnings.join('')).toContain('一份草稿')
  }
})
