// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { modelExample } from '../../../../contracts/model-fixture.ts'
import type { ModelSuggestion } from '../../../../contracts/model-suggestions.ts'
import { ReviewView, type ReviewAssessment, type ReviewDraft, type ReviewInput } from './index.ts'

afterEach(cleanup)
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name })
const change = (field: string, value: string) => fireEvent.change(screen.getByLabelText(field), { target: { value } })
const id = (n: number) => '10000000-0000-4000-8000-' + String(n).padStart(12, '0')

function example(): ReviewInput {
  const { request, result } = modelExample()
  const job = { jobId: id(10), modelId: request.modelId, elapsedMs: 80, status: 'succeeded', failure: null } as const
  const preview = { previewId: id(11), modelId: request.modelId, scopeDigest: 'e'.repeat(64),
    expiresAt: '2026-12-22T12:00:00.000Z', renderedInputs: { context: request.context,
      items: result.transcript.split('\n').map(text => ({ kind: 'text' as const, text })) } }
  return { job, request, preview, result }
}

function clear(input: ReviewInput): ReviewAssessment {
  return { jobId: input.job.jobId, previewId: input.preview.previewId, status: 'current', revision: '1',
    items: input.result.suggestions.map(({ id }) => ({ id, kind: 'clear', reason: '已核对本次记录和时点' })) }
}

function recorder() {
  const events: ReviewDraft[] = []
  const onManual = vi.fn()
  return { port: { onDraftChange: (draft: ReviewDraft) => events.push(draft), onManual },
    latest: () => events.at(-1)!, events }
}

test('AC24 the six time orders keep the exact role, target and approved material, not the transcript order', () => {
  const input = example()
  const cases = [['读数时点', '第 10 分钟读数'], ['实际时长', '本次共 25 分钟'], ['后续计划', '下次计划 30 分钟']]
  for (const order of ['012', '021', '102', '120', '201', '210']) {
    const suggestions = [...order].map(n => input.result.suggestions[Number(n)]!)
    const view = render(<ReviewView {...input} result={{ transcript: '整份转写不能代替原文', suggestions }} />)
    expect(button(/核对可批量/).disabled).toBe(true)
    for (const item of suggestions) {
      change('选择建议', item.id)
      const [role, text] = cases[input.result.suggestions.indexOf(item)]!
      const source = within(screen.getByRole('region', { name: '原文与转写' }))
      expect(source.getByText(text!).closest('figure')).toBeTruthy()
      expect(screen.getByRole('heading', { name: new RegExp(role!) })).toBeTruthy()
      if (item.role === 'plan') expect(screen.queryByText('追加到建议目标')).toBeNull()
    }
    view.unmount()
  }
})

test('AC23 conflict and additional evidence are shown together and no batch can decide it', () => {
  const input = example()
  const evidence = ['纸本 −1.40 V', '讨论 −1.50 V', '日志支持 −1.40 V']
  input.request.sourceRefs.forEach((ref, i) => {
    ref.sourceId = id(i + 1)
    ref.locator = { kind: 'text', start: 0, end: Array.from(evidence[i]!).length }
  })
  input.preview.renderedInputs.items = evidence.map(text => ({ kind: 'text', text }))
  const disputed: ModelSuggestion = { ...input.result.suggestions[0]!, sourceRefs: [input.request.sourceRefs[1]!],
    role: 'result', value: '−1.50 V', reason: '讨论摘录' }
  input.result.suggestions = [disputed]
  const assessment: ReviewAssessment = { ...clear(input), items: [{ id: disputed.id, kind: 'conflict',
    current: '−1.40 V', reason: 'B 组电位与原记录不一致', refs: [input.request.sourceRefs[0]!, input.request.sourceRefs[2]!] }] }
  const prior = structuredClone(input)
  const { port, latest } = recorder()
  render(<ReviewView {...input} assessment={assessment} port={port} />)
  for (const text of [...evidence, '−1.40 V', '−1.50 V']) expect(screen.getByText(text)).toBeTruthy()
  expect(button(/核对可批量/).disabled).toBe(true)
  expect(button('拟保留原值').disabled).toBe(true)
  expect(button('拟采纳本项').disabled).toBe(true)
  change('复核说明', '已对照日志与纸本')
  fireEvent.click(button('拟保留原值'))
  expect(latest().choices[0]).toMatchObject({ id: disputed.id, action: 'keep', reason: '已对照日志与纸本' })
  expect(latest().choices[0]!.sourceRefs.map(ref => ref.sourceId)).toEqual([id(2), id(1), id(3)])
  expect(input).toEqual(prior)
  fireEvent.click(button('撤销上一步'))
  expect(latest().choices).toEqual([])
  expect(screen.getByDisplayValue('已对照日志与纸本')).toBeTruthy()
})

