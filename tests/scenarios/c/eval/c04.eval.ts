import { expect, test } from 'vitest'
import { selectionKey, type SelectedSource } from '../../../../contracts/model-preview.ts'
import { reviewCandidates } from '../../../../server/src/features/candidates/index.ts'
import { corpus } from './corpus.ts'

const key = (refs: SelectedSource[]) => refs.map(selectionKey).sort().join('|')
const percent = (n: number, total: number) => total === 0 ? '0%' : (100 * n / total).toFixed(2) + '%'

test('C04-01..03 · 固定合成集，核对角色、值与证据选区', () => {
  expect(new Set(corpus.map(c => c.id)).size).toBe(40)
  const errors: string[] = []
  const reviewErrors: string[] = []
  const uncleared: string[] = []
  const extras: string[] = []
  const changedText: string[] = []
  let expectedCertain = 0
  let emittedCertain = 0
  let correctCertain = 0
  let expectedReview = 0
  let correctReview = 0

  for (const { id, input, original, answers } of corpus) {
    const { suggestions: response } = reviewCandidates(input)
    if (response.transcript !== original) changedText.push(id)
    const unmatched = new Set(response.suggestions)
    for (const item of response.suggestions) {
      if (item.uncertain && Object.hasOwn(item, 'value')) uncleared.push(id)
    }
    emittedCertain += response.suggestions.filter(s => !s.uncertain).length
    for (const { refs, expected } of answers) {
      const label = id + '[' + refs.join(',') + ']'
      const wanted = key(refs.map(index => input.scope.sourceRefs[index]!))
      const found = [...unmatched].find(item => key(item.sourceRefs) === wanted)
      if (found) unmatched.delete(found)
      if (expected === '需核对') {
        expectedReview++
        if (found?.uncertain && !Object.hasOwn(found, 'value') && found.reason.trim()) correctReview++
        else reviewErrors.push(label + (found ? found.uncertain ? ' 未清空值' : ' 误报确定' : ' 缺少独立证据'))
      } else {
        expectedCertain++
        if (found && !found.uncertain && found.role === expected.role && found.value === expected.value) correctCertain++
        else errors.push(label + ' 确定项未命中')
      }
    }
    if (unmatched.size) extras.push(id + ' 多余或错引 ' + unmatched.size + ' 项')
  }

  const correct = correctCertain + correctReview
  const total = expectedCertain + expectedReview
  console.info([
    'C04 固定集 ' + corpus.length + ' 组，' + total + ' 项',
    '准确率 ' + correct + '/' + total + ' ' + percent(correct, total),
    '精确率 ' + correctCertain + '/' + emittedCertain + ' ' + percent(correctCertain, emittedCertain),
    '召回率 ' + correctCertain + '/' + expectedCertain + ' ' + percent(correctCertain, expectedCertain),
    '需核对且无值 ' + correctReview + '/' + expectedReview + ' ' + percent(correctReview, expectedReview),
    ...errors, ...reviewErrors, ...extras, ...changedText.map(id => id + ' 原文变化'),
  ].join('\n'))

  expect([corpus.length, expectedCertain, expectedReview]).toEqual([40, 36, 20])
  expect.soft(correct / total, '准确率').toBeGreaterThanOrEqual(0.95)
  expect.soft(correctCertain / (emittedCertain || 1), '精确率').toBe(1)
  expect.soft(correctCertain / expectedCertain, '召回率').toBeGreaterThanOrEqual(0.95)
  expect.soft(reviewErrors, '需核对项必须保留选区、给出理由且不输出值').toHaveLength(0)
  expect.soft(uncleared, '所有标为需核对的候选必须清空值').toHaveLength(0)
  expect.soft(errors.filter(item => item.startsWith('C04-01-T')), '三种时间六排列').toHaveLength(0)
  expect.soft(extras, '多余项或错引').toHaveLength(0)
  expect.soft(changedText, '必须保留原文').toHaveLength(0)
})
