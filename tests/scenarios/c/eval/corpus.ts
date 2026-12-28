import type { ModelSuggestion } from '../../../../contracts/model-suggestions.ts'
import type { NormalizeCandidatesInput } from '../../../../server/src/features/candidates/index.ts'
import { ALL_SIX_TIME_PERMUTATIONS, buildTextLineScope, syntheticUuid } from '../normalize/fixtures.ts'

type Answer = {
  refs: number[]
  expected: '需核对' | { role: ModelSuggestion['role'], value: string }
}
export type Case = { id: string, input: NormalizeCandidatesInput, original: string, answers: Answer[] }

// Freeze the answer key independently of the model response and normalizer.
const times = [
  { role: 'timepoint', value: '第 10 分钟读数' },
  { role: 'duration', value: '本次共 25 分钟' },
  { role: 'plan', value: '下次计划 30 分钟' },
] as const

export const corpus: Case[] = ALL_SIX_TIME_PERMUTATIONS.map(p => ({
  id: 'C04-01-T' + p.order.join(''),
  input: { scope: p.scope, renderedInputs: p.renderedInputs, response: p.responses.wellLabeledShuffledJson },
  original: p.fullText,
  answers: p.order.map((key, index) => ({ refs: [index], expected: times[key]! })),
}))

function observation(id: string, lines: string[], value: string | undefined, review: boolean,
  role: ModelSuggestion['role'] = 'observation') {
  const { scope, renderedInputs, fullText } = buildTextLineScope({ lines, sourceId: syntheticUuid(901) })
  const refs = lines.map((_, index) => index)
  const suggestion = { inputIndices: refs, value, role, reason: '合成选区', uncertain: false }
  corpus.push({
    id, original: fullText,
    input: { scope, renderedInputs, response: JSON.stringify({ transcript: fullText, suggestions: [suggestion] }) },
    answers: [{ refs, expected: review ? '需核对' : { role, value: value! } }],
  })
}

// Existing missing-field, bare time and zero controls in normalize/fixtures.ts.
observation('C04-01-M1', ['污损片段无法辨认数值'], undefined, true)
observation('C04-01-M2', ['手写栏位被墨迹涂抹'], '   \t  ', true, 'result')
observation('C04-01-M3', ['30 分钟'], '30 分钟', true, 'duration')
observation('C04-01-Z1', ['空白对照吸光度读数 0'], '0', false, 'result')

// d0179c4, 2f3b0e3. Each original is its own positive control.
const quantities = [
  ['读数 12 平方米', '读数 12 立方米'],
  ['包裹重 2 千克', '包裹重 2 克'],
  ['距离约为 12 m', '距离恰好为 12 m'],
  ['长 2 m × 宽 1 m', '长 1 m × 宽 2 m'],
  ['甲绳未达到 5 m 且乙绳达到 5 m', '甲绳达到 5 m 且乙绳未达到 5 m'],
  ['读数 12 m²', '读数 12 m³'],
] as const
quantities.forEach(([original, conflict], i) => {
  observation('C04-02-Q' + (i + 1) + 'a', [original], original, false)
  observation('C04-02-Q' + (i + 1) + 'b', [original], conflict, true)
})

// Both suggestions name 甲. Only the one citing 甲's own range has support.
for (const distinctSources of [false, true]) {
  for (const reverse of [false, true]) {
    const value = '甲箱重 2 kg'
    const lines = [value, '乙箱重 2 kg']
    if (reverse) lines.reverse()
    const { scope, renderedInputs, fullText } = buildTextLineScope({ lines, sourceId: syntheticUuid(902) })
    if (distinctSources) {
      scope.sourceRefs[1] = buildTextLineScope({ lines: [lines[1]!], sourceId: syntheticUuid(903) }).scope.sourceRefs[0]!
    }
    const role = 'observation'
    const suggestions = lines.map((_, i) => ({ inputIndices: [i], value, role, reason: '合成称重', uncertain: false }))
    corpus.push({
      id: 'C04-02-E' + (1 + Number(reverse) + 2 * Number(distinctSources)), original: fullText,
      input: { scope, renderedInputs, response: JSON.stringify({ transcript: fullText, suggestions }) },
      answers: lines.map((line, index) => ({
        refs: [index], expected: line === value ? { role, value } : '需核对',
      })),
    })
  }
}

// ca274f5. Retain literal controls, including an explicit 72 cm measurement.
const packaging = ['统一包装；柜高见图纸', '零售包装；柜高见图纸', '纸盒宽度三十厘米', '包装袋共 5 万只', '柜高 72 cm'] as const
packaging.forEach((text, i) => observation('C04-03-P' + (i + 1) + 'a', [text], text, false))
observation('C04-03-P1b', [packaging[0]], packaging[4], true)
observation('C04-03-P2b', [packaging[1]], packaging[4], true)
observation('C04-03-P3b', [packaging[2]], '纸盒宽度 31 厘米', true)
observation('C04-03-P3c', [packaging[2]], '纸盒宽度 30 米', true)
observation('C04-03-P4b', [packaging[3]], '包装袋共 5 只', true)
for (const reverse of [false, true]) {
  const lines = ['甲盒红色，宽 4 cm', '乙盒蓝色，宽 7 cm']
  if (reverse) lines.reverse()
  const id = reverse ? 'C04-03-B2' : 'C04-03-B1'
  observation(id + 'a', lines, '甲盒红色，乙盒蓝色，乙盒宽 7 cm', false)
  observation(id + 'b', lines, '甲盒蓝色，乙盒红色，乙盒宽 7 cm', true)
}