test('partial draft survives manual work and return, while deferred and edited items stay out of batches', () => {
  const input = example()
  const assessment = clear(input)
  const { port, latest } = recorder()
  const view = render(<ReviewView {...input} assessment={assessment} port={port} />)
  expect(button(/核对可批量/).textContent).toContain('2')
  fireEvent.click(button('稍后处理'))
  fireEvent.click(button('下一个未决项'))
  change('手工更正内容', '实际 25 分钟，按计时器')
  expect(button('拟采纳本项').disabled).toBe(true)
  expect(button('拟更正本项').disabled).toBe(true)
  expect(button(/核对可批量/).disabled).toBe(true)
  change('复核说明', '核对计时记录')
  fireEvent.click(button('拟更正本项'))
  fireEvent.click(button('下一个未决项'))
  fireEvent.click(button('拟拒绝（草稿）'))
  fireEvent.click(button('下一个未决项'))
  fireEvent.click(button('继续手工整理'))
  expect(port.onManual).toHaveBeenCalledWith(latest())
  expect(latest().choices.map(choice => choice.action)).toEqual(['defer', 'correct', 'reject'])
  expect(latest().choices[1]).toMatchObject({ role: 'duration', correction: '实际 25 分钟，按计时器' })
  view.unmount()
  render(<ReviewView {...input} assessment={assessment} port={port} initialDraft={latest()} />)
  expect(screen.getByText('本次草稿 · 稍后处理')).toBeTruthy()
  fireEvent.click(button('撤回本项选择'))
  expect(latest().choices).toHaveLength(2)
  expect(button(/核对可批量/).textContent).toContain('1')
  expect(screen.queryByText(/已保存|已写入|已确认采纳/)).toBeNull()
})

test('a host with write actions keeps all draft choices pending when revisiting the selected suggestion', () => {
  const input = example()
  const { latest, port } = recorder()
  const options = { ...input, port, fieldCheck: () => null }
  const view = render(<ReviewView {...options} />)
  const next = () => fireEvent.click(button('下一个未决项'))
  change('手工更正内容', '按原图核对时点')
  change('复核说明', '核对纸本')
  fireEvent.click(button('拟更正本项'))
  next()
  fireEvent.click(button('拟拒绝（草稿）'))
  next()
  fireEvent.click(button('稍后处理'))
  expect(screen.getByText('共 3 项，未决 3 项，已处理 0 项')).toBeTruthy()
  next()
  expect(screen.getByText('本次草稿 · 拟更正')).toBeTruthy()
  expect(screen.getByText('按原图核对时点')).toBeTruthy()
  next()
  view.unmount()
  render(<ReviewView {...options} initialDraft={latest()} />)
  expect(screen.getByText('本次草稿 · 拟拒绝')).toBeTruthy()
  expect(screen.getAllByRole('option', { name: /草稿待确认/ })).toHaveLength(3)
  next()
  expect(screen.getByText('本次草稿 · 稍后处理')).toBeTruthy()
})

test('write receipts close a batch preview and undo awaiting a receipt remains reachable in the original order', () => {
  const input = example()
  const { latest, port } = recorder()
  const [first, second, last] = input.result.suggestions
  const selection = () => screen.getByLabelText<HTMLSelectElement>('选择建议').value
  render(<ReviewView {...input} port={port} assessment={clear(input)} fieldCheck={(key, control) => key === first!.id && <>
    <button onClick={() => control.report('writing')}>开始写入</button>
    <button onClick={() => control.report('accepted')}>核对采纳回执</button>
    <button onClick={() => control.report('undoing')}>提交撤销</button>
    <button onClick={() => control.report('undone')}>核对撤销回执</button>
  </>} />)
  fireEvent.click(button(/核对可批量/))
  expect(screen.getByRole('region', { name: '批量核对' })).toBeTruthy()
  fireEvent.click(button('开始写入'))
  expect(screen.queryByRole('region', { name: '批量核对' })).toBeNull()
  change('选择建议', second!.id)
  fireEvent.click(button('返回第 1 项核对写入'))
  expect(selection()).toBe(first!.id)
  expect(screen.getByText(/未决 3 项，已处理 0 项/)).toBeTruthy()
  fireEvent.click(button('核对采纳回执'))
  fireEvent.click(button(/核对可批量/))
  fireEvent.click(button('批量加入草稿'))
  expect(latest().choices.map(row => row.id)).toEqual([second!.id])
  expect(screen.getByText(/未决 2 项，已处理 1 项/)).toBeTruthy()
  fireEvent.click(button('提交撤销'))
  expect(screen.queryByText('撤销上一步')).toBeNull()
  expect(screen.getByText(/未决 3 项，已处理 0 项/)).toBeTruthy()
  change('选择建议', second!.id)
  fireEvent.click(button('下一个未决项'))
  expect(selection()).toBe(last!.id)
  fireEvent.click(button('下一个未决项'))
  expect(selection()).toBe(first!.id)
  expect(screen.getByRole('heading', { name: /撤销待核对/ })).toBeTruthy()
  fireEvent.click(button('核对撤销回执'))
  expect(screen.getByText(/未决 3 项，已处理 0 项/)).toBeTruthy()
  expect(button(/核对可批量/).disabled).toBe(true)
})

test('人工更正单独记为已处理，撤销回执待核时重新列为未决', () => {
  const input = example()
  render(<ReviewView {...input} fieldCheck={(_, control) => <>
    <button onClick={() => control.report('corrected')}>核对更正回执</button>
    <button onClick={() => control.report('undoing')}>提交撤销</button>
  </>} />)
  fireEvent.click(button('核对更正回执'))
  expect(screen.getByRole('heading', { name: /已人工更正/ })).toBeTruthy()
  expect(screen.getByText(/未决 2 项，已处理 1 项/)).toBeTruthy()
  fireEvent.click(button('提交撤销'))
  expect(screen.getByText(/未决 3 项，已处理 0 项/)).toBeTruthy()
})

test('only acknowledged decisions exhaust pending navigation', () => {
  const input = example()
  render(<ReviewView {...input} fieldCheck={(_, control) => <>
    <button onClick={() => control.report('unchanged')}>确认依据齐全</button>
    <button onClick={() => control.report('flagged')}>确认争议回执</button>
    <button onClick={() => control.report('accepted')}>确认采纳回执</button>
  </>} />)
  fireEvent.click(button('确认依据齐全'))
  fireEvent.click(button('下一个未决项'))
  fireEvent.click(button('确认争议回执'))
  fireEvent.click(button('下一个未决项'))
  expect(screen.getByText(/未决 1 项，已处理 2 项/)).toBeTruthy()
  fireEvent.click(button('确认采纳回执'))
  expect(screen.getByText(/未决 0 项，已处理 3 项/)).toBeTruthy()
  expect(button('下一个未决项').disabled).toBe(true)
})

test('AC22 changes of account visibility, job, preview or alignment invalidate outstanding choices', () => {
  const input = example()
  const { latest, port, events } = recorder()
  const assessment = clear(input)
  const view = render(<ReviewView {...input} assessment={assessment} port={port} />)
  fireEvent.click(button(/核对可批量/))
  expect(events).toHaveLength(0)
  fireEvent.click(button('批量加入草稿'))
  const prior = latest()
  expect(prior.choices.map(choice => choice.role)).toEqual(['timepoint', 'duration'])
  fireEvent.click(button('撤销上一步'))
  expect(latest().choices).toHaveLength(0)
  view.rerender(<ReviewView {...input} active={false} port={port} />)
  expect(view.container.textContent).toBe('')
  for (const status of ['late', 'stale'] as const) {
    view.rerender(<ReviewView {...input} assessment={{ ...assessment, status, revision: '2' }} initialDraft={prior} />)
    expect(screen.queryByText('拟采纳本项')).toBeNull()
    expect(screen.queryByText('本次草稿 · 拟采纳')).toBeNull()
    expect(button(/核对可批量/).disabled).toBe(true)
    expect(button('稍后处理').disabled).toBe(false)
  }
  view.rerender(<ReviewView {...input} job={{ ...input.job, jobId: id(40) }} assessment={assessment} />)
  expect(screen.getByRole('alert').textContent).toContain('范围不一致')
  view.rerender(<ReviewView {...input} preview={{ ...input.preview, previewId: id(55) }} initialDraft={prior} />)
  expect(screen.queryByText('本次草稿 · 拟采纳')).toBeNull()
})

test('a read-only image crop is displayed only for its selected slot and unknown readings stay blank', () => {
  const input = example()
  const ref = input.request.sourceRefs[1]!
  ref.locator = { kind: 'region', page: 2, x: 0.4, y: 0.3, w: 0.1, h: 0.5 }
  const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  input.preview.renderedInputs.items[1] = { kind: 'image', pngBase64 }
  input.result.suggestions = [{ ...input.result.suggestions[1]!, role: 'unknown', uncertain: true,
    value: '不应展示的推测', sourceRefs: [ref], reason: '图像字迹不清' }]
  const { latest, port } = recorder()
  const view = render(<ReviewView {...input} assessment={clear(input)} port={port} />)
  expect(screen.getByRole('img', { name: /材料 2.*第 2 页选区/ }).getAttribute('src')).toBe('data:image/png;base64,' + pngBase64)
  expect(screen.queryByText('不应展示的推测')).toBeNull()
  expect(screen.queryByText('第 10 分钟读数')).toBeNull()
  expect(button('拟采纳本项').disabled).toBe(true)
  expect(button(/核对可批量/).disabled).toBe(true)
  expect(screen.getByLabelText<HTMLTextAreaElement>('手工更正内容').value).toBe('')
  change('手工更正内容', '待补充照片')
  change('复核说明', '手写数字模糊')
  fireEvent.click(button('拟更正本项'))
  expect(latest().choices[0]).toMatchObject({ action: 'correct', role: 'unknown', route: 'note', sourceRefs: [ref] })
  const bad = structuredClone(input)
  bad.preview.renderedInputs.items[1] = { kind: 'image', pngBase64: 'iVBORw0KGgo://outside' }
  view.rerender(<ReviewView {...bad} />)
  expect(screen.queryByRole('img')).toBeNull()
  expect(screen.getByRole('alert')).toBeTruthy()
})

test('the actual targetless entry can keep a discussion as a note and a relationship as an individual proposal', () => {
  const input = example()
  input.request.targetVersions = []
  const [first, second] = input.result.suggestions
  input.result.suggestions = [first!, second!]
  for (const item of input.result.suggestions) delete item.targetRef
  first!.role = 'interpretation'
  second!.role = 'relationship'
  const { port, latest } = recorder()
  render(<ReviewView {...input} port={port} />)
  expect(button(/核对可批量/).disabled).toBe(true)
  expect(screen.queryByText('追加到建议目标')).toBeNull()
  change('拟处理方式', 'note')
  fireEvent.click(button('拟采纳本项'))
  fireEvent.click(button('下一个未决项'))
  expect(screen.getByText(/尚未建立工作流关联/)).toBeTruthy()
  fireEvent.click(button('拟采纳本项'))
  expect(latest().choices.map(choice => [choice.role, choice.route])).toEqual([
    ['interpretation', 'note'], ['relationship', 'step'],
  ])
  expect(latest().choices.every(choice => !choice.targetRef)).toBe(true)
})

test('a step decision is isolated from local edits and survives switching suggestions', () => {
  const input = example()
  const [first, second] = input.result.suggestions
  first!.role = 'relationship'
  second!.role = 'relationship'
  render(<ReviewView {...input} relationCheck={(id, control, selected) => selected && <>
    <button type="button" disabled={control.readOnly} onClick={() => control.report('writing')}>提交 {id}</button>
    <button type="button" onClick={() => control.report('related')}>核对回执</button>
    <button type="button" onClick={() => control.report('undoing')}>开始撤销前置关系</button>
  </>} />)
  const submit = (id: string) => button('提交 ' + id)
  change('手工更正内容', '需另行核对')
  expect(submit(first!.id).disabled).toBe(true)
  fireEvent.click(button('清空本项草稿'))
  fireEvent.click(submit(first!.id))
  expect(screen.queryByText('拟采纳本项')).toBeNull()
  expect(screen.queryByText(/尚未建立工作流关联/)).toBeNull()
  change('选择建议', second!.id)
  expect(submit(second!.id).disabled).toBe(false)
  change('选择建议', first!.id)
  expect(submit(first!.id).disabled).toBe(true)
  fireEvent.click(button('核对回执'))
  expect(screen.getByRole('heading', { name: /已确认步骤关系/ })).toBeTruthy()
  expect(screen.getByText(/未决 2 项/)).toBeTruthy()
  fireEvent.click(button('下一个未决项'))
  expect(screen.getByLabelText<HTMLSelectElement>('选择建议').value).toBe(second!.id)
  fireEvent.click(button('拟采纳本项'))
  expect(screen.getByText(/未决 2 项，已处理 1 项/)).toBeTruthy()
  change('选择建议', first!.id)
  fireEvent.click(button('开始撤销前置关系'))
  change('选择建议', second!.id)
  expect(screen.getByText(/未决 3 项，已处理 0 项/)).toBeTruthy()
  fireEvent.click(button('返回第 1 项核对撤销'))
  expect(screen.getByLabelText<HTMLSelectElement>('选择建议').value).toBe(first!.id)
  expect(screen.getByRole('heading', { name: /撤销待核对/ })).toBeTruthy()
})

test('a revised assessment closes an in-flight batch and never treats retelling as a new observation', () => {
  const input = example()
  const assessment = clear(input)
  const { port, events, latest } = recorder()
  const view = render(<ReviewView {...input} assessment={assessment} port={port} />)
  fireEvent.click(button(/核对可批量/))
  expect(screen.getByRole('region', { name: '批量核对' })).toBeTruthy()
  const revised: ReviewAssessment = { ...assessment, items: [
    { ...assessment.items[0]!, kind: 'retold', reason: '来源为同一页的复述' },
    { ...assessment.items[1]!, kind: 'clear', current: '已有人工核定时长' },
  ] }
  view.rerender(<ReviewView {...input} assessment={revised} port={port} />)
  expect(screen.queryByText('批量加入草稿')).toBeNull()
  expect(button(/核对可批量/).disabled).toBe(true)
  expect(events).toHaveLength(0)
  change('选择建议', input.result.suggestions[0]!.id)
  expect(screen.getByText(/转述只作引用/)).toBeTruthy()
  expect(screen.queryByLabelText('手工更正内容')).toBeNull()
  fireEvent.click(button('拟采纳本项'))
  expect(latest().choices[0]?.route).toBe('reference')
  const replacement = structuredClone(input)
  replacement.result.suggestions[0]!.value = '重识别后的候选'
  view.rerender(<ReviewView {...replacement} assessment={revised} port={port} />)
  expect(screen.queryByText('撤回本项选择')).toBeNull()
  expect(screen.queryByText('撤销上一步')).toBeNull()
})

test('invalid versions, locators, previews and ambiguous checks fail closed without exposing candidate text', () => {
  const input = example()
  const { result, preview, request } = input
  const assessment = clear(input)
  const alien = { ...request.sourceRefs[0]!, version: 8 }
  const invalid: ReviewInput[] = [
    { ...input, job: { ...input.job, status: 'cancelled', failure: null } },
    { ...input, result: { ...result, suggestions: [{ ...result.suggestions[0]!, sourceRefs: [alien] }] } },
    { ...input, preview: { ...preview, modelId: 'other-model' } },
    { ...input, preview: { ...preview, renderedInputs: { context: '另一上下文', items: preview.renderedInputs.items } } },
    { ...input, preview: { ...preview, renderedInputs: { context: '', items: preview.renderedInputs.items.slice(1) } } },
    { ...input, assessment: { ...assessment, items: [{ ...assessment.items[0]!, refs: [alien] }] } },
    { ...input, assessment: { ...assessment, items: [...assessment.items, assessment.items[0]!] } },
  ]
  for (const props of invalid) {
    const view = render(<ReviewView {...props} />)
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(view.container.textContent).not.toContain('第 10 分钟读数')
    expect(screen.queryByRole('button')).toBeNull()
    view.unmount()
  }
})

test('no candidates still allows reading the exact source and continuing manually, without rendering markup', () => {
  const input = example()
  const text = '🧪<img src="bad">\n原话'
  input.request.sourceRefs = [{ sourceId: id(82), version: 2,
    locator: { kind: 'text', start: 4, end: 4 + Array.from(text).length } }]
  input.preview.renderedInputs.items = [{ kind: 'text', text }]
  input.result.suggestions = []
  const { port } = recorder()
  const { container } = render(<ReviewView {...input} port={port} />)
  expect(container.querySelector('figure pre')?.textContent).toBe(text)
  expect(container.querySelector('img')).toBeNull()
  fireEvent.click(button('继续手工整理'))
  expect(port.onManual).toHaveBeenCalledWith(expect.objectContaining({ choices: [], selectedId: null }))
})

test('field lookup follows the currently displayed suggestion after priority sorting and manual selection', () => {
  const input = example()
  const [first, second] = input.result.suggestions
  const assessment = clear(input)
  const flagged: ReviewAssessment = { ...assessment, items: assessment.items.map(item =>
    item.id === second!.id ? { ...item, kind: 'conflict', current: '待核对' } : item) }
  render(<ReviewView {...input} assessment={flagged} fieldCheck={key => <output data-testid="field-for">{key}</output>} />)
  expect(screen.getByTestId('field-for').textContent).toBe(second!.id)
  change('选择建议', first!.id)
  expect(screen.getByTestId('field-for').textContent).toBe(first!.id)
})
